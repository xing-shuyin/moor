# 排队/插队消息：视觉重构、撤回、删除与引用保留

- 日期：2026-12-30
- 状态：已实现
- 涉及层：engine / protocol / server / web / docs

## 1. 背景与目标

旧版排队/插队消息复用普通用户气泡加一条大虚线边框，且存在以下缺口：
1. 视觉上大虚线廉价、与左竖条气泡体系冲突；
2. 排队/插队消息无法撤回（拿回输入框继续编辑）或删除（彻底丢弃）；
3. 撤回/删除时图片附件与引用信息要完整保留，因此排队/插队展示也要把图片和引用渲染出来；
4. 插队消息的 `@conv:<id>` 对话引用上下文只在回合启动时解析一次，steer 进当前回合时不会被模型看到；且 steer 消息卡片在第一步 `turn_start` 就提前清空，与「下一步真正注入」不一致。

目标：排队/插队使用干净的紧凑卡片（左侧细色条 + 状态标签 + 图片缩略图 + 可点击引用 + 撤回/删除按钮）；撤回/删除按「是否已被引擎消费」严格判定，未消费才可操作；撤回把原文（含全部 `@引用` 与图片引用）完整放回输入框并恢复引用 token 与标签。

## 2. 不做什么（范围边界）

- 不支持修改已经写入转录/已被模型消费的插队消息（那种请用已有的「编辑并重问」）。
- 不改动引擎八端口与 `delivery-gate` 判据表；只在 `AgentSession` 上增加一个撤回未排空 steer 的方法。
- 不给排队消息做跨重启持久化（维持现有宿主内存队列语义）。

## 3. 方案

### 协议与接口
- `PendingUserMessage` 增加可选 `attachments?: AttachmentMeta[]`（服务端在入队时用 `extractUploadRefs` + 文件元信息构造，含图片 path/name/mimeType，供前端展示缩略图与保留图片引用）。文本本身保留完整 `@path` / `@path#L1-L3` / `@conv:<id>` token，是引用事实源。
- 新增路由：
  - `DELETE /api/conversations/:id/queue/:itemId` → 删除排队/插队项（不放入输入框）。若该项是尚未被引擎消费的 steer，则从 `session` 的 `steerQueue` 中移除；若已被消费或不存在返回 409/404。
- 对话引用（`@conv:`）的最终落法：steer 消息在 `acceptWhileBusy` 里直接把解析好的 `buildConversationRefContext` 摘要作为 `<attachment kind="conversation-ref">` 文本块拼进 steer 的 `ContentBlock[]`（引擎 `AUX_TEXT_BLOCK_RE` 会把它从气泡与重问正文里过滤掉，不会污染转录文本），随 steer 一起落盘给模型；排队消息走 `prepareInternal` → `buildConversationRefContext` 原有路径。
  - `POST /api/conversations/:id/queue/:itemId/withdraw` → 原子「从队列/引擎 steer 队列移除并返回完整 `PendingUserMessage`」，前端拿到后恢复进输入框；若已被消费则返回 409，前端提示「该插队消息已被模型接收，无法撤回」并刷新队列。

### 引擎（`AgentSession`）
- `steerQueue` 元素记录入队序号或直接用对象引用匹配：`submit(..., "steer")` 返回的 Promise 保持不变，新增 `withdrawSteer(match: (msg: CoreMessage) => boolean): CoreMessage[]` 或按消息内容/时间戳匹配。为避免文本相同误撤，宿主在提交 steer 时生成唯一标记或记录返回的消息对象引用。
  - 实现：`AgentSession.submit` 在 steer 分支把 `userMsg` push 进 `steerQueue`；新增 `removeSteer(predicate: (msg: CoreMessage) => boolean): CoreMessage[]`，从 `steerQueue` 中摘除满足条件的未消费消息并返回被移除者。
  - 宿主 `acceptWhileBusy` 先解析附件内容 `steerContent`，submit 后记录 `item.steerMessage`（`session.submit` 内部创建的对象如何拿到？改为 `session.submit` 仍返回原 Promise，另给 `AgentSession.enqueueSteer(input): CoreMessage | null`？不，最小改动：在 `AgentSession` 加 `submitSteerTracked` 不必要——直接让 `removeSteer` 按 `timestamp` + `content` 匹配，或者 `steerQueue` 存 `{ msg, tag }`）。
  - 最终最小改法：`AgentSession` 增加 `submitTagged(input, mode, tag?: string)` 会扩大 API；更简单：`steerQueue` 元素仍是 `CoreMessage`，宿主在 `steerContent` 上无需改文本——在 `AgentSession` 新增 `removeSteerByTimestamp(timestamp: number)` 不够稳（同毫秒）。
  - 采用干净方案：`AgentSession` 增加 `steer(input: string | readonly CoreContentBlock[]): CoreMessage | null` 不必；直接给 `AgentSession` 加 `withdrawSteer(message: CoreMessage): boolean` 配合 `lastSubmittedMessage` 也不优雅。
  - **最终选定**：`AgentSession.submit` 的 steer 分支把消息存入 `steerQueue`，同时提供 `removeSteer(predicate)`；宿主给 `CoreMessage` 附加非序列化字段不可行（转录会写入）。宿主在 `QueuedUser` 中保存 `steerContent` 的引用不可行（每次 submit 新建对象）。
  - 最干净且不污染消息体的做法：`AgentSession` 暴露 `enqueueSteer(input: string | readonly CoreContentBlock[]): CoreMessage`（校验 `deliveryMode(phase,"steer") === "steer"`，创建 `userMsg` 放入 `steerQueue` 并返回该 `userMsg` 引用），`submit` 的 steer 分支内部调用它。宿主把返回的 `CoreMessage` 引用存在 `QueuedUser.steerRef`，撤回时调 `session.removeSteer((m) => m === item.steerRef)`，对象引用精确匹配，零歧义、零污染。

### 竞态与消费时机（顺带修正现有偏差）
- 现有代码在 `turn_start`（每个模型 step 开始都会发）和 `turn_end` 都 `clearPendingSteers`，导致 steer 在第一个 step 的 `turn_start`（其实 steer 还没排空！）就被提前清掉卡片。
- 改为：`AgentSession` 在排空 steer 时（`drainSteer` 被 turn-loop 调用并返回非空列表时）触发 `session:steer_drained` 事件（或直接回调 `onSteerDrained` option）。宿主在 `onSteerDrained` 回调里按消息引用从 `pendingUser` 移除已消费的 steer 并广播 `queue_updated`；在 `turn_end` / `dispose` 兜底清理本 session 遗留的 steer 项（若模型步数耗尽/出错导致 trailing 已排空也已被回调覆盖；若未排空且 session 销毁则这些 steer 从未被消费——保留为 follow_up 或直接转入排队？`turn-loop` 在 failedStep/abort 时也会 drain trailing，overflow 时不会 drain 而留在 steerQueue 进入 runOnce 重跑，因此不应在 turn_end 盲目清除未消费项；宿主改为在 `session` 销毁前检查 `steerQueue`，未消费的原地转为 `follow_up` 项继续排队或丢弃并提示。最简单可靠：turn-loop 在 `turn_end` 前所有分支都会 `drainSteer`——除 `opts.signal.aborted` 初始 break 或 `steps >= maxSteps` 外；在 `AgentSession` 的 `finally` 里若 `steerQueue` 仍非空，把剩余 steer 放回宿主导出的回调或宿主在 `finally` 里把仍在 `pendingUser` 的 steer 转为 `follow_up`）。
  - 采用宿主兜底：`execute` 的 `finally` 里把 `pendingUser` 中该 session 残留的 `mode === "steer"` 项改为 `mode = "follow_up"`（未消费就不丢，下一轮自动跑），并 `publishQueue`。

### 引用与图片
- 排队/插队正文照常走 `MessageText` 渲染 `@path` / `@path#L1-2` / `@conv:<id>` 芯片（点击预览/打开对话）。
- 卡片顶部/正文上方渲染 `attachments` 中的图片缩略图（复用 `ImageLightbox` + `attachmentRawUrl`）与非图片附件标签；非图片 `@path` 文件引用同时保持正文内联芯片可点击。
- 对话引用（`@conv:`）：把 `buildConversationRefContext` 的调用从「回合开始时一次」扩展为「每次构建 ephemeral messages 时按当前 `session.getMessages()` 中出现过的文本（含新 steer 文本）计算并缓存已解析的 conv id」，使 steer 携带的 `@conv:<id>` 在当前回合下一步也能注入对应对话上下文；排队消息 `prepareInternal` 原本就走 `prepared.text` 已支持。
- 撤回恢复：前端用 `parseTextRefs(item.text)` 构造 `ComposerRef[]`（图片 path → `file` ref，`isImageAttachmentPath` 会显示缩略图标签），调 `applyComposerState(item.text, refs)` 写回 contenteditable（`restoreEditor` 已支持把 `@path` 和 `` @`conv:x` `` 重建为原子 token）。若输入框已有草稿，先把撤回内容插入到现有草稿前（换行分隔），不覆盖用户正在写的字。

### 视觉与交互
- 去掉 `border-style: dashed` 与上方独立大胶囊徽标。改为：
  - 外层 `.msg.msg-pending` 内一张 `.pending-card`（背景 `--card-bg`/`--glow-02`，1px `--border-soft` 实线边框，左侧 3px 状态色竖条 steer=accent / follow_up=blue，圆角 10px）。
  - 头部一行紧凑 meta：小圆点/小图标 + `插队`/`排队` 文字标签 + 右侧提示语（`下一步注入` / `本轮后发送`），最右侧操作按钮：`撤回`（undo 图标，`data-tip="撤回到输入框"`）和 `删除`（trash 图标，`data-tip="删除"`）。
  - 删除二次确认：采用项目现有的「再点一次确认」（armed 状态 3 秒超时恢复，按钮变红显示确认），不打断流式页面（比 `window.confirm` 更顺）。
  - 图片缩略图行 + 文本（`MessageText` 芯片）在卡片体内。

## 4. 备选方案与取舍

- 撤回直接前端拼文本不调后端原子接口：会与引擎排空 steer 产生竞态（撤回了卡片但消息已进转录，导致重复发送）。选后端原子摘除 + 409 冲突返回。
- 在 steer 文本里塞不可见 marker 便于匹配：会污染用户消息与转录，弃用，改用 `CoreMessage` 对象引用匹配。

## 5. 风险与边界

- 撤回时输入框已有内容：前置拼接撤回文本并保留两者引用，不清空草稿。
- 插队消息恰好在点击撤回瞬间被排空：后端返回 409，前端 toast 提示并刷新队列。
- 图片文件在排队期间被外部删除：缩略图 `onError` 隐藏或显示占位，正文 `@.app/uploads/...` 引用仍保留，撤回不丢文本。

## 6. 验证计划

- engine 单测：`removeSteer` 只移除未排空 steer，已排空/已注入模型的 steer 不受影响。
- 集成测试（`tests/integration/chat.itest.ts`）：假网关挂起门 → 发送带图片/文件引用的 queue 与 steer → 撤回 queue（返回完整 text）→ 删除 queue → 撤回 steer（确认模型后续请求不含该 steer）→ 未撤回 steer 注入后卡片消失。
- 前端测试：排队卡片无 dashed 类、渲染图片与引用芯片、撤回/删除按钮回调与二次确认。
- `npm run typecheck`、`npm run test`、`npm run build` 及相关集成测试。
