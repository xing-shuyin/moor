# 对话间交流的实时化：从「一信一答（停等式）」到双向会话流

- 日期：2026-12-30
- 状态：**已实现（一期）**
- 涉及层：engine（工具描述/参数）/ server（`links/service.ts`、`chat/runtime.ts`、`inbox`）/ web（可选：AI↔AI 时间线）

## 1. 背景与目标

用户反馈：`send_to_conversation(mode="ask")` 「消息发送太不及时」，希望 AI 之间交流像人一样（甚至比人更流畅）。

以当前源码核对的真实时延构成：

| 场景 | 现状路径 | 实际耗时 |
| --- | --- | --- |
| `ask` + 目标空闲 | `deliverInbound` → `inboundQueues` → `pumpOnce` → `prepareInternal` → `execute`（**完整一轮**） | 目标跑完一整轮 + prep 固定开销 |
| `ask` + 目标在跑 | `pumpOnce` 首行 `if (this.busy.has(conversationId)) return;` → 信躺队列，只有 `execute` finally 的 `queueMicrotask(pump)` 才消化（`runtime.ts:1037`） | 目标当前整轮剩余 + 再跑完整一轮 |
| 回信 push 给发送方 | `deliverReplyToInbox` → `notifyConversation` → `pump` → 同样被 `busy` 直接 `return` | 发送方当前整轮剩余（**「对方 3 秒就回了，我却等 3 分钟」**） |
| 发送方等待 | `wait=true`（默认）在 tool call 里硬挂 ≤180s | 挂起期间发送方什么都不做，并发度降到 1 |

四条根因：**① 停等式往返（发送方阻塞）② 整轮粒度（拿 finalText 当答复）③ 忙时只能排队（机器有空才抬眼）④ 无增量（看不到对方在做什么）**。

目标（可验证）：

1. 目标空闲时，`ask` 从发出到对方**开始作答** ≤ 1 个工具步；对方答案进入发送方上下文 ≤ 1 个工具步（不再等整轮）。
2. 发送方在等待期间**不阻塞**：可继续自己的回合，回信以 steer 注入下一步。
3. 忙时提问不再排整轮：注入目标当前回合的下一步；且回答归属仍然精准（不拿无关 `finalText` 冒充）。
4. 长任务可「边干边说」：发送方能收到一行级进展，而不是黑盒等待。
5. 不回归：hop ≤ 2、`linkReplyAutoContinue` 语义、跨工作区权限、显式 `reply_to_conversation` 配对、去重、重启恢复全部保持。

## 2. 不做什么（范围边界）

- 不做 token 级共享流（把对方 `text_delta` 实时灌进我的上下文）——噪声大、token 成本翻倍、破坏「一信一答」归属；只做 500ms 级快照的**可选**进展条。
- 不新增 WS 频道，复用 `links` / `chat`。
- 不改子代理（子代理仍不能联系对话）。
- 不引入「对话共享上下文/共享转录」。
- 不做 token 级回信流式渲染到发送方 UI。

## 3. 方案

### 3.1 D1 · `ask` 默认 steer（消息即上下文事件）

`links/service.ts` 的 `effectiveDelivery`：

- 现状：`notify` → `steer`；`ask` → 只有显式 `delivery="steer"` 才 steer，否则 `queue`。
- 改为：`ask` 默认也走 `steer`（目标**正在跑**时注入下一步；目标**空闲**时行为不变——直接起一轮，那已经是最快路径）。
- `delivery="queue"` 保留为显式退路（不想打断对方时）。

`ask` 被 steer 后**归属必须精准**——修掉当前 `settleSteeredInbound` 的「marker 在上下文里就拿整轮 finalText 结算」（`runtime.ts:541-546`），改为：

- 该信已被 `reply_to_conversation` 显式结算（`isExplicitlySettled()`）→ 直接 resolve；
- `letterKind === "notify"` → 送达即 resolve（不变）；
- `letterKind === "ask"` 且未显式结算 → **重新入 `inboundQueues` 队首**，本轮结束后单独跑一轮作答（这正是 `design/2026-12-29-conversation-collaboration.md` §3.2 已写、但代码未落地的规则）。

信封文案同步调整：`ask` 走 steer 时明确写「请**下一步**用 `reply_to_conversation(letterId="…")` 回答这个问题后再继续你自己的工作；不要把它拖到本轮结束」。

### 3.2 D2 · 回信直插发送方当前回合（inbox steer）

新增 `ChatRuntime` 内部通道 `steerInboxItems(conversationId, items)`：

- 在 `notifyConversation` / `pump` 中，当 `busy.has(conversationId)` 且存在 `active` session 处于 `running`：
  - 取 `shouldAutoContinueInboxItem(item, settings)` 为真的未投递条目；
  - `session.submit(body, "steer")` 注入下一步（`drainSteer` 在每个 loop step，即下一个工具边界）；
  - 成功后 `inbox.markDelivered` + `publishInboxChanged`（避免回合结束后二次投递）；
  - `submit` 失败/超窗 → 保持未投递，退回现有「回合结束 `pump`」路径。
- 语义不变：`link_reply` 看 `linkReplyAutoContinue`，`link` 看 `linkAutoContinue`；关掉自动继续 → 不 steer，留在收件箱等「继续对话」。
- 这是「分钟 → 秒」的那一刀：直接把 `runtime.ts:1037` 的 `busy` 早退打开一个可控的口子。

### 3.3 D3 · 发送方默认不再硬等（乐观并行 + 快速路）

因为 D2 让回信能自己找上门，所以 `wait` 可以改默认：

- `wait: "auto"`（新默认，等价于旧的 `false`）：立即返回 `letterId`，工具结果写明「答案会 steer 注入你的下一步；不要轮询、不要重发」。
- `wait: true`：保留硬等（真需要「拿到答案才能继续，且手头没别的事」时）。
- 发送方回合先结束、回信后到 → 走既有 `linkReplyAutoContinue` 自动续轮（现状已实现，无回归）。
- `timeoutMs` 仍只作用于 `wait: true`。

预期并发度：两个 agent 从「交替停等」变成「同时推进 + 事件push」，等效于人类「说完就走，对方回话手机响了就看」。

### 3.4 D4 · 进展与在场感（progress）

- 新增信件种类 `kind="progress"`（单向、永不期待回复、不走 inbox，直接 steer 一行）：
  - 目标在跑「由某封信触发的回合」时，每个 `tool_exec_end` 之后（或每 8 秒节流一次）给**最近一封未结算 `ask` 的发送方**回一行 `↳ 正在做：<tool> <一行摘要>`。
  - 发送方上下文里看到的是带 `[letter:… progress]` 标记的一行，不需要回应。
- 设置项 `linkProgress`（默认 `false`，噪声敏感）+ 节流上限（每封信 ≤ 5 条）。
- 可选增强（默认关）：`linkReplyStream`，把目标助手的 `text_delta` 每 500ms 合并成一条快照 steer 给发送方。

### 3.5 D5 · 固定开销与合并

- **合并注入**：`deliverInbound` steer 路径加 120ms debounce 合并窗口——同一目标在窗口内的多封信合并成一条 steer 文本（多封信共用一次模型步），信封编号仍独立、结算仍逐封。
- **热骨架**：`prepareInternal` 的 toolset 装配与 transcript open 按对话缓存热骨架（会话 idle 时失效）。这是每封信几百 ms 的固定成本，与模型延迟同量级。

### 3.6 D6 · 可观测（证明「比人快」）

- `letters` 表加 `delivered_at` / `first_token_reply_at`（或 `first_reply_at`）；工具结果和 `links` 事件带上 `deliveryMs` / `replyMs`。
- 前端（可选，第二期）：「AI ↔ AI 对话」时间线面板，显示每条信的送达 / 回应毫秒数。

## 4. 备选方案与取舍

- **A. 只把 `wait` 默认改 false（不改 steer 语义）**：解决了发送方阻塞，但回信仍要等发送方整轮结束才被 `pump` 看见，且目标忙时提问仍排整轮 → 只解决 1/4 根因。**否**。
- **B. 提问直接 steer 但沿用整轮 finalText 结算**：快但答案归属错（`design/2026-12-29` §1.1 已列为缺陷）。**否**，用 §3.1 的显式结算 + 兜底重跑。
- **C. token 级双向共享上下文**：最"流畅"，但两倍 token、上下文互相污染、无法归属、破坏「一信一答」与 hop 限制。**否**（进展条已够用）。
- **D. 引入真正的消息总线（独立进程/队列）**：单进程 SQLite 已足够，多一层只是把 1ms 的 SQLite 写换成网络跳。**否**。

## 5. 风险与边界情况

- **打断正在深思的长任务**：steer 会让目标在下一步看到「用户介入」，模型可能改变计划。缓释：`delivery="queue"` 退路 + 信封明写「这是协作消息，不是用户改需求」；设置项 `linkInterrupt`（默认开）可整体关掉打断。
- **ping-pong 环路**：hop 已按 `prepared.link.hop + 1` 递增并限制 ≤2；`reply_to_conversation` 只允许回复 `kind="ask"`（防环现状保持）。progress 单向且不期待回复，不产生环。
- **回信 steer 后回合结束时不再投递**：靠 `markDelivered` 保证幂等；`submit` 失败必须回滚为未投递，避免丢信。
- **崩溃/重启**：`recoverInterruptedLetters` 保持现状；内存里 steered 未结算的信在 `settleSteeredInbound` 的 deferred 分支回队，不丢。
- **测试**：现有 `link-collaboration.test.ts` 里假设「ask 排队等整轮」的断言需按新默认更新；新增 `settleSteeredInbound` 的「ask 未显式回复 → 回队重跑」与「inbox steer when busy」用例。

## 6. 验证计划

- `npm run typecheck` / `npm run test` / `npm run build`；链路改动跑 `npm run test:it`。
- 集成测试（假网关，`apps/server/testkit/fake-gateway.ts`）：
  1. 目标在跑长回合时 `ask` 被 steer，目标下一步即调用 `reply_to_conversation`，发送方在 ≤1 step 内拿到答案；
  2. 目标未显式回复 → 该信在回合结束后独占一轮作答，答案归属正确；
  3. 发送方正忙时收 `link_reply` → 不经「回合结束」即注入上下文（断言 transcript 里出现回信文本）；
  4. `linkReplyAutoContinue=false` 时不 steer，留在收件箱。
- 临时数据/脚本按 `docs/dev-conventions.md` 放 `.tmp/`，收尾清理。

## 7. 实施记录（实现后补充）

**一期已完成**（2026-12-30），实测基线（真实模型 deepseek-flash，本机 127.0.0.1:80）：

| 指标 | 改造前 | 改造后 |
| --- | --- | --- |
| 目标空闲时 ask 端到端 | 707ms（同步等待，发送方被阻塞） | 同左但发送方默认不阻塞 |
| 目标在跑时 ask | 排队等整轮（分钟级） | steer 进当前回合下一步（秒级） |
| 回信进入发送方上下文 | **21.7s**（等发送方整轮结束才 pump） | 立刻 steer 进当前回合下一步 |

落在代码里的是：

- **D1 提问默认 steer**：`apps/server/src/modules/links/service.ts` 的 `effectiveDelivery` 改为「`notify` / `ask` 都默认 steer，除非调用方显式 `delivery:"queue"` 或用户关了 `linkInterrupt`」；信封文案按是否 steer 分开（steer 时明确写「请在本轮下一步就用 `reply_to_conversation` 作答，否则回合结束后会单独再跑一轮」）。
- **一信一答归属修正**：`ChatRuntime.settleSteeredInbound` 对 `letterKind === "ask"` 且未显式结算的信**不再**用宿主回合的 `finalText` 结算，而是 `unshift` 回 `inboundQueues` 队首，回合结束后单独跑一轮作答。同时新增 `letterAlreadySettled()`（把来自 links 的谓词包 try/catch），并给队列分支整体加 try/catch，保证队列里任何异常都会 `resolve` 一个带 error 的 outcome 而不是被 `pump(...).catch()` 吞掉后让信永远 `running`。
- **D2 回信直插当前回合**：`ChatRuntime.pumpOnce` 在 `busy` 时不再直接 `return`，而是 `steerInboxItems()` —— 取未投递且 `shouldAutoContinueInboxItem` 为真的条目，`session.submit(body, "steer")` 注入下一步并 `markDelivered`（避免回合结束后二次投递）。`linkReplyAutoContinue` / `linkAutoContinue` 语义不变。
- **D3 发送方默认不阻塞**：`send_to_conversation` 的 `wait` 默认改为 `false`（只有显式 `wait:true` 才同步阻塞）；工具描述与 `promptGuideline` 同步改写，并新增一条给接收方的指引：「收到 ask 信请尽快用 `reply_to_conversation` 回答，那才是结算方式」。
- **新设置项 `linkInterrupt`（默认 true）**：Settings → 协作「允许对话来信打断正在运行的回合」；关掉后 ask/notify 一律排队（`delivery:"queue"`）。贯穿 `protocol`（`SettingsView` + patch schema）、`settings/service.ts`（StoredSettings / defaults / normalize / patch）、`settings/routes.ts`、`web` 的 `SettingsModal` + `CollaborationPanel` + `settingsSearch`。

配套修复（同一轮发现并修掉）：`links/service.ts` 的 `deliver()` 里 `settled` 等绑定声明在 `deliverInbound(...)` 调用之后，而 `deliverInbound` 的 Promise executor 同步跑 `pump` 会立刻调用 `isExplicitlySettled()` → TDZ `ReferenceError` 被 `pump(...).catch()` 吞掉，导致**所有** ask 信件停在 `running` 且目标对话从不被唤醒。已把声明前置并补注释。

测试：`tests/integration/links.itest.ts`（4 条，假网关门控 + 真实服务端进程内）覆盖 ①ask 独立一轮 + 配对回信 ②发送方忙时回信 steer 进当前回合 ③ask 默认不阻塞 ④steer 进对方回合但未显式回信 → 回合结束后单独跑一轮作答。

**二期已完成（2026-12-30）**：

- **D6 可观测**：`letters` 表 schema v12 加 `delivered_at`（信件真正抵达目标对话的时刻：steer 成功注入，或排队信件开始跑那一轮）；`ChatRuntime.deliverInbound` 新增 `onDelivered` 回调（steer 成功后与 `pumpOnce` 启动专用回合前各调用一次，绝不影响投递）；`links/service.ts` 用它写 `delivered_at`，并在工具结果里回 `deliveryMs`（送达耗时）与 `durationMs`（往返耗时）。
- **D4 进展播报**：新设置 `linkProgress`（默认关，Settings → 协作「把对方正在做的步骤回传给我」）。当某个回合是被 `ask` 来信驱动（`prepared.link.letterKind === "ask"`）时，每个 `tool_exec_end` 之后按 `LINK_PROGRESS_INTERVAL_MS = 8000` 节流、每封信最多 `LINK_PROGRESS_MAX = 5` 条，通过 `emitLetterProgress()` 以 `letterKind: "notify"` + `delivery: "steer"` 回传给发问方，正文形如 `[对话进展 · 来信 #…]
↳ 正在做：ls`；不落 `letters` 表、不期待回复、失败静默（best-effort）。
- **未做**：D5 的 120ms 合并注入窗口与 `prepareInternal` 热骨架缓存（前者会让「多封信合并成一次模型步」与现有逐封归属/结算耦合，收益在二次确认前不划算；后者要缓存每轮的 toolset/host 装配，与每轮状态（并行提醒游标、todo 计划跟踪、host dispose）强耦合，风险高于收益）；D6 的 AI↔AI 时间线面板（纯前端展示层，留待有真实使用诉求再做）。

二期测试（`tests/integration/links.itest.ts` 共 6 条）新增：可观测用例（`deliverInbound` 返回最终文本）与进展播报用例（`linkProgress=true` 时发问方收到 `正在做：ls`）。
