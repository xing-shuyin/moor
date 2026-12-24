# 从 pi-web-ui 选择性迁移：对话导入 / 附件 / 设备中心 / 桌面壳 / 手机 App

- 日期：2026-12-16
- 状态：已确认（路线图）/ 实施中
- 涉及层：protocol / server / web / 新增 `apps/desktop`、`apps/mobile`、`packages/device-center*`
- 来源项目：`D:\pi-web-ui`
- 目标项目：`D:\app`

## 1. 背景与目标

`D:\app` 目前是较干净的“纯引擎 + 八端口 + 薄宿主”结构，功能面小于 `pi-web-ui`。本次不迁全部功能，只从 `pi-web-ui` 选择性迁移以下五块：

1. 对话导入；
2. 附件 / 粘贴 / 图片预览 / 标注 / OCR；
3. 设备中心 / 多设备 / 群组 Bot；
4. 桌面壳 / 自动更新 / 系统集成；
5. 手机 App。

目标不是把 `pi-web-ui` 的代码和复杂度整体搬进 `app`，而是**迁功能与交互语义，按 `app` 的边界重新落位**：

- `packages/engine` 保持零 npm 依赖与固定八端口；
- 业务能力放 `apps/server/src/modules/*` 或独立 `packages/*` / `apps/*`；
- 前后端契约只进 `packages/protocol`（设备中心专属契约进 `packages/device-center-protocol`）；
- 重平台能力（设备中心、桌面壳、手机 App）独立成包/应用，不塞进 `apps/server` 核心；
- 对话导入只做单向导入适配，不让旧会话格式进入 engine。

## 2. 不做什么（范围边界）

本次明确不迁移以下 `pi-web-ui` 功能（除非后续单独立项）：

- 插件体系 / 插件市场 / 现有插件生态；
- 画布工作流与触发；
- 内置浏览器（桌面壳若只做窗口/连接/更新，不包含浏览器模式）；
- TTS / 随手问 / 预设分享 / 完整 i18n 语言包；
- 远程桌面、文件同步（设备中心第一版默认不包含，待确认后再拆）；
- 手机 App 本机引擎（proot/rootfs；第一版默认只做远程客户端，待确认后再拆）；
- 旧文档和旧测试不整体搬迁；只提炼需要保留的约束与回归用例，用 `app` 现有测试/文档体系重写。

## 3. 迁移原则

1. **引擎不认产品功能**：附件、导入、设备、桌面、手机相关逻辑都不进入 `packages/engine`；引擎只通过现有端口接收消息/附件与事件。
2. **单一组合根**：服务依赖统一在 `apps/server/src/main.ts`（或各 app 自己的入口）创建和注入；模块之间只依赖对方 `index.ts`，不互相 `new`。
3. **协议先行**：新增请求、响应、WS 事件、设置字段先改 `packages/protocol/src/index.ts`（Zod 输入 + `ServerEvent` 联合类型）；设备中心契约放 `packages/device-center-protocol`，两个协议包互不 import（单向依赖由使用方各自组合）。
4. **重能力独立成包/应用**：设备中心不进 `apps/server` 核心；桌面/手机是独立 `apps/*` 客户端，通过协议连接内核。
5. **数据导入是适配器**：`conversation-import` 只负责旧格式 → `app` 转录；不把 pi JSONL / 旧侧车格式变成运行时兼容层。
6. **不整文件复制大组件**：`pi-web-ui` 的大组件、样式、全局状态与旧协议强耦合；优先迁纯函数、协议、交互模型，再按 `app` 的 `slots.tsx` / `components` / `styles/` 重建 UI。
7. **每阶段可独立验收**：每块迁移后必须有对应契约/单测/构建/手动验收，旧源项目不修改。

## 4. 目标结构

```text
packages/
  engine/                    保持现状：零 npm 依赖 + 固定八端口
  protocol/                  新增导入、附件、健康检查相关契约；设备/通知等客户端共享字段按需放入
  acp/                       保持现状
  device-center-protocol/    设备/连接/任务/群组 Bot 共享协议（新增，不依赖 @app/protocol）
  device-center/             Hub / Connector / Relay / Bot 管理（新增，独立包，自带可独立启动的 hub 入口）

apps/
  server/
    src/modules/
      import/                旧对话 → app Transcript 的单向导入（scan / apply / 结果记录）
      attachments/           在现有 files/upload 基础上扩展：元数据、路径引用、OCR/视觉桥调用
      ...                    现有 chat/files/memory/settings 等继续保持薄
  web/
    src/features/attachments/（在现有 features/chat/uploads.ts 上扩展）
    src/features/import/     导入入口与候选/结果 UI
    src/components/...       复用现有公共件，不复制 pi 大组件
  desktop/                   Electron 桌面壳、连接内核、更新、系统集成
  mobile/                    Capacitor 手机 App，直连/设备中心登录、推送

docs/                        同步更新 design-philosophy / project-outline / common-components / README
```

说明：
- 第一版**不做 `device-bridge`**；`packages/device-center` 以 `device-center-protocol` 直接对外提供 HTTP/WS，桌面/手机/Web 作为客户端接入。
- 第一版**不单独建 `apps/hub`**；`packages/device-center` 内提供可独立运行的 hub 入口（bin/脚本），部署时不必依赖 `apps/server`。
- 对话导入支持 `pi` / `claude` / `codex` / `agy` / `opencode` / `dsh` 六个外部引擎来源与中性导出件（Markdown / 中性 JSONL）；来源只在适配器层认识，engine 不认识任何旧格式。

## 5. 路线图

### 阶段 0：公共底座（前置，约 2～4 人周）

只做**设计与契约**，不做生命周期实现（实现放阶段 1.5）：

- 明确认证/安全边界：本地口令、设备 token、Origin/Cookie、Hub 账号与 TLS 边界，写成设计文档；
- 在 `packages/protocol` 预留导入、附件、健康检查、设备/多设备、推送通知相关契约；
- 补 `app` 现有守卫：**新增 engine 八端口守卫测试**（`packages/engine/src/ports.test.ts`，断言 `APP_PORTS` 恰好八条、`ServiceMap` 每个键都被端口认领或显式登记为 `INTERNAL_SERVICES`、`requires` 只引用已认领的键）；
- 明确 `device-center` 与 `apps/server` 的依赖方向：`device-center` 不 import `apps/server` 内部模块，`device-center-protocol` 不依赖 `@app/protocol`；
- 更新 `docs/design-philosophy.md` 的分层依赖图。

**验收**：协议类型编译通过；八端口守卫测试通过并纳入每阶段回归；设计文档记录边界；`npm run typecheck` / `npm run test` 通过。

---

### 阶段 1：对话导入 + 附件/粘贴/图片预览/标注/OCR（约 1～2 人月）

#### 1.1 对话导入（3～7 人日）

- 目标：`apps/server/src/modules/import/`
- 来源：`pi-web-ui` 的 `server/conversation-import/`（实测 12 文件 + 6 个 engines 适配器，约 1.9k 行，逐文件核对：`index.ts` 264、`jsonl.ts` 101、`messages.ts` 101、`export.ts` 180、`sqlite.ts` 42、`types.ts` 34、engines 共约 1.1k）
- 行为：
  - 单向读取外部引擎会话（pi / claude / codex / agy / opencode / dsh）与导出文件（Markdown / 中性 JSONL），转换为 `app` `ChatMessage` 写入 `app` 对话与 `Transcript`；
  - 有界读取（单文件 64MB 上限、列表扫描封顶、每轮导入条数封顶）、版本检查（pi schema v3 等，不认识 → 整份跳过并给原因）、坏行/坏尾行跳过并给出原因，不写半截数据（先在内存构建完整转录，再一次落盘，失败清理）；
  - 导入结果可查询（`data/imports.json` 记录每次导入的成功数/跳过数/错误原因）；
  - 前端在设置或对话列表提供导入入口（选来源、看候选、执行导入、看结果）。
- 约束：不在 `packages/engine` 识别旧格式；不修改旧项目文件；重复导入按 `importedFrom`（引擎 + 外部会话 id）去重/更新。
- 验收：导入后能在 `app` 打开、续聊、压缩；不兼容格式明确报错；单测覆盖截断/坏 JSON/版本不认识/去重；测试只清理自建数据。

#### 1.2 附件 / 粘贴 / 预览 / 标注 / OCR（3～6 人周）

- 来源：`pi-web-ui` 的 `server/attachments.ts`（1003 行）、`attachment-store.ts`、`attachment-upload-route.ts`、`uploads.ts`（148）、`vision-bridge.ts`（175）、`text-sniff.ts`（233）、`office-parse.ts`（686，仅按需），以及前端附件相关纯函数/组件（`use-chat-attachments.ts` 471、`ImageLightbox` 551、`ImageAnnotationEditor` 201、`message-image.ts` 250、`attachment-card.ts` 271、`image-paste.ts`、`image-annotations.ts` 等；只迁交互模型与纯函数，不整文件复制大组件）。
- 目标：
  - **复用现有上传链路**：`app` 已有 `apps/web/src/features/chat/uploads.ts` 上传到工作区 `.app/uploads/` 与 `files/upload` 路由；本次在 `apps/server/src/modules/files/` 或新 `modules/attachments/` 上扩展**元数据、大小/类型校验、附件引用协议**，不另起第二套上传路径；
  - `packages/protocol`：附件引用、上传响应、预览/OCR 请求字段；
  - `apps/web/src/features/attachments/`：粘贴上传、附件 chip、图片预览、标注、OCR 触发；
  - OCR 口径：第一版**只做视觉模型桥**（宿主服务调用模型，参考 `vision-bridge.ts`），本地 OCR 引擎（`image-ocr-*`）不在第一版；视觉桥作为宿主服务调用，不进入 engine。
- 约束：路径边界沿用 `workspaces/paths.ts`；上传大小与类型校验；不复制 `pi-web-ui` 的旧聊天大组件。
- 验收：粘贴图片/文件、预览、标注、视觉模型/OCR 触发、发送到对话后模型可收到对应内容；失败可恢复草稿/引用。

**阶段 1 共同验收**：只改 `app` 的 protocol/module/web 公共件；`engine` 八端口守卫不变；类型检查/单测/构建通过；更新 `docs/` 对应条目。

---

### 阶段 1.5：服务生命周期与客户端连接（约 2～4 人周，可与阶段 2 并行）

- 补 `app` 独立 daemon 所需能力：`server start/status` 或等价 CLI、单实例锁（数据目录 lock + 陈旧锁清理）、健康检查（`/api/health` 含版本/pid/uptime）、日志、端口/数据目录/工作区参数、优雅关闭；
- 提供桌面/手机可复用的连接信息接口与安全 token 机制；
- 为后续自动更新与多设备连接提供稳定健康状态。

**验收**：单实例锁（重复启动拒绝/陈旧锁恢复）与健康检查有单测；CLI `status` 可查询运行状态；优雅关闭释放锁。

---

### 阶段 2：桌面壳 + 基础移动端直连（约 4～9 人月，可并行）

前置：认证/安全边界（阶段 0）、服务生命周期与安全 token（阶段 1.5）；未完成前不开放远程访问。

#### 2.1 桌面壳 / 自动更新 / 系统集成（3～6 人月）

- 目标：`apps/desktop/`（独立 Electron 应用）
- 来源参考：`pi-web-ui` 的 `desktop/`（实测 8.1k 行）与打包/更新脚本
- 第一批（基础链路）：
  - 连接本地/远程 `app` 内核；
  - 无内核时引导启动/连接，失败给明确状态与重试；
  - 窗口、托盘、单实例、退出行为；
  - 基础自动更新：下载、校验、安装、重启、失败保留旧版本；
  - 系统集成：默认浏览器/文件关联按平台分阶段，先保证可逆与安全。
- 约束：桌面壳是客户端，不默认内置 server 逻辑；内核不迁入壳内；内核与壳协议不匹配时明确提示。
- 验收：本地连接、远程连接、断开重连、更新安装/回滚、Windows/macOS/Linux 基础矩阵。

#### 2.2 手机 App 第一版（1～3 人月）

- 目标：`apps/mobile/`（独立 Capacitor 应用）
- 来源参考：`pi-web-ui` 的 `mobile/`（约 7.3k 行源码 + 原生工程，ts/tsx 合计约 12.4k 行）
- 第一版范围：
  - 连接本地/远程 `app`（地址 + 认证/设备选择）；
  - 会话列表、对话查看与发送、流式状态；
  - 基础通知/推送接入；
  - 与桌面/Web 共用协议，不复制独立业务逻辑。
- 本机引擎（proot/rootfs）默认不在第一版；如需要单独立项。

**阶段 2 验收**：桌面端和手机端可作为独立客户端连接 `app` 并完成核心对话流程；不依赖 `pi-web-ui` 运行时。

---

### 阶段 3：设备中心 / 多设备 / 群组 Bot（4～8 人月）

- 目标：
  - `packages/device-center-protocol/`：设备身份、配对、在线状态、任务、消息、群组/Bot 契约；
  - `packages/device-center/`：服务实现（Hub / Connector / Relay / 设备/群组 Bot 管理）与可独立启动的 hub 入口（不塞进 `apps/server`）。
- **开工前先做 1 周切片评估**：`pi-web-ui/server/device-center` 实测 149 文件、约 4.98 万行；按第一版范围列出保留/排除文件清单与接口，再确认 4～8 人月估算。
- 第一版默认范围：
  - 设备绑定、在线状态、多设备路由；
  - 任务/会话转发与基础群组 Bot 对话；
  - 与桌面/手机/Web 的设备选择器打通。
- 默认排除（后续单独立项）：远程桌面、文件同步、完整渠道生态（外部 QQ/微信/飞书等）。
- 前置：阶段 0 认证/安全边界、阶段 1.5 内核生命周期、阶段 2 客户端连接协议。
- 验收：至少两台设备 + 一个 Hub/直连场景可登录、切换、派发任务、群组 Bot 回复；断线重连和权限边界有测试。

---

### 阶段 4：通知、更新与系统集成收尾（约 1～2 人月）

阶段 2 只做基础链路；本阶段做完善与收尾：

- 手机推送（APNs/FCM）与桌面通知打通（阶段 2.2 的基础通知接入之上）；
- 自动更新状态机完善（版本兼容、渠道、失败处理、回滚）；
- 系统集成完善（文件关联、默认浏览器、协议唤醒）；
- 多设备登录/切换/退出与设备解绑的完整验收。

## 6. 工作量汇总

以 1 人 + AI 辅助为口径；并行前先确认团队人数与阶段依赖。

| 范围 | 预估（1 人 + AI 辅助） |
|---|---:|
| 阶段 0 公共底座（设计 + 契约 + 守卫） | 2～4 人周 |
| 阶段 1 导入 + 附件 | 1～2 人月 |
| 阶段 1.5 服务生命周期实现 | 2～4 人周 |
| 阶段 2 桌面壳 + 手机第一版 | 4～9 人月 |
| 阶段 3 设备中心/多设备/群组 Bot | 4～8 人月 |
| 阶段 4 通知/更新/系统集成收尾 | 1～2 人月 |
| **合计** | **约 11～23 人月**，小团队并行约 6～12 个月（按 2～3 人 + AI 计） |

如设备中心包含远程桌面/文件同步、或手机包含本机引擎，需另加 3～6 人月以上。

## 7. 备选方案与取舍

| 决策点 | 选定方案 | 考虑过但没选的方案 | 取舍原因 |
|---|---|---|---|
| 整体迁法 | 按 `app` 边界重写功能与交互语义，只搬纯函数/协议/交互模型 | 整包复制 `pi-web-ui` 作为 vendor 目录；或 fork `pi-web-ui` 主干再删功能 | 整包复制会把旧协议、全局状态、插件体系带进 `app`，边界很快失守；fork 后双线同步成本高 |
| 导入落地 | 转换为 `app` 原生 `ChatMessage` 写入 `Transcript`；适配器只读旧格式 | 运行时直接读 pi JSONL / 把旧格式变兼容层 | 引擎不应认识旧格式；单向导入后即可用 app 续聊/压缩/分叉，无长期兼容负担 |
| 协议包拆分 | `@app/protocol` 与 `@app/device-center-protocol` 独立、互不依赖 | 全部塞进 `@app/protocol`；或让 device-center-protocol 依赖 @app/protocol | 设备中心独立部署/独立版本节奏，避免 `apps/server` 与设备协议耦合；客户端按需引用 |
| 附件实现位置 | 复用现有 `files/upload` + `uploads.ts`，在 `attachments` 模块加元数据/OCR 协议 | 从零新建附件上传与存储子系统 | `app` 已有上传与 `.app/uploads/` 约定，另起一套会出现两条上传路径与重复路径校验 |
| 导入来源范围 | 六个引擎（pi/claude/codex/agy/opencode/dsh）+ 中性导出件 | 只做 pi；或把 pi-web-ui 的 universal 存储一起搬来 | 六个适配器逻辑轻（纯读+转换），一次把入口补齐；universal 存储属于 pi-web-ui 运行时，不搬 |

## 8. 风险与边界情况

1. **边界侵蚀风险**：设备中心/桌面/手机都容易把业务逻辑塞回 `apps/server` 或 `engine`。每阶段检查：`packages/engine` 端口清单不变、`apps/server` 模块不互相构造、无第二份协议。
2. **认证缺失风险**：`app` 当前本地单用户假设与多设备/远程访问不匹配；未完成认证与安全边界前不开放远程访问。
3. **旧数据兼容风险**：导入只做单向转换，导入失败保留原文件；不在 engine 内读取旧 JSONL。
4. **桌面/手机平台矩阵风险**：签名、打包、原生权限、推送证书、自动更新回滚都需要真实机器验证。
5. **依赖扩散风险**：附件 OCR、设备中心 Hub、桌面壳会新增依赖；新增依赖必须限定在对应 app/package 内，不进 `packages/engine`。
6. **范围膨胀风险**：本次只迁这五块；插件、画布、浏览器、TTS 等不顺手带入。
7. **导入数据误伤风险**：导入器只读取来源目录/文件，不写入、不删除；测试用临时目录与临时 dataDir，结束后清理自建内容。

## 9. 验证计划

- 每阶段：`npm run typecheck`、`npm run test`、`npm run build`；
- 守卫：`packages/engine/src/ports.test.ts`（八端口清单/服务键认领/requires 合法）、`server` 模块依赖方向、协议单源/版本检查；
- 阶段 1：真实附件/粘贴/视觉桥（OCR）场景 + 导入坏文件/大文件/不兼容格式/重复导入；
- 阶段 2：桌面壳本地/远程连接、断线重连、更新与回滚；手机端连接、发送、通知；
- 阶段 3：多设备绑定/切换/任务派发/群组 Bot/断线重连；
- 测试产生的数据只清理测试自己创建的内容，不触碰用户数据。

## 10. 待确认问题

1. 设备中心第一版是否包含远程桌面/文件同步？（默认不包含）
2. 手机 App 是否包含本机引擎 proot/rootfs？（默认不包含）
3. 桌面壳是否包含内置浏览器窗口？（默认不包含）
4. 自动更新第一版是否要求完整签名/多渠道/回滚链，还是先做基础更新链路？
5. 群组 Bot 是否包含外部消息渠道（QQ/微信/飞书等），还是只做设备中心内的群组 Bot？（默认仅设备中心内）
6. 迁移后的桌面/手机客户端是否继续兼容原 `pi-web-ui` 服务端，还是只连接 `app`？（默认只连接 `app`）

## 11. 实施记录（实现后补充）

### 阶段 0（已完成）
- 新增 `packages/engine/src/ports.test.ts` 八端口守卫：端口恰好八条、`ServiceMap` 键全部被认领或登记为内部协作、源码 `requires`/`inject` 只引用已认领键。
- `packages/protocol/src/index.ts` 新增：`HealthStatus`、`AttachmentMeta`（预留）、对话导入契约（`IMPORT_ENGINE_IDS`、`Import*` 输入/输出、`ImportRunRecord`、`Conversation.importedFrom`）。
- 设备中心专属契约留待阶段 3 放 `packages/device-center-protocol`；阶段 0 未新增 device/push 占位类型（避免无用 cruft），届时按协议先行原则落地。

### 阶段 1.1 对话导入（已完成核心链路）
- 新增 `apps/server/src/modules/import/`：
  - `sources/{pi,claude,codex,agy,opencode,dsh}.ts` 六个只读适配器 + `jsonl.ts`/`sqlite.ts`/`messages.ts`/`neutral.ts`；
  - `service.ts`：`scan`（有界扫描 + 去重状态 new/behind/same）、`apply`（转换并写入 app Transcript，失败记录原因不写半截）、`importText`（Markdown/中性 JSONL 导出件）、`listRuns`（`data/imports.json` 保留最近 30 次记录）；
  - `routes.ts`：`GET /api/import/runs`、`POST /api/import/scan`、`POST /api/import/apply`、`POST /api/import/text`。
- `ConversationsService` 新增 `listMeta/createImported/replaceImported`，导入转录先在内存构建再写临时文件 `rename` 原子落盘。
- 前端入口：左侧栏「新建对话」行右侧下载图标 → `apps/web/src/features/import/ImportConversationsModal.tsx`（外部引擎扫描/勾选导入 + 导出文本粘贴；`styles/43-import.css`）。
- 测试：`import.test.ts`（解析/转换/清洗/pi 版本与坏尾行）、`service.test.ts`（扫描→导入→去重→behind 原地刷新→文本导入→坏文本报错）。

### 阶段 1.5 服务生命周期（已完成基础能力）
- `apps/server/src/config.ts`：CLI 参数（`start|status`、`--port/--host/--data-dir/--workspace/--web-dist`、`--help/--version`）与环境变量合并；`APP_VERSION` 与 package.json 联动测试。
- `apps/server/src/infra/lock.ts`：数据目录 `app.lock`（`wx` 原子创建、存活进程拒绝重复启动、陈旧/损坏锁清理、`inspectInstance` + 健康探测）；`main.ts` 启动获取、关闭/监听失败释放；`status` 子命令输出 JSON。
- `GET /api/health` 返回 `{ ok, name, version, pid, uptimeMs, time }`。
- 测试：`config.test.ts`、`infra/lock.test.ts`；真实进程冒烟验证（启动/health/status/重复启动拒绝/导入 API/文本导入）通过。

### 阶段 1.2 附件 / 粘贴 / 图片预览 / 标注 / OCR（已完成核心链路）
- `packages/protocol`：`AttachmentMeta`（path/name/size/mimeType/kind）、`AttachmentOcrInput/Result`。
- 上传链路复用：`files/upload`（`FilesService.upload/uploadHost` 新增 25MB 上限 `MAX_UPLOAD_BYTES`，超限 413 `upload_too_large`）；上传仍落到工作区 `.app/uploads/`，未另起第二套上传。
- 新增 `apps/server/src/modules/attachments/`：
  - `sniff.ts`：按魔数嗅探 PNG/JPEG/GIF/WebP/BMP/PDF，再按扩展名回退；区分可内联栅格图与普通文件；
  - `service.ts`：`meta/list/raw/ocr`、`normalizeUploadPath`（限定 `.app/uploads/` 内，拒绝绝对路径/`..`）、`extractUploadRefs`（从用户文本提取 `@.app/uploads/...`，兼容中文标点/反引号/行号后缀）、`buildUserContent`（视觉模型直接内联 `image` 内容块；文本模型自动走视觉桥转写为 `<vision-bridge>` 文本块，转写失败降级为说明文本；非图片文件生成 `<file path=.../>` 提示；单图 5MB 内联上限、每条消息最多 8 个附件）、`transcribe`（经 `MagpieTransport` 调用 magpie 网关视觉模型，内存缓存按 图片+模型+提示词 去重，超时 90s）。
- `ChatRuntime`（宿主侧，不进 engine）：`buildPrepared`/`steer` 调 `attachments.buildUserContent`，有附件时把内容块交给现有 `AgentSession.submit(string | CoreContentBlock[])`；重问/编辑时从文本 `@.app/uploads/...` 重新解析附件；`userMessageText` 跳过 `<vision-bridge>/<file .../>` 等辅助块。
- 路由：`GET /api/workspaces/:wid/attachments`（列表）、`GET .../attachments/meta?path=`、`GET .../attachments/raw?path=`（内联预览）、`POST .../attachments/ocr`（`{ path, model?, prompt? }`）。
- 前端 `apps/web/src/features/attachments/`：
  - `attachments.ts`（路径判断、raw URL、OCR/列表 API、dataURL→File）、`annotations.ts`（从 pi-web-ui 迁移的纯函数标注模型）；
  - `ImageAnnotationEditor.tsx`（画笔/箭头/矩形/文字、颜色、撤销、导出 PNG）；
  - `AttachmentPreviewModal.tsx`（图片预览 + 标注 + OCR/视觉转写结果可复制或插入输入框；标注结果经现有上传链路存回 `.app/uploads/` 并插入新引用）；
  - `ImageLightbox.tsx`（消息内图片缩略图点击放大）。
- 前端接线：`ChatView` 中 `.app/uploads/` 图片 chip 显示缩略图，点击打开附件预览弹窗；`MessageItem` 用户气泡渲染内联图片块并隐藏辅助文本块；`quiet.ts` 文本提取同样过滤辅助块。
- 测试：`attachments.test.ts`（路径/引用提取/嗅探、meta/list/raw、视觉内联、视觉桥+缓存、无视觉模型降级、上传上限 413）；HTTP 冒烟（上传→列表→meta→raw→越界拒绝）通过。
- 未做/限制：本地 OCR 引擎不在本阶段（仅视觉模型桥）；远程 SSH 工作区的附件读写复用 `ProjectFs`，未做真机 SSH 验证。

### 后续迭代
- 阶段 2+ 桌面/手机/设备中心未开始。
