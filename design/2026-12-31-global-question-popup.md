# 问卷全局弹窗模式（跨对话 / 跨端）

- 日期：2026-12-31
- 状态：已实现
- 涉及层：protocol / server / web / docs

## 1. 背景与目标

`question` 工具（问卷）与危险操作审批是**阻塞活回合的待决交互**：没人回答，那一轮就永远挂着
（`InteractionService.ask()` 只有「回答 / 回合中止 / 服务关停或删对话」三条解除路径，没有超时）。

现状是「只在所属对话里显示」：`interaction` 事件是 conversation 作用域，WS 只投给订阅了该对话的连接，
前端唯一的消费者是挂载中的 `ChatView`（`ChatView.tsx:1433` 按 `currentIdRef` 过滤）。后果是：

- 用户在另一个对话 / 子代理 / 自动任务面板里工作时，问卷静默挂着，没有任何提示；
- 双端（手机 + 电脑）同时开着页面时，谁在看那个对话谁才知道；另一台设备上即使卡片出现过，
  也不知道对方已经回答。

目标：给出两种可切换的显示模式。

1. **当前对话内（默认，`inline`）**：保持现状，问卷卡片挂在所属对话输入框上方。
2. **全局弹窗（`global`）**：无论哪个对话有待决问卷，都在当前窗口弹出模态框；弹窗除了问题本身，
   还显示**来源对话的名字**和**跳到那个对话的按钮**；不跳过去也能直接作答；任何一端回答后，
   其余端的弹窗/卡片自动消失，并提示「已在其他端回答」。

## 2. 不做什么（范围边界）

- 不引入「谁抢到锁」的设备所有权概念：仍然是**单个服务端 pending 记录 + 谁先提交谁生效**，
  全局弹窗只是多一个展示入口（第二次提交照旧 404 `Pending interaction`）。
- 不改 `InteractionService` 的挂起/结算语义、不加超时、不改 `POST /api/interactions/:id/respond` 契约。
- 不给自动任务的 `raise_question` 问题卡换壳（那是 `AutoService` 自己的问题通道，纯 REST + 面板轮询）。
- 不做「全局模式也替换当前对话的卡片」：当前正在看的对话依旧用输入框上方的卡片，避免同一份问卷
  在同一屏出现两次。
- 不加 push / 邮件 / 桌面通知通道；跨端提醒只走已有的 toast + 声音/系统通知（`sound.ts`/`notify.ts`）。

## 3. 方案

### 数据与协议（`packages/protocol/src/index.ts`）

- `export type QuestionPopupMode = "inline" | "global"` + `DEFAULT_QUESTION_POPUP_MODE = "inline"` +
  `normalizeQuestionPopupMode(value)`（与 `normalizeNotificationSettings` 同一套「缺字段回落默认」写法）。
- `SettingsView.questionPopup` / `SettingsPatchInput.questionPopup`（`z.enum(["inline","global"]).optional()`）。
- 存服务端 `settings.json` 而不是 localStorage：这是**行为**开关（决定待决交互怎么呈现），
  与声音/系统通知/协作开关同级，两台设备保持同一套行为；丢给 localStorage 会让手机与电脑各弹各的，
  和「多端只回答一次」的诉求相反。

### 服务端

- **`interaction` 事件改成广播作用域**（`apps/server/src/ws/delivery.ts`：`interaction: "broadcast"`）。
  传输层不再按订阅过滤，`ChatView` 现有的事件过滤（`event.conversationId !== currentIdRef.current`）
  保证当前对话的行为完全不变。代价是每个连接都会收到全部会话的交互事件——这是本机单用户工作台，
  事件量极小（一次问卷 2 条：pending + resolved）。
- **`GET /api/interactions/pending`**（`modules/interactions/routes.ts` + `InteractionService.listPending()`）：
  列出当前所有待决交互。用途：全局模式下的页面刷新 / WS 重连补齐（事件已经错过了，靠 REST 兜底）。
- `InteractionService` 自身不变（`pending` 仍是进程内 Map，绑定活回合）。

### 前端

- **`apps/web/src/question-popup.ts`**：模块级 store（与 `sound.ts` / `notify.ts` 同构）——
  `loadQuestionPopupMode()` 读 `/api/settings`，`applyQuestionPopupMode(v)` 由设置面板写入并通知订阅者，
  `onQuestionPopupModeChange(cb)` 供组件订阅。避免把设置值层层 prop 传进 App。
- **`apps/web/src/features/chat/interaction-self-response.ts`**：本端提交过的 interaction id 集合。
  提交 **POST 之前**先登记（服务端在 HTTP 响应返回前就已经 publish 了 resolved 事件，晚登记会误报
  「其他端已回答」），resolved 事件到达时用它判断是自己的回执还是别人答的。
- **`apps/web/src/features/chat/GlobalQuestionPopup.tsx`**（新组件，挂在 `App.tsx` 根部）：
  - 订阅 `socket.onEvent` 的 `interaction` 通道：pending 入库，resolved 出库；resolved 且非本端提交 →
    `notify("该问卷已在其他端被回答", "info")`（审批则是「该审批已在其他端处理」）。
  - 挂载时 + WS 重连时拉 `GET /api/interactions/pending` 补齐（不补声音，只补弹窗）。
  - **可弹条件**：`mode === "global"` 且 `conversationId !== inlineConversationId`
    （`inlineConversationId` = 主区域真的挂着该对话的 `ChatView` 时的 `activeConversationId`，否则 `null`——
    看子代理 / ACP / 自动任务时当前对话的卡片其实也不在屏幕上，所以照弹）。多条待决按 `createdAt` 最早优先。
  - 弹窗骨架复用 `components/Modal`（`narrow`），内容复用 `QuestionCard`（新增 `embedded` 变体：藏掉头部的
    收起/取消按钮，卡片不再自成一列 dialog 外壳）或 `ApprovalCard`；模态标题下方有一条来源条：
    对话名（`conversations` 里查不到时回落 `GET /api/conversations/:id`）+「前往对话」按钮（`onJump` → `selectConversation`）。
  - 模态的关闭按钮（X / Esc / 遮罩）**只是收起弹窗**，不取消问卷（卡片页脚的「取消 / 跳过」才是取消）。
    收起后右下角留一个 `N 个待回答问卷` 小芯片可以再打开，避免误关后彻底失联。
  - 作答直接走 `POST /api/interactions/:id/respond`（`sanitizeQuestionAnswers`/审批语义不变）；
    跨端 resolved 事件到达时弹窗自行消失。
  - 声音 / 系统通知：只有**弹窗路径**触发（当前对话的卡片由 `ChatView` 触发），并按 interaction id 去重。
- **`ChatView.tsx`**：`respondInteraction` 提交前登记本端应答；resolved 事件到达且非本端提交时，同样 toast
  「该问卷已在其他端被回答」——inline 模式下的双端体验与全局模式一致。
- **`App.tsx`**：启动时 `loadQuestionPopupMode()`；渲染 `<GlobalQuestionPopup />`（传 `conversations`、
  `notify`、`onJump={selectConversation}`、`inlineConversationId`）。
- **`components/SettingsModal.tsx` + `components/settings/SoundNotificationPanel.tsx`**：声音与通知面板顶部新增
  「问卷弹窗」一组，两个 radio：`只在当前对话内显示` / `全局弹窗（任何对话的问卷都弹在当前窗口）`；
  走现有 auto-save payload 与 `app:settings-changed` 广播。`settingsSearch.ts` 补一条可搜索项。

### 对设计原则的影响

- 不加引擎端口、不动引擎零依赖、转录仍是唯一事实源（待决交互本来就不落转录，只在回合结束时落 tool_result）。
- 唯一放宽的是 WS 传输层的作用域约定：`interaction` 从 conversation 改为 broadcast，改动集中在
  `ws/delivery.ts` 一张表里（类型保证新增 channel 必须归类）。

## 4. 备选方案与取舍

- **客户端订阅全部对话**：chat 通道会跟着全量涌进来（每个 token 的 delta），为了一条交互事件付百倍流量。
- **新增 `interaction_global` 通道**：等于把「同一件事」拆成两份事件、两套前端处理，广播作用域已经够用。
- **只在服务端决定推送目标**（例如按 mode 推给未订阅的连接）：mode 是每台设备的事，服务端看不到谁在看什么；
  而且页面可能刚刷新就等着弹窗，广播 + 前端过滤更简单也更稳。
- **弹窗模式存 localStorage**：见上（多端行为漂移），且它需要出现在设置面板里，而面板所有设置都是服务端存的。
- **全局模式替换当前对话的内联卡片**：会让「已经在看的对话」多一次模态打断，且现有卡片的状态
  （收起 / 自动提交 / 键盘快捷键）会在两个外壳间来回跳。

## 5. 风险与边界情况

- **双端同时提交**：先到的生效并广播 resolved，后到的拿 404（现有行为）；本端 `isLocalInteractionResponse`
  只影响「要不要提示其他端已答」，不影响结果。
- **resolved 事件丢失**（断线）：重连后按 `/api/interactions/pending` 重拉，事件里没有的 id 一律出库。
- **对话被删除 / 服务关停**：`cancelForConversation` / `cancelAll` 会 publish resolved，弹窗自动消失。
- **运行中被切到自动任务面板 / 子代理**：`inlineConversationId` 变 `null`，当前对话的待决交互也进入弹窗资格。
- **同一条问卷的重复事件**（重连重放）：按 interaction id + status 幂等处理；声音按 id 去重。
- **审批也走同一套**：`kind === "approval"` 用 `ApprovalCard`，不额外做一张权限层级更高的弹窗——
  审批本来就是必须打断人的门禁，全局模式下更应该看得见。
- **旧 `settings.json`**：缺 `questionPopup` 字段 → `normalizeQuestionPopupMode` 回落 `inline`（现状）。

## 6. 验证计划

- `npm run typecheck`
- `npx vitest run --project unit apps/server/src/ws apps/server/src/modules/interactions`（广播作用域 + `listPending`）
- `npx vitest run --project web-components apps/web/src/features/chat/GlobalQuestionPopup.test.tsx`：
  inline 模式不弹 / 全局模式对非当前对话弹出并显示来源与跳转 / 提交调用 respond / 其他端回答后消失并提示。
- `npm run build`
- 临时产物：仅 vitest 自建临时目录，未在仓库留下文件。

## 7. 实施记录

见 `docs/project-outline.md`（新增/改动文件已登记）、`docs/common-components.md`（`GlobalQuestionPopup`、
`QuestionCard` 的 `embedded`）。
