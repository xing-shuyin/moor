# Moor QQ 机器人插件（plugins/qq）

参考 `pi-web-ui/plugins/qq` 的 QQ 官方 Bot API 桥接实现，适配 Moor 插件体系（`packages/plugin-sdk`）。

## 功能

- **QQ 官方网关**：`POST /app/getAppAccessToken` 获取 `QQBot` token，`GET /gateway`（带缓存防 `100017` 限流），WebSocket HELLO → Identify / Resume → 心跳 ACK 检查 → 断线指数退避重连（上限熔断冷却 5 分钟）。
- **消息接入**：支持 `C2C_MESSAGE_CREATE`（单聊）、`GROUP_AT_MESSAGE_CREATE` / `GROUP_MESSAGE_CREATE`（群 @ 与非 @ 全量）、`AT_MESSAGE_CREATE` / `DIRECT_MESSAGE_CREATE`（频道），按消息 `id` 去重，剔除 `<@id>` mention 标记。
- **投递 Moor 会话**：每个 QQ 会话（或发言者）映射一个 Moor 会话，通过 `POST /api/conversations` + `POST /api/conversations/:id/turns` 投递；订阅本机 `/ws` 的 `turn_end` 事件回传回复，并提供 HTTP 轮询兜底。
- **回复策略**：msg_seq 递增、超长文本按段落/换行切分且不切坏 emoji、被动回复 5 分钟过期或频控时自动降级为主动消息。
- **访问控制**：群/私聊独立 `open` / `allowlist` / `denylist`（私聊支持 `disabled`）策略；非 AT 群全量消息需匹配指令前缀（默认 `!`）。
- **媒体**：入站图片/文件自动下载到本地临时目录并把路径交给 Agent；出站支持富媒体上传（小文件 base64 直传、大文件分片上传）发送图片/视频/文件。
- **单实例锁**：基于 `data/plugin-data/qq-locks/` 文件锁防止多个 Moor 实例同时连接同一 AppID 导致互踢。
- **前端面板**：底栏（`bottombar`）QQ 状态徽标，点击打开原版风格工作台（连接状态、统计、最近对话与详情、底部滑出的设置抽屉）；斜杠命令 `/qq-send`。
- **Agent 工具**：`plugin__qq__qq_status`（只读）、`plugin__qq__qq_send_text`、`plugin__qq__qq_send_media`。

## 安装与启用

1. 本插件为**纯 JavaScript（.mjs）源码，无需编译/打包**（根目录 `server.mjs`、`client.mjs` 与子模块 `lib/*.mjs` 可直接编辑）。修改代码后调用 `POST /api/plugins/qq/disable` 再 `POST /api/plugins/qq/enable` 即可热重载（无需重启 Moor 或刷新浏览器页面）。

2. 打开 Moor 设置 → **插件**，在“本地插件目录”填入本目录的绝对路径，例如：

   ```
   D:\keel\plugins\qq
   ```

   点击**安装插件**（会把 `manifest.json`、`server.mjs`、`client.mjs` 复制到 `data/plugins/qq/`），然后在列表中启用。启用状态会被持久化。

## 配置

在底栏点击 **QQ** 徽标打开配置抽屉：

1. 填入 QQ 开放平台机器人 **AppID / AppSecret**（正式环境或沙箱环境）。
2. 点击 **校验凭证** 测试 `GET /users/@me`。
3. 点击 **连接**。机器人上线后徽标变为绿色 `QQ 在线`。

配置项（也可通过 `PUT /api/plugins/qq/hooks/config` 修改）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `appId` / `appSecret` | 空 | QQ 机器人凭证 |
| `sandbox` | `false` | 使用沙箱 API `https://sandbox.api.sgroup.qq.com` |
| `enabled` | `true` | 配置完整时插件启用即自动连接 |
| `groupPolicy` | `open` | `open` / `allowlist` / `denylist` / `disabled` |
| `groupAllowlist` / `groupDenylist` | `[]` | 群 `group_openid` 名单 |
| `dmPolicy` / `dmAllowlist` | `open` / `[]` | 单聊策略与 `user_openid` 白名单 |
| `sessionScope` | `chat` | `chat`（按会话）/ `sender`（按发言者）/ `channel`（按群/频道） |
| `commandPrefix` | `!` | 非 AT 群全量消息（`GROUP_MESSAGE_CREATE`）需此前缀才触发，避免群里所有闲聊都触发 AI |
| `workspacePath` | 空 | 指定 Moor 会话所属工作区路径（默认取 Moor 第一个工作区） |
| `maxChunkChars` / `maxChunks` | `3800` / `6` | 单条 QQ 文本分块长度与最多块数 |
| `inboundMedia` / `inboundMediaMaxBytes` | `true` / `25MB` | 入站附件下载开关与大小上限 |

### 用户可用指令

- `/new`（或 `重置会话`）：解除当前 QQ 对话与 Moor 会话的绑定，下条消息新建会话。
- `状态`：查看 QQ 网关与 Moor 会话绑定状态。
- `帮助`：查看指令说明。

## HTTP Hooks（`/api/plugins/qq/hooks/...`）

- `GET /status`：配置（脱敏，不含 `appSecret`/`hookSecret`）、网关状态、会话映射数与最近日志。
- `PUT /config`：更新配置；`appSecret` 传空表示保持原值。
- `POST /connect` / `POST /disconnect` / `POST /reconnect`：控制网关连接（`POST /connect` 可带凭证字段）。
- `POST /test`：用 `{ appId, appSecret, sandbox }` 校验凭证。
- `POST /send`：发送测试消息，body `{ target: { groupOpenid } | { userOpenid } | { channelId }, text }`。

## 与参考插件的差异

- 不复用 pi-web-ui 的 `host.registerConversationBridge` / `host.ensureDeps` / 扫码 SDK 自动安装；Moor 插件通过标准 `storage` / `http` / `tools` / `slots` 接口工作。
- 扫码绑定依赖 pi-web-ui 专属 `@tencent-connect/qqbot-connector` 动态安装接口，Moor 端改为面板手动填写 AppID/AppSecret（提供官方一键创建/绑定入口链接）。
- 未实现斜杠命令菜单在 QQ 客户端内的注册（Moor 的斜杠命令作用于 Moor 输入框）。

## 测试

```bash
npx vitest run apps/server/src/modules/plugins/qq-plugin.test.ts
```
