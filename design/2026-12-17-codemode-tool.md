# codemode 工具（批量调用工具）

- 日期：2026-12-17
- 状态：已实现
- 涉及层：engine / server / web / docs

## 1. 背景与目标

模型一次回合通常只能发出有限数量的顶层工具调用，批量读文件、批量搜索、并行子任务等场景需要多个「模型请求 → 工具结果」往返。新增 `codemode` 工具，让模型写一段异步 JavaScript 脚本，在 QuickJS WASM 沙箱里通过 `await tools.<name>(args)` 调用可用工具并批量编排（例如 `Promise.all` 并发读取后过滤/汇总，只把精简结果返回对话）。

期望结果：

- 模型顶层可以像调用普通工具一样调用 `codemode({ code })`，脚本支持顶层 `await` 与 `return`；
- 脚本里的 `tools.<name>(args)` 只能调用当前会话策略下允许脚本调用的工具，结果统一为 `{ isError, text, details? }`；
- 内层工具调用仍经过完整的 `ToolRegistry` 中间件链（审批、只读守卫、停用工具守卫、MCP/ACP 等），不会绕过安全策略；
- 支持超时、取消、内存/栈限制与输出截断；脚本里的 `console.*` 输出会被捕获随结果返回；
- 设置 → 工具页能列出 `codemode` 并启停；前端工具详情把脚本按 JavaScript 代码块高亮展示。

## 2. 不做什么（范围边界）

- 不在 `packages/engine` 引入 QuickJS 依赖：引擎保持零 npm 依赖，只提供工具契约与策略/回调，真正的沙箱在服务端模块里；
- 不新增协议类型、REST 接口、WS 事件或持久化字段；
- 不允许脚本调用 `question`（`model-only`，需要顶层交互卡片）、未提升的 `deferred` / on-demand 工具、禁用工具或 `codemode` 自身（防递归）；
- 不把内层工具调用伪装成顶层 `tool_call` 条目写进转录（脚本是一个顶层工具调用，结果是聚合后的文本）。

## 3. 方案

- **引擎（`packages/engine/src/plugins/codemode.ts`）**：
  - `createCodemodePlugin({ run, getPolicy?, timeoutMs?, maxToolCalls?, guideline? })` 注册 `codemode`（namespace `core`，`capabilities: ["exec"]`，直接可见、非只读、同一回合内串行）。
  - 参数 schema：`{ code: string }`（必填），描述与 `contracts/tool-descriptions.ts` 共用。
  - 每次执行解析 `tools.resolveScriptTools(getPolicy())`：包含 `direct` + `codemode` 暴露级 + 已提升/放开的 `deferred`/on-demand 工具；排除 `model-only`、`hidden`、禁用、只读模式下非只读、以及 `codemode` 自身。内层调用前再次解析，脚本里先调用 `tool_search` 提升的工具可立即使用。
  - 内层调用生成 `${callId}:codemode:${n}` 子调用 id，先走 `ctx.bail("tool:before_exec")`，再走 `tools.execute(..., transport)`，因此审批/只读/停用/MCP 中间件全部生效。
  - 插件持有超时定时器（默认 120s，`AbortController` 同时传给沙箱与内层工具）与最大调用数（默认 100）；组织最终文本与 `[console]` 日志，`details` 记录 `toolCalls` / `logs` / `timedOut` / `aborted`。
  - `ToolRegistry.resolveScriptTools(policy)` 与 `resolveActive(policy)` 分离；`AgentSession.getPolicy()` 暴露当前策略快照供回调读取。
- **宿主沙箱（`apps/server/src/modules/codemode/runner.ts`）**：
  - 依赖 `quickjs-emscripten`（仅 `@app/server` 依赖），每个脚本创建独立 QuickJS runtime/context，设置内存上限（64MiB）、栈上限（1MiB）、中断处理器（检查 abort 与墙钟截止时间）。
  - 通过 host function `__codemode_call` 把宿主异步 `callTool` 桥接为 QuickJS Promise（`ctx.newPromise` + `resolvePromise` + `executePendingJobs` 驱动循环）；初始化时在 VM 里生成 `tools` 代理对象，未知名给出可用工具列表错误，随后删除全局桥接引用。
  - 包装脚本为 async 函数体（`"use strict"`），返回值：字符串原样返回，其余值 JSON 美化；`console.log/info/warn/error/debug` 写入有界日志缓冲。
  - 无宿主对象暴露给脚本；脚本无法访问 Node API、文件或网络，只能通过 `tools.*` 间接调用工具。
  - 输出默认 head/tail 截断到 60000 字符。
- **接线**：
  - `apps/server/src/modules/chat/runtime.ts` 与 `modules/subagents/service.ts` 注册 `createCodemodePlugin`（主对话与子代理都可用），`getPolicy` 读取当前 `AgentSession.getPolicy()`；
  - `modules/tools/catalog.ts` 用同一插件 + 桩 `run` 注册，设置 → 工具页可查看/启停/设为按需；
  - 子代理只读模式、主对话只读权限下 `codemode` 因 `capabilities: ["exec"]` 不可用（内层只读守卫仍兜底）。
- **前端**：
  - `MessageItem.tsx` 的 `TOOL_LABELS` 登记 `codemode: "代码模式"`（图标/色调此前已有 `code` / `code` 档）；
  - `tool-detail.ts` 新增 `codemodeCodeOfToolCall`，工具详情参数区把 `code` 渲染为 JavaScript 高亮代码块（复制按钮复制脚本源码）。
- **文档**：更新 `docs/design-philosophy.md`（工具约定/脚本可调用集）、`docs/project-outline.md`（插件/服务端模块/前端纯函数位置）、`docs/common-components.md`（tool-detail 辅助函数）、根 `README.md`。

## 4. 备选方案与取舍

- **Node `node:vm` 而不是 QuickJS**：零新依赖且实现更短，但 `node:vm` 不是安全边界，且 `contracts/tool-descriptions.ts` 已写 QuickJS WASM 沙箱口径；选择 `quickjs-emscripten` 保持真正的 WASM 隔离，并只放在服务端依赖里。
- **在引擎里直接实现 bridge**：会让 engine 依赖 QuickJS；改为 `run` 回调注入，engine 保持零依赖且可被 catalog/测试用桩替换。
- **`codemode` 声明为只读以支持只读模式批量读**：会让回合循环并行执行多个 codemode 调用，脚本里的写工具可能并发；保守声明 `exec`（非只读、串行、只读模式隐藏），安全优先。

## 5. 风险与边界情况

- **超时/死循环**：QuickJS 中断处理器同时检查 abort 与截止时间，同步死循环也能在截止时间被中断；外层等待循环同时响应 abort。
- **工具内层耗时/审批挂起**：超时定时器触发 `AbortController`，内层工具与审批信号一起被取消。
- **`tools.missing`**：VM 内 Proxy 抛出带可用工具列表的错误；脚本可以 `try/catch`。
- **工具结果形状**：宿主把 `{ isError, text, details? }` JSON 序列化后由 VM 侧 `JSON.parse` 还原成对象，脚本里直接 `result.text`。
- **上下文体积**：单次脚本输出默认截断 60000 字符，日志默认 200 行 / 12000 字符；`details` 只保留轻量元数据。
- **无交互场景**：定时任务/子代理中 `question` 本就不在脚本可调用集；危险命令审批对子代理自动拒绝、无交互回合按现有策略拒绝。
- **旧数据兼容**：不新增设置字段或数据库列，旧数据无需迁移。

## 6. 验证计划

- `npm run typecheck`
- `npm run test`（新增 `packages/engine/src/plugins/codemode.test.ts`、`apps/server/src/modules/codemode/runner.test.ts`，更新 `apps/server/src/modules/tools/catalog.test.ts`、`apps/web/src/features/chat/tool-detail.test.ts`）
- `npm run build`
- 真实浏览器 + 模型端到端：让模型用 `codemode` 一次并发读取多个文件并 return 汇总；检查工具卡片展开后脚本高亮与结果展示；清理测试对话/数据。

## 7. 实施记录（实现后补充）

- 已新增 engine 插件与导出、`ToolRegistry.resolveScriptTools`、`AgentSession.getPolicy()`、服务端 QuickJS runner 模块与测试、主对话/子代理/工具目录接线、前端标签与脚本高亮、设计/文档/README 同步。
- 实际改动与设计一致：未新增协议字段与端口；`quickjs-emscripten` 仅加入 `apps/server` 依赖。
