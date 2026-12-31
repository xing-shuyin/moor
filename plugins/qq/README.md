# Moor QQ 消息服务插件（plugins/qq）

QQ 官方 Bot API 的**消息转发服务**：连接 QQ 机器人接收**全部**消息，POST 转发到已注册的 Webhook；其他东西（其他插件、脚本、外部程序、Agent 工具）通过它获取 QQ 消息、发送 QQ 消息。

> 2.0 起不再有「QQ 消息 → Moor 会话 Agent → 自动回复」桥接、群/私聊策略过滤、指令（`/new` 等）或会话映射；插件只做消息服务本身。历史设计见 `design/2026-12-30-qq-message-service.md`。

> 2.0.1：为兼容 Omni Platform 2.0 的 `nodeModules` 导入边界审查，清单显式声明 `nodeModules: ["node:fs/promises"]`（用于读取插件内 `lib/*.mjs` 模块），无业务逻辑变更。

## 功能

- **QQ 官方网关**：`POST /app/getAppAccessToken` 取 token，`GET /gateway`（带缓存防 `100017` 限流），WebSocket HELLO → Identify / Resume → 心跳 ACK 检查 → 断线指数退避重连（20 次连续失败冷却 5 分钟）。
- **全量收消息**：`C2C_MESSAGE_CREATE`（单聊）、`GROUP_AT_MESSAGE_CREATE` / `GROUP_MESSAGE_CREATE`（群 @ 与非 @ 全量）、`AT_MESSAGE_CREATE` / `MESSAGE_CREATE` / `DIRECT_MESSAGE_CREATE`（频道 / 频道私信）。按消息 `id` 去重，剔除 `<@id>` mention 标记（原文保留在 `raw`）。**不过滤、不拦截、不改写**。
- **收件箱**：内存环形缓冲（默认 200 条，`maxInbox` 可调），每条消息分配单调 `seq`，供 `/status` 与面板展示最近消息（不落盘，重启清空）。
- **Webhook 转发**：注册转发目标（URL + 可选签名密钥 + 可选消息类型范围 + `includeRaw`），收到消息立即按目标 HTTP POST 转发；每个目标串行保序，非 2xx/网络失败按 `webhookRetries` 指数退避重试，有密钥时附 `X-QQ-Signature: sha256=<hmac-sha256(secret, body)>`。注册表持久化在插件 KV `webhooks`，重启保留。
- **发送消息**：HTTP `POST /send`（文本，支持 `targetKey` 直答或 `msgId` 被动回复、超长分块、被动回复过期/频控自动降级主动消息）与 `POST /send-media`（富媒体上传）；Agent 工具 `qq_send_text` / `qq_send_media`。
- **单实例锁**：基于 `data/plugin-data/qq-locks/` 文件锁，防止多个 Moor 实例同时连同一 AppID 被互踢。
- **面板**：桌面端入口在顶栏「更多」菜单里的 QQ 消息服务条目；移动端（≤820px）改为顶栏直显 QQ 图标按钮（同一工作台打开入口，连接状态点一致）。工作台含连接状态与统计、Webhook 管理（新增/测试/启停/删除）、最近收到的消息（详情 + 快捷回复）。斜杠命令 `/qq-send`。

## 安装与启用（源码目录 ≠ 运行目录）

- **本仓库的 `plugins/qq/` 是源码目录，不是运行时加载的位置。** Moor 只从运行实例的数据目录读插件代码：`<dataDir>/plugins/qq/`（默认 `data/plugins/qq/`，`dataDir` 由启动参数 `--data-dir` 决定）。只改 `plugins/qq/` 而没同步到 `<dataDir>/plugins/qq/` 时，运行实例不会有任何变化。
- 本插件是**纯 JavaScript（.mjs）源码，无需编译/打包**：`server.mjs`、`client.mjs`、`manifest.json`、`lib/*.mjs` 可直接编辑。
- **首次安装**：运行实例里 `<dataDir>/plugins/` 为空时要先安装 —— Moor 设置 → **插件** → 「本地插件目录」填本目录绝对路径（例如 `D:\moor\plugins\qq`）→ 点**安装插件**（把整个目录**复制**到 `<dataDir>/plugins/qq/`，不会自动启用）→ 在列表里**启用**。等价 API：`POST /api/plugins/install {"sourcePath":"<绝对路径>"}` 然后 `POST /api/plugins/qq/enable`。
- **热重载的边界**：`设置 → 插件 → 重载`（或 `POST /api/plugins/qq/disable` → `enable`）只重新读取 **`<dataDir>/plugins/qq/`** 的代码，**不会**去读仓库里的 `plugins/qq/`。所以改完源码后必须先把改动同步到运行副本：
  1. 设置 → 插件里先**停用** QQ 插件（插件处于 active 时安装接口会拒绝覆盖）；
  2. 重新「安装插件」指向源码目录（或手动把 `plugins/qq/*` 覆盖复制到 `<dataDir>/plugins/qq/`）；
  3. 在列表里**重载 / 启用**（`reload` 递增 epoch，浏览器自动 `import` 新的 `client.mjs?e=<epoch>`）。
- 只重启 Moor 进程**不会**更新插件代码：插件是运行时从 `<dataDir>/plugins/qq/` 动态 `import` 的，仓库目录不在加载路径里；改 `manifest.json`（例如增删插槽/工具）同样要重新安装 + 重载。
- 前端入口（顶栏图标 / ⋯ 菜单行 / 工作台）由 `client.mjs` 在浏览器加载：插件启用/重载后刷新页面即可看到（页面打开时，插件宿主在 WS 重连、页面回到前台与每 30 秒都会重新对账 `/api/plugins`，一般不用手动刷新）。

## 配置

在面板点 **设置**（或 `PUT /api/plugins/qq/hooks/config`）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `appId` / `appSecret` | 空 | QQ 机器人凭证（`appSecret` 传空表示保持原值） |
| `sandbox` | `false` | 使用沙箱 API `https://sandbox.api.sgroup.qq.com` |
| `enabled` | `true` | 配置完整时插件启用即自动连接 |
| `intents` | `33554432` | QQ 网关 Intents 位掩码（默认 `GROUP_AND_C2C_EVENT`：群 @ 与 C2C）；要收频道消息需加 `GUILD_MESSAGES(512)` / `DIRECT_MESSAGE(4096)`，超出平台权限会被 QQ 以 4014 拒绝 |
| `maxChunkChars` / `maxChunks` | `3800` / `6` | 单条 QQ 文本分块长度与最多块数 |
| `maxInbox` | `200` | 收件箱（最近消息）容量 10–5000 |
| `webhookTimeoutMs` / `webhookRetries` | `10000` / `2` | Webhook 单次超时与失败重试次数（0–5） |

## Webhook 转发

```http
POST <你的地址>            Content-Type: application/json
X-QQ-Event: message          # 或 test（测试消息）
X-QQ-Delivery: dl_…          # 每次投递唯一 id
X-QQ-Seq: 12                 # 收件箱序号
X-QQ-Timestamp: 1767000000000
X-QQ-Signature: sha256=<hex> # 仅在 Webhook 配了密钥时
```

```jsonc
{
  "event": "message",
  "deliveryId": "dl_ab12cd34ef56",
  "sentAt": 1767000000000,
  "message": {
    "seq": 12,
    "id": "<QQ 消息 id>",
    "type": "GROUP_AT_MESSAGE_CREATE",
    "kind": "group",                    // group | c2c | channel | dm-guild
    "text": "去掉 <@id> 标记后的正文",
    "at": 1767000000000,
    "author": { "userOpenid": "…", "isBot": false },
    "target": { "kind": "group", "targetKey": "group:<group_openid>", "msgId": "<QQ 消息 id>", "groupOpenid": "…", "userOpenid": "…" },
    "attachments": [ … ],
    "raw": { … }                        // 仅当该 Webhook 开启 includeRaw
  }
}
```

回复时用 `message.target.targetKey` 调 `POST /api/plugins/qq/hooks/send`（4 分钟内还可带 `msgId` 走被动回复）。`author.isBot` 原样透传，接收方可自行忽略机器人消息避免回环。

## HTTP Hooks（`/api/plugins/qq/hooks/...`）

| 方法 路径 | 说明 |
|---|---|
| `GET /status` | 配置（脱敏）、网关状态、收发/转发统计、Webhook 列表、`recentMessages`（最近 20 条）、最近日志 |
| `PUT /config` | 更新配置 |
| `POST /connect` / `POST /disconnect` / `POST /reconnect` / `POST /test` | 控制网关连接 / 校验凭证 |
| `GET /webhooks` | Webhook 列表（含运行统计；密钥只返预览） |
| `POST /webhooks` | 新建/更新：`{ id?, url, secret?, kinds?, includeRaw?, enabled? }`；更新时 `secret` 省略/空串保持原值，`null` 清空 |
| `DELETE /webhooks?id=` / `POST /webhooks/remove` `{ id }` | 删除 |
| `POST /webhook/test` `{ id }` | 向该 Webhook 发一条 `event:"test"` 合成消息并返回投递结果 |
| `POST /send` | `{ targetKey?, target?: { groupOpenid｜userOpenid｜channelId, msgId? }, text, msgId? }` → 发送文本 |
| `POST /send-media` | `{ targetKey?/target, url｜filePath, kind?, fileName?, content? }` → 发送富媒体 |

示例：

```bash
# 注册转发目标
curl -X POST http://127.0.0.1:8787/api/plugins/qq/hooks/webhooks \
  -H 'content-type: application/json' \
  -d '{"url":"http://127.0.0.1:9000/qq","secret":"my-secret","kinds":["group","c2c"]}'

# 回复某条 QQ 消息
curl -X POST http://127.0.0.1:8787/api/plugins/qq/hooks/send \
  -H 'content-type: application/json' \
  -d '{"targetKey":"group:ABC123","text":"收到"}'
```

## Agent 工具

- `plugin__qq__qq_status`（只读）：网关状态、收发/转发统计、Webhook 摘要、最近 10 条消息。
- `plugin__qq__qq_send_text` / `plugin__qq__qq_send_media`：发送文本/富媒体，支持 `targetKey` 或 `groupOpenid`/`userOpenid`/`channelId`。

## 测试

```bash
npx vitest run apps/server/src/modules/plugins/qq-plugin.test.ts
```
