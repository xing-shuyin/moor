# 跨会话协作：一信一答、可追踪回信与配对唤醒

- 日期：2026-12-29
- 状态：**已实现**
- 涉及层：engine（工具描述/参数）/ protocol（共享类型）/ server（links、chat runtime、settings、db schema）/ web（设置面板、工具标签）

## 1. 现状与问题（以实时源码为准）

核对当前 `main`（含未提交改动）：`links/service.ts` 已在投递前以 UPSERT 写入 `status='running'`，完成时更新 `reply/status='replied'|'failed'`，因此早期讨论的「`steered` 状态永远更新不了」在当前代码里不成立。当前真实存在的问题是：

1. **插队回答归属混淆**：`ChatRuntime.deliverInbound` 在 `currentPhase === "running"` 时走 `steer` 快进；`settleSteeredInbound` 把本轮 `finalText` 同时结算给本轮所有被 steer 的来信。若本轮原本在干别的事，或同时 steer 了多封提问，所有提问方拿到的都是同一段收尾文本。
2. **回信唤醒被普通来信设置绑架**：回信走 `notifyConversation` 投递到收件箱，自动继续读的是 `linkAutoContinue`（默认 true，但用户关闭「别人主动来信自动继续」时，自己苦等的回信也不会回来）。
3. **回信失败/重启丢失无兜底**：`deliverReplyToInbox` 中 `.catch(() => {})` 静默吞错；`inboundQueues` 与 `pendingSteers` 仅存内存，服务重启或对话删除时遗留 `status='running'` 且无回信。
4. **无配对、无类型区分、无去重**：`letters` 不区分「提问（要回复）」与「通知（免回复）」，也没有 `thread_id` / `dedupe_key`；回信只是收件箱里一段标题文本，发送方难以可靠对应到某次提问。
5. **对方无法显式回信**：目标对话只能等回合结束用 `finalText` 被动回信，想提前给结论或主动回复某封信没有工具入口。

## 2. 目标与非目标

### 目标

1. **一信一答（提问不插队共享收尾）**：`mode:"ask"` 默认排队在目标对话独立跑一轮，该轮 `finalText` 只归这一封信；只有 `mode:"notify"`（或显式 `delivery:"steer"` 的通知）才在对方回合中 steer 插入，送达即结算。
2. **回信与来信分开的自动继续策略**：新增 `linkReplyAutoContinue`（默认 `true`）。回信条目使用 `kind:'link_reply'` 与 `sourceId:'reply:<letterId>'`（部分唯一索引保证幂等），入库后与询问方原信配对，并走独立的自动继续开关；询问方正忙时当前回合结束后立即 `pump` 消化回信。
3. **配对与显式回信**：新增 `reply_to_conversation(letterId, reply, status?)` 工具，目标对话可在回合中途或之后显式回复某封信；带 `letterId` 的显式回信优先于回合 `finalText`，避免重复回信。
4. **可靠性与可恢复**：
   - 工具参数新增 `mode`（`ask|notify`）、`delivery`（`auto|queue|steer`）、`reply_mode`（`auto|inbox`）、`thread_id`、`dedupe_key`（可选，向后兼容）。
   - `dedupe_key` 在同一发送方+目标下命中未终结的信时直接复用原 `letterId`，不重复投递。
   - 投递失败不静默：`notifyConversation` 返回 `started:false` 时保留收件箱待投递项，由既有 `inbox` 重试与手动「继续对话」兜底，并把信件标记为已回复（回信已落库）。
   - 服务启动时把遗留非终态 `running` 信件标记为 `interrupted`（有明确 `error` 文案），向原发送方补一条 `failed` 回信或状态可查，不再无限挂起。
   - 对话删除时清理其相关内存队列并以 `cancelled` 结算。

### 非目标

- 不新增 WS 频道（复用 `links` 与 `chat` 既有 `inbox_updated` / `queue_updated` 事件）。
- 不改 hop ≤ 2 与跨工作区权限模型。
- 不引入流式 token 级回信，也不做跨轮「进度百分比」追踪；进展通过显式 `reply_to_conversation` 表达。
- 不重写收件箱 UI 为完整信件时间线面板；卡片配对信息先体现在信封正文、状态字段与设置说明中。

## 3. 状态机与数据结构

### 3.1 `letters` 表（schema v18）

新增列（`CREATE TABLE` 与启动 `ensureColumn` 迁移双写，幂等）：
- `kind TEXT NOT NULL DEFAULT 'ask'`（`ask` | `notify`）
- `thread_id TEXT`（同一话题串联）
- `dedupe_key TEXT`（发送方+目标维度查重）
- `reply_mode TEXT NOT NULL DEFAULT 'auto'`（`auto` | `inbox`）
- `explicit_reply INTEGER NOT NULL DEFAULT 0`（是否已通过 `reply_to_conversation` 结算，防止回合结束重复回）
- `reply_to_id TEXT`（目标方回信时指向原信）

状态值：`running`（已受理/排队/执行中）→ `replied`（`kind=notify` 时为 `delivered`）/ `failed` / `interrupted` / `cancelled`。
`sent` / `steered` 不再作为落库状态（当前实现已统一用 `running`）。

索引：
- `idx_letters_dedupe ON letters(from_conversation_id, to_conversation_id, dedupe_key)`（非唯一，代码在事务内查未终结记录复用，避免历史重复数据迁移失败）。
- `idx_inbox_items_source_kind ON inbox_items(kind, source_id)`（普通索引配合先查后插；`sourceId` 用 `'reply:'+letterId`，保证同一封信的回信不会重复进收件箱）。

### 3.2 投递分流规则

`ChatRuntime.deliverInbound(conversationId, { text, kind, letterId })` 返回 `TurnOutcome | null` 以及 `mode: "queued" | "steered" | "started"`（由 `DeliveryReceipt` 表达）：

- `kind === "notify"` 且 `delivery !== "queue"`：目标在跑且处于工具循环时允许 steer；steer 成功直接回 `{ status: "delivered" }` 给发送方（不等对方回合），不再让提问共享 `finalText`。若目标是空闲的，`ask` 与 `notify` 都走 `pump` 独立执行。
- `kind === "ask"`：
  - 目标空闲 → 入 `inboundQueues`（带 `letterId`）并 `pump`，立即返回 `{ queued: true }` 标识，由 `links` 订阅完成回调；或者保持现有 `outcomePromise` 模式：入队项带 `resolve`，`pumpOnce` 在 `inbound` 分支为该批来信单独 `execute` 时，**逐封/单批结算**：`ask` 批次内每封信独立成一轮 `execute`（一次 pump 循环里连续跑，每轮 `finalText` 只结算对应那一封 `letterId` 的队列项）。
  - 目标在跑 → 默认入队等待当前回合结束，不再 steer 提问。
  - 只有显式 `delivery:"steer"` 的 `ask` 才允许插入当前回合；此时不用整轮 `finalText` 盲目结算所有信，而是若本轮模型未调用 `reply_to_conversation` 明确回复该信，则把信重新放回队首，在当前回合结束后单独跑一轮作答（保证答复一定针对这封信）。

> 说明：最后一条「steer 兜底重跑」是为了既不丢信，又不拿无关 `finalText` 糊弄提问方，符合「一信一答」原则。

### 3.3 回信落收件箱与唤醒

- `reply`（`ask` 的答复）写入 `inbox_items`：`kind = 'link_reply'`，`sourceId = 'reply:' + letterId`，正文带原信摘要、目标回复、状态与 `threadId`。
- `notifyConversation` 扩展参数：`{ kind?: "link" | "link_reply", sourceId?: string, letter?: LinkLetter }`，返回的 `started` 只表示「是否立即开始跑一轮」，**不表示是否送达**（只要返回未抛错，即已落收件箱）。
- 自动继续判断：运行时读取设置后，若 `sourceItem.kind === 'link_reply'` 看 `linkReplyAutoContinue`，否则看 `linkAutoContinue`。`notifyConversation` 不再用「是否有直接 `resolve` 消费者」区分，而是让 `inbound` 投递统一走收件箱条目 + `pump`，`pump` 的 `canAutoContinue` 回调按条目类型查对应设置。
- 同一封信显式 `reply_to_conversation` 结算后，`letters.explicit_reply = 1`，对应队列项的后续 `TurnOutcome` 不再触发二次回信。

## 4. 工具与协议

`send_to_conversation` 新增可选参数（均有默认值，老调用不变）：
- `mode: "ask" | "notify"`（默认 `"ask"`）
- `delivery: "auto" | "queue" | "steer"`（默认 `"auto"`；`notify` 允许自动 steer，`ask` 默认不 steer）
- `replyMode: "auto" | "inbox"`（协议内部字段 `reply_mode` 转换；JSON 参数与 `ConversationLinkSendInput` 统一 camelCase `replyMode`，数据库列 `reply_mode`，与现有 `conversationId` / `timeoutMs` 风格一致）
- `threadId?: string`
- `dedupeKey?: string`

`reply_to_conversation`（主对话可用，`capabilities: []`，`defaultExposure: "inline"` 或普通内联）：
- 参数：`letterId`（必填，回复哪封信；回信本身 `kind='reply'`、`mode` 记为 `notify`，向原发送方投递 `link_reply` 回信，不再递归触发对方回信的回信）、`reply`（必填文本）、`status`（可选 `"answered" | "partial" | "declined"`，仅写入正文与 metadata 标签，落库状态统一 `replied`）。
- 防环：对 `kind === "reply"` 或 `kind === "notify"` 的来信调用回复时，只投递普通可见消息，不期望对方再回（收件箱条目标记为 `link` 而非 `link_reply`，且信封明确写「这是回复，无需再回信确认」）。更简单做法：`reply_to_conversation` 只允许回复 `kind === 'ask'` 的信；其他情况返回提示直接用普通 `send_to_conversation` 发即可。这样语义最干净、零环路。

`start_conversation` 同步支持可选 `threadId` / `dedupeKey`（透传至首封 `ask` 信）。

## 5. 测试与验收

- `apps/server/src/modules/links/service.test.ts`（内存 DB 或 testkit 环境）：
  - `ask` 与 `notify` 落库与分流；
  - `dedupeKey` 幂等复用未终结信；
  - 显式 `reply_to_conversation` 结算后，原信 `explicit_reply=1`、回复写入原发送方收件箱 `kind='link_reply'` 且不重复；
  - `reply_to_conversation` 拒绝回复非 `ask` 信（防环）；
  - `markInterruptedLetters` 把遗留 `running` 标记为 `interrupted` 并写失败回信；
  - 同一封回信重复 `deliverReply` 不重复写 `inbox_items`。
- `runtime` 层测试：多封排队 `ask` 各自独占一轮 `execute` 的 `finalText`；`linkReplyAutoContinue=true / linkAutoContinue=false` 时回信仍自动继续。
- 前端 `tool-meta.test.ts` 自动校验 `reply_to_conversation` 的中文标签与视觉映射；`npm run check` 全仓类型检查通过。

## 6. 文档同步

实现完成后把本节结论凝练进 `docs/design-philosophy.md`（跨会话协作段落）与 `docs/project-outline.md`（`links/service.ts` 行补充 `reply_to_conversation`、新表字段与设置项）。
