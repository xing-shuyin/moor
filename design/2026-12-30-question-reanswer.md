# 问卷重答（重答 `question` 工具调用并续跑）

- 日期：2026-12-30
- 状态：已实现
- 涉及层：protocol / server / web / docs

## 1. 背景与目标

`question` 工具（问卷）在对话里回答过一次之后就无法更改：想换一个选项，只能手动发一条新消息纠正，
模型会在旧答案 + 新指令的矛盾上下文里继续，旧答案之后的输出也不会重算。用户诉求是「像用户问题的
编辑重问一样，可以重新回答这份问卷」。

验收：在历史问卷卡片上点「重答问卷」→ 问卷向导预填旧答案 → 改完提交后，旧答案被替换，**该题之后
的所有内容丢弃并重新生成**，模型看到的是新答案（旧答案不在上下文里）。

## 2. 不做什么（范围边界）

- 不改引擎 `question` 插件与 `InteractionService` 的待决交互流程（待决卡片照旧走
  `POST /api/interactions/:id/respond`）。
- 不做「只改答案不重算后续」的局部替换（那样会话历史里会出现被改写的上下文与既有输出不一致）。
- 不给只读转录视图（子代理 / 自动模式会话回看）加按钮——它们没有回合控制权。
- 不支持重答审批（approval）卡：审批是安全门禁，重放审批语义上应当由模型重新发起。

## 3. 方案

### 协议（`packages/protocol/src/index.ts`）
`QuestionReanswerInput`：`{ answers: Record<string, string | string[]>, model?, thinkingLevel?, permission? }`
（与 `ReaskInput` 同形状，只是把 `text` 换成结构化 `answers`）。

### 服务端
- 路由：`POST /api/conversations/:id/questions/:callId/reanswer`（`apps/server/src/modules/chat/routes.ts`），
  与 `messages/:entryId/reask` 并列。
- `ChatRuntime.reanswerQuestion`（`apps/server/src/modules/chat/runtime.ts`）：
  1. `busy` 检查（回合进行中 409，与重问一致）；
  2. 在当前分支的消息条目里按 `callId` 找 `role: "tool_result" && toolName: "question"` 的结果条目，
     以及产出该调用的 assistant 消息里的 `tool_call`（拿题目 id 做校验）；
  3. `sanitizeQuestionAnswers`（从 `interactions/service.ts` 导出，与待决交互同一套清洗规则）；
  4. `buildPrepared(..., { preserveTitle: true })`（模型/思考强度/权限覆盖与重问同路径）；
  5. `TranscriptRepository.rewindFromMessage(conversationId, entryId)` 丢弃该 tool_result 及其后所有条目；
  6. 用会话自己的 transcript store 追加一条新答案的 `tool_result`（同一 `callId` / `toolName`）；
  7. `prepared.continueWithoutPrompt = true` → `AgentSession.continueTurn()` 从既有历史续跑（不追加用户消息）。
- 转录仓库：把 `rewindBefore` 的删除逻辑抽成 `dropFrom(transcriptId, entryId, requiredRole)`；
  `rewindBefore`（只允许 user 消息，重问用）与 `rewindFromMessage`（任意消息条目，问卷重答用）共用。
- `continueTurn()` 已存在的安全网正好适配：`prepareContinuationHistory` 只给**未配对**的 `tool_call`
  补中断 tool_result，我们的新 tool_result 已配对，因此不会被覆盖。

### 前端
- `features/chat/question-reanswer.tsx`：
  - `ChatQuestionReanswerContext`（`{ reanswer(callId, answers), disabled? }`）由 `ChatView` 提供，
    只读视图不提供 → 按钮不渲染（与 `bash-close.tsx` 的 `ChatConversationIdContext` 同一套路）。
  - `QuestionReanswerControl`：历史问卷卡片里的「重答问卷」按钮；点开后复用 `QuestionCard`
    （`initialAnswers` 预填旧答案；最后提交走宿主回调），提交中禁用、完成/失败后收起。
- `QuestionCard.tsx`：新增可选 `initialAnswers`；`draftsFromAnswers` 把选项标签回填为选中项、
  非选项文本回填到「其他」输入框。
- `MessageItem.tsx`：`QuestionDetail` 在已有结果时渲染 `QuestionReanswerControl`（回答过 / 跳过过的都能重答）；
  `questionItemsOf` 补上 `allowCustom`。
- `ChatView.tsx`：`reanswerQuestion(callId, answers)` —— 乐观更新（截断到该 tool_result 之前 + 追加乐观
  新结果条目）、`setStreaming(true)`、POST 新接口；失败回滚刷新。与 `reask` 的形状保持一致。

### 对设计原则的影响
不新增端口、不改引擎零依赖、转录仍是唯一事实源（重答 = 截断 + 追加 + 续跑，不是改内存）。

## 4. 备选方案与取舍

- **重新唤起 pending 问卷卡片让用户重答**：做不到——待决交互绑定活回合，历史问卷没有活回合；
  且那样无法「重新生成后续」。
- **只改 tool_result 文本不重跑**：历史里模型已基于旧答案产出内容，会造成上下文自相矛盾。
- **重答时把整轮用户消息重跑（复用 `reaskTurn`）+ 自动代答下一次 `question` 调用**：需要在
  插件层注入「预置答案」，侵入引擎交互插件且模型可能换一套问题，脆弱。

## 5. 风险与边界情况

- 并发：`busy` 检查 + `handedOff` 兜底释放，与 `reaskTurn` 相同。
- 分支/分叉：只认当前分支上的 `tool_result`；不在分支上返回 404 `question_not_found`。
- 空答案：全空直接 400 `empty_answers`（想「什么都不选」应重答并改选，或删除对话）。
- 跳过的问卷（`isError: true` 的 tool_result）：同样可重答，重答后转成正常回答。
- 重答会一并丢弃该题之后的 todos/子代理引用等条目——与「编辑重问」的语义一致（任务清单本身存独立
  存储，不受影响）。
- 纯函数校验：`questionIdsOfArgs` 与引擎插件 `normalizeQuestions` 的 id 规则保持一致（缺省 `q<n>`、
  去重、最多 4 题）。

## 6. 验证计划

- `npm run typecheck`（tsc）
- `npx vitest run --project integration -t "问卷重答"`：新增集成测试——回答 SQLite → 重答 Postgres，
  断言旧回复消失、新回复出现、转录里只剩一条 `tool_result` 且模型收到的 tool 消息是 Postgres。
- `npx vitest run --project web-components apps/web/src/features/chat`：
  `question-reanswer.test.tsx`（无上下文不渲染 / 预填+提交回调 / 自定义答案回填 + disabled）。
- 临时数据：vitest 测试宿主（`createTestEnv`）自建临时目录并回收，未在仓库留下产物。

## 7. 实施记录

按要求实现，无偏离。附带：`interactions/service.ts` 导出 `sanitizeQuestionAnswers` 供 chat 复用；
`TranscriptRepository` 抽出共享的 `dropFrom`。
