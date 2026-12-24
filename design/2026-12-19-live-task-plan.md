# 任务清单（计划）组件：紧跟任务 + 可关闭

- 日期：2026-12-19
- 状态：已实现
- 涉及层：engine / protocol / server / web / acp / docs

## 1. 背景与目标

主对话输入框上方的「任务清单」（`TodoStrip`，由 `todo_write` 工具维护）存在两个实际问题：

1. **不跟随任务更新**：长任务里模型往往只在开头调用一次 `todo_write`，之后几十上百步都不再更新；清单一直停在 `1/5`，与真实进度脱节。另有两条链路风险：通过 `codemode` 间接调用 `todo_write` 时前端没有 `tool_exec_end(todo_write)` 事件，只能等回合结束才刷新；`todo_write` 被设为按需加载/停用时也不该注入计划提醒。
2. **一旦出现就无法关闭**：`TodoStrip` 只有折叠按钮，没有关闭/移除；旧清单会一直占着输入框上方，刷新页面也还在。独立 ACP 对话/任务里的「执行计划」区块（`PlanSection`）同样不能折叠或关闭，且未处理新版 ACP 的 `plan_update` / `plan_removed` 更新。

目标（可验证）：
- 计划存在且未完成时，模型不会每一步都额外收到清单；只在清单过期（连续 `PLAN_REMINDER_STALE_STEPS = 10` 步未 `todo_write`）且距上次提醒已过冷却（`PLAN_REMINDER_COOLDOWN_STEPS = 10` 步）时注入一条 `[Task plan]` 提醒，要求同步。清单变化即时推送到前端（包括 `codemode` 内调用）。
- 清单写入/清空通过 WS `todos_updated` 立即更新 UI，不再依赖猜测工具名或等回合结束。
- `TodoStrip` 有关闭按钮，功能是**清空数据**（`DELETE /api/conversations/:id/todos`：删除存储、清空进行中回合的提醒状态、广播 `todos_updated([])`），而不是只在本地隐藏。
- ACP 的 `PlanSection` 可折叠、可关闭；服务端识别 `plan_update(items)` 与 `plan_removed`。

## 2. 不做什么（范围边界）

- 不自动推断/修改任务状态，不替模型把条目标成 completed；清单内容仍只由 `todo_write` 写入。
- 不新增数据库表或迁移；`conversation_todos` 结构不变。
- 不把提醒写入转录/历史；不新增模型可见的持久消息。
- 不改 ACP 客户端能力声明（仍走 legacy `plan` 更新；对 `plan_update` / `plan_removed` 做防御性兼容，markdown 计划不渲染）；ACP 的关闭只做组件内隐藏（计划归 ACP Agent 所有，没有清空协议）。
- 不重做 ACP 跨轮计划聚合，也不做计划编辑 UI。

## 3. 方案

### 引擎（`packages/engine`）

- `SessionOptions` 新增可选 `getEphemeralMessages?: (step: number) => readonly CoreMessage[] | undefined`。
- `AgentSession.buildEphemeralMessages(step)` 在内置预算提醒/压缩失败通知之后追加宿主消息；与内置临时消息一样只用于本次模型请求，不进入 `messages` / 转录。`runTurnLoop` 的 `getEphemeralMessages(step)` 透传 1-based 步数。
- `SessionOptions` 仍是原八端口与零依赖；`session-config.ts` 的 `HostAgentSessionOptions` 透传该回调。

### 服务端提醒的 token 策略（对标主流 harness）

- 参考做法：
  - Claude Code：`todo_reminder` 在「距上次 TodoWrite ≥ 10 轮且距上次提醒 ≥ 10 轮」时注入一次（附当前清单）；平时靠 system prompt + TodoWrite 工具结果留在历史里，不每步重复。
  - Codex `update_plan`：工具只返回 `Plan updated`，靠静态 system prompt 要求每完成一步更新、结束前清算所有条目；没有每步清单注入。
  - Gemini CLI `write_todos`：主要靠工具说明/系统提示词要求「开始、停止、取消子任务时立刻更新」，列表在历史里，界面可折叠查看。
  - 也有 harness（如 pydantic-ai-harness 的 planning toolset）选择每个请求尾部追加临时计划以对抗 lost-in-the-middle，代价是每次请求都多付计划长度 token。
- 本项目的取舍（面向会忘记更新的弱模型，同时避免每步浪费）：
  - 每回合从 `conversation_todos` 读入 `planState`；`todo_write` 工具结果本身已经带完整清单进入会话历史，模型正常更新时无需额外注入。
  - 新增 `modules/todos/reminder.ts`：`buildPlanReminder({ todos, step, lastUpdatedStep, lastReminderStep })` 只在三个条件同时满足时返回文本，否则 `null`（零额外 token）：
    1. 存在未完成项（`pending` / `in_progress`）；全部完成或空清单不提醒；
    2. `step - lastUpdatedStep >= PLAN_REMINDER_STALE_STEPS (10)`；
    3. `step - lastReminderStep >= PLAN_REMINDER_COOLDOWN_STEPS (10)`。
  - 提醒文本为一条 `[Task plan] ...`（含完成数、`[x]/[~]/[ ]` 清单，最多 40 行，超出标注省略数量）并要求调用 `todo_write` 同步/重写/清空；注入后更新 `lastReminderStep`，同一轮至多每 10 步提醒一次；任意 `todo_write`/清空都会重置两个计数。
  - `todo_write` 被 `disabledTools` 禁用或位于按需列表（未提升）时不注入提醒。

### 服务端（`apps/server`）

- `ChatRuntime.execute`：
  - 回合开始读取 `TodoService.get(conversationId)` 到 `ActivePlanState`（并登记到 `planStates` 供清空时同步）；
  - 传给 `buildChatTurnToolset` 的 `todos.set` 包装为：写入 SQLite → 更新 `todos` / `lastUpdatedStep` / `lastReminderStep` → `publish(conversationId, { type: "todos_updated", todos })`；因此直接调用与 `codemode` 内调用都会即时更新模型提醒与前端；
  - `getEphemeralMessages(step)` 更新 `planState.step`，仅当 `buildPlanReminder` 返回文本时追加 `role: "user"` 临时消息并记录 `lastReminderStep`。
- `ChatRuntime.clearTodos(conversationId)`：`TodoService.set(id, [])` 清空存储；若该对话有进行中的回合则清空其 `planState`（重置提醒计数）；发布 `todos_updated` `[]`；返回 `[]`。
- `modules/todos/index.ts`：新增 `DELETE /api/conversations/:id/todos`，经 `TodoRouteHooks.clearTodos` 调 `chat.clearTodos`（无 hook 时退化为只清存储）。组合根 `main.ts` 注入 `{ clearTodos: (id) => chat.clearTodos(id) }`。
- 协议 `packages/protocol`：`ChatEventPayload` 增加 `{ type: "todos_updated"; todos: TodoItem[] }`（属 `chat` 频道，沿用既有 conversation 作用域投递）。
- `todo_write` 工具描述、插件 `promptGuideline`、默认/Claude 风格提示词同步强化「随进度更新、偏离时重写、完成/放弃时清空」。

### 前端（`apps/web`）

- `ChatView` 处理 `todos_updated` 直接 `setTodos(payload.todos)`；保留 `tool_exec_end(todo_write)` 与 `turn_end` 的刷新兜底。`clearTodos` 调用 `DELETE /api/conversations/:id/todos` 并 `setTodos([])`。
- `TodoStrip` 头部拆成折叠按钮（`.todo-strip-toggle`）与关闭/清空按钮（`.todo-strip-close`，`data-tip="清空任务清单并关闭"`）：点击后异步请求清空，期间显示 spinner 并禁用按钮，成功后清单消失（服务端已删除 `conversation_todos` 行，模型之后重新 `todo_write` 会正常生成新清单）；失败时保留清单并在头部显示「清空失败」。不再使用 `localStorage` 隐藏状态。
- ACP `PlanSection`：头部增加收起/展开与关闭按钮（本地状态，不持久化）；`acp-viewer.css` 增加 `.acpv-plan-head` / `.acpv-plan-act` 样式。
- ACP `packages/acp`：`manager.ts` 与 `chat-manager.ts` 的 `applyUpdate` 增加 `plan_update`（仅 `plan.type === "items"` 且 `entries` 为数组时更新 `plan`）与 `plan_removed`（清空 `plan` 为 `null`）。

### 对 `docs/design-philosophy.md` 原则的影响

不新增端口/依赖/表；引擎只增加一个宿主侧可选回调（与现有预算提醒同出口）。`todos_updated` 归入既有 `chat` 频道（conversation 作用域），不改投递表。

## 4. 备选方案与取舍

- **只改提示词/工具准则**：模型仍可能忘记，实测一次写入后 780 条转录无更新；不选。
- **每步都在请求末尾附上完整清单**：最稳但每步都多付计划长度 token（本用户明确反馈浪费）；改为主流 Claude Code 式的双计数器节流提醒（10 步过期 + 10 步冷却），未过期时零额外 token。
- **服务端按步数自动推进清单状态**：无法可靠判断任务是否完成，会制造假进度；不选。
- **把清单注入系统提示词槽位**：需每步重建/重发完整系统提示词且可能破坏前缀缓存；走「仅本次请求的临时消息」出口只在需要时追加。
- **关闭 = 本地隐藏**：首版如此，但用户要求关闭即清空数据；改为 `DELETE` 路由清存储 + 清活动回合状态 + 广播，语义更直接。
- **ACP 关闭状态持久化**：ACP 计划是单轮内区块且由 Agent 产生，组件内折叠/关闭即可，避免引入新的持久化面。

## 5. 风险与边界情况

- **提醒噪音/成本**：仅在未完成清单连续 10 步未更新时触发，且两次提醒间隔至少 10 步；无清单/全完成/正常更新时零额外计划 token；注入不进历史，单条最多 40 行清单。
- **`codemode` 内调用**：`todos.set` 包装在宿主层，内层调用同样经过它，因此提醒状态与 WS 推送都一致。
- **`todo_write` 被停用/按需**：由 `toolset.policy.disabled` 与 `toolset.deferred.onDemand` 判定，跳过提醒。
- **清空与运行中回合并发**：`clearTodos` 同步清空 `planStates` 中活动回合的 `todos` 与提醒计数，旧提醒不会在清空后继续出现；模型若再次调用 `todo_write` 会重新建立清单。
- **旧数据兼容**：`conversation_todos` 无变化；旧对话已有清单时下一回合照常按节流规则提醒，可一键清空。
- **ACP markdown 计划**：`plan_update` 的 `type: "markdown"` 仍作为原始事件保留，不渲染为条目列表；待后续需要再支持。

## 6. 验证计划

- `npm run typecheck`
- `npm test`（`apps/server/src/modules/todos/reminder.test.ts`、`packages/engine/src/runtime/session.test.ts` 宿主临时消息用例等）
- `npm run build`
- 临时文件只放 `.tmp/` 或系统临时目录，验证后清理。

## 7. 实施记录（实现后补充）

- 新增：`apps/server/src/modules/todos/reminder.ts`（+ `reminder.test.ts`）、本设计文档。
- 修改：`packages/engine/src/runtime/session.ts`（宿主 `getEphemeralMessages` 回调）、`packages/engine/src/runtime/session.test.ts`、`packages/engine/src/plugins/todo.ts`、`packages/engine/src/contracts/tool-descriptions.ts`、`packages/protocol/src/index.ts`（`todos_updated`）、`apps/server/src/modules/chat/session-config.ts`、`apps/server/src/modules/chat/runtime.ts`（`clearTodos` / `planStates`）、`apps/server/src/modules/prompts/profiles.ts`、`apps/server/src/modules/todos/index.ts`（`DELETE /api/conversations/:id/todos`）、`apps/server/src/main.ts`、`apps/web/src/features/chat/ChatView.tsx`、`apps/web/src/features/chat/TodoStrip.tsx`、`apps/web/src/styles/33-todo-approval.css`、`apps/web/src/features/acp/AcpTaskDetailPane.tsx`、`apps/web/src/features/acp/acp-viewer.css`、`packages/acp/src/{manager,chat-manager}.ts`；文档 `README.md`、`docs/{design-philosophy,common-components,project-outline}.md`。

### 迭代记录（用户反馈后调整）

- 反馈 1：关闭按钮应清空数据，而不是仅本地隐藏 → 删除 `todo-strip.ts` / `todo-strip.test.ts` 与 `localStorage` 逻辑；新增 `DELETE /api/conversations/:id/todos`、`ChatRuntime.clearTodos`（清 DB + 清活动回合 `planState` + 广播 `todos_updated`）；`TodoStrip` 关闭按钮调用清空接口，失败时提示。
- 反馈 2：每步附计划浪费 token，参考主流 Agent → 调研 Claude Code（≥10 轮未写且距上次提醒 ≥10 轮时注入当前清单）、Codex（仅静态规划指引 + `Plan updated` 工具结果）、Gemini CLI（工具说明驱动 + 历史中的清单）等；将提醒改为「未完成 + 连续 10 步未更新 + 距上次提醒 10 步」才注入，正常更新/全完成/空清单时零额外 token。
- 验证结果（2026-12-19）：`npm run typecheck` 通过；`npm test` 全部 82 个测试文件 / 458 例通过（删除 `todo-strip.test.ts` 的 4 例，`reminder.test.ts` 覆盖节流/冷却/全完成静默）；`npm run build` 成功（仅既有大分块提示）。未改动默认 `data/` 内容。
- 清理：开发过程中用于只读检查 `data/app.db` 与本地 ACP 适配器源码的一次性 `.tmp/` 脚本/导出文件已在收尾时删除；未改动 `.tmp/app-server.*.log` 等既有文件。
