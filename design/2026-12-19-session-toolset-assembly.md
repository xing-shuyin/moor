# 会话工具装配单源化与内部结构清理

- 日期：2026-12-19
- 状态：已实现
- 涉及层：server / web / docs

## 1. 背景与目标

先回答了「要不要做第三方插件机制」：当前没有真实的外部插件使用方，MCP（工具）、Skills（知识）、ACP（外部 Agent）、codemode（脚本组合）已覆盖扩展诉求，暂不引入插件 manifest / 安装 / 权限 / UI 隔离体系。

但内部存在真实的结构问题：同一套「会话引擎插件装配」在 `modules/chat/runtime.ts`、`modules/subagents/service.ts`、`modules/tools/catalog.ts`、`modules/auto/io/sessions.ts` 四处手写，顺序与守卫靠人肉同步；`catalog.ts` 声称与运行时完全一致却无自动校验；`chat/runtime.ts` 混入约 330 行插件装配与纯事件映射；`App.tsx` 硬编码全部 UI 槽位条目。

目标：
1. 所有会话宿主共用一个工具集装配器，新增/调整内置工具只改一处；目录与主对话工具集有自动化漂移守卫。
2. 主对话装配与纯函数从 `ChatRuntime` 拆出，可脱离服务进程单测。
3. UI 槽位条目按槽位拆到组件模块，`App.tsx` 只负责组装状态。
4. 不修改 `packages/engine`（保持零 npm 依赖与八端口不变量），不引入第三方插件加载器。

## 2. 不做什么（范围边界）

- 不做对外插件系统（manifest、第三方加载、权限授权、市场/UI 隔离）。
- 不重写 `ToolRegistry` / `PluginDef` / 引擎中间件链。
- 不改 `@app/protocol` 类型与任何 HTTP/WS 接口、数据库 schema、设置字段；用户行为与工具 schema 顺序保持不变。
- 不在本次拆分 `AutoRunsView` / `ChatView` / `AutoService` 等大业务文件，不拆 `packages/protocol/src/index.ts`。
- 不收敛 `ChatRuntime` 构造依赖（`attachAgents` / `attachSchedules` 等），留待后续有具体痛点再做。

## 3. 方案

### 服务端装配器（`apps/server/src/modules/tools/session-toolset.ts`）

- `buildSessionToolset(options)`：唯一会话插件装配入口，固定顺序：
  backend → toolRegistry → promptComposer → promptSlots → contextPolicy →（可选 MCP/ACP）→ 禁用守卫 →（可选只读守卫）→ 审批（必填 `PluginDef`）→ compactor → fs →（可选 shell）→ ask / skill / modelList / fetch / todo →（可选 compact_context）→ bgTask / memory →（可选 tool_search）→（可选 codemode）→ schedule / subagents / links → `extraPlugins`。
- `hostTools` 中每个工具组仅在提供回调时注册；`tool_search` / `compact_context` 由 hook 是否存在决定；`codemode` 由 `getPolicy` 是否存在决定；`extraPlugins` 供自动模式追加专属工具。
- `resolveDeferredPolicy(settings, { exclude })`：一次解析 `onDemand` / `reveal` / `deferred` set / `searchable`，`buildSessionToolPolicy(...)` 用同一份结果生成 `AgentSession.policy`，`tool_search` 指南由 `searchable` 生成；`SUBAGENT_UNAVAILABLE_TOOLS` 集中列出子代理不可用的主对话工具。
- 仍使用既有 `modules/chat/runtime-support.ts` 中的守卫/ACP/MCP 适配插件，不新增引擎端口。

### 主对话装配（`apps/server/src/modules/chat/turn-toolset.ts`）

- `buildChatTurnToolset(input)` 接收宿主服务的最小接口（`Pick<..., "method">`）与 `hooks`，构造 ask/skill/model-list/fetch/todo/bg/memory/schedule/subagent/link/approval 回调后调用 `buildSessionToolset`，返回 `{ plugins, policy, deferred }`。
- `ChatRuntime.execute` 只负责收集输入、创建 `PluginHost` 与 `AgentSession`。

### 纯函数（`apps/server/src/modules/chat/turn-events.ts`）

- `mapTurnEvent`、`textOf`、`userMessageText`、`EngineEvent` 从 `runtime.ts` 移到独立模块；`titleFromPrompt` 留在 `runtime.ts` 并保持导出。

### 其余复用点

- `modules/subagents/service.ts`：`startChild` 改用 `buildSessionToolset`（仅 skill/model-list、深度允许时 subagents；审批仍为拒绝式，无交互）；按需策略用 `resolveDeferredPolicy(settings, { exclude: SUBAGENT_UNAVAILABLE_TOOLS })`；`AgentSession.policy` 用 `buildSessionToolPolicy`。
- `modules/auto/io/sessions.ts`：`buildHost` 改用 `buildSessionToolset`（`shell: executor`、`readOnly: !executor`、执行者仅禁用 `bash` 守卫、`extraPlugins: [createAutoToolsPlugin(...)]`、模型压缩开启时传 `hooks.requestCompaction`）；审批沿用原有无人值守拒绝规则。
- `modules/tools/catalog.ts`：用 `buildSessionToolset` + 桩回调生成内置工具目录，排序与元数据映射不变。

### 前端槽位

- 新增 `components/slot-entries/topbar.tsx`（`topBarSlotEntries`）与 `components/slot-entries/bottombar.tsx`（`bottomBarSlotEntries`）；`App.tsx` 只向两者传状态/回调并用 `SlotProvider` 注入。组件与样式不变。

### 对 `docs/design-philosophy.md` 原则的影响

- 未新增端口/依赖/持久化；补充「会话工具装配单源」约定，明确 `PluginDef` 仍是编译期内部契约。

## 4. 备选方案与取舍

- **完整插件机制**：manifest/worker 隔离/权限，成本与安全面过大且无真实需求，放弃。
- **只给 catalog 和 runtime 加一个一致性快照测试**：能防目录漂移但不消除四处装配重复，放弃。
- **把工具装配塞进引擎 `PluginHost` 变成持久容器**：会改变「短命 host + 宿主级状态」不变量，放弃。
- **直接让 `ChatRuntime` 对外暴露装配函数**：测试需要构造大量运行时依赖，改为独立 `buildChatTurnToolset` 纯装配函数。

## 5. 风险与边界情况

- 中间件顺序：只读/禁用守卫先于审批执行，与主对话/子代理原顺序一致；自动模式非执行者新增的拒绝式审批在只读守卫之后，对只读工具 `shouldGate` 为 false，不改变行为；执行者禁用 `bash` 守卫现在先于审批，结果不变（仍被拒）。
- `catalog` 插件集合增加守卫/压缩等空操作插件，只注册工具定义供检查，不执行工具。
- 子代理 `tool_search` 的 `isDeferred` 仍用完整 deferred 集合、指南用排除后的 `searchable`，与原逻辑一致。
- 自动模式 `AgentSession.policy` 保持原样（执行者 `{}`，其余 `{ readOnlyOnly: true }`），未用 `toolset.policy`。

## 6. 验证计划

- `tsc -p tsconfig.json --noEmit`
- `vitest run`（含新增 `session-toolset.test.ts` 8 例、`turn-toolset.test.ts` 2 例漂移守卫）
- `vite build --config apps/web/vite.config.ts`
- 临时数据按 `docs/dev-conventions.md` 只放 `.tmp/`，验证后清理。

## 7. 实施记录（实现后补充）

- 新增：`modules/tools/session-toolset.ts`（+ 测试）、`modules/chat/turn-toolset.ts`（+ 测试）、`modules/chat/turn-events.ts`、`web/src/components/slot-entries/{topbar,bottombar}.tsx`。
- 修改：`modules/tools/catalog.ts`、`modules/chat/runtime.ts`（1141 → 约 760 行）、`modules/subagents/service.ts`、`modules/auto/io/sessions.ts`、`modules/tools/index.ts`、`web/src/App.tsx`、文档 `docs/project-outline.md`、`docs/design-philosophy.md`、`README.md`。
- 一次性 Node 重构脚本写在 `.tmp/scripts/`（`refactor-runtime.mjs`、`refactor-subagents.mjs`、`refactor-app-slots.mjs`），运行后已删除，`.tmp/scripts/` 目录一并清理。
- 未触碰 `data/` 与任何工作区文件；未手工创建隔离数据目录或截图。
- 验证结果：`tsc --noEmit` 通过；`vitest run` 76 个测试文件 / 430 例全部通过（新增 10 例）；`vite build` 成功（exit 0，仅既有大分块提示，构建产物正常生成在既有 `apps/web/dist/`）。
- 后续待办（未做）：拆分 `AutoRunsView` / `ChatView` / `AutoService`；`protocol/src/index.ts` 按领域拆分；收敛 `ChatRuntime` 构造依赖；若将来出现真实外部插件需求，可在 `buildSessionToolset` 的 `hostTools`/`extraPlugins` 之上增加加载器。
