# Omni Plugin Platform 2.0：平台原语、可信分发与公共基础设施

- 日期：2026-12-31
- 状态：已实现
- 涉及层：protocol / plugin-sdk / server / web / plugins / docs

## 1. 背景与目标

Omni 1.0 已具备工具、管线、HTTP、KV、事件、服务总线、功能包装、16 个 UI 插槽、在线热改与打包。下一阶段瓶颈不是“再加几个 Hook 点”，而是插件缺**宿主级平台原语**：插件无法干净地驱动会话或直接调模型，缺持久后台任务、加密密钥、Blob/文档存储、动态工具、带版本与 Schema 的能力契约、可靠事件、审批审计与运行观测；同时同进程 ESM 权限只是门面裁剪，面向生态分发还需要签名/哈希与权限扩大确认。

目标：在不改 engine 八端口、不引入外部 npm 运行时依赖的前提下，把这些原语收进宿主 `modules/plugins/platform/` 并由 `PluginManager` 统一生命周期管理，普通插件直接用纯 `.mjs` 调用即可构建此前需要魔改核心的业务。

## 2. 不做什么（范围边界）

- **不伪造进程级安全沙箱**：Node 同进程 ESM 无法阻止 `import("node:fs")`。提供 AST/静态导入边界扫描（默认拒绝非声明能力对应的 Node 敏感模块或显式声明 `nodeModules`）、安装哈希/Ed25519 签名、权限扩大确认、Worker 隔离标记与治理审计；明确文档说明其边界是“防误用与供应链治理”，不是对抗恶意本机代码的硬隔离。QuickJS WASM（项目已有依赖）可用于运行不可信表达式/策略脚本。
- **不改 engine 八端口**：会话驱动走宿主 `ChatRuntime` + `ConversationsService`；模型直调走宿主 `MagpieTransport`（magpie 网关）；持久化走 `app.db`（SQLite schema v14，增量表）。
- **不做外部 SaaS 市场后端**：可信分发实现包哈希（SHA-256）、Ed25519 签名/验签（`node:crypto`）、权限 diff 审批、更新通道字段与本地信任密钥库，协议开放给未来市场。

## 3. 方案

### 3.1 新增权限与 `host.*` 域

| 权限 | 域 | 能力 |
| --- | --- | --- |
| `sessions` | `host.sessions` | `create / get / list / submit / steer / cancel / wait / history / delete`（驱动 `ChatRuntime`，事件驱动等待回合终态，不写死 sleep） |
| `models` | `host.models` | `list / complete / stream / json`（经 `MagpieTransport` 直接调 magpie 网关；支持 JSON Schema 结构化输出约束与解析校验） |
| `jobs` | `host.jobs` | 持久 Cron/间隔/延迟/立即任务、超时、重试指数退避、`overlap: skip|queue|parallel`、崩溃恢复、手动触发/暂停/运行历史（SQLite + `croner`） |
| `secrets` | `host.secrets` | AES-256-GCM 加密存储（机器绑定密钥文件 `<dataDir>/plugin-secrets.key`，0600），`set/get/delete/list/handle`；`request` 凭证代理代发 HTTP 并自动注入凭证、域名/方法白名单、审计不落明文 |
| `blobs` | `host.blobs` | 内容寻址（SHA-256）Blob/文件存储（`<dataDir>/plugin-data/<id>/blobs/`），`put/get/stat/delete/list/url` |
| `data` | `host.data` | SQLite 文档集合与条件查询/索引/分页/原子更新、Schema 版本迁移钩子（`migrate(from,to)`）、JSON 导入导出 |
| `tools`（增强） | `host.tools.registerDynamic` | 不必在 `contributes.tools` 逐一预声明即可批量注册动态工具（如 MCP 连接器），自动 `plugin__<id>__<name>` 命名空间与暴露策略；`contributes.dynamicTools: true` 显式授权 |
| `services`（增强） | `host.services.capabilities` | 能力契约注册与发现（`provideCapability / require / onChange`），Zod 或 JSON Schema 参数/返回校验、版本范围、健康检查、优先级路由、统一超时与追踪 ID |
| `pipeline`（增强） | `host.events.durable`（需 `events`） | SQLite Outbox 事件日志：先落盘再投递、订阅游标、失败重试/死信、按位置重放、幂等去重 |
| `policy` | `host.policy` | 声明式策略（allow/deny/ask + 参数匹配）、审批请求挂起等待前端应答（复用交互或插件审批 API + WS 推送）、预算/限流、敏感信息脱敏规则、审计查询 |
| `telemetry` | `host.telemetry` | 指标计数/耗时直方图、Span/Trace（贯穿 HTTP/工具/服务/任务）、健康检查注册、日志环形缓冲、诊断包导出（脱敏） |

### 3.2 二进制与流式 HTTP（权限 `http`）

- `req.rawBody?: Buffer`（非 JSON content-type 或带 `?raw=1` 的路由挂载原始 body，上限 50MB，绕开全局 4MB `express.json` 已消费限制：在 `mountPluginHooks` 前对 `/api/plugins/:id/hooks/*` 使用 `express.raw({ type: () => true, limit: "50mb" })` 挂载，仅插件 hooks 路径生效）。
- `PluginHttpResponse` 扩展 `body: Buffer | Uint8Array | string | ReadableStream` 与 `raw?: true`、`stream?: (writer) => ...`、`sse?: (send) => Promise<void>`：SSE 支持 `send(event, data)` 与心跳，客户端断开触发 `req.signal` abort；二进制设置 `Content-Type` 直写。长流不受默认 30s 超时限制（SSE/显式 `timeoutMs: 0`）。

### 3.3 服务总线 2.0（向后兼容）

- `host.services.wrap` 改为**延迟装饰器**：目标服务尚未 `provide` 时不抛错，待提供者出现后自动生效；同名 `provide` 支持 `{ replace: true }` 选项用于多实现替换，并发出变更事件。
- 新增 `host.services.onChange(name, cb)`：服务上线/下线/包装变更实时订阅（插件停用自动注销）。

### 3.4 观测内建（宿主自动采集 + `telemetry` 域开放）

- `PluginTelemetry` 自动统计每个插件：管线钩子调用次数/失败/超时/平均与最大耗时、HTTP hooks 请求数/错误/延迟、工具调用次数/错误/耗时、服务调用、重载次数、最近错误。
- `/api/plugins/runtime/introspect` 返回完整 `telemetry` 快照与 `diagnostics`；`/api/plugins/:id/health`、`/api/plugins/diagnostics/export` 导出脱敏诊断包。

### 3.5 可信分发与权限审查

- `manifest` 新增可选字段：`contributes.dynamicTools?: boolean`、`nodeModules?: string[]`（显式声明允许使用的 Node 内建模块，如 `node:fs`）、`capabilities?: { provides?: string[], requires?: string[] }`、`signature?: { algorithm: "ed25519", publicKey: string, value: string }`、`channel?: "stable" | "beta"`。
- 安装包可带 `PLUGIN_SIG.json`（文件 SHA-256 清单 + Ed25519 签名），安装时校验哈希与签名；无签名包记录 `trust: "unsigned"`，签名验证通过为 `"verified"`。
- 覆盖升级时比较 `permissions` 与 `nodeModules`：若权限扩大且未传 `allowPermissionChange: true`，返回 `409 PERMISSION_ESCALATION` 与 diff，由用户/调用方确认后重试（前端 PluginsPanel 弹确认）。

### 3.6 前端生态配套

- `client.mjs` 新增：
  - `host.http.request(path, opts)`（统一错误、超时、AbortSignal、请求去重，需 `http` 权限在客户端映射为 `ui:http` 或复用 `http` 声明——选择复用 manifest `http` 权限挂到 ClientHost `host.http`）；
  - `host.ui` 组件工具包（`ui:notify` 权限下）：`modal`、`confirm`、`toast`、`progress` 零依赖原生 DOM 组件，全部遵循主题 token 与自动清理。
- 新增官方参考插件（放 `plugins/` 作为源码模板，不进默认安装数据目录）：
  1. `plugins/policy-guardian/`：可视化策略/审批/脱敏/审计中心。
  2. `plugins/plugin-observatory/`：观测健康与诊断面板。

## 4. 备选方案与取舍

- **后台 Job 做成独立大插件而非核心**：用户明确指出 `activate` 15s 与崩溃恢复要核心原语才稳；核心提供 SQLite 持久队列 + 调度器（复用已有 `croner`），插件只写 handler，可靠性高 10 倍。
- **凭证代理用 OAuth 全流程托管**：先做 `set/get/handle` + 代签名 HTTP `request`（支持 OAuth2 refresh_token 自动刷新与到期重试），不做浏览器 OAuth 回调 UI 全家桶，保持范围可控。
- **进程级 Worker 沙箱**：因插件可调用带函数回调的 `host.pipeline` / `wrap` 等复杂闭包，直接跨 Worker 序列化会破坏现有 Omni 模型；本轮先落地声明扫描 + 权限扩大确认 + 签名信任链，并在文档诚实标注非硬隔离。

## 5. 风险与边界

- SQLite 表全部 `IF NOT EXISTS` 增量迁移至 v14，不改动已有表数据。
- `host.models` 与 `host.sessions` 的异步等待全部监听 `signal` 与 `turn_end`/EventBus 事件，超时兜底释放 waiter。
- 密钥加密主密钥存 `<dataDir>/plugin-secrets.key`（不存数据库，备份 DB 不泄露密钥），密文存 `plugin_secrets` 表。
- HTTP 原始 body 解析仅作用于 `/api/plugins/:id/hooks` 挂载点，避免影响其他路由。

## 6. 验证计划

- 新增 `apps/server/src/modules/plugins/platform/*.test.ts` 单元测试（jobs/secrets/data/outbox/capabilities/policy/trust/http streaming）。
- 新增 `tests/integration/omni-platform-2.itest.ts`：用 `createTestEnv` + 假网关验证 `sessions`、`models`、`jobs`、`secrets` 代理、`policy` 审批拦截工具、动态工具、SSE/二进制上传下载与诊断导出。
- 跑 `npm run typecheck`、`npm run test`、`npm run test:it`、`npm run build`。
- 临时目录一律 `mkdtemp(join(tmpdir(), ...))` 并 `afterEach` 清理。
