# ACP 对话独立查看器（只读）

- 日期：2026-12-16
- 状态：已实现
- 涉及层：acp（只读方法）/ server（独立只读模块）/ web（独立组件）/ docs

## 1. 背景与目标

App 的内置 ACP 组件（`@app/acp`）已经能通过 `acp_*` 工具跑通 Claude / Codex / Antigravity 的任务，但任务和执行过程只存在 `data/acp/tasks.json` 与 `approvals.json` 里，界面只能看到主模型转述后的 `acp_wait` / `acp_status` 摘要，无法直接查看：

- 发出去的 prompt、agent 的完整 output / thinking；
- 工具调用及其输入输出、审批记录、子任务；
- ACP 事件流水（`agent_message_chunk` / `tool_call` / `plan` / `usage_update` / 未知 `raw` 等）。

目标：提供只读的「ACP 对话」查看入口。可以浏览任务列表、选中任务后查看完整对话（指令、思考、工具、回复、审批、子任务）以及事件流水与原始数据。

约束（用户明确提出）：

- **不复用现有对话组件**：不引用 `features/chat/*`、`MarkdownBody`、`MessageItem`、`ChatView`、`SubagentConversation` 等，也不把 ACP 任务写进主对话转录。
- **尽量不碰主引擎**：不依赖 `@app/engine`、`ChatRuntime`、`ConversationsService`、`EventBus` / WebSocket / `@app/protocol`，不改变主对话、模型或工具执行链。
- 原项目（`pi-web-ui`）把 ACP 驱动嵌进 universal 会话与主聊天流，几大引擎能跑通但耦合重；这里只借用「按 ACP 事件呈现对话」的思路，不照搬其结构。

## 2. 不做什么（范围边界）

- 不提供任何写操作：查看器内不能启动、取消、重试任务，也不能回答审批（审批仍由主对话中的模型调用 `acp_respond` 完成）；不新增 POST/PATCH/DELETE 路由。
- 不把 ACP 任务导入成普通 App 对话，不写入 `conversations.json` / 转录文件。
- 不实时推送：不接 WebSocket，不新增 `ServerEvent` 通道；查看器自己轮询只读 HTTP 接口。
- 不改造 `@app/acp` 的运行、队列、审批、worker 或账本格式；不改 `acp_*` 工具行为。
- 不读取旧独立网关（`D:\app-acp` / `~/.acp-gateway`）的数据，只读取当前 App 的 `AcpComponent`（`data/acp`）。

## 3. 方案

### 数据与接口

- `packages/acp/src/component.ts` 仅新增三个只读方法，内部懒初始化后转调 `GatewayManager` 的既有读方法（主视角 `{ kind: "main" }`）：
  - `listTasks(limit?)` → `Promise<PublicTask[]>`；
  - `getTask(taskId)` → `Promise<PublicTask | null>`（不存在返回 `null`，不向 HTTP 层抛内部错误）；
  - `listApprovals({ status?, taskId? })` → `Promise<ApprovalRecord[]>`。
- 新增独立宿主模块 `apps/server/src/modules/acp-viewer/`（`service.ts` / `routes.ts` / `index.ts`），依赖只有 `AcpComponent` 与 `infra/errors`：
  - `AcpViewerService`（或直接函数集合）把 `PublicTask` 投影为查看器 DTO：列表项只含摘要（`promptPreview`、`resultPreview`、`eventCount`、`toolCount`、`pendingApprovalCount` 等），避免列表轮询传整份账本；
  - 详情返回 `{ task, approvals, children }`，其中 `children` 是同 `parentTaskId` 的子任务摘要；
  - `GET /api/acp/tasks?limit=`、`GET /api/acp/tasks/:id`，只读；找不到任务返回 404。
- 不向 `@app/protocol` 增加类型；前端查看器自己声明本地 DTO 接口，与主协议保持零耦合。

### 宿主接线

- `apps/server/src/main.ts` 仅新增：`registerAcpViewerRoutes(app, acp)`（组合根已有 `acp` 实例）。不向 `ChatRuntime` / `SubagentManager` / 设置页注入任何新依赖。
- ACP 组件关闭/重启由既有生命周期管理，查看器不持有额外资源。

### 前端独立组件

- 新增 `apps/web/src/features/acp/`：
  - `AcpConversationView.tsx`：全屏独立查看器（`position: fixed` 覆盖层），自带标题栏、任务列表/搜索/状态筛选、详情区、关闭按钮与 `Esc` 关闭。
  - `acp-viewer.css`：组件私有样式，类名统一 `acpv-*` 前缀，颜色尽量走既有主题 token 并提供 fallback；不修改全局 `styles.css` 的导入清单。
  - `acp-format.ts`（或组件内工具）：纯函数——任务时长/相对时间、事件合并为时间线、工具内容提取、原始 JSON 格式化，供组件与单测使用。
- 依赖边界：查看器只 `import React`、`marked`、`dompurify` 与自己的 CSS/工具文件；**不 import** `api.ts`、`ws.ts`、`@app/protocol`、`components/Icon.tsx`、`features/chat/*`；请求与错误处理在组件内部用 `fetch` 完成。图标用内联字符/短 SVG，不依赖应用的图标映射。
- 轮询策略：
  - 任务列表打开期间每 2.5s 拉取一次；选中的任务若处于 `queued/running`，详情每 1.2s 拉取一次，结束后停止高频轮询；提供手动刷新。
  - 刷新后若选中任务消失则回退到列表首项；不会自动切换正在查看的其他任务。
- 详情展示（三个页签）：
  - **对话**：用户指令（prompt）→ 思考过程（可折叠）→ 工具调用卡片（标题 / 名称 / kind / 状态；展开看 `rawInput`、`rawOutput`、提取后的 `content` 文本、`locations`）→ 回复（`output || result`，用 `marked` + `DOMPurify` 独立渲染）→ 待处理/历史审批 → 子任务（可点击跳转）。
  - **事件**：按 `events[].seq` 顺序回放。连续同类的 `agent_message_chunk` / `agent_thought_chunk` / `user_message_chunk` 合并为一段；`tool_call` / `tool_call_update` 与原 `tools` 记录关联展示；`approval_*`、`plan`、`usage_update`、`task_*` 和未知事件（含 `raw`）都有可读标签与可展开 JSON；`raw` 不直接当 HTML 渲染。
  - **数据**：格式化 JSON（任务与审批），方便排查协议/方言差异。
- 主题：全屏覆盖层直接继承根节点的 CSS 变量，跟随 silk-dark / silk-light 切换。

### 入口接线（最小的两点）

- `Sidebar.tsx`：底部工具区新增「ACP 对话」图标按钮（图标用既有 `workflow` 映射，新增 `onOpenAcp` / `acpOpen` 可选 props）。
- `App.tsx`：新增一个布尔状态 `acpOpen`；侧栏按钮切换，打开时渲染 `<AcpConversationView onClose={...} />`。不向查看器传任何会话、工作区、模型或回调数据。

### 对设计原则的影响

- 依赖方向仍单向：`server/acp-viewer → @app/acp`；`web/features/acp` 只依赖 HTTP 接口。主引擎端口/插件/工具注册都不变。
- 只读接口没有引入新的持久化、迁移或后台任务；`data/acp` 账本仍是 ACP 任务事实源。
- 查看器组件不复用应用聊天组件，因此需要在 `docs/common-components.md` 的「不使用通用组件」处注明它是刻意独立的只读视图。

## 4. 备选方案与取舍

- **复用 ChatView / MessageItem 渲染 ACP 任务**：需要把 ACP 事件适配成 App 转录/消息模型，或把 ACP 任务写进普通对话，耦合主引擎与前端聊天状态，正是用户要避免的；放弃。
- **仅在 `/api/settings` 或工具页展示任务摘要**：信息量不足（看不到完整回复、事件、工具详情），且仍依附设置页；放弃。
- **直接读取 `data/acp/tasks.json` 文件**：实现更短，但看不到尚未落盘的运行中任务，且绕过组件生命周期/路径配置；改为在 `AcpComponent` 上补充只读方法。
- **WebSocket 实时推送**：需要扩展 `EventBus` / `ServerEvent` 或引入组件事件通道，耦合面变大；只读轮询已足够，放弃。
- **照搬 pi-web-ui 的 universal ACP 驱动**：原项目面向多引擎聊天界面，体积与耦合都远超「查看」需求；只参考其展示维度；放弃。

## 5. 风险与边界情况

- **事件被 `maxEvents` 截断**：`events` 只保留最近 N 条（默认 200），且 `seq` 不一定从 1 开始；事件页签显示首条 `seq` 与「仅有最近 N 条」提示，完整回复仍从 `output` / `result` 展示。
- **output 被 `maxOutputChars` 截断或仅有流式事件**：回复区优先取 `output || result`，并提示可能被账本上限截断（如 `result` 与 `output` 长度不同）。
- **运行中任务**：列表与详情轮询可看到新事件；用户可能在查看器外通过主对话取消/审批，查看器只反映快照，不提供冲突的写操作；若同一任务在查看器内刷新时工具栏撤销，不保留本地状态。
- **未知/方言事件**：`raw` 只做 JSON 字符串化后放入 `<pre>`，不注入 HTML；`plan` / `usage` 形状异常时降级为 JSON。
- **大输出**：详情仅在选中任务时加载；长文本在固定高度滚动容器内展示，不撑破布局；列表接口只回摘要。
- **安全**：只读，不新增执行面；路径参数只用于内存 map 查找，不拼文件路径；Markdown 由 `marked` 解析并经 `DOMPurify` 清洗后才 `dangerouslySetInnerHTML`。
- **无任务 / 组件初始化失败**：列表为空显示引导文案（说明如何通过主对话 `acp_start` 启动任务）；组件未就绪时接口返回错误文本，查看器显示错误并提供重试，不影响主应用。

## 6. 验证计划

- `npm run typecheck`、`npm test`、`npm run build`（需把 fnm 的 node 目录加入 PATH）。
- 新增测试：
  - `packages/acp/src/component.test.ts`：只读 `listTasks` / `getTask`（存在与不存在）/ `listApprovals`。
  - `apps/server/src/modules/acp-viewer/service.test.ts`：摘要投影、详情聚合（approvals + children）、404、路由只读。
  - `apps/web/src/features/acp/acp-format.test.ts`：事件合并、工具输出提取、时长/时间格式、JSON 截断安全。
- 启动本地服务，用现有 `data/acp` 任务打开查看器，确认列表、三个页签、主题与关闭交互；不修改 `data/acp`、`data/conversations.json`、`data/conversations/`。

## 7. 实施记录

- **ACP 只读快照**：`packages/acp/src/component.ts` 新增 `listTasks(limit?)`、`getTask(taskId)`（不存在返回 `null`）、`listApprovals({ status?, taskId? })`，复用既有 `GatewayManager` 读方法；未改 manager/runner/工具/账本格式。
- **独立服务端模块**：`apps/server/src/modules/acp-viewer/{service,routes,index}.ts`；`AcpViewerService.list` 只回摘要（prompt/result 预览、计数、待审批数），`get` 返回完整 `task` + `approvals` + `children` 摘要；`main.ts` 只加一行 `registerAcpViewerRoutes(app, acp)`。
- **独立前端组件**：`apps/web/src/features/acp/`：
  - `AcpConversationView.tsx`（列表轮询 2.5s、详情运行中 1.2s / 终态停止、搜索/状态筛选、刷新、`Esc` 关闭、选中任务 `app.acp.task`）；
  - `AcpTaskDetailPane.tsx`（对话 / 事件 / 数据三页签；待审批卡、思考折叠、工具卡、计划、独立 Markdown 回复、历史审批、子任务跳转；事件时间线合并连续 chunk 与连续工具更新；raw JSON 可展开）；
  - `acp-ui.tsx`（内联 SVG 图标、CopyButton、Fold、StatusPill、AgentBadge）、`acp-format.ts`（时间/时长、工具输出提取、计划/用量、时间线、安全 JSON）、`acp-markdown.ts`、`types.ts`、`acp-viewer.css`（全 `.acpv-*` 前缀，继承主题 token + fallback）。
  - 入口只改两处：`Sidebar.tsx` 底部新增可选「ACP 对话」按钮（`workflow` 图标，`onOpenAcp`/`acpOpen`），`App.tsx` 的 `acpOpen` 状态渲染覆盖层。查看器不 import `features/chat/*`、`api.ts`、`ws.ts`、`@app/protocol`、`components/Icon.tsx`。
- **与设计偏差**：无功能偏差；为方便阅读列表，事件页签对连续同类 chunk 做了合并展示（原始 `raw` 仍可展开），并在首条 `seq > 1` 时显示账本裁剪提示。ACP 仅引用只读方法类型 `AcpViewerSource = Pick<AcpComponent, ...>`，因此模块单测不需要构造完整组件。
- **验证**：`npm run typecheck` 通过；`npm test` 全量 41 文件 / 168 用例通过（含新增 `packages/acp/component.test.ts` 只读快照用例、`apps/server/src/modules/acp-viewer/service.test.ts` 服务与 HTTP 路由/404 用例、`apps/web/src/features/acp/acp-format.test.ts` 9 个纯函数用例）；`npm run build` 通过。
- **浏览器实测**：临时数据目录 + 独立端口启动构建产物，打开真实现有 ACP 任务（`claude`，200 条事件、5 个工具）检查列表、对话/事件/数据页签、思考/工具折叠、`Esc` 关闭与重开恢复选中；随后在临时副本中用 `fetch` 桩渲染运行中 + 待审批 + 计划 + 子任务 + 工具更新 + 未知事件状态并截图确认；恢复真实接口后关闭，停止临时服务并清理临时数据。原始 `data/acp`、`data/conversations.json`、`data/conversations/` 未修改（构建仅更新 `apps/web/dist`）。
- **文档同步**：`README.md`、`docs/project-outline.md`、`docs/common-components.md`、`docs/design-philosophy.md` 已更新。

## 8. 迭代记录：从全屏覆盖层改为「左侧对话列表 + 中间主区组件」

- 日期：2026-12-16
- 用户要求：ACP 对话列表显示在左侧对话列表里；点开后中间的对话部分切换成这个 ACP 对话组件。
- **最终交互**（取代第 3 节的覆盖层入口与列表）：
  - 左侧对话列表（`.project-list` 顶部，项目分组之前）渲染独立组件 `AcpSidebarSection`：可折叠的「ACP 对话 · 只读」分组，标题行有进行中计数、总数与刷新按钮；每行展示状态色图标（运行中旋转）、Agent 徽标、指令预览、待审批数量标签、运行/失败/取消状态或相对时间；2.5s 轮询 `GET /api/acp/tasks?limit=200`，折叠状态存 `localStorage` `app.acp.sidebarCollapsed`；空态提示「在主对话中用 acp_start 启动后显示在这里」，读取失败提供重试。
  - 点击 ACP 行：`App.tsx` 设置 `viewedAcpTaskId`，中间主区域隐藏但保留挂载 `ChatView`，改为渲染 `AcpConversationView`（普通 `flex` 面板，不是 `position: fixed` 浮层，侧栏和右侧文件/Git/终端面板保留）；侧栏普通对话的高亮暂时让位给 ACP 行高亮。
  - `AcpConversationView` 接收 `taskId` / `onSelectTask` / `onBack`：顶部紧凑栏显示「ACP 对话 · 只读 · 独立于主对话引擎」、运行中/排队中状态（运行中显示「自动刷新」）、刷新与「返回对话」；下方复用 `AcpTaskDetailPane` 的「对话 / 事件 / 数据」页签。只轮询 `GET /api/acp/tasks/:id`（运行中 1.2s，终态停止），父/子任务链接通过 `onSelectTask` 切换任务。
  - 互斥与返回：`openAcpTask` 清空子代理视图；`selectConversation` / `newChat` / `openSubagentView` 清除 `viewedAcpTaskId`；关闭 ACP 时回到之前保持的 `activeConversationId`（或空白新对话）。ACP 主视图不跨刷新持久化，不再读写 `app.acp.task`。原侧栏底部 ACP 按钮删除。
  - 数据层未变：仍然只读 HTTP 接口 + 独立 `features/acp/`（新增 `acp-client.ts` 承接独立 fetch，`AcpSidebarSection` 与 `AcpConversationView` 共用）；不接触主引擎、`ChatRuntime`、`WebSocket`、`@app/protocol` 或聊天组件。
  - `acp-viewer.css`：去掉 overlay 专属变量/顶栏/列表/骨架样式，`.acpv-*` 统一挂在 `.acpv-root` 作用域下（侧栏分组与主区面板各自带 `acpv-root`）；新增 `.acpv-main*`、`.acpv-side-*` 样式与响应式规则。
- **验证（本轮）**：`npm run typecheck`、`npm test`（41 文件 / 168 用例）、`npm run build` 通过；浏览器实测（`http://127.0.0.1:8787`）真实 ACP 任务：左侧分组/行渲染、点击后主区域切换且 `.chat` 父容器为 `display:none`、返回对话/点击普通对话/再次打开、侧栏高亮切换；再用 `fetch` 桩验证运行中 + 待审批 + 子任务 + 失败行、运行计数、折叠/展开与恢复真实接口，均无控制台错误（清理合成数据后仅有一次预期内的 404，因恢复真实接口时被桩选中的任务不存在）。
- **文档同步**：README、`docs/project-outline.md`、`docs/common-components.md`、`docs/design-philosophy.md` 已按最终交互更新。

## 9. 迭代记录：独立进行 ACP 多轮对话（持久会话 + 原生审批）

- 日期：2026-12-17
- 用户要求：能否独立进行 ACP 对话（不经过主对话引擎，直接与 ACP Agent 多轮对话）。
- **范围**：在 `@app/acp` 内部新增独立对话能力（独立账本、API、worker 会话），复用现有 `features/acp/` 侧栏与主区组件，新增新建草稿、聊天消息流、输入框与交互式审批；不写 `data/acp/tasks.json`、不进入 `ChatRuntime`/普通对话/WS/protocol。

### 后端（`packages/acp`）

- **类型**（`types.ts`）：`ChatTurnRecord`（prompt/status/startedAt/finishedAt/output/thinking/tools/events/plan/usage/stopReason/error/result）、`ChatApprovalRecord`（chatId/turnId/options/warning/status/response）、`AcpChatRecord`（id/agent/title/cwd/createdAt/updatedAt/sessionId/protocolVersion/turns/approvals）、`AcpChatStatus`。
- **持久 worker**（`chat-runner.ts`）：`startAcpChatWorker` 与一次性 `runAcpTask` 分离——spawn 一次、initialize/authenticate、`buildSession({cwd, mcpServers:[]}).start()` 建立常驻 session；循环接受单个 prompt job 并复用同一 session；原始 wire 流拦截 `session/update` 交给活动 job 的 `onUpdate`；`onRequest(requestPermission)` 交给活动 job；`cancel()` 先发 `session/cancel`，2 秒无响应强制终止 worker；`close()` 释放进程；`prompt()` 仅允许一个活动/排队 job；不注入 delegate MCP（独立对话只面对选定 Agent）。
- **管理器**（`chat-manager.ts`）：`ChatManager` 拥有 `chats` Map、`workers` Map、`activeTurns` Map、`approvalWaiters` Map 与 `JsonStore<AcpChatRecord[]>`（`dataDir/chats.json`）。
  - `createChat({agent,prompt,cwd?})` 校验 agent profile、工作目录、prompt；创建 chat/turn（status running）、title 取首行（≤72 字）、启动 `runTurn`。
  - 同一 chat 串行：存在 queued/running 回合时 `sendPrompt` 返回 409；`runTurn` 依次等待 `worker.prompt`；完成时按 `cancelReason`（user/timeout/shutdown）或结果标记 done/error/cancelled 并写 `task_*` 事件；超时由 `limits.taskTimeoutMs` 触发 cancel；worker 意外退出后下一回合自动重建 worker（新 session）。
  - `applyUpdate` 与任务账本同构归一化（agent_message_chunk/agent_thought_chunk/user_message_chunk/tool_call/tool_call_update/plan/usage_update/未知 raw；`antigravity` dialect 复用），每个 turn 独立 `seq` 1..N，受 `maxOutputChars` / `maxEvents` 限制。
  - 审批：`ask` 创建 pending 审批并等待 `respondChatApproval({optionId}|{cancel:true})`；`allow`/`deny` 用 profile policy 自动选择；超时 `permissionTimeoutMs` 标 `timeout` 并返回 cancelled；回合取消/结束/服务关闭自动取消该回合 pending 审批并清理 waiter。
  - 持久化：`chats.json` 200ms 防抖写；`init()` 加载并恢复，非终态 turn 标 error（`service restarted before turn completed`）、pending 审批标 cancelled；超过 `max(50, retainTasks)` 个 chat 时淘汰最旧且无活动回合的 chat 并关闭其 worker；`shutdown()` 取消活动回合、关闭全部 worker、落盘。
- **组件方法**（`component.ts`）：`listProfiles`、`listChats`、`getChat`、`createChat`、`sendChatPrompt`、`cancelChat`、`respondChatApproval`；`initialize()` 同时初始化 `GatewayManager` 与 `ChatManager`；`dispose()` 并行关闭两者与回调服务。`index.ts` 导出 `ChatManager` 及类型。

### 服务端（`apps/server/src/modules/acp-chat/`）

- `AcpChatService` 只接收 `AcpChatSource = Pick<AcpComponent, ...>`：`agents`（listProfiles）、`list`（摘要：id/agent/title/cwd/createdAt/updatedAt/derived status/preview(最新用户输入≤160)/turnCount/pendingApprovalCount/sessionId）、`get`（完整 chat 或 404）、`create/sendPrompt/cancel/respond`。
- `routes.ts`：`GET /api/acp/agents`、`GET /api/acp/chats?limit=`（clamp 1..500）、`GET /api/acp/chats/:id`、`POST /api/acp/chats`（201）、`POST /api/acp/chats/:id/turns`、`POST /api/acp/chats/:id/cancel`、`POST /api/acp/chats/:id/approvals/:approvalId/respond`；严格 JSON 字段类型校验（缺失/类型错 400）。
- `main.ts`：`registerAcpChatRoutes(app, acp)` 一行，与 viewer 并列；不注入其他服务。

### 前端（`apps/web/src/features/acp/`）

- 类型/客户端：`types.ts` 增加 chat DTO 与 `AcpOpenTarget = {kind:"task";id} | {kind:"chat";id} | {kind:"new"}`、`acpTargetMatchesTask/Chat`；`acp-client.ts` 增加 GET/POST JSON、chat/agent URL、`ACP_CHANGED_EVENT="app-acp-changed"` 与 `notifyAcpChanged()`。
- `AcpSidebarSection`：并行轮询 tasks+chats；标题去掉「只读」标签，增加 `+` 新建按钮（草稿激活时高亮）、运行计数/总数/刷新；独立对话在前（chat 图标，标题、运行/失败状态或相对时间、待审批角标），只读任务在后并带「主对话 ACP 任务 · 只读」小标题；监听 `app-acp-changed` 立即刷新；props 改为 `activeTarget/onOpenTask/onOpenChat/onNewChat`。
- `AcpChatView.tsx`：
  - `chatId=null` 渲染 `AcpNewChat` 草稿：加载 `/api/acp/agents`（loading/error/empty/重试），Agent 下拉、可选 cwd（`defaultCwd` 来自当前活跃工作区路径，可改）、第一条消息；Enter 发送 / Shift+Enter 换行（含 IME 判断）；`POST /api/acp/chats` 后 `notifyAcpChanged` 并通过 `onOpenChat` 切到新 chat。
  - 现有 chat 渲染 `AcpChatSession`：顶部主栏「ACP 独立对话 · 持久会话 · 直接连接 ACP Agent」+ 运行/等待审批状态 + 刷新/返回对话；消息区按轮显示聊天头（Agent、状态、sessionId 短码、标题、cwd、轮数、时间/协议版本）、用户气泡、思考折叠、`ToolCallCard`、`PlanSection`、交互式审批卡、Markdown 回复、审批历史折叠、停止原因/耗时/用量。`ToolCallCard` / `PlanSection` 由 `AcpTaskDetailPane.tsx` 导出复用（同一 feature 内）。
  - 交互：输入框自动高度；运行中保留「停止当前回合」按钮并显示已输入下一条待发送；发送/停止/审批失败显示可关闭的 action error 条；审批按钮按 allow/reject 着色，提交中禁用并显示 spinner；空/异常/刷新失败有内联错误与重试/返回。
  - 轮询与滚动：详情在运行时或存在 pending 审批时每 650ms 轮询，空闲 2.2s，失败 2.5s 重试；消息接近底部（<120px）时自动跟底，上滚后暂停，发送时强制回底；`app-acp-changed` 触发立即刷新；`now` 30s 更新运行耗时。
- `App.tsx`：`viewedAcp: AcpOpenTarget | null` 取代 `viewedAcpTaskId`；`openAcp` 统一清空子代理并记录 target；`openAcpTask/openAcpChat/newAcpChat/closeAcp`；主区域 `ChatView` 在子代理或 ACP 激活时隐藏但保持挂载；`SubagentConversation` 仅在无 ACP 时渲染；`AcpConversationView`（task）与 `AcpChatView`（chat/new）按 target 渲染；`Sidebar` 传 `activeAcp` 与三个 ACP 回调；`StatusStats` 在任一 ACP 视图下显示空统计；`selectConversation/newChat/openSubagentView` 清除 ACP 视图。同时保留并兼容同期加入的聊天工具卡片 `onOpenAcpTask` 跳转（`acp_*` 工具结果里的「查看 ACP 任务」按钮直接打开只读任务）。
- 样式：`acp-viewer.css` 追加 `.acpv-side-add` / `.acpv-side-label`、草稿卡/表单/错误、聊天头/用户气泡/助手轮次/回复卡/交互审批按钮/action error/composer 及窄屏规则；统一 `.acpv-root` token 作用域。

### 验证

- `npm run typecheck`、`npm test`（47 文件 / 193 用例）、`npm run build` 全部通过（测试数量含同期其它功能新增用例）；新增/更新的相关测试：
  - `packages/acp/src/component.test.ts`：独立多轮对话同 sessionId、审批 allow、取消后继续追问。
  - `packages/acp/src/chat-manager.test.ts`：持久化 + 重启时把 running turn 标 error、pending 审批标 cancelled。
  - `apps/server/src/modules/acp-chat/service.test.ts`：摘要投影、状态派生/截断、404、路由校验与 create/send/cancel/respond 转发。
- 浏览器端到端（临时数据目录 + 8899 独立服务，含真实 mock profile）：
  - 新建草稿（`defaultCwd` 预填、Agent 列表、审批策略提示）、创建 echo 对话、发送消息失败态（故意先指向临时 mock 路径导致 ERR_MODULE_NOT_FOUND，确认失败卡片与后续可继续）、修正 profile 重启后继续追问完成；
  - 新建 mock 对话触发 `permission:danger`，审批卡显示 Allow once / Reject once / 取消；点击允许 → 回复 `permission:allow`、审批历史 1 条、侧栏状态更新；
  - echo `sleep:20000` 启动后点击停止 → 回合 cancelled、输入框恢复，再发 `after-cancel` → 回复 `echo:after-cancel`（验证取消后继续）；
  - 真实 Claude Code：API 新建 + 追问各一轮均 done，输出 `pong` / `pong2`，`sameSession=true`；
  - 临时服务/临时数据全部清理，原始 `data/acp` 等用户数据未改。

## 10. 迭代记录：新建对话拆分下拉 + 纯空白 ACP 对话 + 与主对话相似的体验

- 日期：2026-12-17
- 用户反馈：表单形式不常规；希望像正常对话一样点击即新建纯粹对话界面；在顶部「新建对话」右侧加下拉小三角，选择对应引擎创建 ACP 对话；新建形式参考原项目（`pi-web-ui` 的 `lp-new-chat-split` 主按钮 + 引擎下拉 + 点击引擎直接进空白会话），并希望 ACP 对话与主引擎对话有相似的对话体验（但仍完全独立）。

### 改动

- **新建入口（`AcpNewChatControl.tsx`，挂在 `Sidebar.tsx` 的 `.new-chat-row`）**
  - 复刻原项目的拆分按钮：主按钮仍是普通新对话（`onNew`），右侧 26px 小三角打开引擎菜单；不再在 ACP 分组标题放 `+`（`AcpSidebarSection` 移除 `onNewChat`，空态文案改为提示用小三角）。
  - 菜单 `acpv-newchat-menu`：宽 286px 浮层，懒加载 `GET /api/acp/agents`（loading / error+重试 / 空 / 引擎列表）；每项显示色调图标（`agentTone`）、名称、id、审批策略缩写（询问/自动允许/自动拒绝）、描述与右箭头；支持外部点击/Esc 关闭（Esc 焦点回小三角）；底部说明「点击引擎直接进入空白对话；发送第一条消息后才创建对话记录」。不使用主项目的原生 CLI / 自定义 CLI 等本项目不存在的功能。
- **纯空白对话（替换表单草稿）**
  - `AcpOpenTarget` 的 `new` 变为 `{ kind: "new"; agent: string }`；`AcpNewChatControl` 选择引擎后 `App.newAcpChat(agentId)` → `openAcp`。
  - `AcpChatView` 新增 `newAgent` prop；`chatId=null` 时 `AcpNewChat` 不再有 Agent 下拉/cwd/首条消息表单，而是居中欢迎页（同主对话 `.chat-empty` 的大图标 / 18px 标题 / 12.5px 说明 / 已选 Agent 徽标 / 审批策略 / 路径与「不经过主对话引擎」提示）+ 底部输入框；工作目录取当前活跃项目路径 `defaultCwd`（未打开项目用 ACP 默认），不可在界面里另填。
  - 第一条消息发送才 `POST /api/acp/chats`；成功后 `notifyAcpChanged` + `onOpenChat(chat.id)` 切入已有对话轮询；失败保留输入并在输入框上方显示可关闭错误条。
- **与主对话相似的视觉/交互（仍独立实现）**
  - 抽出 `ChatComposer` 供空白页与已有对话共用：圆角 18px 输入框（同主对话 `.inputbox` 的 token/阴影/聚焦光晕）、自动增高至 200px、底部工具栏（左：Agent 徽标 + 会话说明；右：30px 圆形发送/停止按钮）、Enter 发送 / Shift+Enter 换行（IME 判断）、运行中可预先输入下一条。
  - 对话消息：用户消息改为左侧 2.5px 强调线引用（无气泡，14px/1.62），助手正文为无卡片 Markdown（14px/1.72），移除原大号聊天头卡片，改为消息流顶部一行轻量 session bar（Agent/状态/短 session/cwd/轮数）；标题/元数据不再重复占位。工具卡、思考折叠、计划、交互审批卡与历史仍保留。
  - 运行中对账：详情轮询发现从活跃（running/queued/pending）变空闲时发一次 `app-acp-changed`，侧栏立即从「运行中」翻为完成，不再等 2.5s 轮询。
  - 视觉仍全部走 `acp-viewer.css` 的 `.acpv-*`（主题 token + fallback）；不 import 主聊天组件/样式；主代码仅 `Sidebar.tsx`、`App.tsx`、`types.ts` 的小范围接线。
- **清理**：删除旧草稿表单样式（`.acpv-chat-draft*` / `.acpv-chat-form*` / `.acpv-chat-field*` / `.acpv-chat-select/input/textarea` 等）、`.acpv-chat-head*` 旧头卡样式、`.acpv-side-add` 分组加号按钮样式；新建拆分菜单/欢迎页/消息/输入框新样式统一放在同一 feature 样式模块。

### 验证（本轮）

- `npm run typecheck`、`npm test`（47 文件 / 193 用例）、`npm run build` 通过。
- 浏览器端到端（临时数据 + 8899 服务 + 真实 mock profile）：
  - 顶部「新建对话」拆分按钮：主按钮返回普通空白新对话（ChatView 显示、ACP 主区卸载、列表无高亮）；小三角打开菜单显示 5 个引擎（真实 claude/codex/agy + 临时 mock/echo）与策略/描述，无 console 错误；
  - 选择 Mock Echo → 立即进入空白纯对话界面（居中欢迎页、圆角输入框、Agent 徽标、`D:\app`，无表单字段）；输入 `hello pure chat` 发送 → 创建 chat、切换已有会话并回复 `echo:hello pure chat`；侧栏即时出现独立对话并更新状态；
  - 选择 Mock Ask → 空白页 → 发送 `permission:danger` → 交互审批卡（Allow once / Reject once / 取消）→ 点击允许 → 回复 `permission:allow`、审批历史 1 条、侧栏「刚刚」；
  - 临时服务/数据已停止并清理，原始 `data/acp` 未改；最新构建已写入 `apps/web/dist`（8787 静态服务直接生效）。
