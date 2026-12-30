# ACP 对话并入项目对话列表（共用 conversations 表 + SQLite 分页）

- 日期：2026-12-30
- 状态：已确认
- 涉及层：protocol / acp / server / web / docs

## 1. 背景与目标

独立 ACP 对话此前持久化在 `data/acp/chats.json`（全量防抖重写），侧栏单独挂在顶部「ACP 对话」分组，读取接口每次返回完整 `AcpChatRecord`（含全部轮次与事件），前端活跃期每 650ms 全量轮询。

本次目标（用户已确认）：
1. ACP 多轮对话直接显示在所属项目（workspace）的对话列表里，取消顶部独立「ACP 对话」分组；侧栏列表类型统一为 `@app/protocol` 的 `ConversationSummary`（带 `kind: 'main' | 'acp'`）。
2. ACP 对话与普通对话**共用 `conversations` 主表和同一个 ID 空间**（`kind = 'acp'`），归档、重命名、删除、项目移除兜底和列表分页直接复用。
3. ACP 正文（turns）与审批持久化到 SQLite（`acp_turns` / `acp_approvals`），前端按轮分页加载（`beforeSeq` + `limit`），活跃轮只走轻量状态/页刷新而非每次拉全量账本。

## 2. 不做什么（范围边界）

- **不把 ACP 正文写入 `transcript_entries` 或 `ChatMessage`**：ACP 一轮由外部 CLI 执行完整 agent loop，产物为 output/thinking/tools/plan/usage/approvals/events，与引擎 `user/assistant/tool_result` 回合语义不同。
- 不把 ACP 对话接入 `ChatRuntime` / `AgentSession` / 引擎上下文压缩或分支 rewind；ACP 仍由 `@app/acp` 的 `ChatManager` 与常驻 worker 执行。
- `transcript_entries` 与 `transcripts` 的 `kind` CHECK 不变：ACP 对话仍建一行 `transcripts(kind='conversation')` 以满足 `conversations.id REFERENCES transcripts(id)` 外键，但 `entry_count = 0`。
- 只读 ACP 一次性任务（`tasks.json`）不并入项目对话列表；查看器仍可通过 `/api/acp/tasks*` 与对话内任务卡片打开。侧栏不再显示 `tasks` 列表。
- `packages/acp` 不 import `node:sqlite` 或 server 代码，通过注入的 `ChatPersistence` 接口读写；默认仍用 `JsonStore`，单测与独立用法不变。

## 3. 方案

### 数据与协议（`packages/protocol`）

- `Conversation` 增加可选 `kind?: "main" | "acp"`（缺省视为 `'main'`）与可选 `agent?: string`（ACP 引擎 profile id，用于侧栏徽标）。`kind` 设为可选而非必填，避免破坏仓库内大量既有 `Conversation` 字面量测试与外部插件类型；服务端 `rowToConversation` 总是显式返回。
- 新增共享 ACP 只读/分页类型（前后端共用，替代 `features/acp/types.ts` 中手抄的聊天类型）：
  - `AcpTurnView`（`id / seq / prompt / status / output / thinking / tools / plan / usage / stopReason / error / result / createdAt / startedAt / finishedAt`）与 `AcpChatTurn`（别名/包含 `seq?` 保持兼容）。
  - `AcpTurnsPage`：`{ turns: AcpTurnView[], hasEarlier, nextBeforeSeq, totalTurns, running, pendingApprovals }`。
- 新增 `CreateAcpConversationInput`（Zod）：`{ agent, workspaceId?, cwd? }`。

### SQLite Schema（v13）

`SCHEMA_VERSION` 升至 13（v12 为工作区已有 letters.delivered_at 迁移）：
- `conversations` 增加列：`kind TEXT NOT NULL DEFAULT 'main'`、`acp_json TEXT`。
- 新建 `acp_turns`：`conversation_id REFERENCES conversations(id) ON DELETE CASCADE`、`seq INTEGER NOT NULL`（会话内单调序号）、`id`、`status`、`prompt`、`output`、`thinking`、`tools_json`、`plan_json`、`usage_json`、`events_json`（保留有界事件）、`stop_reason`、`error`、`result`、`reply_to_json`、`hops`、`delivery_mode`、`created_at`、`started_at`、`finished_at`，主键 `(conversation_id, seq)`。
- 新建 `acp_approvals`：`id PRIMARY KEY`、`conversation_id REFERENCES conversations(id) ON DELETE CASCADE`、`turn_id`、`session_id`、`title`、`tool_call_json`、`options_json`、`warning`、`status`、`response_json`、`created_at`。
- `acp_json` 存 `{ cwd, sessionId, protocolVersion, model, configOptions, originConversationId, permissionPolicy, timeoutMs, source }`：`permissionPolicy` 与 `timeoutMs` 由此持久化，修复原先重启丢失的问题。

### `@app/acp` 持久化接缝

- `AcpChatRecord` 增加可选字段：`workspaceId?: string`、`permissionPolicy?: PermissionPolicy`、`timeoutMs?: number`。
- 新增 `ChatPersistence` 接口（`packages/acp/src/chat-persistence.ts`）：
  - `load(): Promise<AcpChatRecord[]>`
  - `saveChat(chat: AcpChatRecord): Promise<void>`（upsert 元数据 + 变动 turn + 审批）
  - `deleteChat(chatId: string): Promise<void>`
- `ChatManagerOptions.persistence?: ChatPersistence`：提供时，`saveNow` 对每个脏 chat 调用 `saveChat`（用 `WeakMap`/引用快照对比或简单 dirty set，turn 数最多保留全量内存副本但落库只 upsert SQL 行，不重写整文件），`deleteChat`/`pruneLocked` 调用 `deleteChat`；未提供时保持原 `JsonStore` 行为。
- 若 `acp_json` 含 `permissionPolicy` / `timeoutMs`，启动加载后重新填回 `chatPolicies` / `chatTimeouts`。
- `pruneLocked`（内存淘汰）对宿主 SQLite 持久化关闭（不在每次超额时删除用户可见的历史会话行），仅由用户显式删除清理；工具一次性临时会话仍由 `deleteChat` 清理。

### Server 模块与迁移

- 新增 `apps/server/src/modules/acp-chat/store.ts`：`SqliteAcpChatStore` 实现 `ChatPersistence`：
  - `upsertConversationRow`：维护 `transcripts`（id 相同）+ `conversations`（`kind='acp'`, `model = chat.model ?? null`, `preview` 取最后一轮非空 prompt/output 文本, `message_count = turns.length`, `archived_at` 保留 DB 原值不被运行时覆盖）+ `acp_turns` + `acp_approvals`。
  - 首次启动迁移：`chats.json` 中尚未在 `conversations` 表出现的 id 导入（按 cwd 匹配本地 workspace 得 `workspace_id`；保留原 `chat_xxx` id 与 createdAt/updatedAt）；导入成功后把 `chats.json` 改名为 `chats.json.migrated`（已存在的非空同名备份不覆盖，改 `.migrated-<ts>`）。
  - 若 `chats.json` 全部记录已在 DB 中，同样归档备份。
- `ConversationsService`：
  - `list(options)` 增加 `kind?: 'main' | 'acp' | 'all'`（默认 `'main'`）。侧栏 HTTP 路由显式传 `'all'`；内部 `list_conversations` 工具、导入去重仍拿 `'main'`。
  - 新增 `requireMain(id)`：查 `conversations.kind !== 'acp'`，否则抛 409/404。`ChatRuntime` 的 turn/reask/queue/deliverInbox、`ConversationLinkService` 的 list/read/send/start、`schedules` 复用对话、`ConversationsService.fork` 全部走 `requireMain`。
  - `deleteConversation` 的 `onDeleted` 监听器在 server 组合根同步通知 ACP `deleteChat` 关闭常驻 worker（用内存 map 直查 `acp.deleteChat` 或懒加载后的接口，避免删除时意外初始化全部 worker——提供 `AcpComponent.closeChatWorker(id)` 或 `deleteChat` 仅对内存存在的 chat 清理，不触发 init 以外的新 worker）。
- 路由：
  - `GET /api/conversations?workspaceId=&limit=` → 返回 `'all'`（含 `running`：对 ACP 取 `ChatManager` 运行态，或读内存 `acp.getChat` 不开 worker）。
  - `GET /api/conversations/:id` 对 `kind='acp'` 返回 meta + 最近一页 ACP 摘要（`entries: []` 保持 `ConversationDetail` 兼容）。
  - `PATCH /api/conversations/:id`：支持 `title` / `archived`；对 ACP 行额外同步内存 `chat.title` 或持久化（重命名标题也存 `acp_json` 或由 `conversations.title` 为准——以 `conversations.title` 为单一事实源，`ChatManager` 读时尊重已存标题）。
  - `GET /api/acp/chats/:id/turns?limit=&beforeSeq=`：分页返回 `AcpTurnsPage`。
  - 原 `/api/acp/chats*` 创建/发送/取消/审批/config 路由保留，但详情响应里的 `chat` 带分页裁剪（返回最近 N 轮 + `totalTurns`）或直接返回最近轮供动作后更新；前端动作后统一走 `turns` 分页刷新。
  - `POST /api/acp/chats` 接受 `workspaceId`，写入 `acp_chats`/`conversations` 的 `workspace_id` 与 `cwd`。

### 前端

- `App.tsx`：
  - 侧栏请求 `/api/conversations?...` 自然返回混排 `ConversationSummary`（含 `kind` / `agent` / `running`）。
  - 选中 `kind === 'acp'` 的对话时仍设置 `activeConversationId = id`（用于侧栏高亮、归档、右键重命名/删除与 URL `#/c/:id` 统一），主区根据 `conversations` 中该项的 `kind`（或按需 `GET /api/conversations/:id` 查到的 kind）渲染 `<AcpChatView chatId={activeConversationId}>` 而不是 `<ChatView>`；`ChatView` 保留挂载但隐藏（与现状一致），确保切回普通对话不丢输入框草稿。
  - 保留 `viewedAcp` 仅用于只读任务查看器（`kind === 'task'`）与「新建空白 ACP 草稿」（`kind === 'new'`，带当前 `workspaceId`）；`acp-chat` hash 路由兼容重定向到统一 `conversation` 选中逻辑。
  - 删除顶部 `<AcpSidebarSection>` 渲染；移除 `useAcpLists()` 轮询对快捷键的影响，运行中切换快捷键改为直接遍历 `conversations` 中 `running` 的项。
- `Sidebar.tsx`：
  - 移除 `AcpSidebarSection`；行内对 `conv.kind === 'acp'` 显示引擎徽标（`.conv-tag.acp`）与 `agent` 前缀提示；右键菜单对 ACP 隐藏「引用」「分支」「删除所有子代理」，保留新建/重命名/归档/删除。
- `AcpChatView.tsx`：
  - 分页加载：初次拉 `/api/acp/chats/:id/turns?limit=20`，顶部提供「加载更早的对话」（有 `hasEarlier` 时显示）并保持滚动位置；`nextBeforeSeq` 游标前插。
  - 活跃轮更新：轮询最新一页（`limit=20`）时只替换当前已加载页中相同 `turn.id` 的轮次 + 末尾新增轮次（不清空已加载的更早页）；meta 如 sessionId/configOptions/model 由返回的 `chat` 摘要更新。这样活跃轮每 650ms 只拉最近一页而不是全量账本。
  - `defaultCwd` / `workspaceId` 传给创建接口，创建后由父组件 `onOpenChat` 直接 `selectConversation(createdChatId)` 切入主对话流选中态。

## 4. 备选方案与取舍

- 分表 `acp_chats` + SQL `UNION ALL` 混排：上一轮考虑过，但归档/重命名/删除/外键全要双写，放弃；采用 `conversations` 加 `kind` 共表。
- ACP 正文也写 `transcript_entries` / `ChatMessage`：会污染引擎回放、伪造 tool_result、触发 `getEntryPage`/`getBranchMessages` 误读，明确放弃。

## 5. 风险与边界情况

- `WorkspaceService` 重写 `workspaces` 表：`conversations.workspace_id` 本来就无外键，沿用现状；项目被移除时 ACP 对话落入「其他」分组，与原逻辑一致。
- 内存 `AcpChatRecord.title` 与 DB 重命名同步：`ConversationsService.update` 改 ACP 标题时同步调 `AcpComponent.renameChat(chatId, title)`（只改内存 title 并落盘，不触发 turn）。
- 删除 ACP 对话时先触发 `conversations.onDeleted` 关闭 worker 并清 `ChatManager.chats`（不能因异步落盘把已删行写回）。`ChatManager.deleteChat` 增加 `persist?: boolean` 或同步立即从内存删除并异步持久化 `deleteChat`；`ConversationsService.remove` 的级联 SQL 会删掉 `acp_turns`，随后 `ChatManager` 的 `deleteChat` 持久化必须是幂等 `DELETE` 或跳过已删 id。

## 6. 验证计划

- 新增 `apps/server/src/modules/acp-chat/store.test.ts`：SQLite 持久化 upsert、turn 分页（beforeSeq/hasEarlier）、审批持久化、chats.json 一次性迁移与备份、归档不被运行时 upsert 覆盖、删除级联。
- 扩充 `conversations/service.test.ts`：`kind='acp'` 默认不出现在 `list()`，侧栏 `'all'` 可见；`requireMain` 拒绝 ACP 对话；fork/update/remove 行为。
- `packages/acp/src/chat-manager.test.ts`：注入内存 `ChatPersistence` 时 policy/timeout 重启保留、`deleteChat` 调持久化。
- `npm run typecheck`、`npm test`、`npm run test:it`、`npm run build`。
- 手工/隔离 `startApp` 验证接口后清理临时目录，不碰默认 `data/`。

## 7. 实施记录

- **已实现**（2026-12-30）：
  - Schema v13：`conversations` 新增 `kind`（默认 `'main'`）与 `acp_json`；新建 `acp_turns` / `acp_approvals`（外键 `REFERENCES conversations(id) ON DELETE CASCADE`）。
  - `@app/acp` 新增 `ChatPersistence` 接缝（`packages/acp/src/chat-persistence.ts`），`ChatManager` 注入时按脏 chat 批量 upsert 并删除，未注入时保留原 `JsonStore(chats.json)`；`permissionPolicy` / `timeoutMs` 持久化并在重启后恢复；新增 `forgetChat`（宿主已级联删除后仅关 worker 清内存）与 `renameChat`。
  - Server：`SqliteAcpChatStore`（`modules/acp-chat/store.ts`）负责读写、keyset turn 分页（`seq`）与 `chats.json` 一次性迁移（成功后改名 `.migrated`）。`ConversationsService` 增加 `kind` 过滤（内部默认 `'main'`）、`requireMain` / `isMainSync`；`ChatRuntime`、links（`send_to_conversation`/`read_conversation`）、定时任务复用会话、`fork`、`POST /api/conversations/:id/turns|reask|continue|abort` 均拒绝 ACP 行。HTTP `GET /api/conversations?kind=all` 返回混排列表（默认仍只回 `main` 以保持兼容）；新增 `GET /api/acp/chats/:id/turns`（返回 `AcpTurnsPage`，含 `meta`/`turns`/`hasEarlier`/`nextBeforeSeq`/`approvals`/`pendingApprovals`/`running`）。
  - Protocol：`Conversation` 增加可选 `kind` 与 `agent`；新增 `CreateAcpConversationInput`、`AcpTurnView`、`AcpTurnsPage`、`AcpChatApprovalView` 等共享类型。
  - Web：移除顶部 `AcpSidebarSection` 与 `acp-list-store.ts`；项目分组内直接混排 `ConversationSummary`（显示引擎徽标、右键隐藏引用/分支）；选中 ACP 对话即设 `activeConversationId`（`#/c/:id`），主区渲染 `AcpChatView`；`AcpChatView` 首屏加载最近 20 轮，顶部「加载更早的对话」前插并补偿滚动位置，轮询只拉最新一页并保留已加载更早页游标。`Ctrl+↑/↓` 直接遍历统一 `conversations` 中 `running` 的项。
- **验证**：
  - `npx tsc -p tsconfig.json --noEmit` 通过；`npm run build` 通过。
  - 相关单测/组件测试全过：`packages/acp/chat-manager.test.ts`（含注入 `ChatPersistence` 重启恢复 policy/timeout）、`packages/acp/component.test.ts`、`apps/server/modules/acp-chat/*`（`store.test.ts` 含真实 `mock-agent.mjs` worker 落库重启恢复 + 分页 + `chats.json` 迁移）、`conversations/service.test.ts`、`links/service.test.ts`、`schedules/service.test.ts`、`infra/db/*`、`components/Sidebar.acp.test.tsx`、`running-conversations.test.ts`。
  - 集成测试 `chat.itest.ts` + `links.itest.ts` + 新增 `tests/integration/acp-conversation.itest.ts` 共 14 用例全部通过。
  - 真机浏览器 E2E（`scripts/e2e-kit` headless Chrome + 构建产物 + 隔离临时 dataDir）：项目分组同时显示普通对话与 ACP 对话；点击 ACP 行首屏只渲染最近 20 轮（不含 turn 1），点击「加载更早的对话」后 turn 1 渲染；再点击普通对话行 `AcpChatView` 卸载、`ChatView` 输入框可见。8 项检查全过。临时脚本、失败现场包与日志均已清理，未触碰默认 `data/`。
- **说明**：全量 `npm test` 在本机跑时，无关的重 git 用例（`scm/service.test.ts` 超时、`auto` shadow/变异测试）耗时超过 3 分钟且有既存失败，非本次改动引入；相关链路均已用定向测试覆盖通过。

- **专项真机 E2E（2026-12-30 追加）**：新增正式脚本 `scripts/acp-conversations-e2e.ts`（命令 `npm run test:e2e:acp`，并登记进 `scripts/e2e-kit/run-all.ts`）。使用 headless Chrome + 构建产物 `apps/web/dist` + 真实 `mock-agent.mjs` ACP worker，覆盖 5 组 26 项断言：
  1. 存量 `chats.json`（28 轮）迁移归档、深链 `#/c/<id>` 冷启动直达 `AcpChatView`（`ChatView` 隐藏）、首屏恰为第 9..28 轮、加载更早页补全第 1..8 轮无重复且按钮消失、侧栏 ACP 行高亮；
  2. 项目 B 设为当前项目后通过顶部引擎下拉预热新建 `mock` 对话，真实键盘输入两轮（含 `rich` 思考/工具/计划），确认只归入项目 B、带 `mock` 徽标、SQLite `acp_turns` 2 行且 `transcript_entries` 0 行；
  3. 同端口完整重启服务端（`close()` 后重启）并刷新浏览器：项目 B 分组保留 ACP 对话、localStorage 恢复 ACP 视图、重启后续问第 3 轮成功且历史完整；
  4. 真实 CDP 右键菜单（隐藏引用/分支）→ 重命名持久化到 DB → 归档（项目列表隐藏、归档弹窗可见）→ 取消归档恢复 → 菜单内两段确认删除（`conversations` 与 `acp_turns` 级联清 0），项目 A 存量对话不受影响；
  5. 主引擎 `turns` / `fork` 对 ACP id 均返回 400，全程 `page.pageErrors` 为空。
  连跑 3 次（含 `npm run test:e2e:acp` 与 `npm run test:e2e -- acp`）全部通过，脚本自行清理临时目录与进程，未触碰默认 `data/`。
