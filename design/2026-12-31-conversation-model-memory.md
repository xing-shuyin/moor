# 对话级模型与思考强度记忆

- 日期：2026-12-31
- 状态：已实现
- 涉及层：protocol / server / web / i18n / docs

## 1. 背景与目标

现状前端只有一个全局 `activeModel`（存 `localStorage["model"]`），切换对话不会读取目标对话自己的模型：在对话 B 切换模型后再切回对话 A，A 的模型选择器显示的是 B 的模型，继续发消息还会把 A 的模型覆盖掉。思考强度同样是全局状态，服务端 `continue` / 队列回放等路径也没有按对话记忆。

目标（可验证）：

1. 每个主对话（含 fork 副本、新建草稿的默认继承）独立持久化 `model` 与 `thinkingLevel` 到 SQLite。
2. 切换对话时，选择器立即显示该对话自己的模型与思考强度；切换别的对话改模型绝不影响正在运行/切回后的本对话。
3. 模型选择器的改动立即持久化到当前对话（新建草稿先记为草稿默认值），不依赖发送消息才落库；乐观更新 + 失败回滚 + 重试。
4. 多标签页 / 多客户端 / 服务端轮次执行自动改模型时，通过 WS 实时同步模型与思考强度到所有打开同一会话的客户端（不触发多余 HTTP 拉取、不打乱输入）。
5. 对话偏好的 `model` / `thinkingLevel` 变更**不更新 `updatedAt`**，避免切换模型把对话顶到侧边栏最前并改变「最后活跃时间」。
6. 模型暂时从 magpie 目录消失（未配置/被禁用/供应商离线）时，不静默篡改对话存储的模型；选择器保留显示该模型 ID 并给出明确标记，让用户知情选择，而不是被强制改成目录第一个模型。
7. 选择器支持搜索过滤、最近使用模型快捷区、键盘上下导航回车选择，移动端同样可用。

## 2. 不做什么（范围边界）

- 不改 ACP 对话的模型管理（ACP 模型由 `AcpModelSelect` 独立管理）。
- 不改引擎八端口与 `AgentSession` 契约；不改 `design-philosophy.md` 分层原则。
- 不在选择器里新增复杂收藏夹后端表（最近使用只存浏览器 `localStorage`，跨端对话模型本身存 SQLite）。

## 3. 方案

### 数据与协议

- SQLite schema v15：`conversations` 增加 `thinking_level TEXT`（可空，空表示未指定；前端新建草稿用全局草稿思考强度继承）。
- `Conversation` 增加可选 `thinkingLevel?: ThinkingLevel | null`。
- `UpdateConversationInput` 增加 `thinkingLevel: z.enum([...]).nullable().optional()`。
- `ConversationsService.update` / `touch` 支持 `thinkingLevel`；`update` 仅在 `title` 或 `permission` 或归档状态变化时更新 `updatedAt`（仅改 model/thinkingLevel 不再顶到列表最前），`touch` 保持更新 `updatedAt`。
- 对话模型/思考强度持久化后由服务端广播 `{ channel: "conversations", type: "updated", conversationId, model, thinkingLevel }`（`ServerEvent` 新通道 `conversations`，`SERVER_EVENT_SCOPE` 设为 `"broadcast"`，客户端按 `conversationId` 匹配）。`ConversationsService` 通过可选 `onModelChanged` 钩子统一在 `update` / `touch` 模型或思考强度实际变化时发出，路由与运行时共享同一出口。

### 前端模型解析与状态流

- 新建/未选中对话草稿：模型与思考强度保存在 `localStorage`（`model` / `thinking` 草稿键），供下一个新对话继承；不与任何已有对话共享可变状态。
- 已选中对话：模型与思考强度来自该对话自身记录（`ConversationSummary` / `ConversationDetail` 的 `model`、`thinkingLevel`），App 维护 `draftModel` / `draftThinking` 与按对话乐观覆盖 `pendingOverrides`（防 PATCH 与并发 WS/轮询覆盖打架）。
- 模型选择器改动：
  - 草稿态：更新草稿默认（写 localStorage）。
  - 已存在对话：立即乐观更新 UI + `PATCH /api/conversations/:id` `{ model, thinkingLevel? }`；失败回滚并 toast 报错。`ChatView` 同步本地 `detail.model` / `thinkingLevel`。
- 发送 / 插队 / 排队 / 重问 / 重答 / 继续时携带当前对话的 `model` 与 `thinkingLevel`；服务端 `buildPrepared` 的 `thinkingLevel` 优先级为 `input.thinkingLevel ?? conversation.thinkingLevel ?? undefined`；排队消息回放（`drainQueues`）若 `item.thinkingLevel` 为空则回落到对话偏好。

### 选择器体验（复用 `ModelSelect`）

- 增加搜索输入框（菜单打开自动聚焦）：匹配 `name` / `id` / `provider`，支持键盘 ArrowUp/ArrowDown 移动高亮、Enter 选中、Escape 关闭。
- 「最近使用」分组最多展示 4 个（存 localStorage `recentModels`，去重）。
- 当前模型不在 `models` 列表中时，菜单顶部显示「当前模型（暂不可用）」项并保留勾选与 ID 提示，触发按钮仍显示该模型短名，不静默替换。

## 4. 备选方案与取舍

- *只在前端按 conversationId 存 localStorage 映射*：换浏览器/多标签页失效、服务端 continue/定时任务/排队回放拿不到，放弃。
- *继续靠发消息时 PATCH model*：未发消息切走就丢失；改为选择即持久化（乐观 + 回滚）。

## 5. 风险与边界情况

- 并发 PATCH 竞态：前端按 conversationId 记录最近一次提交的序号，仅最后一次请求清除乐观覆盖；WS 广播携带服务端最新提交值即时应用。
- 旧数据迁移：`thinking_level` 默认 NULL，读取时回落前端草稿思考强度，行为与现状兼容。
- 进行中对话切换模型：仅修改对话后续默认偏好，不中断当前正在跑的 turn，下一次 turn 生效。

## 6. 验证计划

- `npm run typecheck`、`npm run i18n:report`、i18n guard 测试。
- 服务端单测与集成测试（`mkdtemp` 临时目录，`afterEach`/`finally` 清理）、前端 `ModelSelect` 组件测试。


## 7. 实施记录

- 已按方案落地：SQLite schema v15 增加 `thinking_level`，`UpdateConversationInput` 支持 `model`/`thinkingLevel` 选择即持久化，`update` 改模型/思考强度不再改 `updatedAt`（不顶起侧边栏排序），`fork` 继承模型与思考强度。
- 服务端在模型或思考强度实际变化时（`update` / `touch`）广播 WS `conversations.updated`（`SERVER_EVENT_SCOPE.conversations = "broadcast"`），多标签页实时同步。
- 前端 `App.tsx` 区分草稿偏好与当前对话偏好（`livePrefs` / `detailPrefs` / `optimisticPrefs` 乐观覆盖 + 失败回滚 + toast），切回对话显示对话自己的模型与思考强度；不再因 magpie 目录刷新强制覆盖已保存对话的模型。
- `ModelSelect` 新增搜索框、键盘上下/回车导航、最近使用分组（`model-recents.ts`）与缺失模型「暂不可用」保护。
- 验证结果：
  - `npm run typecheck` 通过；`npm run i18n:report` 通过（100% 覆盖）；i18n guard 测试通过。
  - 新增单测与集成测试（`service.test.ts`、`ModelSelect.test.tsx`、`tests/integration/chat-model-memory.itest.ts`）全部通过（临时目录均在 `os.tmpdir()` 自动清理）。
  - 真实 Chrome E2E（临时脚本 `scripts/model-memory-e2e.ts`，已删除）验证「B 切模型不发消息即落库 → 切回 A 显示 A 的模型 → 刷新仍保持」3 项断言全部通过；E2E 临时数据与 `.tmp/e2e/*-model-memory` 现场目录已清理。
  - 全量 `npm test` 存在与本次无关的预置失败（`exec-env`/`node-path` PATH 断言、`code-intel-plugins`、`auto/apply`、`auto/delivery-bundle` git 环境、`auto/pure/models` ACP 权限策略，均非本次改动文件）。
