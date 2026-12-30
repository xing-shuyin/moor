# 事件驱动的 Agent 等待（消灭 sleep 轮询）

- 日期：2026-12-31
- 状态：已实现
- 涉及层：`packages/acp`、`apps/server`（auto 会话驱动）、docs

## 1. 背景与目标

AI 之间互相等回话时，目前有两类 `sleep`：

1. **模型侧**：ACP worker（Claude Code / Codex 等）在等对端回话时用 `bash sleep 30` 反复睡。
   每睡一轮都是一次完整模型回合（重发全部上下文、真实计费），完成延迟被量化到 sleep 粒度
   （平均 +15s），期间到达的 push 只能排队、用户点停止也要等这一轮 sleep 跑完。
2. **宿主侧**：`ChatManager` 明明是同进程内存对象，却靠轮询读它：
   - `packages/acp/src/component.ts` `waitForChatTurn` 每 `CHAT_WAIT_POLL_MS=200ms` 调一次 `getChat`，最长 85s；
   - `apps/server/src/modules/auto/io/sessions.ts` `runAcp` 每 150ms 轮询 `getChat` 取终态、
     刷新 live snapshot、应答审批。

目标：把等待变成**事件唤醒**，并把「等回话」的模型侧正确姿势写死进桥接文案——
**要么结束回合让 push 唤醒，要么做一次阻塞调用，永远不要 sleep 轮询**。

## 2. 不做什么（范围边界）

- 不改 `GatewayManager.waitTask`（一次性任务等待本来就是事件驱动：`waiters` + `notifyWaiters`）。
- 不改合法定时器：QQ 网关心跳（`plugins/qq/lib/gateway.mjs`）、`rename` 重试退避
  （`modules/plugins/json-file.ts`）、进程退出等待（`src/main.ts`）、关闭 worker 的兜底超时。
- 不改前端 `features/acp/*` 的运行中刷新轮询（独立问题，后续可接 WS）。
- 不新增工具、不新增设置项、不改 `packages/protocol`。

## 3. 方案

### 3.1 `ChatManager` 事件化（`packages/acp/src/chat-manager.ts`）

所有回合状态变化本来就穿过唯一漏斗 `emitTurn`（工具/文本/审批/终态事件都走它），
所以订阅点与唤醒点都挂在那一处，不需要在每个状态迁移点复制代码：

- `observeChat(chatId, observer): () => void`
  订阅某对话的全部回合事件（含 `approval_requested` / `task_finished` 等），返回退订函数。
  回调经 `queueMicrotask` 派发，避免订阅方（例如立刻回审批）重入 `ChatManager` 造成同步递归。
- `waitForChatTurn(chatId, { timeoutMs, signal })`
  返回 `{ chat, timedOut, aborted }`。已经是「最新回合非 queued/running」则立即 resolve；
  否则登记 waiter，由 `emitTurn` 触发的 `flushChatWaiters` 唤醒（仍在忙就继续等），
  超时/中止/对话被删除/服务关闭都会 resolve，绝不悬挂。
- 与 `emitTurn` 的接线：`emitTurn` → 派发 observer + `scheduleChatNotify(chatId)`
  （微任务合并，`flushChatWaiters` 复检谓词）。
- 对话删除（`deleteChat` / `forgetChat`）与 `shutdown` 追加 `releaseChatWaiters(chatId)`。

### 3.2 `AcpComponent` 暴露（`packages/acp/src/component.ts`）

- 删除 `CHAT_WAIT_POLL_MS`，`waitForChatTurn` 改为直接 `await chatManager.waitForChatTurn(...)`
  （对话不存在仍抛 `GatewayError 404`，超时仍返回 `timedOut: true` + note 文案，行为与旧轮询一致）。
- 新增宿主可直接用的 `observeChat(chatId, observer)` 与 `waitForChatTurn(chatId, options)`，
  供 `AutoSessions` 这类宿主侧驱动做事件驱动等待，无需自己轮询。

### 3.3 auto 会话驱动（`apps/server/src/modules/auto/io/sessions.ts`）

`runAcp` 删掉 `for(;;){ … await sleep(150) }`：

- `acp.observeChat(chatId, …)` 收到事件即刷新 `entry.snapshot`（Live 视图从「最差 150ms 旧」变成「事件即达」）；
- `approval_requested` 事件触发按角色策略应答（`assessAcpPermission` / `pickAcpPermissionOption` 不变）；
- `acp.waitForChatTurn(chatId, { timeoutMs, signal })` 取终态，再走原有 `finishAcpRun`；
- 超时/中止仍通过 `cancelChat` → 终态事件 → resolve 闭环。

### 3.4 模型侧文案（`packages/acp/src/chat-bridge-guide.ts` + `chat-bridge-mcp.mjs`）

`ACP_BRIDGE_TOOL_DESCRIPTION` 与 `ACP_BRIDGE_SESSION_GUIDE` 各加一条硬规则
（两份字符串保持一致，单测校验）：

> NEVER wait with shell sleep / polling loops. Either END YOUR TURN (the pushed reply starts a new
> turn and wakes you), or make ONE blocking `acp_chat` call (`action="wait"` / `send` with `wait=true`).

## 4. 备选方案与取舍

- **只缩短轮询间隔**（150ms→50ms）：延迟仍被量化，CPU/GC 与快照重建开销反升，否决。
- **给 `waitForChatTurn` 换成长轮询 HTTP**：本进程内直接持有对象，无需 HTTP 往返，否决。
- **用 WS/事件总线把 ACP 事件推给 auto 服务**：跨模块绕远路，`ChatManager` 同进程回调更直接，否决。
- **让模型「睡」得更聪明（如 sleep 前先轮询 `acp_chat read`）**：仍然是 token 燃烧循环，否决。

## 5. 风险与边界情况

- **重入**：observer 在微任务中派发，订阅方回调里立刻 `respondChatApproval` 不会递归进 `emitTurn` 栈。
- **悬挂**：waiter 在超时、AbortSignal、对话删除、`shutdown` 四条路径都会 resolve；
  对话消失时返回 `chat: null`，调用方按 404 处理。
- **语义保持**：判定谓词仍是「最新回合是否 queued/running」，与旧轮询完全一致
  （新回合被 steer 插到队尾时 waiter 复检发现仍忙 → 继续等）。
- **事件丢失**：`emitTurn` 是唯一状态迁移漏斗，终态必经它；`shutdown` 额外兜底释放。
- **测试**：现有 `mock-agent.mjs` 的 `sleep:<ms>` 剧本可复现「慢回合」，用来断言
  ①`waitForChatTurn` 在终态事件后立即返回（远小于回合时长 + 轮询余量）、
  ②`observeChat` 收到事件并退订后不再收到。

## 6. 验证计划

`npm run typecheck`、`npm run test`（`packages/acp` 单测 + `apps/server`）、`npm run build`；
不需要真实模型与浏览器端到端。临时数据仅用临时目录，测试结束即删。

## 7. 实施记录（实现后补充）

- `packages/acp/src/chat-manager.ts`：`observeChat` / `waitForChatTurn` / `flushChatWaiters` /
  `releaseChatWaiters` / `scheduleChatNotify`；`emitTurn` 派发 observer 并调度唤醒；
  `deleteChat` / `forgetChat` / `shutdown` 释放 waiter。
- `packages/acp/src/component.ts`：删除 `CHAT_WAIT_POLL_MS` 与轮询循环，改为事件等待；
  新增公开 `observeChat` / `waitForChatTurn`。
- `apps/server/src/modules/auto/io/sessions.ts`：`runAcp` 去掉 `sleep(150)` 轮询循环，
  改 `observeChat` + `waitForChatTurn`（删掉本地 `sleep` 工具函数）。
- `packages/acp/src/chat-bridge-guide.ts` + `chat-bridge-mcp.mjs`：新增「禁止 sleep 轮询」硬规则。
- `packages/acp/src/index.ts`：导出 `ChatTurnObserver` / `ChatTurnWaitResult` / `WaitForChatTurnOptions`。
- 测试：`packages/acp/src/chat-manager.test.ts` 新增 `ChatManager event-driven waiting`（
  ① 等待挂起在事件上、终态事件后立即 resolve；② 空闲即返回；③ 超时 `timedOut`、AbortSignal `aborted`、
  `deleteChat` 释放为 `chat: null`；④ `observeChat` 退订后不再收事件）；
  `apps/server/src/modules/auto/io/sessions-acp.test.ts` 的 `FakeAcp` 补齐新契约
  （`observeChat` 补发待决审批事件 / `waitForChatTurn` 事件等待），原有 5 条断言全部保持。
- 后续待办：前端 `features/acp/AcpChatView.tsx` 运行中仍按 `DETAIL_POLL_MS` 拉详情（UI 刷新用，
  与模型等待无关），可后续接 WS/SSE 推送，未纳入本次范围。
- 已知环境噪声：全量 `npm test` 并发跑 git 相关用例（`scm/service.test.ts`、`shadow.test.ts`、
  `checks.test.ts`）在 Windows 上会撞默认 5s 超时，单独跑或限并发通过，与本次改动无关。
