# 会话宿主配置单源化与漂移守卫

- 日期：2026-12-19
- 状态：已实现
- 涉及层：server / web（仅抽取与测试）/ docs

## 1. 背景与目标

上一轮把「会话工具集」收口到 `modules/tools/session-toolset.ts` 后，同类问题仍存在于会话宿主的其它装配逻辑：

- `AgentSession` 构造、`getContextSettings`（上下文压缩阈值）、`getRetrySettings` 在 `chat/runtime.ts`、`subagents/service.ts`、`auto/io/sessions.ts` 三处几乎逐行重复；
- 提示词引导（解析 active profile/context、发现工作区上下文与 skills、加载工作区提示词段、追加记忆段、过滤 disabledSkills）在主对话、子代理、自动会话、设置提示词完整预览四处重复；
- 审批中间件 `createApprovalPlugin` 的 `approvalEnabled` / `assessToolCall` 规则在交互询问、子代理拒绝、自动模式拒绝三处手写；
- 前端工具展示元数据 `TOOL_LABELS` / `toolVisual` 与引擎内置工具清单无自动校验；WS 投递过滤的白名单是手写 `switch`，新增会话级频道默认会被广播。

目标：让上述行为各自只剩一个来源，并给纯展示/路由映射加低成本的自动漂移守卫。不改变用户可见行为、HTTP/WS 协议、数据库 schema、设置字段与引擎。

## 2. 不做什么（范围边界）

- 不改 `packages/engine`（零依赖、八端口）。
- 不改 `@app/protocol` 类型；不改任何接口、事件字段、设置项。
- 不拆 `ChatView` / `AutoRunsView` / `AutoService`，不拆 `packages/protocol/src/index.ts`，不收敛 `ChatRuntime` 构造依赖。
- 不做第三方插件系统。

## 3. 方案

### 会话宿主配置（`apps/server/src/modules/chat/session-config.ts`）

- `resolveSessionRuntime(settings)` → `{ profile, contextStrategy, modelCompactionEnabled }`。
- `buildSessionContextHooks({ model, getModelInfo, strategy, modelCompactionEnabled })` → `{ getContextSettings, getRetrySettings }`：按模型窗口计算 `softCapTokens` / `nudgeTokens`、`keepRecent`、压缩指令与 `maxRetries`。
- `createHostAgentSession(options)`：用上述 hooks 与 `autoCompactOnOverflow` 构造 `AgentSession`；宿主仍负责 host/transcript/session 生命周期。
- `ChatRuntime`、`SubagentManager.startChild`、`AutoSessions.run` 改用 `createHostAgentSession`（自动模式 `run` 用 `resolveSessionRuntime` 取 runtime；主对话/子代理直接把 `prepareSessionPrompt` 返回值作为 runtime 传入）。

### 提示词引导（`apps/server/src/modules/prompts/session.ts`）

- `prepareSessionPrompt({ settings, workspace, backend, permission?, memory?, prefixSections? })` 返回 `{ profile, contextStrategy, modelCompactionEnabled, promptContext, promptSections, enabledSkills }`。
- `promptSections` 顺序：`prefixSections`（子代理 persona / 自动模式契约）→ `buildPromptSections`（base / file-cards / rich-blocks / workspace / extra / context / skills）→ 记忆段（仅当传入 `memory` 且 `contextStrategy.includeMemory`）。
- 发现失败回退空 context（与原 `loadWorkspacePrompt` 行为一致）；自动模式不传 `memory`，保持不注入长期记忆段。
- 主对话、子代理、自动模式 `buildHost` 与设置 `/api/settings/prompt` 预览全部使用它；`runtime-support.loadWorkspacePrompt` 退化为薄包装（不含记忆）。

### 审批插件（`apps/server/src/modules/chat/host-approval.ts`）

- `createHostApprovalPlugin({ settings, mode, requestApproval?, denyHint?, unattendedReason? })`：
  - `interactive`：审批关闭或未命中规则 → 放行；命中规则 → 调 `requestApproval(call, risk)`，批准放行、拒绝返回原因（缺省「用户拒绝了该操作」）；未配置 handler 时安全拒绝。
  - `unattended`：审批关闭 → 放行；命中规则 → 直接拒绝并拼接 `denyHint`；`decide` 永远拒绝。
- `turn-toolset.ts`（interactive）、`subagents/service.ts`（unattended + 子代理文案）、`auto/io/sessions.ts`（unattended + 自动模式文案）三处改为调用该工厂。

### 前端工具展示元数据（`apps/web/src/features/chat/tool-meta.ts`）

- 从 `MessageItem.tsx` 抽出 `TOOL_LABELS`、`RAW_NAME_TOOLS`、`TOOL_VISUALS`、`toolDisplayName`、`toolVisual`；`toolVisual` 改为表查找 + 通用回退。
- `tool-meta.test.ts` 以引擎 `BUILTIN_TOOL_DESCRIPTIONS` 的键为内置工具清单（仅测试导入）：每个内置工具必须有中文标签或位于 `RAW_NAME_TOOLS` 白名单，且在 `TOOL_VISUALS` 中有显式项。

### WS 投递范围（`apps/server/src/ws/delivery.ts`）

- `SERVER_EVENT_SCOPE: Record<ServerEvent["channel"], "conversation" | "parentConversation" | "broadcast">` 穷举登记：`chat`/`interaction`/`links` → conversation，`subagent` → parentConversation，`magpie`/`schedules`/`auto` → broadcast；`ServerEvent` 新增频道漏登记会类型报错。
- `shouldDeliver` 基于该表实现并由 `ws/hub.ts` 调用；`delivery.test.ts` 覆盖各频道路由与全局广播。

### 对 `docs/design-philosophy.md` 原则的影响

无新增端口/依赖/持久化；补充「会话宿主配置单源」、工具展示守卫与 WS 投递作用域约定。

## 4. 备选方案与取舍

- **只加一致性测试、不抽公共函数**：能发现漂移但不能消除三处手写，放弃。
- **把工具展示元数据移入 `@app/protocol` 下发**：会扩大共享协议面并改动 API/前端数据流；本轮仅做前端模块抽取 + 测试守卫，保留后续升级选项。
- **WS 作用域放 `@app/protocol`**：类型守卫只需 `Record<ServerEvent["channel"], ...>`，放 `ws/delivery.ts` 已足够且不改协议。

## 5. 风险与边界情况

- 自动模式非执行者此前没有审批插件；统一后经过 `createHostApprovalPlugin("unattended")`，但只读守卫先于审批拒绝非只读工具，且审批对只读工具 `shouldGate=false`，行为不变。
- 自动模式执行者禁用 `bash` 守卫顺序仍与上一轮一致；提示词仍不包含长期记忆段。
- 子代理 persona 前缀顺序 `[persona, ...base, ...memory]` 与原实现相同。
- 设置提示词预览此前直接 `buildPromptSections` + 手工记忆段；改用 `prepareSessionPrompt` 后 permission 默认 `workspace`，与原省略 permission 的输出一致（workspace 段与 permissionLine 相同）。
- `tool-meta.test.ts` 从 `@app/engine` 导入是测试专用（引擎零依赖纯 TS），生产前端不新增依赖。

## 6. 验证计划

- `tsc -p tsconfig.json --noEmit`
- `vitest run`（新增 `session-config.test.ts`、`host-approval.test.ts`、`prompts/session.test.ts`、`tool-meta.test.ts`、`ws/delivery.test.ts`）
- `vite build --config apps/web/vite.config.ts`
- 临时文件按 `docs/dev-conventions.md` 只放 `.tmp/` 或系统临时目录，验证后清理。

## 7. 实施记录（实现后补充）

- 新增：`modules/chat/session-config.ts`（+ 测试）、`modules/chat/host-approval.ts`（+ 测试）、`modules/prompts/session.ts`（+ 测试）、`web/src/features/chat/tool-meta.ts`（+ 测试）、`ws/delivery.ts`（+ 测试）。
- 修改：`modules/chat/runtime.ts`、`modules/chat/runtime-support.ts`、`modules/chat/turn-toolset.ts`、`modules/subagents/service.ts`、`modules/auto/io/sessions.ts`、`modules/settings/routes.ts`、`modules/prompts/index.ts`、`ws/hub.ts`、`web/src/features/chat/MessageItem.tsx`；文档 `docs/project-outline.md`、`docs/design-philosophy.md`、`README.md`。
- 一次性 Node 脚本 `.tmp/scripts/refactor-tool-meta.mjs` 用于抽出 MessageItem 元数据，运行后已删除，`.tmp/scripts/` 目录已清理；未触碰 `data/` 与用户数据。
- 验证结果：`tsc --noEmit` 通过；`vitest run` 81 个测试文件 / 453 例全部通过（较上一轮 +5 文件 / +23 例）；`vite build` 成功（exit 0，仅既有大分块提示）。测试临时工作区由 `mkdtemp(join(tmpdir(), "app-prompt-session-"))` 创建并在 `afterEach` 删除。
- 后续待办（未做）：拆分 `AutoRunsView` / `ChatView` / `AutoService`；`protocol/src/index.ts` 按领域拆分；收敛 `ChatRuntime` 构造依赖；如后续需要可把工具展示元数据下沉到共享协议由服务端下发。
