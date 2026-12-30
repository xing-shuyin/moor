# QQ 插件改为消息转发服务（plugins/qq）

- 日期：2026-12-30
- 状态：已实现
- 涉及层：外部插件（`plugins/qq`，纯 `.mjs` 源码，不改 engine / protocol / server / web）

## 1. 背景与目标

原 `plugins/qq` 是一个「QQ ↔ Moor 会话桥」：收到 QQ 消息后按群/私聊策略过滤、识别 `!` 前缀与 `/new` 等指令、投递 Moor 会话里的 Agent 并把回复发回 QQ。

需求改为：**插件本身只做「消息服务」**——接收 QQ 的全部消息，把它们转发出去；其他东西（其他插件、脚本、外部程序、Agent 工具）通过它获取 QQ 消息、发送 QQ 消息。

可验证目标：

- QQ 网关收到的每一条消息（C2C / 群 @ / 群全量 / 频道 / 频道私信）都进入服务：编号、入收件箱环形缓冲、写入状态统计，并转发给匹配的已注册 Webhook，**不做任何白名单/前缀过滤、不拦截指令、不投递 Moor 会话**。
- 通过 HTTP hook 管理转发目标（增删改查、启用/停用、测试），收到消息时按注册目标逐个 HTTP POST 转发（带签名头、失败重试、按目标串行保序）。
- 通过 HTTP hook 与 Agent 工具发送 QQ 消息（文本/富媒体），支持用消息信封里的 `targetKey` 直接回复，也支持 `msgId` 被动回复。
- 面板显示连接状态、收/发/转发统计、Webhook 列表与最近收到的消息，可对某条消息一键回复。

## 2. 不做什么（范围边界）

- **不保留**「QQ 消息 → Moor 会话 Agent → 自动回复」桥接、指令处理（`/new`、`状态`、`帮助`）、群/私聊策略、会话映射与 `ackMessage`。对应 `lib/moor-bridge.mjs` 与相关配置字段全部删除。
- **不新增**轮询拉取消息接口（`GET /messages`）、WS `qq:message` 事件广播、`qq_list_messages` 工具、插件系统进程内跨插件事件总线（本次范围按用户选择只做 Webhook 推送 + 既有发送面）。
- 不做消息落盘持久化：收件箱是内存环形缓冲（容量 `maxInbox`，默认 200），进程重启后清空（seq 从 1 重新开始）；Webhook 注册表持久化在插件 KV（`webhooks`），重启保留。
- 不改 `packages/engine` / `packages/protocol` / `apps/server` 插件宿主：全部能力用插件 SDK 已有的 `http` / `storage` / `tools` / `events` / `ui:slots` / `ui:commands` 权限实现。

## 3. 方案

### 3.1 模块划分（`plugins/qq/lib/`）

| 文件 | 职责 |
| --- | --- |
| `config.mjs` | 新配置形状：`appId/appSecret/sandbox/enabled/intents/maxChunkChars/maxChunks/maxInbox/webhookTimeoutMs/webhookRetries`；`publicConfig` 脱敏；删除桥接相关字段与 `isGroupAllowed`/`isDmAllowed` |
| `envelope.mjs` | 入站事件 → 统一信封 `{ seq, id, type, kind, text, at, author, target, attachments, raw }`；`targetFromKey("group:x"/"c2c:x"/"channel:x"/"dm:x")` → 发送目标 |
| `inbox.mjs` | `Inbox` 内存环形缓冲：`push` 分配单调 `seq`，`list({ limit, kind, targetKey, since, includeRaw })` 默认剥掉 `raw` |
| `webhooks.mjs` | `normalizeWebhookInput` / `publicWebhook` / `WebhookDispatcher`：注册表 CRUD + 持久化回调、`forward(envelope)` 按 `kinds` 过滤并入队、每个目标串行投递（`POST` JSON，`x-qq-event/x-qq-delivery/x-qq-seq/x-qq-timestamp` 头，有密钥时 `x-qq-signature: sha256=<hmac>`）、非 2xx/网络错误按 `webhookRetries` 指数退避重试、`test(id)` 发合成测试信封、`dispose()` 停投 |
| `pipeline.mjs` | `MessageService.ingest(event)`：构信封 → 入收件箱 → 统计 → 调 `dispatcher.forward` |
| `gateway.mjs` | 不变（仅把 `GROUP_MESSAGE_CREATE` 的首 token 删除 hack 收敛为统一 `stripBotMention`，`raw` 保留原文） |
| `reply.mjs` / `media.mjs` / `markdown-chunks.mjs` / `instance-lock.mjs` | 不变（文本分块、msg_seq、被动回复过期降级主动消息、富媒体上传、单实例锁） |

### 3.2 信封与 Webhook 载荷

```jsonc
// POST <webhook.url>  body
{
  "event": "message",                  // 或 "test"
  "deliveryId": "dl_…",
  "sentAt": 1767000000000,
  "message": {
    "seq": 12,
    "id": "<QQ 消息 id>",
    "type": "GROUP_AT_MESSAGE_CREATE",
    "kind": "group",                   // group | c2c | channel | dm-guild
    "text": "去掉 <@id> 标记后的正文",
    "at": 1767000000000,
    "author": { "userOpenid": "…", "isBot": false },
    "target": { "kind": "group", "targetKey": "group:<group_openid>", "msgId": "<QQ 消息 id>", "groupOpenid": "…", "userOpenid": "…" },
    "attachments": [ … ],
    "raw": { … }                       // 仅当该 webhook 开启 includeRaw
  }
}
```

接收方要回消息时，用 `message.target.targetKey` 调 `POST /api/plugins/qq/hooks/send`（可带 `msgId` 走被动回复）。`author.isBot` 透传，接收方自行决定是否忽略机器人消息，避免回环。

### 3.3 HTTP Hooks（`/api/plugins/qq/hooks/*`）

| 方法 路径 | 说明 |
| --- | --- |
| `GET /status` | 配置（脱敏）、网关状态、统计（收/发消息、Webhook 汇总）、Webhook 列表、`recentMessages`（最近 20 条，无 `raw`）、最近日志 |
| `PUT /config` | 更新配置（`appSecret` 空/预览值保持原值） |
| `POST /connect` / `POST /disconnect` / `POST /reconnect` / `POST /test` | 维持原语义 |
| `GET /webhooks` | Webhook 列表（密钥只返 `hasSecret`/`secretPreview` + 运行统计） |
| `POST /webhooks` | 新建/更新：`{ id?, url, secret?, kinds?, includeRaw?, enabled? }`；`secret` 省略/空串保持原值，`null` 清空 |
| `DELETE /webhooks?id=` 或 `POST /webhooks/remove` `{ id }` | 删除 |
| `POST /webhook/test` `{ id }` | 向该地址发一条 `event:"test"` 合成消息，返回 `{ delivered, httpStatus?, error? }` |
| `POST /send` | `{ target?: { groupOpenid｜userOpenid｜channelId, msgId? }, targetKey?, text, msgId? }`，支持用 `targetKey` 直答 |
| `POST /send-media` | `{ target/targetKey, filePath｜url, kind?, fileName?, content? }` |

### 3.4 Agent 工具（`contributes.tools`）

- `qq_status`（只读）：网关状态 + 收发/转发统计 + Webhook 摘要 + 最近 10 条消息。
- `qq_send_text`、`qq_send_media`：新增可选 `targetKey` 参数（与 `groupOpenid`/`userOpenid`/`channelId` 兼容）。

### 3.5 前端面板（`client.mjs`）

沿用原工作台结构与样式：`topbar.menu` 徽标 + 工作台弹层 + 设置抽屉 + `/qq-send` 斜杠命令。
工作台改为三块：连接/统计条、**Webhook 转发**（新增表单 + 卡片：启用/停用、范围、签名、成功/失败/最近错误、测试、删除）、**最近收到的消息**（列表 → 详情：`targetKey` 复制、`msgId`、正文、快捷回复输入框 → `POST /send`）。消息列表用 2.5s 轮询刷新（本次不新增 WS 消息事件）。

## 4. 备选方案与取舍

- **保留 Moor 会话桥接作为可选消费者**：用户明确要求完全移除，插件改造后不再触碰 Moor 会话 API。
- **轮询接口 `GET /messages` + 长轮询**：与 Webhook 推送功能重叠；用户只选推送，减少接口面。
- **WS `qq:message` 事件**：需要前端/外部监听插件频道；与 Webhook 推送重叠，且面板用轮询已够。
- **收件箱落盘（JSONL）**：转发服务语义是即时推送，落盘会引入数据目录/清理负担；改为浏览器端与接收方各自负责持久化。
- **沙箱安全**：Webhook URL 由本机用户显式配置，沿用插件系统「本机用户信任模型」；host hook 侧仍受宿主同源校验保护；Webhook 接收方自行校验 `x-qq-signature`。

## 5. 风险与边界情况

- **单实例锁**：仍基于 `data/plugin-data/qq-locks/`，避免多 Moor 实例同时连同一 AppID。
- **重试与顺序**：每个 Webhook 一条串行链（保序），失败重试 `webhookRetries` 次（0–5，退避 0.5s×2^n），`dispose()` 后不再投递。
- **接收方慢**：投递异步进行，不阻塞网关入站链（`MessageService.ingest` 同步返回）。
- **大消息/大附件**：`raw` 默认不转发；需要时由 Webhook `includeRaw` 打开。
- **Intents**：默认仍为 `GROUP_AND_C2C_EVENT`（群 @ 与 C2C）；要收频道消息需在配置里调大 `intents`（如加 `GUILD_MESSAGES`/`DIRECT_MESSAGE`），否则 QQ 侧不推送。`GROUP_MESSAGE_CREATE`（群全量）取决于 QQ 开放平台的群消息权限。
- **旧配置迁移**：`normalizeConfig` 直接丢弃已删除字段；旧 `webhooks` 无（首次为空数组）。

## 6. 验证计划

- `npx vitest run apps/server/src/modules/plugins/qq-plugin.test.ts`：配置归一化、信封/收件箱、Webhook 转发（签名、重试、kinds 过滤、includeRaw、停用跳过、删除/持久化）、`MessageService.ingest` 端到端、网关收发、PluginManager 内 `/status`/`/webhooks`/`/webhook/test`（本机 loopback HTTP 实收）/`/send`、`qq_status` 工具输出。
- `npm run typecheck`（插件为 `.mjs`，但测试文件在 tsconfig 内）。
- 临时数据全部用 `mkdtemp(join(tmpdir(), "moor-qq-test-"))` 并在 `afterEach` 清理。

## 7. 实施记录

- 已删除 `plugins/qq/lib/moor-bridge.mjs`；新增 `envelope.mjs` / `inbox.mjs` / `webhooks.mjs` / `pipeline.mjs`。
- `server.mjs` 改为：网关入站 → `MessageService.ingest` → 收件箱 + Webhook 转发；不再有策略过滤、指令、Moor 会话投递。
- `client.mjs` 工作台改为连接状态 + Webhook 管理 + 最近消息与快捷回复；设置抽屉只留凭证/环境/Intents/分块/Webhook 参数。
- `manifest.json` 描述与工具描述更新；`README.md` 重写。
- 测试 `apps/server/src/modules/plugins/qq-plugin.test.ts` 重写覆盖上述用例。
- **迭代（移动端入口）**：`topbar.menu` 只在 ⋯ 菜单里，手机上不直观。`manifest.contributes.slots` 增加 `topbar.primary`（align end），`client.mjs` 额外挂一个 `.qq-topbar-btn` 图标按钮（QQ 图标 + 连接状态点，点击打开同一工作台），CSS 用 `@media (min-width: 821px)` 隐藏按钮、`@media (max-width: 820px)` 隐藏 ⋯ 菜单行：桌面端入口仍在 ⋯ 菜单，移动端入口是顶栏直显图标，两边不重复。真机 E2E（e2e-kit，inprocess + 临时 data-dir）验证：mobile-390 / mobile-360 顶栏按钮在视口内、无横向溢出、点击可开工作台且面板不溢出；desktop 按钮隐藏、⋯ 菜单行可见可点。
