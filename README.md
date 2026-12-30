# Moor

在浏览器里使用 app 引擎完成工作的本地工作区：**对话、对话管理、文件管理、定时任务、自动任务（自动模式）、Git/SCM、终端、远程 SSH 项目、模型供应商（magpie）**，以及智能体协作工具：**结构化提问（`question`）、子代理（可嵌套 / 后台 / 指定模型）、对话间交流**；还有内置的 ACP 多 Agent 组件（`@app/acp`）：**Claude Code / Codex / Antigravity 通过直接注册到 `ToolRegistry` 的 `acp_*` 工具调用，不经过 MCP**；左侧对话列表顶部「新建对话」按钮右侧有一个小三角下拉，选择引擎即可创建 ACP 对话（直接连接 ACP Agent 持久会话，支持继续追问、停止与原生审批）。ACP 对话与主对话**共用 `conversations` 表（`kind='acp'`）并直接混排在所属项目的对话列表里**（带引擎徽标，支持右键重命名/归档/删除；右键不提供引用/分支）；点击后中间对话区切换为 `features/acp/AcpChatView`，正文按轮分页加载（不进主引擎转录 `transcript_entries`）。主对话 `acp_start` 启动的一次性只读任务不进侧栏列表，仍可在主对话消息卡或 `/api/acp/tasks*` 查看详情。
界面沿用原 app（pi-web-ui）的深色工作台外观：顶部图标栏、左侧对话栏、居中对话流与底部输入框、右侧文件树、底部状态栏与可停靠终端。

## 快速开始

### 方式一（推荐）：单文件可执行程序 + `curl | sh` 一键安装为系统服务

基于 Node SEA 打包成单个可执行文件（内嵌 Node 运行时、服务端与前端静态资源），**目标机器不需要安装 Node.js 或 npm**。外部插件不打包进 exe，运行时从插件目录动态加载，可随时热安装/卸载。

所有 Release 产物已托管在 [GitHub Releases](https://github.com/xing-shuyin/moor/releases/latest)（脚本默认读取该地址，也可通过环境变量 `MOOR_RELEASE_URL` 覆盖），在 macOS / Linux 执行：

```bash
# 默认安装：二进制 ~/.moor/bin/moor、数据目录 ~/.moor/data、插件目录 ~/.moor/plugins，监听 127.0.0.1:8787
curl -fsSL https://github.com/xing-shuyin/moor/releases/latest/download/install.sh | sh

# 自定义目录与端口：
curl -fsSL https://github.com/xing-shuyin/moor/releases/latest/download/install.sh | sh -s -- \
  --dir ~/.moor \
  --data-dir ~/.moor/data \
  --plugins-dir ~/.moor/plugins \
  --port 8787 --host 127.0.0.1

# 本地已有打好的二进制时直接安装（跳过下载）：
sh scripts/install.sh --from dist/moor-linux-x64 --data-dir /var/moor/data --plugins-dir /var/moor/plugins
```

安装脚本会自动完成：
1. 识别 macOS / Linux 与 x64 / arm64，下载对应二进制并校验 SHA256（macOS 上自动做本地 ad-hoc 重签名）；
2. 写入配置 `<dir>/env`；本地 PTY 所需的 `node-pty`（JS + 平台预编译的 `pty.node` / `spawn-helper`）已内嵌在二进制里，首次启动时解包到 `<dir>/runtime/pty`，目标机器无需 `npm` 或 Xcode 命令行工具；
3. 注册后台服务：macOS 用 launchd `com.moor.server`，Linux 用 systemd 用户服务 `moor.service`（无 systemd 回退 `nohup`）。

安装脚本还会生成管理脚本 `~/.moor/bin/moorctl`（软链到 `~/.local/bin/moorctl`），并在启动后轮询 `/api/health`（最多 10 秒），未就绪时直接报错并打印日志尾部。

服务管理与卸载（macOS / Linux 通用）：

```bash
~/.moor/bin/moorctl start                 # 启动
~/.moor/bin/moorctl stop                  # 停止（先停 launchd/systemd，再优雅退出进程）
~/.moor/bin/moorctl restart               # 重启
~/.moor/bin/moorctl status                # 查看健康状态
~/.moor/bin/moorctl uninstall             # 移除后台服务与配置项，保留 ~/.moor 数据
~/.moor/bin/moorctl uninstall --purge     # 彻底卸载（连同 ~/.moor 目录一起删除）

# 也可以直接用二进制管理前台进程（支持 stop / restart）
~/.moor/bin/moor stop
~/.moor/bin/moor restart
~/.moor/bin/moor status

# 日志排障
tail -f ~/.moor/logs/server.log ~/.moor/logs/server-error.log
```

- **Linux 补充**：若使用 `systemctl --user`，退出登录后仍需常驻则执行一次 `sudo loginctl enable-linger $USER`。
- **自动更新**：安装版服务每 15 分钟检查一次 GitHub Release（`GET /api/system/update` 可查状态）。检测到新版本后，顶栏会出现「更新」按钮；点击后服务在后台下载对应平台的压缩包、校验 `SHA256SUMS`、解包替换 `~/.moor/bin/moor`（macOS 自动重新 ad-hoc 签名）、用隔离数据目录做 `--version` 自检，成功后自动重启服务，页面在 pid 变化后自动刷新。源码模式（非 SEA 二进制）只提示有新版本，不会自动替换。相关环境变量：`MOOR_UPDATE_REPO`（默认 `xing-shuyin/moor`）、`MOOR_RELEASE_URL`（默认 `https://github.com/<repo>/releases/latest/download`）。
- **magpie 检测**：安装脚本会检查 `MAGPIE_BIN`、`~/.local/bin/magpie`、`/opt/homebrew/bin/magpie`、`/usr/local/bin/magpie` 及 `PATH`；未找到时，交互式终端会询问是否自动运行官方脚本（`curl -fsSL https://usemagpie.ai/install.sh | sh`）。管道非交互安装默认只提示、不静默下载；可用 `MOOR_INSTALL_MAGPIE=1 curl ... | sh -s -- --port 6767` 显式自动安装，或用 `--no-magpie` 跳过。Moor 本体不依赖 magpie 也能启动，之后可在设置页或 API `POST /api/magpie/install` 安装。

### 方式二：从源码运行（开发）

需要 **Node.js >= 26**（当前机器上 Node 不在 PATH 时，请先把 `node.exe` 所在目录加入 PATH）。

```bash
npm install
npm run dev        # 服务端 :8787 + 前端 Vite :5173（已代理 /api 与 /ws）
# 或者构建前端后单进程运行：
npm run build
npm start          # http://127.0.0.1:8787

# CLI（单实例：同一数据目录只允许一个 server；lock 在 data/app.lock）
npm start -- status                    # 输出实例锁 + /api/health 探测结果（JSON，未运行退出码 1）
npm start -- start --port 9000 --data-dir D:/app-data --plugins-dir D:/app-plugins --workspace D:/work
# 环境变量同样支持：APP_PORT / APP_HOST / APP_DATA_DIR / APP_PLUGINS_DIR / APP_WORKSPACE / APP_WEB_DIST
```

### 自己构建各平台单文件产物（Node >= 26）

```bash
npm run build:sea                              # 只构建当前平台
npm run build:sea -- --all-platforms           # 一台机器打出全部 5 个平台（自动下载对应平台官方 Node 运行时注入）
# 也可指定部分目标：npm run build:sea -- --targets linux-x64,darwin-arm64
# 官方 Node 下载慢时可设镜像（PowerShell: $env:MOOR_NODE_DIST_URL="..."）：
MOOR_NODE_DIST_URL=https://registry.npmmirror.com/-/binary/node npm run build:sea -- --all-platforms
```

产物位于 `dist/`：`moor-darwin-arm64`、`moor-darwin-x64`、`moor-linux-x64`、`moor-linux-arm64`、`moor-win32-x64.exe` 及 `SHA256SUMS`。

### 方式三（免本机上传）：GitHub Actions 云端打包发布

仓库已内置 `.github/workflows/release-sea.yml`，在 Linux `ubuntu-latest` runner 上通过跨平台注入（自动下载各平台官方 Node 运行时）一次性构建全部 5 个平台的二进制，执行类型检查与 Linux 原生启动健康检查，压缩打包（`.tar.gz` / `.zip`）并自动发布到 GitHub Release（不依赖紧张的 macOS runner）：

```bash
# 推送新 tag 自动触发：
git tag v0.1.1 && git push origin v0.1.1

# 或者直接在 GitHub 网页 Actions → Build & Release SEA Binaries → Run workflow，填一个 tag（如 v0.1.0 会覆盖同名产物）。
```

安装脚本 `install.sh` 默认下载体积更小的压缩包（约为裸二进制的 40%）并自动解压、校验 SHA256；若下载源没有压缩包会自动回退到裸二进制。

`GET /api/health` 返回 `{ ok, name: "app", version, pid, uptimeMs, time }`。

首次启动会自动：

1. 检测本机 `magpie` CLI（`MAGPIE_BIN` → 平台常见安装位置 → PATH）；
2. 未安装则在后台自动安装：POSIX 执行 `curl -fsSL https://usemagpie.ai/install.sh | sh`；Windows 会先尝试 Git Bash 中的同一安装脚本，再回退到官方 `magpie-cli-windows-<arch>.exe` 终端版；
3. 网关未运行时执行 `magpie serve` 拉起本地网关；
4. 通过 `GET /v1/models` 拉取用户已启用的模型，供对话与定时任务选择。

## 项目结构

```
packages/
  engine/      @app/engine   —— 纯运行时（微内核 + 八个端口），零 npm 依赖
  protocol/    @app/protocol —— 前后端共享的实体 / 请求 / WebSocket 事件契约
  acp/         @app/acp      —— 内置独立 ACP 多 Agent 组件（profile 自动探测、任务/审批管理、ACP runner、独立多轮对话 ChatManager/持久 worker 会话、Agent 互调、直接工具 API；只依赖 @agentclientprotocol/sdk）
apps/
  server/      Express + ws
    src/infra/              JSON 原子存储、事件总线、错误、单实例锁
    src/http/              应用装配、统一响应与错误映射
    src/ws/                唯一 WebSocket 网关（对话事件过滤、终端消息）
    src/modules/
      acp-chat/            ACP 多轮对话接口与 SQLite 存储：agents / 新建 / 追问 / 停止 / 审批 / turns 分页（不依赖 ChatRuntime/engine）
      acp-viewer/          内置 ACP 只读对话查看器接口：任务列表/详情/审批/子任务（只依赖 AcpComponent，不依赖 ChatRuntime/engine）
      attachments/         附件元数据/预览/OCR 视觉转写、图片内容块与视觉桥组装
      import/              对话导入：pi/claude/codex/agy/opencode/dsh 与导出文本（Markdown/中性 JSONL）
      magpie/              模型供应商与网关：CLI 定位/安装/网关探测、模型与供应商列表、增删测试
      workspaces/          工作区（本地目录 / 远程 SSH）与统一文件系统、路径边界、SSH 连接与 SFTP
      files/               文件读写/目录/重命名/删除/压缩归档/文件夹上传/在资源管理器中显示
      media/               内联媒体读取：GET|HEAD /api/workspaces/:id/media?path=（支持 Range 的字节流，供对话内 <img>/<video>/<audio> 直出）
      conversations/       对话元数据 + 转录（JSONL）读取、分叉、删除
      chat/                ChatRuntime：引擎装配、MagpieTransport（OpenAI 兼容网关）、回合生命周期、收件箱通知触发的续跑
      codemode/            codemode 工具的 QuickJS WASM 沙箱执行器（tools.<name>() 异步桥、console 捕获、超时/取消/输出截断）
      interactions/        待决交互（question）：工具挂起、WS 事件、回答/取消
      subagents/           宿主级子代理管理：独立 PluginHost/AgentSession/转录、嵌套深度、后台完成通知
      links/               对话间交流：list/read/send/start/reply_to_conversation，一信一答、配对回信唤醒与防重
      inbox/               收件箱：未投递通知（后台子代理完成、对话回复）与自动继续
      scm/                 Git/SCM：status / diff / stage / unstage / commit / log / branches / show
      terminal/            PTY 终端（本地 node-pty，SSH 工作区走 ssh2 shell 通道）
      schedules/           croner 定时任务、运行记录、触发对话
      auto/                自动模式：自动任务（章程起草/确认、交接迭代、阶段审计、影子工作区与内部 git、检查运行器、变异反证、最终验收与报告）
  web/         React 19 + Vite（无 UI 框架，原生 CSS 主题变量）
    src/theme.ts           两套内置主题（silk-dark / silk-light）与切换
    src/slots.tsx          顶部 / 底部 / 输入框 / 预览 / 右键菜单等 UI 插槽
    src/display.ts         对话显示模式（普通 / 极简 / 安静折叠 / 安静）与设置持久化
    src/tooltip.tsx        全局自动定位 tooltip（[data-tip]，始终限制在屏幕内）
    src/quiet.ts           安静模式折叠规则（纯函数）+ 设置持久化
    src/markdown.ts        Markdown 渲染（marked + DOMPurify）、代码块高亮/复制（highlight.js）与表格包装；parseMarkdownSegments 输出普通 HTML 段、file 文件块与 mermaid/html/svg/echarts 富媒体块
    src/markdown-blocks.ts 用 marked.lexer 切出显式 ```file / ```mermaid / ```html / ```svg / ```echarts 围栏块（非法/空块回退普通代码块）
    src/echarts-option.ts  ECharts option 的 JSON/JSON5 安全解析（不执行 JS）、字段校验与底部图例布局微调
    src/context-menu.tsx   通用右键菜单（视口内自动翻转、外部点击/Esc/滚动关闭）
    src/features/          chat / acp（独立 ACP 对话 + 只读任务查看器）/ files / scm / schedules / auto（自动任务面板）/ magpie / terminal / import / attachments
    src/plugins/           外部插件前端宿主（ClientRuntime、PluginLoader 快照 reconcile、CombinedSlotProvider、命令式插槽隔离挂载）
    src/components/        TopBar、Sidebar、StatusBar、Dropdown、Modal、selectors（ProjectSelect / ModelSelect）、工作区对话框、文件预览、右侧文件树等
docs/          开发文档：common-components.md（通用组件清单）、design-philosophy.md（设计思路与不变量）、project-outline.md（按功能定位代码）、dev-conventions.md（临时文件/脚本/截图放置与清理公约）、README.md（索引）
design/        新功能设计文档目录（模板见 design/README.md，新功能动手前先写这里）
scripts/       长期保留的可运行脚本（scroll-stability-e2e.ts、acp-conversations-e2e.ts 等）
data/          运行时数据（gitignore）：app.db（SQLite，保存全部业务数据）；旧 JSON/JSONL 首次启动自动迁移并归档
.tmp/          开发临时草稿区（gitignore）：临时脚本、截图、隔离验证数据；用完清理
```

> 开发前请先读 [docs/README.md](docs/README.md)：先在 `docs/common-components.md` 查有没有现成组件（如 `ProjectSelect` / `ModelSelect`），遵守 `docs/design-philosophy.md` 的分层与不变量，按需在 `design/` 写设计文档，临时测试数据/脚本/截图按 `docs/dev-conventions.md` 放置并在收尾时清理，并同步维护 `docs/project-outline.md`。

### 架构约定

- **依赖方向单向**：`web → protocol`；`server/modules/* → protocol、engine（仅 chat）、acp（仅 chat/subagents/settings 适配）、其他模块的 index.ts`；`engine → Node 内置模块`。
- **模块不互相 new**：所有依赖在 `apps/server/src/start-app.ts` 的 `startApp()`（装配组合根，`close()` 可回收全部资源且不 `process.exit`）注入，`apps/server/src/main.ts` 为薄 CLI 壳；内置 ACP 组件 `new AcpComponent({ dataDir: data/acp })` 后注入 `ChatRuntime`、`SubagentManager` 与设置页工具清单；独立查看器模块 `modules/acp-viewer/` 只接收 `AcpComponent` 的只读方法（`listTasks` / `getTask` / `listApprovals`），独立对话模块 `modules/acp-chat/` 只接收对话方法（`listProfiles` / `listChats` / `getChat` / `createChat` / `sendChatPrompt` / `cancelChat` / `respondChatApproval`），两者都不依赖 `ChatRuntime`、`ConversationsService`、`@app/engine`、`@app/protocol` 或 WS 事件总线。
- **内置 ACP 不走 MCP**：App 与 `@app/acp` 之间是进程内直接调用，源码关系只有 `createAcpToolsPlugin`（`modules/chat/runtime-support.ts`）把 8 个 `acp_*` 工具注册进引擎 `ToolRegistry` 并转发当前工作区 `defaultCwd`。组件私有的 Delegate MCP 仅注入给 ACP worker 进程用于 Agent 互调，不注册到 App 的 MCP 服务器，也不出现在设置 → MCP 服务器。
- **会话工具装配单源**：每轮会话的引擎插件列表统一由宿主 `modules/tools/session-toolset.ts` 的 `buildSessionToolset` 装配（平台、只读/禁用/审批守卫、宿主工具组、`tool_search`/`codemode`/`compact_context`）；主对话经 `modules/chat/turn-toolset.ts` 的 `buildChatTurnToolset`，子代理与自动会话复用同一装配器，设置「工具」目录 `modules/tools/catalog.ts` 用桩回调走同一路径（`chat/turn-toolset.test.ts` 漂移守卫确保目录 = 主对话核心工具集）。按需策略统一由 `resolveDeferredPolicy` / `buildSessionToolPolicy` 派生；engine 插件仍为编译期内部契约，不改变引擎零依赖/八端口，也未引入第三方插件加载器。
- **会话宿主配置单源**：`modules/chat/session-config.ts`（`resolveSessionRuntime` / `buildSessionContextHooks` / `createHostAgentSession`）统一 AgentSession 构造、上下文压缩阈值与重试；`modules/prompts/session.ts` 的 `prepareSessionPrompt` 统一 profile/工作区提示词段/skills/记忆段（主对话、子代理、自动会话、设置提示词预览共用）；`modules/chat/host-approval.ts` 的 `createHostApprovalPlugin` 统一交互式询问与无人值守拒绝审批。另：工具展示元数据在 `apps/web/src/features/chat/tool-meta.ts`（`tool-meta.test.ts` 与引擎内置工具清单对齐）；WS 频道作用域在 `apps/server/src/ws/delivery.ts` 的 `SERVER_EVENT_SCOPE` 穷举登记。
- **codemode 工具（批量调用工具）**：引擎插件 `packages/engine/src/plugins/codemode.ts` 只定义 `codemode({ code })` 工具契约与内层工具转发（保持零 npm 依赖）；真正的 QuickJS WASM 沙箱在服务端 `modules/codemode/runner.ts`（`quickjs-emscripten` 仅为 `@app/server` 依赖）。脚本以 async 函数体执行，可 `await tools.<name>(args)` 批量/并行调用工具、处理结果后 `return` 汇总；内层调用走同一 `ToolRegistry` 策略与中间件（只读/停用/审批/权限守卫均生效），支持超时中断、取消、内存/栈限制、输出截断与 `console.*` 捕获。主对话、子代理与设置 → 工具目录都注册同一插件。
- **引擎只认端口**：`ModelTransport`、`ExecutionBackend`、`ToolRegistry`、`PromptComposer`、`TranscriptStore`、事件流、`Clock/Id`。
- **外部插件桥接而非平行框架**：外部插件放在 `<dataDir>/plugins/<id>/`（`manifest.json` + 单文件 ESM `server.mjs`/`client.mjs`），默认 opt-in 不启用；启用状态在 `<dataDir>/plugins-state.json`，业务数据在 `<dataDir>/plugin-data/<id>/`（删除代码目录保留数据）。`packages/plugin-sdk` 仅含类型与 `defineServerPlugin`/`defineClientPlugin` 辅助函数（对 `@app/protocol` 仅 `import type`）；契约 Zod schema 在 `packages/protocol/src/plugin.ts`（类型 `z.infer` 单源推导）。服务端 `modules/plugins/` 只做「发现 → 校验 → 激活 → 副作用登记 → 回收」，能力通过 `SessionBridge`（挂进会话 `ToolRegistry` 与每会话 `PromptComposer`，工具全名 `plugin__<id>__<name>`）、Express `/api/plugins/:id/hooks`（精确匹配 + 同源 Origin 校验）、`host-facade.ts`（仅按 `permissions` 挂载域，`contributes` 强白名单只管 `tools/commands/slots`）复用既有服务；`instance.guardDispose` 收口幂等与迟到清理。前端以 `GET /api/plugins` 快照 reconcile 为唯一真源（WS `channel:"plugin"` 的 `lifecycle` 仅作防抖失效信号，`requestSeq` 防乱序，`?e=<epoch>` 破缓存），插槽通过 `CombinedSlotProvider` 与 `ext:<pluginId>:` 前缀合并，命令复用 `composer-registry`（拒绝覆盖内置同名命令）。**注意：仓库里的插件源码目录（如 `plugins/qq/`、`examples/plugins/*`）不是运行位置**——Moor 只加载 `<dataDir>/plugins/<id>/`，安装（`POST /api/plugins/install` / 设置 → 插件「安装插件」）只是把目录**复制**过去；重载/启用只重读该副本，改完源码要先停用 → 重新安装（或手动复制覆盖）→ 重载。详细设计见 `design/2026-12-25-plugin-system.md`，开发示例与构建见 `examples/plugins/`（`node examples/plugins/build.mjs` 打包，设置 → 插件 页面安装/启用/重载；E2E 运行 `npx tsx scripts/plugins-e2e.ts`）。
- **不用 pi-ai**：`packages/engine` 已移除 `PiAiTransport` 与 `@earendil-works/pi-ai` 依赖；模型请求全部由 `chat/magpie-transport.ts` 直接访问 magpie 网关的 `/v1/chat/completions`（流式 SSE、工具调用、推理内容、用量统计）。
- **SQLite 是事实源**：全部业务数据保存在 `data/app.db`（`node:sqlite`，WAL）；对话/子代理转录以树形条目存在 `transcript_entries`，图片按内容寻址存 `blobs`，会话列表/分页/状态栏统计/全文搜索均走索引化 SQL；每轮对话用短生命周期 `AgentSession` 通过 `SqliteTranscript` 实现 `TranscriptStore` 端口，进程重启不丢历史。旧 `data/*.json` 与 `*.jsonl` 首次启动自动事务迁移并归档到 `data/legacy-json-<时间>/`。
- **存储命令 / 备份**：`npm start -- migrate` 显式执行一次性旧数据迁移，`npm start -- backup` 通过 `VACUUM INTO` 在 `data/backups/` 生成一致性备份；SQLite schema 版本与转录版本均 fail-closed。ACP 多轮对话持久化在 `data/app.db`（`conversations(kind='acp')` + `acp_turns` + `acp_approvals`，旧 `data/acp/chats.json` 首次启动自动迁移并改名 `chats.json.migrated`），ACP 一次性任务账本仍在 `data/acp/`，SSH 主机指纹仍在 `data/known_hosts.json`。

## 界面与交互

- **两套内置主题**：`Pure Flow · Silk Dark`（纯流 · 丝滑暗色）与 `Pure Flow · Silk Light`（纯流 · 丝滑亮色），沿用原项目主题 token（翡翠强调色、玻璃拟态顶栏/底栏/面板、径向渐变背景）。主题切换按钮在左侧栏底部工具行，点击即时切换并持久化到 `localStorage`；终端配色随主题切换。
- **版式与质感**：沿用原版 Flow 主题的排版和组件细节——正文 `14px / 1.6`、字重基线 `500`（图标墨色用 `--icon` 近白/近黑，Lucide 描边 `1.9`）、消息行高 `1.62`，内容列与输入框最大宽度 `860px`，输入框 `18px` 无边框圆角 + 多层柔和阴影与聚焦光圈，菜单/弹窗使用 `blur(22px) saturate(150%)` + 分层阴影，默认左右侧栏 `240px`、顶栏 `44px`、状态栏 `20px`、滚动条 `6px`；左侧项目列表为扁平分组标题（细线分隔、当前项目淡强调底色），保持行高与图标/文字列对齐。对话流额外使用统一的左侧悬挂轨道（`--chat-rail: 18px` + 光学补偿 `--chat-optical: 2px`）：用户竖线、H2 / 引用竖线、列表 marker、待办复选框落在轨道轴（`x = 0`）；所有正文、列表项正文、引用正文、胶囊以及整宽块容器（普通模式工具 / 思考卡片、极简展开的工具 / 思考 / 报错 / 子代理面板、错误条）的左边框都从同一条正文轴（18px）开始，不向左外扩；极简展开面板用抬升表面（`--bg-elev` + 边框 + 阴影）+ 更醒目的标题、状态 / 耗时胶囊、激活标签与打开态胶囊高亮来突出（不加左侧装饰竖条）；圆角胶囊行与行首行内代码向左微调 2px 抵消圆角内缩。规则只作用于消息作用域，文件预览等独立 `.md-body` 保持原排版（设计见 `design/2026-12-19-chat-left-rail-optical-alignment.md`）。
- **自动任务（自动模式）**：左侧栏底部工具行「自动任务」图标（`workflow`）打开自动任务面板（`features/auto/AutoRunsView.tsx`）。输入目标 + 可选参考文档 + 工作区 + 模型后，只读的规划会话先起草**章程**（目标、约束、验收检查、阶段列表、预算）；人确认（可在确认前直接编辑章程 JSON）后开始运行。宿主循环每次迭代开一个新的执行会话（看不到上一次聊天，只看确定性组装的提示词：目标/约束、当前阶段、检查现状、上一轮交接单、人工留言与回答），结束后提交到**影子工作区**（`<dataDir>/auto-runs/<runId>/work`，带独立内部 git 仓库）并由宿主独立运行当前阶段检查（结构化判据：`cmd` + reporter JSON 用例数 / `successMarker`，或静态 `expect` 断言）；阶段检查全绿触发独立的只读**审计会话**（只看目标、阶段原文、diff 与检查证据，返回 `met` / `not_met` / `needs_human`），`met` 后冻结该阶段的检查文件哈希并打 tag 进入下一阶段；全部阶段完成跑 `done` 检查 + 终局**变异反证**（改坏实现→检查必须红→还原→必须绿；都由宿主在干净提交上执行）+ 终局审计（advisory），产出交付报告（最终检查、反证结果、待复核项、成本、影子路径与 `git diff` 命令）。真实工作区全程不被修改，交付后由人审阅 diff 并应用。人只在三处出现：确认章程、回答问题卡（阻塞问题暂停；非阻塞问题带可回退默认值继续，可事后改答）、收尾审阅。运行面板是**对话流布局**（方案 C，`features/auto/AutoRunsView.tsx` + `styles/47-auto.css` 的 `.auto-c-*`）：左侧任务栏（状态图标 + 目标两行 + 工作区/时间、按今天/更早分组、搜索过滤）；右侧主区自上而下是目标（反引号路径渲染为行内代码）、阶段进度胶囊（每阶段一段进度条 + 标签）、预算用量行（tokens / 总时长 / 迭代 / 阶段迭代，口径与服务端 `tokenTotals` / `activeWallClockMs` / 预算检查一致，达到或超过上限变琥珀色）、待确认时默认展开的章程摘要（目标/约束/预算/阶段/验收检查，可在头部或底部救援条打开 JSON 编辑，保存刷新冻结哈希、不自动继续）、基线检查、已回答问题折叠；每个迭代是一条带角色头像的线程消息（执行/审计/规划；状态 pill、耗时与 token、错误/交接单摘要正文，「交接单详情」「审计意见」「检查结果」行内折叠，检查行可展开输出），「查看会话」就地展开共享的 `features/chat/TranscriptStream.tsx` 转录（按普通对话消息组件渲染，并跟随当前对话显示模式：普通完整卡片 / 极简胶囊 / 安静折叠与安静；运行中的会话每 2 秒刷新实时快照）；底部固定 dock：预算暂停/其它暂停/待回答时显示救援条（预算暂停为琥珀色「突破上限并继续」+「编辑章程（预算/超时等）」，「继续运行」对应用户暂停/待回答；待确认显示「确认章程并开始」+「编辑章程（JSON）」），紧接着是留言输入（Enter 发送；运行中注入当前执行会话，空闲时进入下一轮），已完成显示「任务已完成」条 + 复制审阅命令，失败/已取消/起草中显示对应状态条；头部保留状态/工作区/阶段/章程版本/运行 ID 与刷新、暂停、编辑章程、取消、丢弃操作；交付报告在 done 时置顶，其它状态放在时间线之后。安全与止损：危险 shell 命令在执行会话里直接拒绝（不挂起审批）；只允许本地工作区；检查命令禁止安装依赖/联网下载/破坏性操作，使用继承自 App 进程的完整全局环境变量与硬超时；连续 3 次迭代无改善或失败/审计未通过次数达上限/预算耗尽会暂停并出问题卡；冻结验收文件被改动会暂停并让人选择还原/接受/停止；进程重启会中止在飞迭代、提交残留改动并自动恢复运行中的任务。**限制默认值集中在 设置 → 自动任务**（`settings.auto`：每阶段迭代上限 / 总迭代上限 / token 预算 / 总时长 / 每阶段审计重试上限 / 单轮执行超时 / 章程起草超时 / 阶段审计超时 / 单条检查超时，以及「**起草完章程后自动确认并开始运行**」开关 `autoConfirmCharter`（默认关；开启后起草且校验通过即自动执行与人工确认相同的确认流程，跳过首次章程确认；阶段 `review:"ask"` 确认/预算/弱判据/错误问题卡仍会暂停等人）、「**完成后自动应用到工作区**」开关 `autoApply`、「**应用成功后自动接续下一任务**」`autoNextTask`、「**应用成功后自动推送并创建 PR**」`autoPush`（仅 git 工作区：推送 `auto/<id>` 到 `origin`，并用本机 `gh pr create` 创建 PR；失败只记在 `run.apply.push` 不影响本地应用；没有 origin 或 gh 时在报告里说明）与「**应用成功后清理影子工作区**」`cleanupAfterApply`（删除 `data/auto-runs/<id>/work`，`run.apply.cleanedAt` 记录；撤销仍可用分支/备份），含恢复默认；`autoApply` 默认关闭，开启后任务到达 `done` 且终局审计 `met` 时自动执行同一套应用流程——漂移/干净检查、真实工作区复验、失败自动回滚，未通过时在 `run.apply` 记 `failed/rolled_back` 与原因；`autoNextTask` 默认关闭，开启后应用成功时若收口交接单的 `nextSteps` 非空，自动用 `deriveAutoNextGoal` 拼出接续目标（`接续「上一目标摘要」的后续工作：步骤…`）新建下一任务（沿用工作区/参考文档/模型，正常起草章程并停在待确认，不自动运行），并把新任务 ID 记进 `run.apply.nextRunId`；交付报告里也始终有「**用下一步建议新建任务（可先修改）**」按钮，点击会带着下一步建议、工作区、参考文档和模型预填新建视图）；新章程省略 `budget` 时按它填充，起草提示词也会显示这些默认值；已有任务的预算写在各自章程里，可在任务头部的「编辑章程（预算/超时等）」里改（头部吸顶，暂停横幅里也有同样入口）。**单轮时间上限**默认 60 分钟（`budget.iterationTimeoutMin`，1–240）；上限前约 90 秒宿主会向会话注入「尽快收尾并写交接单」的提醒，执行提示词里也会写明本轮时间上限；真的超时则该轮记为「已中止」并把未完成改动保存为 wip 提交（错误信息带上「下一轮继续」提示），下一轮自动接着做，不会丢进度。**突破上限继续**：因预算/迭代上限暂停时出现「突破上限并继续」按钮（`POST /api/auto/runs/:id/boost-resume`，`resume` 遇到预算暂停也走同一逻辑），自动把已达到的上限（token 翻倍且至少超出当前用量 100 万、总时长翻倍且至少多 120 分钟、总迭代/阶段迭代加余量）抬高、`charterRev+1` 并继续运行。**失败可恢复**：内部错误/进程崩溃留下的 `failed` 任务可在底部状态条点「继续运行」（`resume` 也接受 `failed`；runner 启动前把遗留的 `running` 迭代记为「已中止 · 上次运行中断」并把残留改动存为 wip 提交，再开始下一轮）。**报错不中断（交给下一轮自行修复）**：宿主内部错误（提交失败、影子/git 异常、会话驱动抛错等）不再直接把任务置为 `failed`——宿主先做确定性修复（清理 Windows 保留名条目、删除遗留 `.git/index.lock`、把残留改动存为 wip 提交），把出错迭代标为失败（错误发生在两次迭代之间时记一条 `system` 角色「系统错误」时间线，UI 标「已记录」），然后继续运行；下一轮执行提示词带「上一轮被中断」+ 错误原文并明确要求先诊断处理再继续当前阶段。连续 3 次失败/出错才暂停出问题卡（「继续重试（带上报错进入下一轮）」会开启新的失败窗口，重置连败计数，不再像旧版那样立刻再次暂停）。最终验收在 2 轮自动收口迭代后仍未全部通过时也不直接失败，而是暂停出「最终验收未通过」问题卡（继续会重置自动收口次数）。**阶段确认卡**：章程里标记 `review: "ask"` 的阶段完成（审计 met、检查冻结）时暂停为 `needs_input · confirm_milestone` 并创建阻塞问题卡「阶段 Mx 已完成，是否继续下一阶段 My？」（「确认并继续下一阶段」/「停止运行」）；旧任务里只有暂停状态没有问题卡的，服务启动 `init` 会自动补一张。**一键应用到工作区 / 撤销**：done 后底部状态条和交付报告里提供「应用到工作区」（`POST /api/auto/runs/:id/apply`），不用再自己跑 git 命令——先逐文件核对真实工作区仍是任务启动时的基线并确认没有未提交改动（git 工作区）；git 工作区自动建 `auto/<short>` 分支应用补丁、在真实工作区重跑 `done` 全部检查、只提交改动路径（失败自动切回原分支删分支并恢复文件）；非 git 工作区先把被覆盖文件备份到 `data/auto-runs/<id>/apply-backup-*` 再写文件，复验失败自动恢复；「撤销应用」（`POST /api/auto/runs/:id/undo-apply`）切回原分支并删除自动分支，或从备份恢复原文件。**Windows 保留文件名防护**：MSYS bash 的 `2>nul` 会生成名为 `nul` 的真实文件，git for Windows 无法索引（`git add -A` 报 `unable to index file 'nul'`）；`shadow.ts` 在提交前删除 `nul/con/prn/aux/com1-9/lpt1-9`（含扩展名及结尾点/空格）这类条目并写入 `.git/info/exclude`，`git status` 也忽略它们，`copyTree` 不复制这类文件；Windows 下执行提示词提醒用 `/dev/null` 而非 `> nul`。**静态断言 `expect.notContains`**：验收检查的 `expect` 支持 `contains` / `notContains` / `jsonPath` 三选一（`notContains` 用于“文档不再保留旧内容”这类检查，静态断言自动跳过变异反证，不会像 C8 那样被误判 `too_weak`）。数据表 `auto_runs / auto_milestones / auto_iterations / auto_questions / auto_sessions / auto_evidence / auto_frozen` 随 SQLite schema v2 增量迁移创建；WS 事件通道 `auto`（`changed`）；API 见 `docs/project-outline.md`。设计见 `design/2026-12-17-auto-mode.md`。
- **顶部 / 底部插槽**：`apps/web/src/slots.tsx` 提供具名插槽（`topbar.primary`、`topbar.menu`、`bottombar`、`composer.actions`、`message.actions`、`file.preview.toolbar`、`rightpanel.tabs`、`contextmenu.file`、`contextmenu.message` 等），条目带 `align`（start/center/end）与 `order`；底栏左侧保留连接状态、生成中状态与对话模式文字（不带前缀/冒号）；右侧显示当前对话统计，**精简为图标 + 数据、不显示文字标签**：仪表图标=上下文占用百分比、秒表图标=首字延迟、闪电图标=输出速度（`/s`）、数据库图标=缓存命中率；悬停对应图标可看完整口径与精确数值（无用量/旧数据缺少计时时显示 `--`）；版本号、工作区、模型、路径、magpie 状态、对话数等重复或冗余信息仍不显示。**顶栏极度精简**：去掉 logo、模式切换与所有功能按钮，左侧保留两个侧栏折叠图标按钮（左侧栏、右侧面板），右侧是后台任务徽标与「更多」下拉菜单（`⋯`）；左侧栏底部工具行保持**紧凑图标按钮**：定时任务、自动任务、归档、设置、主题切换（不再有「工作区」「模型供应商」两行）；ACP 任务列表作为可折叠分组显示在左侧对话列表顶部。**模型供应商移入设置弹窗的「模型供应商」分类**；打开项目用「新建对话」行的文件夹按钮或输入框里的工作区芯片。
- **对话分析**：顶栏「更多」菜单里的「对话分析」项，打开当前对话的分析弹窗（纯前端从转录派生，不改服务端）：顶部 8 张总览卡片（总耗时 / 模型耗时 / 工具耗时 / 缓存命中率 / 平均首字 / 平均速度 / 上下文峰值 / 总花费）；**分段柱状时间线**（每轮一柱，按最长一轮缩放，分段为 首字延迟 · 生成输出 · 工具执行 · 准备/空档，工具段按工具排名配色、并行批次带斜纹、失败段变红，悬停 `data-tip` 看耗时/步号/token，点击选中显示详情）；**工具统计**（各类型工具墙钟耗时横向柱 + 调用次数，耗时构成环图：首字/生成/工具/空档）；**指标时间线**（按模型步推进的折线，标签切换：花费额度累计、缓存命中率、响应速度、首次响应时间、上下文占用，步数多时带缩放条）。工具耗时由 `tool_result` 时间戳差分估算（并行只读批次按墙钟均分），历史消息缺少计时时相应区块降级为「暂无数据」（设计见 `design/2026-12-30-conversation-analysis.md`）。
- **对话显示模式**（顶栏不再有模式切换，只在底部状态栏左侧显示纯文字模式名——`普通` / `极简` / `安静折叠` / `安静`，不带「模式：」前缀与冒号；点击文字向上弹出菜单切换，持久化到 `localStorage`）：
  1. **普通**：思考过程、工具调用（参数 + 结果）以全宽卡片显示在对话流中，卡片可折叠展开；只有找不到对应工具调用的孤立 `tool_result` 才单独成卡（标题显示工具中文名与行数，不再截取输出首行）。
  2. **极简**（默认）：用户消息为左侧强调色竖线引文，助手回复为无卡片纯正文（Markdown）；思考与工具调用收成**自适应宽度的内联胶囊**（如 `ls 251ms ✓` `read 202ms ✓` `思考`），同一行自动换行排列，胶囊上显示状态符号与调用耗时（运行中实时计时），点击胶囊在下方展开结构化的参数与结果详情。
  3. **安静折叠**：每轮只保留用户消息与最终文本回复（错误消息仍保留），其余中间过程折叠为一行「已隐藏 N 条中间过程 · 工具名」；**安静** 则在原处只保留 12px 可点击间隙，悬停显示 `···`。流式输出期间只展示正文与一行「正在思考…/正在执行工具…」。
- **消息操作**：用户消息支持「重问」「编辑并重问」「分支」「复制（Markdown / 纯文本）」；助手消息支持「分支」「复制（Markdown / 纯文本）」。重问/编辑并重问会回卷转录到该用户消息之前再重新执行本轮（`POST /api/conversations/:id/messages/:entryId/reask`）；分支从该条消息的转录条目分叉出新对话（`POST /api/conversations/:id/fork { leafId }`）。
- **正文文件展示块（`file`，显式选择而不是自动链接）**：助手正文不再按内容猜测把行内代码变成链接（`` `README.md` ``、`` `src/App.tsx` ``、`Promise.all` 等普通提及只保持行内代码样式）。需要向用户展示可预览文件时，模型按系统提示词的固定「文件展示块」段输出围栏代码块：
  ````markdown
  ```file
  apps/web/src/features/chat/MessageItem.tsx
  README.md
  ```
  ````
  每行一个路径（支持工作区相对路径、绝对路径、`~/...`，多条渲染为一组文件卡片；也兼容行内代码包裹、`- ` 列表前缀与 `:行号`/`#Lx` 后缀）。`markdown-blocks.ts` 切出文件块，普通 Markdown 仍经 marked + DOMPurify；`MarkdownBody`/`FileBlockCard` 用卡片展示文件图标（按类型）、文件名、所在目录、扩展名标签，点击后在右侧边栏用同一个内联预览打开（`previewFileInSidebar`，裸文件名/部分相对路径仍由工作区唯一后缀匹配兜底，`~/...` 展开到宿主机 home；多个同名或不存在才报错）。空块/非法内容回退为普通代码块不丢内容；文件预览里的 Markdown 也使用同一套渲染（卡片为静态）。本地相对 Markdown 链接（如 `[入口](apps/web/src/main.tsx)`、`file://` 链接）仍可点击预览，外部 http/https 链接保持普通链接行为。样式在独立模块 `styles/45-file-blocks.css`，使用主题 token 与 Lucide 图标。

- **对话内媒体直出（图片 / 视频 / 音频，不需要二次点击）**：`file` 块里的媒体文件直接在消息流里呈现——图片全幅显示（点击只放大，`LightboxOverlay`），视频/音频渲染原生 `<video controls playsinline preload="metadata">` / `<audio controls>` 播放器，点播放键即可播并支持拖动进度；正文里的 `![](本地路径.png)` 同样内联显示。媒体判定与 URL 拼装在 `apps/web/src/features/chat/media.ts`（`mediaKindOfPath` / `workspaceMediaUrl` / `rewriteLocalMediaImages`，前端测试 `media.test.ts`、`FileBlockCard.test.tsx`）；字节由服务端新模块 `apps/server/src/modules/media/` 提供：`GET|HEAD /api/workspaces/:id/media?path=`，支持 `Range`（206 / 越界 416 / `Accept-Ranges: bytes` / `nosniff`），本地按区间 `createReadStream`、SSH 走 SFTP 按偏移读取（单次远端读上限 8MB），路径越界走既有的 `resolveLocalInside` / `resolveRemoteInside` 守卫。媒体字节不进转录也不进 `blobs`（消息里只留路径），文件缺失或浏览器解不了该编码时（`onError`）自动回退成原来的文件卡片行；预览面板 / 文件管理器里的媒体行为不变。提示词 `file-cards` 段已说明图片/视频/音频会在对话内直接呈现，模型仍只需写 `file` 块。样式在 `styles/45-file-blocks.css` 的 `.md-media-*`。
- **正文排版美化与富媒体展示块（`mermaid` / `html` / `svg` / `echarts`）**：正文重写了标题（h1 底线、h2 左侧强调条）、段落、强调、引用（强调色左边线 + 渐变底色）、有序/无序列表（强调色标记）、任务列表（自绘强调色勾选框）、行内代码、圆角滚动表格（表头底色、斑马纹、行悬停）、分隔线、图片、`details` 与 `kbd` 的排版层次，全部走两套主题 token；普通围栏代码块用 highlight.js 按语言高亮，带语言标签与「复制」按钮；外部 http/https 链接自动新标签页打开。除 `file` 外，模型还可以按系统提示词固定「富媒体展示块」段（`rich-blocks`，位于 `file-cards` 与工作区声明之间）输出三类顶层围栏块：
  - ```` ```mermaid ````：流程图、时序图、状态图、类图、ER 图、甘特图、饼图等。首次出现时动态 `import("mermaid")` 懒加载（独立分包，不增加首屏体积），`securityLevel: "strict"`，颜色读取当前主题 token 并在切换主题时自动重渲染；支持「图表 / 源码」切换、复制源码、全屏放大查看；语法错误或流式输出中的半截图表显示错误条并回退展示源码，闭合后自动恢复。
  - ```` ```html ````：自包含 HTML 片段（内联 CSS/JS），在 `sandbox="allow-scripts allow-forms allow-modals"`（无 `allow-same-origin`、无顶层导航/弹窗权限）的 iframe 中渲染为可交互预览；支持「预览 / 源码」切换、复制源码、全屏放大，预览区域可纵向拖动调整高度（默认 300px、最高 80vh）。
  - ```` ```svg ````：独立 SVG 文档，在 `sandbox=""` 的 iframe 中居中缩放预览（默认 220px 高，可拖动调整/全屏/源码切换）。
  - ```` ```echarts ````（兼容 `echart`）：ECharts 数据图表（柱状、折线、饼图/环形、散点、雷达、仪表盘、热力图、漏斗、桑基、K 线等常用图表与组件）。块内写纯 JSON 或 JSON5 的 option（容忍单引号、无引号键、注释、尾逗号与 `option = {...}` 包装），**不做 JS 求值**——`formatter` 等函数会被拒绝并显示错误条 + 源码。首次出现时动态 `import()` 懒加载 echarts 分包；配色/坐标轴/图例/tooltip 等读取当前主题 token，切换主题自动重建图表，容器尺寸变化（含拖动高度、侧栏宽度）自动 `resize()`；支持「图表 / 源码」切换、复制源码、全屏放大 Modal、下载 PNG；预览区默认 360px 高且可纵向拖动；默认底部图例与过小的 `grid.bottom` 会自动留出空间避免重叠。
  四类块共用 `.md-rich` 卡片头（图标、标题、切换标签、放大与复制按钮），空块/非法围栏回退普通代码块；只识别顶层围栏（与 `file` 一致）。渲染组件在 `features/chat/{RichBlocks,EChartsBlock}.tsx` 与 `RichShared.tsx`，option 解析在 `echarts-option.ts`，富媒体块与代码卡片样式在独立模块 `styles/46-rich-blocks.css`，复制工具统一在 `clipboard.ts`。
- **流式跟随滚动**：对话输出增长时默认跟随到底部（`useStickyScroll` 用 `ResizeObserver` 观察内容层与滚动容器，覆盖流式正文/思考、工具与思考卡片、图片、mermaid/echarts 富媒体块、窗口与侧栏尺寸变化；`.chat-scroll` 禁用 `overflow-anchor`；`resolveScroll` 记录上次 `scrollTop`，跟随态下内容增长造成的异步滚动事件会继续重钉而不会误判离底）；一旦用户向上滚动（滚轮/滚动条/触摸/按键，哪怕仍在 24px 内）就立即停止自动回底，可以自由查看历史；向下滚回底部 24px 内恢复跟随；离开底部时显示悬浮「回到底部」按钮（`ScrollJumpButton`，默认隐藏，仅指针靠近按钮附近或键盘聚焦时显示，点击立即回底并恢复跟随）；按钮始终紧贴输入区停靠栈顶部——没有任务/问卷等停靠项时贴输入框，有任务清单/提问/审批/收件箱或未来停靠项时贴最上层停靠项；`.inputbar-dock` 空栈零高度，最后一条消息与停靠栈/输入框之间只留约 8px；切换对话、发送消息、重问或子代理追问会重新回到底部。主对话、子代理对话与实时思考块共用这一套 hook。
- **滚动稳定性测试**：`npm run test:scroll` 使用无额外依赖的 headless Chrome（CDP）启动真实服务与临时 SQLite 长对话，验证向上加载更早分页、异步图片/富媒体高度变化、阅读历史时底部流式增长、跟底流式滚动与回合结束等场景下视口锚点不跳动；纯函数锚点计算见 `features/chat/useStickyScroll.test.ts`。
- **长对话与多图渲染优化**：对话流默认只挂载最近 80 项（顶部「显示更早的 N 条消息」按块前插并保持当前阅读位置）；流式 delta 按动画帧合并刷新；历史消息/流式正文/富媒体块使用 memo、LRU Markdown 缓存、`content-visibility: auto` 与接近视口才渲染的懒加载；用户图片不再随对话详情 JSON 内联 base64，改为按条目懒加载原图（`GET /api/conversations/:id/entries/:entryId/images/:index`），避免大量图片导致首屏和每次刷新卡顿；未变化的会话摘要与转录图片按文件版本缓存。
- **通用选择器**：模型选择与思考强度合并为一个通用 `ModelSelect` 组件（聊天输入框里显示「模型名 · 思考 级别」，同一弹层内选择模型与 `关闭/极简/低/中/高/极高`，当前模型不支持思考时给出提示；弹层里只有模型列表滚动，思考强度芯片固定在底部始终可见，选顶部模型后不用再滚到底部）；项目选择使用通用 `ProjectSelect`（列出所有已打开项目及路径，远程 SSH 项目带 `SSH` 徽标，本地项目不带标签）。聊天输入框与定时任务表单都用这两个组件（见 `docs/common-components.md`）。
- **工具与思考详情（含耗时）**：普通模式与极简模式中展开工具详情时，顶部显示状态（调用中/已完成/执行失败）与**调用耗时**（`263ms` / `1.23s` / `1m 5s`），下方分「参数」「结果/错误」两段：等宽代码块、行数/字数统计、一键复制按钮；**参数、结果与思考正文限制最大高度**（普通模式 240px、极简内联卡片 200px，超出在块内滚动，避免长输出/长思考把卡片撑得很高；「复制」始终复制完整文本，独立 `tool_result` 卡片最大高度 280px），思考详情显示字数、行数与复制按钮，正文以可读排版滚动显示。调用耗时在流式期间由 `tool_exec_start → tool_exec_end` 实时计时（思考也实时计时），历史记录用 tool_result 时间戳 − assistant 消息时间戳估算；普通模式卡片头部与极简胶囊上都直接显示耗时。**极简模式内联展开**：展开的详情卡片是一个全宽块（`.capsule-flow > .capsule-body`），紧跟在所属工具/思考胶囊的正下方，多个同时展开时各自穿插在自己的胶囊下面并自动换行，不再全部堆在整行胶囊末尾。**详情美化（工具与思考）**：参数区按工具类型展示——`bash`/`bg_task(start)` 命令渲染为带 highlight.js 高亮的 shell 代码块并附带 `cwd`/`timeout`/`name` 等参数芯片，`edit` 的 `oldText → newText` 渲染为红删绿增的紧凑行级 diff，`write` 的 `content` 按目标文件扩展名高亮展示，其余工具的参数 JSON 使用语法高亮；`read`/`write`/`edit`（以及 `patch`/`apply_patch`/`view_image`）详情头部显示「预览文件」按钮，点击复用 `onPreviewFile` 在右侧栏打开文件预览；参数区「复制」按钮对命令/写入内容复制对应文本（其余复制 JSON）。失败的工具调用（含独立 `tool_result` 卡片与极简模式胶囊/独立结果胶囊）会**自动展开一次**错误详情，用户手动收起后不再弹出。复制按钮（参数/结果/思考遮罩）成功时切换为绿色 `已复制` 状态并带对勾缩放微动效。普通模式「思考过程」卡片默认折叠，头部摘要显示字数与行数；展开后的长思考（超过 8 行或 520 字）默认以渐隐遮罩截断，显示「展开完整思考（N 行 · M 字）」按钮，展开后可「收起」或在限高内滚动；极简模式思考详情同样应用该折叠规则。纯函数（命令/预览路径/写入内容/参数芯片提取与 LCS 行级 diff、超大片段回退）集中在 `features/chat/tool-detail.ts` 并附 `tool-detail.test.ts`。**第二批：参数/结果分栏与结构化结果**——工具结果存在时参数与结果改为「参数 / 结果（失败为红色错误）」分栏切换并显示类型与 `N 行 · M 字`，右侧复制按钮复制当前分栏内容，失败结果出现时自动切到错误分栏；结果按类型渲染：`bash` 等命令输出为终端视图（stderr 标记与红色 stderr 行、`[timed out]`/`[aborted]` 警告色），unified diff（`apply_patch`、`git diff` 输出）为红删绿增 + hunk 行视图，`read` 为从 `offset` 起算的行号 + 语法高亮代码，`grep` 按文件分组（路径与命中行可点击在右侧预览文件），`find` 为可点击文件列表，JSON 自动美化高亮、扁平对象数组渲染为表头吸顶/斑马纹/数字右对齐的表格，其余回退文本；长结果默认只显示前 12 行并提示剩余行数，提供「展开全部 / 仅看末尾 / 显示开头」切换（复制始终为完整结果）。结果检测/窗口纯函数在 `features/chat/tool-result.ts`（+ `tool-result.test.ts`），展示组件在 `features/chat/ToolResultView.tsx`，样式仍在 `styles/25-tool-details.css`。**第三批：动效与打磨**——思考正文使用轻量 Markdown 渲染（段落、1–4 级标题、有序/无序列表含缩进、围栏代码块、引用、分隔线、行内代码/加粗/斜体/删除线，解析器在 `features/chat/thinking-markdown.ts` + 测试，组件 `features/chat/ThinkingMarkdown.tsx`）；普通模式实时思考 `LiveThinkingText` 支持**流式尾部跟随**（用户停在底部时随输出自动滚到底，向上翻阅后暂停并显示悬浮「回到底部」按钮，按钮默认隐藏、指针靠近才显示）；工具完成/失败状态对勾与错误图标带 `status-pop` / `status-shake` 微动效，耗时使用等宽数字并做 `prefers-reduced-motion` 降级；无障碍补齐 `aria-expanded`、`aria-label`、tab 的 roving tabindex 与左右方向键切换、滚动区/长思考可键盘聚焦及 `:focus-visible` 强调色 outline，并增加 `≤640px` 窄栏紧凑间距。极简模式展开的思考详情与普通模式保持同一套卡片外观（feather 图标 + 「思考过程」+ 字数/行数 + 可点击收起的 chevron 头部，正文 `thinking-detail` 与 240px 限高一致），点击标题栏即可收起该思考卡片。
- **左侧项目栏**：直接平铺显示**所有已打开的项目**（本地 / 远程 SSH），每个项目以扁平分组标题行与细线分组间距区分：标题行带文件夹/服务器图标与加粗名称（当前项目淡强调底色；不显示常驻折叠三角，左侧图标悬浮时变为折叠/展开箭头按钮，点击它折叠/展开该项目对话；本地项目不显示类型标签，仅远程 SSH 项目显示 `SSH` 标签；折叠时还显示对话数统计），悬浮右侧出现「新建对话（+）」与「删除项目（垃圾桶）」按钮（对话行悬浮右侧只保留删除按钮，其余操作在右键菜单），其下是该项目的对话列表；项目、对话与子代理行的图标统一在同一列、标题文字左对齐同一列；全部界面图标统一使用 Lucide 图标库（`lucide-react`）保持一致的网格与精致描边；顶部有紧凑的 全部 / 本地 / 远程 SSH 胶囊筛选（仅占内容宽度，不拉满整行）与全局对话搜索。**点击项目左侧图标折叠/展开该项目的对话列表**（悬浮时图标变为折叠箭头；点击项目标题行/名称不再折叠或切换项目；折叠状态保存到 `localStorage` 键 `app.collapsedProjects`，搜索时自动展开有匹配的项目）。点击任意对话会自动切换到它所属的项目（文件管理、终端、Git、输入框工作区随之切换）；项目右侧「+」可切换到该项目并在其中新建对话；右键项目标题菜单提供「新建对话」「展开/折叠对话」「设为当前项目」（非当前项目时）「重命名」与「删除项目」（移除项目记录，不删除磁盘文件；该项目的对话保留在「其他」分组，可继续单独删除）；右键对话行菜单提供「新建对话」（在该对话所属项目中新建）、「重命名」「分支」「归档」与「删除」（悬停按钮只保留删除）。**对话与项目的删除采用原位二次确认**（参考原项目，不再弹浏览器 `confirm`）：点击悬浮删除按钮或右键菜单「删除」后，按钮/菜单项在原位变为红色确认态（图标变对勾，提示「确认删除」/「确认移除」，菜单项显示「确认删除？再点一次」），再次点击才真正删除；鼠标移出该行、点击其他操作或按 Esc 取消确认态。对话删除为彻底删除（服务端先移除对话元数据与转录，再中止并清理其全部子代理运行与转录、收件箱、待办等数据）；项目删除仍仅从侧栏移除项目记录（不删磁盘文件，未归档对话进入「其他」分组，已归档对话留在归档中）。右键菜单提供「归档」：归档对话后从项目列表隐藏，归档项目后整个项目从侧栏隐藏（数据不删除）；侧栏底部「归档」按钮（带数量角标）打开归档面板，分「已归档项目」「已归档对话」列出，可取消归档恢复显示，或原位二次确认彻底删除。**项目标题支持右键菜单「重命名」**：选择后标题变为行内输入框（回车或失焦提交、Esc 取消），调用 `PATCH /api/workspaces/:id { name }` 只修改项目显示名，不影响路径、凭据和对话。**子代理树状图**：有子代理的对话下方以可折叠树状图列出其子代理（按 `parentSubagentId` 嵌套，顶层子代理相对对话行缩进 14px 并带细竖线引导，子代理派生的下级子代理每层再缩进 14px；每行显示状态图标、标题与耗时，运行中显示 spinner 与悬停取消按钮；与普通对话行一样，子代理行悬浮只显示删除按钮并提供同名右键菜单（新建对话、重命名、分支、归档、删除）；父对话右键菜单在有子代理时额外提供「删除所有子代理」（原位二次确认）；已归档子代理在归档面板中列出，可取消归档或彻底删除；有下级子代理的父节点点击左侧图标（悬浮时变为折叠箭头）折叠/展开下级；有子代理的对话行左侧图标悬浮时也变为折叠箭头，点击即可折叠/展开其子代理树，右侧数量徽标只作计数显示）；点击任意节点**把主区域切换为该子代理的对话视图**（不弹窗）：与普通对话相同的消息流、四种显示模式（普通 / 极简 / 安静折叠 / 安静）、工具详情、思考、文件链接与底部输入框，可继续给子代理发消息追问（`POST /api/subagents/:id/turns` 重新打开子代理转录并继续执行），头部显示标题、状态、模型、步数、tokens 与耗时，并有返回父对话按钮；侧栏高亮当前查看的子代理节点。数据来自 `GET /api/subagents`，侧栏每 3 秒刷新一次，活跃对话的子代理事件实时更新。
- **右侧面板切换**：顶部三个纯图标标签——**文件** / **Git** / **终端**，点击直接切换下方内容：文件管理器（切换项目时默认根目录切到项目目录；支持 `..` 返回上级并可继续向上浏览到项目外，快捷按钮 此电脑 / 用户目录 / 根目录 / 下载目录（存在时还有桌面 / 文档），当前目录递归查找，显示/隐藏隐藏文件开关；单击文件夹进入、单击文件在右侧栏内**内联预览/编辑**；预览头部有全屏按钮，打开大尺寸全屏弹窗；源码视图支持按行选中并引用到对话），或分支、提交框、暂存/未暂存文件、diff 弹窗，或内嵌在右侧边栏里的**侧边终端**（选中终端标签时右侧边栏自动加宽到约 38vw）。收起右侧面板后再次展开，终端标签与运行中的进程都保留。
- **可拖动侧边栏**：左右两个侧边栏的内侧边缘都可以拖动调整宽度（`PanelResizer`，悬停显示强调色细线，拖动时实时生效）；双击拖动条恢复默认宽度（左 240px / 右 240px，与原版一致）；宽度持久化在 `localStorage`（`app.leftWidth` / `app.rightWidth`），窗口缩小时自动收敛保证主对话区最小宽度；手动拖动后的右侧栏宽度在文件 / Git / 终端标签间通用。折叠任一侧边栏时不显示其拖动条。
- **弹窗关闭按钮**：所有弹窗（`Modal`）的关闭图标固定钉在弹窗右上角（绝对定位），不再随标题/搜索框位置浮动；点击遮罩或按 Esc 同样关闭。
- **即时悬停提示**：所有按钮（顶栏、底栏、左右两侧栏、输入框、终端、文件管理、Git、设置弹窗等）都用 `data-tip` 给出**简短名字**（如「设置」「定时任务」「左侧栏」「模型」「发送」，不再带说明性长句）。提示由全局 `TooltipLayer` 统一渲染：悬停/聚焦立即显示（无原生长延迟），按触发按钮的位置自动定位——默认显示在下方，底部空间不够时翻转到上方，靠近左右屏幕边缘时水平收拢，始终保证完整落在视口内；旧的 CSS 伪元素 tooltip 已禁用。
- **快捷键（设置 → 快捷键）**：默认 `Ctrl+↑` / `Ctrl+↓` 在**正在运行的对话**之间向上/向下循环切换（到达两端循环；主对话与 ACP 对话混排在各项目分组中，按侧栏项目分组与组内顺序循环，跳过已归档项目/对话；子代理与只读 ACP 任务不参与）。当前不在运行中对话时，`Ctrl+↓` 进入第一个、`Ctrl+↑` 进入最后一个；当前是唯一运行中对话或没有运行中对话时不拦截按键。快捷键在主界面与对话输入框（主对话、ACP 对话、子代理追问）中生效并保留未发送草稿；打开弹窗、下拉菜单、右键菜单，焦点在终端或其它输入框，以及输入法组词期间不会抢占按键；长按只拦截不连续切换。设置弹窗新增「快捷键」分类：键帽显示当前绑定，点击后按下新组合键即可录制（`Esc` 取消），录制时校验至少一个 `Ctrl/Alt/Meta` 修饰键（`F1–F12` 可单独使用）、拒绝与其它动作冲突或浏览器保留组合（`Ctrl+W/T/N/L/R`、`Ctrl+Tab`、`F5/F11/F12`、`Alt+F4` 等），支持单个清除与恢复默认；绑定保存在 `data/settings.json` 的 `shortcuts.bindings`（每个动作一个规范字符串如 `Ctrl+ArrowUp`，`null` 表示未绑定），修改立即生效并随设置防抖自动保存。匹配/键帽/保留键/上下文避让纯函数在 `apps/web/src/shortcuts.ts`，运行中对话收集与循环选择纯函数在 `apps/web/src/running-conversations.ts`；运行中的 ACP 对话与普通对话共用侧栏列表的 `running` 标志。
- **输入框引用与文件上传（原子引用）**：聊天输入框改为 contenteditable 富编辑器（`composer-refs.ts`）。所有引用对象——文件、文件夹、文件的选中行以及未来扩展的其他引用类型——统一用 `ComposerRef { id, kind, path, label, ranges? }` 表示，都是**一个整体**：输入框上方出现可删除的小标签行（`文件名 ×`、`index.ts:L3-L5 ×`），输入框内有对应的不可拆分内联 token（`@path`、文件夹 `@dir/`、行引用 `@path#L3-L5,L9`），标签与 token 双向同步；删除标签会移除 token，在输入框里用 Backspace/Delete 也会整体删除 token 并同步移除标签（不会只删掉路径里的单个字符）。
  - **引用文件/文件夹**：文件行悬停 `@` 按钮、右键「引用到对话」都会插入引用 token（按 kind+path 去重），消息按 `@path` 序列化发送。
  - **引用文件的选中行**：在文件预览的源码视图里点击行即可选中（Shift+点击连选），选中条上点「引用到对话」会插入行引用 token（`@path#L3-L5`，多段用逗号连接如 `@path#L3-L5,L9`），也支持「复制」「清除」；不同行范围可分别引用。
  - **点击预览**：点击文件引用或行引用的标签/内联 token，会在右侧边栏内联预览该文件（自动切换到文件标签并展开右侧栏，复用与文件列表完全相同的 `FilePreviewPane`/`FilePreviewBody` 组件，无弹窗）；图片引用同样可直接预览缩放。
  - **上传 / 粘贴**：回形针按钮可选多个文件，`Ctrl+V` 粘贴文件或截图图片也会自动处理；文件统一上传到 `.app/uploads/`（同名自动加 ` (n)` 后缀，无文件名的剪贴板图片命名为 `paste-*.png` 等，单文件上限 25MB），成功即插入对应的引用标签与 token 并刷新文件树；图片 chip 显示缩略图，点击打开附件预览弹窗（标注 / OCR 视觉转写）；粘贴纯文本则按光标位置插入。发送失败时引用 token 会随文本一起恢复。
  - 发送按钮在有文本或引用 token 时可用；Enter 发送、Shift+Enter 换行、输入法组词期间回车不误发。
  - **用户气泡里的引用可点击**：消息文本中的 `@path`、`@dir/`、`@path#L3-L5`、`` @`带空格路径` `` 会渲染成芯片（`text-refs.tsx` 的 `parseTextRefs`/`MessageText`），点击文件/行引用直接在右侧边栏内联预览该文件；消息编辑、待处理气泡也使用同一个渲染。
  - **斜杠命令 / `@` 引用 / 历史命令**：输入 `/` 弹出可筛选命令菜单（内置 `/help` `/new` `/rename <标题>` `/model <名称或 ID>` `/thinking <强度>` `/permission <模式>` `/copy`，带来源徽标、描述与参数提示；↑↓ 选择、Enter/Tab 确认、Esc 关闭；未知命令提示并保留输入；当前工作区的 Skill 也注册成 `/技能名`，执行后把技能正文作为下一轮输入发给模型）；输入 `@` 搜索当前工作区文件/文件夹（空查询列根目录，非空递归搜索；选中后把 `@query` 替换成原子引用 token 与标签，支持在文本中间插入）。两者均为**可注册机制**：`features/chat/composer-registry.ts` 提供 `registerSlashCommand()` / `registerMentionProvider()` / `searchMentions()`，内置扩展在 `composer-builtins.ts` 幂等注册，触发解析与过滤纯函数在 `composer-triggers.ts`，菜单组件 `ComposerMenu.tsx` 浮在输入区上方不占布局空间。历史命令通过服务端 `data/prompt-history.json` 按工作区持久化（`GET/POST/DELETE /api/prompt-history`，**不使用浏览器存储**），每条记录 `{ text, refs }`（文字与引用 token，连续重复跳过、上限 100 条）；光标在首行按 ↑ / 末行按 ↓ 翻阅，首次 ↑ 暂存当前草稿（含引用），翻过最新一条按 ↓ 或 Esc 恢复草稿；发送消息或执行命令成功后写入服务端历史。**全局键入聚焦**：主对话页面未在聊天输入框内输入时（包括搜索对话/搜索文件等主页面搜索框），键入任意可打印字符都会自动聚焦对话输入框并把该字符输入进去（`/`、`@` 会同时触发对应菜单；设置弹窗/对话框/下拉菜单/终端等场景不抢占）；中文输入法的起始按键（`isComposing` / `keyCode 229` / `Process`）只把焦点移到输入框、不阻止默认行为也不手动插入字母，让输入法在输入框内正常开始组词；未聚焦任何可编辑控件时按 ↑/↓ 会自动聚焦输入框并翻阅服务端历史（↑ 旧 / ↓ 新），有历史时替换为历史内容与引用，无历史时仅聚焦输入框。
- **生成中插队 / 排队发送**：助手生成期间输入框保持可编辑（引用、上传、粘贴都照常可用），发送按钮旁出现发送方式选择：**插队**（`steer`：立即注入当前回合，模型做完当前工具步骤就会看到并处理）或 **排队**（`queue`：等本轮结束后作为下一条用户消息自动开启下一轮）。已接受但尚未被消费的消息以紧凑状态卡片显示在对话流末尾（左侧细色条 + `插队`/`排队` 标签 + 提示语，无大虚线；卡片内直接显示图片缩略图，支持大图预览，正文里的 `@path` / `@path#L3-L5` / `@conv:<id>` 引用同样可点击预览/打开）；卡片右上角提供**撤回**（拿回输入框继续编辑，完整保留原文、`@` 引用与图片引用，且不会覆盖输入框已有草稿）和**删除**（再点一次确认后彻底丢弃，已进引擎 steer 缓冲但尚未排空的插队也会从引擎中摘除）。只有尚未被模型消费的消息可撤回/删除：steer 在引擎真正排空注入时（`session:steer_drained`）才从卡片列表消失并写入转录；若注入前已被接收，撤回/删除返回 409 提示。steer 携带的 `@conv:` 对话引用也会随消息一起注入当前回合。接口：`POST /api/conversations/:id/turns` 支持 `delivery: "steer" | "queue"`（忙碌时缺省仍返回 409），`GET /api/conversations/:id/queue` 查看待处理消息，`DELETE /api/conversations/:id/queue/:itemId` 删除，`POST /api/conversations/:id/queue/:itemId/withdraw` 撤回并返回完整消息（含 `attachments` 附件元数据），WS `queue_updated` 事件推送队列变化；steer 由引擎 `AgentSession` 在下一步前落盘，排队消息由 `ChatRuntime` 在本轮结束后优先处理（先于对话来信和收件箱通知）。队列保存在内存中。
- **编辑 / 重问与附件**：用户消息的「重问」原样重发整条消息（文本与所有 `@` 引用/附件完整保留）；「编辑并重问」使用富文本编辑器（`UserMessageEditor`）：原有引用（含 `@.app/uploads/...` 附件）解析为可整体删除的标签 + 原子 token，可继续输入文字，也可用回形针或 `Ctrl+V` 粘贴添加新附件（上传到 `.app/uploads/` 后插入引用标签与 token），Enter 重发、Shift+Enter 换行、Esc 取消；提交后按 `@path` 序列化并从该条消息重新生成，附件与编辑时新增的引用都会保留。上传逻辑抽成 `features/chat/uploads.ts` 供输入框和消息编辑器共用。
- **文件管理（右侧边栏内联，无弹窗）**：
  - 已移除「文件管理」弹窗/文件预览弹窗；右侧文件栏是唯一的文件界面，本质上就是**文件管理器**：切换项目时默认根目录切到项目目录，平常按绝对路径浏览（本地 Windows 盘符 / 远程 SSH POSIX 路径），顶部路径条显示当前完整路径；列表首行 `..` 可返回上级并继续向上越过项目根目录（到盘符/文件系统根目录或「此电脑」时没有 `..`）。**单击文件夹直接进入目录，单击文件在右侧栏内打开内联预览/编辑**（顶部返回箭头回到文件列表）。
  - **常用位置与工具栏**：文件标签工具栏提供紧凑图标按钮——**此电脑**（Windows 下列出可用盘符 C:/D:/…）、**用户目录**（`~`）、**项目根目录**（当前项目的工作区根目录，本地与远程 SSH 一致）、**下载目录**（存在时还有桌面 / 文档），以及**查找**和**显示隐藏文件**开关（`localStorage` 键 `app.filesShowHidden`，隐藏项按点号前缀识别）。**查找**在当前目录下递归子目录（防抖 250ms；最多 200 条结果 / 2500 项 / 深度 6，跳过 `node_modules` 与 `.git`，显示相对当前目录的路径，点击目录进入、点击文件预览；Esc 或关闭按钮退出）。
  - 文件列表使用 `useFileTree` + `FileTreeList`：目录导航、行内新建/重命名、上传、下载、跨目录剪切/复制/粘贴、创建副本；所有操作通过 `GET/PUT/POST/DELETE /api/workspaces/:id/fs/*` 在宿主机绝对路径上执行（`list` / `file` / `download` / `upload` / `mkdir` / `rename` / `copy` / `compress` / `archive` / `reveal` / `entry` / `search`），项目根目录外的目录同样可读写、编辑、下载与删除。行内悬停的「引用到对话」与右键「引用到对话 / 复制相对路径」只在条目位于当前项目根目录内时出现（项目外条目只有绝对路径）。
  - 完整右键菜单（按 打开/定位 → 引用 → 压缩 → 新建 → 编辑 → 复制路径 → 删除 分组，顺序对齐原项目 pi-web-ui）：打开预览 / 进入目录、**以项目打开**、**在文件资源管理器中显示**、下载、引用到对话、**压缩为 .tar.gz**、**压缩并下载**、新建文件/文件夹、上传文件/上传文件夹到此处、重命名、创建副本、剪切/复制/粘贴（跨目录）、复制文件路径/相对路径/名称、刷新、删除（右键空白处为目录级菜单，同样带上上传文件夹与「在文件资源管理器中显示」；`..` 行只提供进入目录与刷新，盘符行只提供进入目录）。
  - **压缩 / 压缩并下载**（参考原项目，服务端零新增依赖）：右键文件或文件夹 →「压缩为 .tar.gz」在该条目同级产出 `<名称>.tar.gz`（同名不覆盖，自动 `-2`、`-3`…；`POST /api/workspaces/:id/fs/compress`）；「压缩并下载」在系统临时目录打包后流式返回（`GET /api/workspaces/:id/fs/archive`，`application/gzip` + `Content-Disposition`，200 MiB 直下上限，超限提示改用「压缩」后再下载）。打包在 `apps/server/src/modules/files/archives.ts`：手写 ustar/PAX 头 + `node:zlib`，**跳过符号链接与特殊文件**（pnpm 式 `node_modules` 链接场不会把压缩打挂），上限 20,000 条目 / 1 GiB 输入，系统 `tar` 可直接解包；SSH 工作区走远端 `tar -czf`（压缩下载经 SFTP 流回）。**不做解压**。
  - **上传文件夹**：目录右键与列表空白右键 →「上传文件夹到此处」：Chromium 走 `showDirectoryPicker`（连空目录一起上传），其他浏览器回退 `<input webkitdirectory>`（由 `webkitRelativePath` 反推目录）；条目先在服务端 `fs/mkdir` 建目录、再逐个 `fs/upload`（单文件沿用 25 MiB 上限，20,000 条目上限），完成后 toast 报告文件/文件夹数量。
  - **在文件资源管理器中显示**：本机项目右键文件/文件夹/当前目录（任意目录空白处）→ `POST /api/workspaces/:id/fs/reveal { path }`：Windows `explorer.exe /select,<文件>`（目录 `/n,<目录>`）、macOS `open -R <文件>` / `open <目录>`、Linux `xdg-open`；SSH 工作区不显示该菜单项（文件在远端机器，接口也会给出明确错误）。
  - **以项目打开**：文件夹右键菜单（任意目录空白处右键还有「以项目打开当前目录」）→ `POST /api/workspaces/:id/open-directory { path: 绝对路径 }`：本地工作区把该绝对目录创建为新的本地项目；SSH 工作区复用同一连接凭据（并复用/保存无目录连接配置）把该远端绝对目录创建为新的 SSH 项目，新项目名默认取文件夹名；若该目录已经是项目则直接切换过去。旧的 `POST /api/workspaces/:id/open-subfolder { path }`（工作区相对路径）接口保留兼容。
  - **引用到对话 / 复制**：行内悬停按钮只保留「引用（`@`）」与「复制路径」两个（去掉了右侧下拉「更多」按钮）；**右键点击文件/文件夹不再产生选中状态，顶部也没有「当前选中」条**，所有操作都在右键菜单里：进入目录 / 以项目打开 / 引用到对话 / 新建 / 上传 / 重命名 / 创建副本 / 剪切 / 复制 / 下载 / 复制文件路径 / 复制相对路径 / 复制名称 / 删除。引用会以原子 token + 标签的形式插入输入框（文件夹带尾斜杠如 `@apps/`，含空格时用 `` @`...` `` 包裹）并聚焦光标。
  - 内联文件预览：Markdown 渲染、HTML 沙箱 iframe 预览、代码语法高亮（highlight.js + 行号槽）、图片缩放（25%–400%）、二进制占位、>1MB 截断只读；工具栏含 预览/源码/编辑 切换、保存、下载。**预览头部全屏按钮**打开大尺寸弹窗（复用同一套预览内容与模式/编辑/选中状态，可退出全屏）。**按行选中**：文本文件在源码视图中每行都是可选择行——单击切换选中、**按住鼠标拖动可连续多选**（从按下行到当前行整段替换选中，向上/向下拖都可以）、Shift+点击从锚点连选，行号与整行高亮，选中条显示「已选 N 行 · L3-L7」并提供 复制 / 清除 / 引用到对话（`@路径#L3-L5`，多段用逗号连接如 `L3-L5,L9`）；内联预览与全屏弹窗共享选中状态，两处都能选行和引用。预览的读取、保存与下载均走 `fs/file`、`fs/download`（绝对路径），因此项目根目录外的文件也可以在内联预览中查看、编辑和下载；行选中「引用到对话」仍写入工作区相对路径，只在文件位于当前项目内时启用。

## 功能说明

### 附件 / 图片预览 / 标注 / OCR / 视觉桥

- 输入框回形针或 `Ctrl+V` 粘贴文件/图片上传到工作区 `.app/uploads/`（单文件上限 25MB，超限服务端返回 `upload_too_large`），并插入对应 `@.app/uploads/...` 引用标签与 token；输入框里图片 chip 显示缩略图。
- 点击图片 chip 打开「附件预览」弹窗：
  - **标注**：画笔 / 箭头 / 矩形 / 文字 + 颜色 + 撤销；保存后导出 PNG，经现有上传链路存回 `.app/uploads/`（`annotated-*.png`）并自动插入新引用。
  - **OCR / 视觉转写**：`POST /api/workspaces/:id/attachments/ocr` 调用 magpie 网关的视觉模型（优先使用支持 `image` 输入的模型；结果按图片+模型+提示词缓存），弹窗内显示结果，可复制或一键插入输入框。没有可用视觉模型时返回明确错误 `no_vision_model`。
  - 接口：`GET /api/workspaces/:id/attachments`（列表）、`GET .../attachments/meta?path=`、`GET .../attachments/raw?path=`（`<img>` 内联预览）、`POST .../attachments/ocr`；路径严格限定在 `.app/uploads/` 内，拒绝绝对路径与 `..` 逃逸。
- **发送给模型**：宿主侧 `ChatRuntime` 从消息文本提取 `@.app/uploads/...` 引用并组装内容块：
  - 图片：当前模型支持图像输入时内联为 `image` 内容块；文本模型自动走视觉桥（同上的视觉模型转写为 `<vision-bridge>` 文本块）；单图超过 5MB 或转写失败会降级为说明文本，不阻塞发送；每条消息最多 8 个附件。
  - 其他文件：附加 `<file path="..." name="..." size="..." type="..."/>` 提示（原有 `@path` 保留，agent 可用工具读取）。
  - 用户消息气泡内直接显示图片缩略图（点击放大），`<vision-bridge>` / `<file>` 等辅助块不在界面显示；重问/编辑时仍按文本里的 `@` 引用重新解析附件。
- 全程不进入 `packages/engine`：engine 只通过既有 `AgentSession.submit(string | CoreContentBlock[])` 接收内容块。

### 对话导入

- 左侧栏「新建对话」行右侧的下载图标打开「导入对话」弹窗：
  - **外部引擎**：扫描本机 pi（`~/.pi/agent/sessions`，schema v3）、Claude Code（`~/.claude/projects`）、Codex（`~/.codex`）、Antigravity（SQLite + brain transcript）、OpenCode（`opencode.db`）、DSH（`~/.dsh/sessions`，支持 `.zstd`）的会话；勾选后单向导入为 app 对话（写入 app 原生 Transcript，可继续聊、压缩、分支）；导入时按会话来源工作目录自动匹配已有项目或创建对应项目，无需手动选择。重复导入按来源去重：已一致跳过、引擎侧有更新则原地刷新；坏行/坏尾行跳过，版本不认识/超大文件/无消息给出失败原因且不写半截数据。
  - **导出文本**：粘贴 Markdown 导出件（首行 `# 标题`，`## 用户` / `## 助手` / `## 工具结果` 分段）或中性 JSONL（`{"role":"user","text":"..."}`），自动导入到当前项目并创建新对话。
- 导入接口：`GET /api/import/runs`（引擎可用性 + 最近 30 次导入记录，持久化 `data/imports.json`）、`POST /api/import/scan`、`POST /api/import/apply`、`POST /api/import/text`。
- 只读来源文件，不修改旧项目数据；导入转换完全在 `apps/server/src/modules/import/`，engine 不认识任何旧格式。

### 模型供应商（magpie）

- 不再自建厂商/密钥管理：供应商、订阅、路由组全部由 [magpie](https://usemagpie.ai) 管理，App 只做两件事：
  1. 通过 CLI 管理：`magpie providers` / `magpie presets` / `magpie provider add <preset> -`（密钥经 stdin 传入）/ `magpie provider add <名称> url=… key=… models=…`（自定义供应商）/ `magpie provider models <id> +<model>` / `magpie provider models <id> -<model>`（启用/停用模型）/ `magpie provider rm <id>` / `magpie provider test <id>` / `magpie sync`；
  2. 通过本地网关调用模型：`http://127.0.0.1:3425/v1`（`Authorization: Bearer magpie-app`，`X-Magpie-Session` 透传会话 id）。
- 网关地址优先读取 `~/.config/magpie/gateway.json`，其次 `settings.json` 的 `port`，默认 `127.0.0.1:3425`。
- **界面位置**：模型供应商面板已移入 **设置 → 模型供应商**（左侧栏底部不再有模型供应商行）；面板头部只有标题「模型供应商」与「刷新状态」，状态卡片说明文字已去掉。
- **自定义供应商**：面板的供应商列表每次都实时读取 `magpie providers`（不是本地缓存），所以**直接在 magpie 里添加的自定义供应商会显示在这里**（打开设置面板或在供应商卡片上点刷新即可）；模型列表来自网关 `/v1/models`（点「刷新模型」或「同步模型目录」；模型列表里思考/识图能力用图标徽标表示，模型 id 完整换行显示）。App 界面内既可以按预设 + API Key 添加预设供应商，也可以在「添加自定义供应商」表单中填写名称、接口地址（OpenAI 兼容 BASE URL）、API Key 与模型列表，等价于 `magpie provider add <名称> url=https://api.example.com/v1 key=sk-… models=model-a,model-b`（留空模型列表时由 magpie 自动读取 `/models`；更复杂的字段如 `anthropic`、`responses`、`gemini`、`catalog`、`header.X-Foo` 仍可用 `magpie provider --help` 通过 CLI 设置）。
- **管理全部模型**：设置面板右侧「管理全部模型」按供应商列出其完整模型目录（含 magpie 中尚未勾选/暴露的模型），用开关启用/停用（等价于 `magpie provider models <id> +<model>` / `-<model>`），并可直接添加模型 ID（未列出的模型或给自定义供应商追加模型）。模型目录由 `providers.json` 与 magpie 缓存（`~/.cache/magpie/models/<id>.json`、`providers-state.json`）合并而来；启用/停用后网关 `/v1/models` 与对话/定时任务模型列表立即同步刷新。

### 内置 ACP 多 Agent 组件（`packages/acp`）

- **定位**：独立的 workspace 包 `@app/acp`，自带 `@agentclientprotocol/sdk` 依赖与完整 ACP 逻辑（profile 自动探测、任务队列、并发/深度/循环/cwd 约束、权限审批、事件归一化、账本持久化、worker 进程清理），**不依赖 App 引擎或 server 内部代码**；App 只在组合根创建 `AcpComponent`，通过 `createAcpToolsPlugin` 注册工具，不经过 MCP。
- **启动与数据**：随 App server 自动初始化；数据目录 `data/acp/`（`config.json` / `tasks.json` / `approvals.json`）。首次启动会写入配置并自动探测本机 `claude`（`@agentclientprotocol/claude-agent-acp`）、`codex`（`@agentclientprotocol/codex-acp`）、`agy`（`agy acp`，`dialect=antigravity`）三个 profile；未安装的适配器会跳过。`config.json` 中 profile 字段与独立网关相同（`command` / `args` / `env` / `permissionPolicy` / `authMethodId` / `dialect` / `maxConcurrent` 等），可直接编辑后重启 App。
- **工具**（直接注册为引擎内置工具，命名空间 `acp`）：
  - `acp_list_agents`：列出 profiles（脱敏，不含 command/env）；
  - `acp_start({ agent, prompt, cwd? })`：异步启动任务并立即返回 `taskId`；省略 `cwd` 时默认使用当前对话/子代理的工作区根目录；`acp_start` 由主对话或子代理调用；
  - `acp_wait({ taskId, timeoutSec?, cursor?, includeEvents? })`：等待完成（上限 `waitMaxSec`=85s）并返回状态、`outcome`、结果摘要、待处理审批与事件页；
  - `acp_status` / `acp_list_tasks` / `acp_cancel({ cascade? })` / `acp_approvals({ status?, taskId? })` / `acp_respond({ approvalId, optionId? , cancel? })`。
  - 8 个工具在「设置 → 工具」中作为内置工具列出（可停用、可按需加载；只读工具标 `readOnly`），实际执行通过 `ToolRegistry` 直接调用组件方法。
- **ACP 多轮对话（并入项目列表）+ 只读任务查看器**：ACP 多轮对话与普通对话共用 `conversations` 表和 `ConversationSummary` 类型，按 `workspace_id` 直接混排在项目对话列表中（显示引擎徽标，`Ctrl+↑/↓` 与普通对话一起按侧栏顺序循环；支持统一重命名/归档/删除与项目级「加载更多」分页）。不再在顶部单独显示「ACP 对话」分组，也不再轮询 ACP 列表接口；一次性只读任务（`tasks.json`）不占侧栏列表。
  - 点击项目下的 ACP 对话行 → 和普通对话一样设为 `activeConversationId`（URL `#/c/:id`），主区渲染 `AcpChatView`；切回普通对话即恢复 `ChatView`。只读任务详情 `AcpConversationView` 由任务链接进入。
  - 顶部「新建对话」是拆分按钮（参考原项目）：主按钮仍是普通新对话，右侧小三角 `AcpNewChatControl` 打开引擎下拉（`GET /api/acp/agents`，展示名称/id/描述/审批策略），点击某个引擎直接进入该引擎的空白纯对话界面。点击「返回对话」、任意普通对话、新建对话或子代理节点都会离开 ACP 视图（回到之前的活跃对话或子代理；点击普通对话会直接切换并订阅该对话）。只读任务详情内的父任务/子任务链接切到对应 ACP 任务；ACP 视图不跨刷新持久化，刷新后仍按正常逻辑恢复上次的普通对话或子代理。
  - 只读任务详情「对话 / 事件 / 数据」三个页签：
  - **对话**：用户指令、待审批卡片（展示 warning、options、optionId 与只读提示——审批仍需在主对话中让模型调用 `acp_respond`）、思考过程（可折叠）、工具调用卡片（状态、输入、输出、位置）、执行计划、Agent 回复（独立 `marked` + `DOMPurify` 渲染）、历史审批与子任务跳转；
  - **事件**：按 `seq` 回放 ACP 事件流水，连续同角色的回复/思考 chunk 自动合并为一段，`tool_call` / `tool_call_update` 与工具记录关联并展开更新历史，审批、计划、用量、任务生命周期与未知/方言事件（含可展开 `raw JSON`）都有可读标签；当账本只保留最近 `maxEvents` 条时给出裁剪提示，完整回复仍看「对话」页签；
  - **数据**：任务、审批与子任务摘要的完整 JSON 快照，支持一键复制。
  只读任务详情每 1.2s 轮询、终态后停止；只读查看器只调用 `GET /api/acp/tasks?limit=` 与 `GET /api/acp/tasks/:id`，不能启动/取消任务或回答审批，不写入普通对话转录，不新增 WS 事件或 `@app/protocol` 类型。`App.tsx` 对 ACP 对话使用统一的 `activeConversationId` 和 `kind` 判断，`viewedAcp` 仅用于只读任务（`task`）与新建草稿（`new`）。前端 `features/acp/` 不复用 `ChatView` / `MessageItem` / `MarkdownBody` / `api.ts` / `ws.ts` / `Icon.tsx`（共享分页契约类型从 `@app/protocol` 导入），自带请求（`acp-client.ts`）、图标、Markdown 与 `acpv-*` 样式；服务端 `modules/acp-viewer/` 只调用 `AcpComponent` 的只读快照方法。
- **独立 ACP 多轮对话（不经过主对话引擎）**：点顶部「新建对话」右侧小三角，从引擎菜单选择一项（菜单来自 `GET /api/acp/agents`）→ 直接打开该引擎的**空白纯对话界面**（居中欢迎页 + 底部输入框，没有 Agent/cwd/首条消息表单；工作目录默认取当前活跃项目路径，未打开项目则用 ACP 默认目录；Enter 发送 / Shift+Enter 换行）→ 第一次发送才 `POST /api/acp/chats` 创建对话并开始第一轮；已有对话通过 `AcpChatView` 继续追问（`POST /api/acp/chats/:id/turns`）、停止当前轮（`POST .../cancel`）、在消息流中直接处理权限审批（`POST .../approvals/:approvalId/respond`，传 `optionId` 或 `{ cancel: true }`）。返回统一用「返回对话」或点普通对话。
  - **会话连续性**：每段独立对话由 `@app/acp` 的 `ChatManager` 持有常驻 ACP worker 与持久 `session/new` 会话；同一条 chat 的多轮 `session/prompt` 复用同一 sessionId（不重启 worker），Agent 侧上下文连续（已用真实 Claude Code 验证两轮同 session 回复 `pong` / `pong2`）。停止优先发 `session/cancel`，Agent 2 秒内不响应才强制终止 worker；下一轮会自动重建 worker/会话。服务器重启后历史对话与轮次结果仍保留，但后续追问会启动新的 ACP 会话（尚未实现 `session/load` 恢复 Agent 侧上下文）。
  - **与主对话相似的体验（组件/请求保持独立）**：空白页使用与普通新对话相同的居中欢迎布局（大图标 / 标题 / 说明 / 项目路径），输入框使用同款圆角卡片、可自动增高、底部工具栏与圆形发送/停止按钮；消息流中用户消息是左侧强调线引用、助手正文是无卡片 Markdown（14px 行高 1.72），按轮显示思考折叠、工具调用卡、执行计划、交互式审批卡（warning、options、取消）、审批历史折叠、停止原因/耗时/用量；Enter 发送 / Shift+Enter 换行、运行中可先输入下一条、用户上滚暂停自动跟随底部。所有样式仍在 `features/acp/` 内独立实现，不 import 主聊天组件或共享状态；同时沿用同一套主题 token 以保持视觉一致。审批遵循 profile 的 `permissionPolicy`（`ask` 等待面板点击、`deny`/`allow` 自动选择）；批准/拒绝仅影响该独立对话。
  - **持久化与分页**：ACP 对话元数据存在 `data/app.db` 的 `conversations` 表（`kind='acp'`，`acp_json` 存 `cwd`/`sessionId`/`configOptions`/`permissionPolicy`/`timeoutMs` 等），正文轮次和审批分别存在 `acp_turns`、`acp_approvals`（外键 `ON DELETE CASCADE`）；**不写 `transcript_entries`**、不写 `tasks.json`、不经过 `ChatRuntime`/engine/WS。前端 `AcpChatView` 调 `GET /api/acp/chats/:id/turns?limit=20&beforeSeq=` 按轮 keyset 分页加载（每次只取一页，顶部可加载更早轮次；轮询只拉最新一页）。首次启动时旧 `data/acp/chats.json` 会自动迁移入库并改名为 `chats.json.migrated`。`ChatRuntime`、对话来信（`send_to_conversation`）、定时任务复用会话与 `fork` 都会拒绝 ACP 行（`requireMain` 护栏）。接口在 `modules/acp-chat/`，组件方法为 `AcpComponent.listProfiles/listChats/getChat/createChat/sendChatPrompt/cancelChat/respondChatApproval`；`ChatManager` 负责 worker 表、单对话串行回合、超时、审批等待与轮次事件归一化。
- **权限**：profile 的 `permissionPolicy` 为 `ask`（默认）、`deny`（自动拒绝）或 `allow`（自动批准）；主对话 `acp_start` 任务的交互仍由模型调用 `acp_approvals` / `acp_respond` 完成（只读查看器仅展示），**独立 ACP 对话在聊天面板内直接审批**。审批 warning（如 Agy 的 `agy.security.warning`）会出现在结果或审批卡中。
- **Agent 互调与直连对话（统一 `acp_chat`）**：主对话只有 1 个内置 ACP 工具 `acp_chat`（`packages/acp/src/tools.ts`），覆盖 `start` / `send` / `read` / `list` / `wait` / `cancel` / `respond` / `approvals` / `agents` / `config`（旧的 `acp_*` 8 个独立工具已合并）。每个持久 ACP worker 的 `session/new.mcpServers` 会注入 MCP 桥脚本 `packages/acp/src/chat-bridge-mcp.mjs`（服务器名 `acp-bridge`），向 worker 暴露 `acp_chat` 和 `claim_files` 两个工具：
  - **ACP ↔ ACP 直连（peer-to-peer）**：worker 内调用 `acp_chat`（`action="list"` 查同伴 chatId，`action="send", chatId, prompt` 发消息），无需主 agent 中转（hop 上限防死循环）。多轮对话推荐传 `wait=true`：在工具结果 `reply` 字段**同步内联返回对方回复**、不设置 `replyTo`，因此不会再有重复回执把发送方额外唤醒一轮；若超时（`timedOut=true`）可用 `action="wait"` 继续阻塞等结果（`wait` 本身只读、不会重复入队）。`wait=false`（默认）为异步：回复由 `dispatchTurnReply` 以 `[来自 ACP 会话 ...]` 消息推回发送方会话；`noReply=true` 表示单向通知免回（适合收尾/确认，避免空转回合）。worker 桥对 peer 发送默认 `mode="queue"`（排在对端当前回合之后，不抢占打断），只有显式 `mode="steer"` 才打断。主对话侧 `start`/`send`/`respond` 默认 `wait:false`（回复自动投回主对话收件箱并被 steer 进正在运行的回合）；`wait` 轮询间隔 200ms。
  - **ACP → 主对话**：worker 调用 `action="send", targetConversation=true`（或 `chatId="main"`），通过 `AcpChatRecord.originConversationId` 或 `context.conversationId` 路由回创建它的主对话收件箱（由 `notifyConversation` 投递）。
  - **按需加载提示（三层）**：① 新建会话时若 agent 声明了 `sessionCapabilities.systemPrompt`，用 `systemPrompt: { mode: "append" }` 注入 `ACP_BRIDGE_SESSION_GUIDE`（源码确认 `claude` / `claude-agent-acp` 与 `codex` / `codex-acp` 支持；实测 `kimi`、`agy` 未声明该能力，自动靠 ② MCP `instructions` + ③ 工具 `description` 传递，不硬拼进用户 prompt 以免污染用户消息）。引导内容告知工具全名（`mcp__acp-bridge__acp_chat` / `mcp__acp_bridge.acp_chat`）及按需加载方式（ToolSearch `select:mcp__acp-bridge__acp_chat` 或 tool_search `acp_chat`）；② MCP `initialize` 响应返回 `instructions`；③ `tools/list` 的 `description` 写明 peer-to-peer、`list` 找同伴、`send` 自动回传和 `targetConversation=true` 的完整用法。
  - 桥回调走组件内 `127.0.0.1` 随机端口的私有 HTTP 服务（`/acp-chat-bridge`）+ 每 chat token（`x-acp-bridge-token`）认证，**App 自身不经 MCP**。
- **模型路由（magpie）**：Claude Code / Codex 可走 magpie 模型，无需修改组件：`magpie claude <model>` / `magpie codex <model>` 写入各自原生配置（当前实测绑定 `auto/deepseek-v4.1-flash`），组件启动的 worker 直接继承。Agy 走自身登录或 `GEMINI_API_KEY`（profile env，可配 `authMethodId`）。若使用 API key 登录 Claude/Codex：Claude 加 `ANTHROPIC_API_KEY`，Codex 加 `CODEX_API_KEY`/`OPENAI_API_KEY` 并设 `authMethodId: "api-key"`。
- **旧独立网关**：`D:\app-acp`（standalone daemon + MCP 控制面）保留作独立使用，但 App 不再需要它，也无需在「设置 → MCP 服务器」添加 `app-acp`。

### 设置弹窗（左侧栏底部工具行的齿轮按钮）

- **界面**（参考原项目设置页）：左侧分类导航（智能体控制：系统提示词 / 工具；扩展与运维：技能 / MCP 服务器 / 协作 / 自动任务 / 快捷键 / 声音与通知 / 模型供应商，带数量徽标，底部显示当前工作区）+ 右侧内容区；顶栏有带 `Ctrl K` 快捷键的设置搜索框（`Ctrl S` 立即保存）、自动保存状态徽标（未保存 / 保存中… / 已保存 / 保存失败，点击可重试）与关闭按钮。所有修改防抖 650ms 自动保存。
- **协作**：子代理嵌套深度（0–6，默认 3，0 = 禁止派发子代理）、后台子代理完成后自动继续主对话（默认开）、允许跨工作区对话交流（默认关）、异步对话回复到达后自动继续对话（默认开）。设置保存在 `data/settings.json`。
- **快捷键**：设置 **设置 → 快捷键** 集中管理全局键盘快捷键（通用存储格式 `shortcuts.bindings: Record<动作 id, 规范组合键 | null>`，后续新增快捷键只需登记动作 id、默认绑定、动作定义与处理函数）。当前提供「切换到上一个运行中对话」（默认 `Ctrl+↑`）与「切换到下一个运行中对话」（默认 `Ctrl+↓`）；每行以键帽显示当前绑定，点击录制新组合键（`Esc` 取消、失焦取消），会校验缺失修饰键、与其它动作冲突与浏览器保留组合；支持清除单个绑定与恢复默认/全部默认。修改立即生效并随设置防抖自动保存到 `data/settings.json` 的 `shortcuts`；面板内附使用说明（弹窗/菜单/终端/其它输入框避让，对话输入框可用，唯一运行中对话或无运行中对话时不拦截）。
- **声音与通知**：设置 **设置 → 声音与通知** 统一管理通知提示音与浏览器系统通知，两者针对相同的 5 类事件——**对话结束**（`turnEnd`）、**问卷**（`question`）、**审批**（`approval`，含 ACP 对话原生审批）、**出现错误**（`error`）、**停止**（`aborted`）——分别配置、互不影响。
  - **提示音**：总开关、全局音量（0–100% 滑杆，可试听）以及每类事件的独立开关/提示音预设/试听。内置 6 个本地合成预设（清脆铃音、清亮单音、上扬提示、双音提醒、警示音、低沉收尾，默认 对话结束=清脆铃音 / 问卷=上扬提示 / 审批=双音提醒 / 错误=警示音 / 停止=低沉收尾），由浏览器 Web Audio 合成、无需任何音频文件；选择预设即自动试听。偏好保存在 `data/settings.json` 的 `sounds`（总开关、音量 0–1、各事件 `enabled` + `preset`）；首次点击/按键时解锁浏览器音频，若被自动播放策略拦截会在音量说明中提示。
  - **系统通知**：参考原项目 `notify.ts` 实现——使用浏览器 Notification API；总开关首次开启或点击「发送测试通知」时请求通知权限；仅当页面不在眼前（切到其他应用、最小化窗口或后台标签页）时提醒，Windows 上窗口最小化后焦点/可见性信号可能不准，因此用窗口矩形判断最小化并在超过 2 分钟未操作页面时照常提醒；通知不设固定 `tag`（避免 Windows 静默替换旧提醒），点击通知会聚焦 App 窗口；测试通知会请求权限、绕过总开关和页面焦点限制并保持显示直到关闭；权限被拒 / 非安全上下文 / 浏览器不支持时在面板给出原因与处理提示。5 类事件各有独立系统通知开关（与提示音开关互不影响），默认总开关关闭、各事件开启，保存在 `data/settings.json` 的 `notifications`（`enabled` + `events.<id>` 布尔值）。
  - **触发与保存**：主对话在 WS `turn_end` 按「停止 > 错误 > 对话结束」同时触发对应提示音与系统通知，待决 `question`/`approval` 交互出现时按类型触发并去重；独立 ACP 对话在轮询发现新待决审批或运行中回合收敛到完成/失败/取消时触发（打开旧对话不为历史事件补响，首快照仅作基线）。所有偏好与其他设置一起防抖自动保存并立即生效；不引入任何音频文件或额外服务端模块。
- **提示词**：三个子标签——「主要」按槽位列出系统提示词（角色）、文件展示块（`file` 固定格式与使用时机）、工作目录行（本地声明或 Remote SSH persona）、项目上下文、工具准则、技能段、追加段（不再单列「工具列表」行：工具清单与 Schema 统一在「工具」页查看），逐行显示启用状态、token 估算、「已改」标记、恢复默认、编辑与内容预览；「额外提示词」管理多条附加指令（启停、命名、Markdown 内容）；「完整预览」展示实际发送给模型的系统消息：由 `GET /api/settings/prompt` 实时组装系统提示词、工作区声明、额外提示词、项目上下文、长期记忆、技能段，**并包含引擎按当前启用工具附加的 `## Tool Guidelines` 段**（`tool_search` 的准则按当前按需工具列表动态生成），不含会话消息与 tools 参数里的 JSON Schema。「完整预览」区域本身不再限制高度、没有内部滚动条，内容直接随设置右侧内容区整体滚动。底部重置于当前配置可恢复内置默认并清空额外提示词。**可切换的提示词配置（参考本地 Claude Code 的提示词结构与输出风格 / 上下文策略）**：设置页顶部提供「提示词配置」芯片栏，内置 6 套配置——App 默认、Claude Code 风格（语气与风格 / 主动性 / 任务执行 / 谨慎操作 / 工具使用 / 任务清单 / 项目上下文分段）、极简 Concise、讲解 Explanatory、学习 Learning、主动 Proactive；点击芯片即可切换当前配置（自动保存，下一轮对话生效）。可「复制为新配置」创建自定义配置（可改名、删除），内置配置可单独恢复默认。每套配置包含自己的系统提示词与「上下文策略」子标签，分四组：① 上下文压缩（模型自主 + 自动兜底）：自动压缩总开关、模型自主压缩开关（默认开，启用 `compact_context` 工具与预算提醒）、提醒阈值（默认 0.6 上下文窗口）、强制压缩阈值（兜底，默认 0.8 上下文窗口）、压缩后保留最近消息条数（默认 4）；② 工具输出与微压缩（Microcompact）：清理旧工具结果开关（只向模型发送最近若干条工具结果原文，更早的非错误结果替换为占位提示，转录仍保留原文）、保留最近工具结果条数、单条工具结果注入字符上限（超出做首尾截断并标注省略字符数）；③ 上下文注入：项目上下文文件（AGENTS.md / CLAUDE.md / .pi）开关、上下文文件总字符上限、长期记忆（全局/项目）、技能清单（`<available_skills>`）；④ 压缩摘要指令（Additional instructions）。这些策略实际驱动引擎的 `DefaultCompactor`、`AgentSession` 与 `context:messages` 上下文策略插件（`applyContextPolicy` / `createContextPolicyPlugin`，主对话与子代理共用当前配置），「完整预览」按当前配置与策略组装并显示配置名。**模型自主压缩**：开启后主对话与子代理都注册内置工具 `compact_context`（只读、仅模型顶层调用）：模型可在换新任务、阶段收尾或旧工具输出已无用等自然断点主动调用，用 `handoff`（当前目标/决策/下一步）、`preserve`（必须存活的路径/ID/约束）、`focus`、`keep_recent` 决定压缩什么；工具只登记请求，真正压缩在工具批次结束的安全边界执行，保证 `tool_call`/`tool_result` 配对完整，压缩期间新到的插话保留在尾部。达到提醒阈值时系统在请求末尾注入一条不落转录的 `[Context budget]` 预算提示（每涨 5% 窗口最多再提醒一次）；达到强制阈值模型仍未行动则由系统自动兜底；溢出压缩不变。压缩摘要采用结构化格式 `## State`（交接说明）/ `## Pinned`（必须保留的事实）/ `## Digest`（模型生成的早期历史摘要）：State 与 Pinned 由代码确定性拼装并跨多次压缩携带，不依赖模型转述；`compaction` 分录仍存原文，对话流普通模式以可展开的分隔线展示摘要；会话通过 WS `context_compacted` 事件通知前端刷新。旧版 `systemPrompt` 设置会自动迁移为「我的配置」自定义配置。
- **工具管理**：列出引擎内置工具（`read` / `write` / `edit` / `ls` / `grep` / `find` / `bash` / `question` / `spawn_subagent` / `cancel_subagent` / `list_subagents` / `wait_subagent` / `list_models` / `tool_search` / `compact_context` / `codemode` / `list_conversations` / `read_conversation` / `send_to_conversation` / `start_conversation` / `reply_to_conversation` / `reply_to_conversation` / `claim_files` / `skill` / `todo_write` / `bg_task` / `fetch` / `memory` / `schedule_task`，目录由真实引擎插件生成，与运行时完全一致；`compact_context` 仅在当前提示词配置同时开启自动压缩与模型自主压缩时注册）、内置 ACP 组件工具（`acp_list_agents` / `acp_start` / `acp_wait` / `acp_status` / `acp_cancel` / `acp_list_tasks` / `acp_approvals` / `acp_respond`，同样归入内置工具）和来自已启用 MCP 服务器的工具（`mcp__<服务器>__<工具>`）；每行显示来源、只读/写入/执行能力徽标、描述与 token 占用，可逐个启用/停用、展开查看完整描述与参数 JSON Schema，可按全部 / 内置 / MCP / 按需加载筛选。停用的工具通过引擎 `ToolPolicy.disabled` 从模型请求 schema 中隐藏，同时运行时中间件会拒绝任何按名称调用它的尝试（`disabledTools` 持久化在 `data/settings.json`）。
  - **直接 / 按需（可配置，内置 + MCP 通用）**：每个工具行右侧有「直接 / 按需」切换按钮，按需工具带蓝色「按需」徽标并归入「按需加载」标签页；头部汇总「直接 ~tok · 按需 n 个（不占默认上下文）」，底部可「恢复默认按需工具」。默认按需列表为 `list_models`、`cancel_subagent`、`list_subagents`、`wait_subagent`、`read_conversation`、`start_conversation`、`memory`、`schedule_task`（8 个，对应引擎插件的 `deferred` 声明），用户可把任意内置工具或 `mcp__…` MCP 工具加入/移出该列表（`deferredTools` 存在 `settings.json`，`null` 表示默认列表）；已不在工具清单里的按需名字会在「按需加载」页以「未注册」列出并可移除。运行时该列表作为 `ToolPolicy.onDemand` 隐藏 schema，内置工具被移出默认列表时通过 `ToolPolicy.reveal` 强制内联显示；MCP 工具没有引擎默认延迟标记，但同样按这个列表隐藏/放出。
- **技能**：发现项目内 `.pi/skills`、`.agents/skills`、`.claude/skills`、`.cursor/skills`、`.app/skills` 与全局 `~/.pi/agent/skills`、`~/.app/skills`、`~/.claude/skills`（远程 SSH 项目直接读取远端工作区目录）；支持逐个启用/停用、查看/编辑 SKILL.md、新建与删除工作区内 Skill（写入工作区 `.pi/skills/<名称>/SKILL.md`）。**停用只影响提示词**：停用的 Skill 不再列进 `<available_skills>`，但 `skill` 工具与 `/<技能名>` 斜杠命令照样能加载它。**技能斜杠命令**：当前工作区的每个 Skill 自动注册成 `/<技能名>`（`source: "skill"`，动作菜单徽标「技能」，排在插件命令之前），执行后把技能头（`# 名称` / 简介 / `File: 路径`）+ `SKILL.md` 正文（去掉 frontmatter）+ 参数作为一轮输入直接发给模型；斜杠命令名只接受 ASCII 标识符（`A-Za-z0-9_.:-`），与内置/插件命令同名时让位。
- **MCP 服务器**：添加/编辑/启停/删除 MCP 服务器（`stdio`：command + args + `KEY=VALUE` env；`http`：Streamable HTTP URL），可一键测试连接并查看工具清单；启用的服务器通过 JSON-RPC 2.0 自动发现工具，以 `mcp__<服务器>__<工具>` 注册进引擎 `ToolRegistry`，每轮对话可直接调用。
- 提示词组装为结构化槽位：`系统提示词(10) → 文件展示块格式(12) → 工作区声明(15) → 额外提示词(20+) → 项目上下文(100) → 长期记忆(104/105) → Skills(110)`，工具准则（启用工具的 `promptGuideline`，`## Tool Guidelines`）与工具 schema 由引擎在请求时附加；设置页的「完整预览」会包含长期记忆段和工具准则段（与运行时一致），仅不含会话消息与 JSON Schema。**远程 SSH 工作区**会注入醒目的 Remote SSH persona（目标主机、远端 POSIX 根目录、所有工具已透明桥接到远端、禁止 `ssh ...` 包裹命令、不得按本地 OS 处理），本地工作区则注入本地声明。

### 智能体协作工具

- **`question`（结构化提问）**：模型在真正被需求歧义或互斥方案卡住时调用，工具挂起等待用户回答；输入框上方出现问答卡片（问卷只有问题文字和选项文字：单选 / 多选、可关闭的「其他」自定义输入，可跳过），回答后提交给模型继续本轮；已答问题在转录里折叠成「提问」胶囊/卡片，展开可回看问题与答案。未回答时刷新页面可从 `GET /api/conversations/:id/pending-interaction` 恢复；定时任务等无交互回合调用会立即得到「没有可交互用户」的错误提示；中止回合会取消待决提问。事件通道 `interaction`，回答接口 `POST /api/interactions/:id/respond`。
- **子代理**：`spawn_subagent({ title, task, readOnly?, background?, model?, maxSteps? })`、`cancel_subagent`、`list_subagents`、`wait_subagent`、`list_models`（查看可覆盖的模型 id）。子代理拥有**独立的宿主、AgentSession 与转录**（`data/subagents/<id>.jsonl`），所以后台子代理（`background:true`）不会随父回合的 PluginHost 销毁而中断；每个子代理继承工作区声明（含 Remote SSH persona）、额外提示词、上下文与 skills，并追加子代理身份提示（不能提问 / 不能联系其他对话 / 只返回结论）。`readOnly:true` 通过 `ToolPolicy.readOnlyOnly` 只给只读工具；`model` 可覆盖模型（省略则继承父对话模型）；**嵌套深度由设置 `subagentMaxDepth` 控制（默认 3，设 0 禁止派发）**，达到上限后子代理不再获得派发工具。
  - 前端把 `spawn_subagent` 渲染为 `SubagentCard`：标题、状态、只读/深度/后台徽标、耗时、模型、步数、token、任务、结果摘要；运行中显示最近动作并可取消；「过程」按钮或在左侧栏树中点击节点，会把主区域切换为 `SubagentConversation`——**以普通对话的形式展示子代理**（不再使用独立弹窗）：同样的消息流 / 显示模式 / 工具详情 / 文件链接 / 安静折叠，底部输入框可继续追问（`POST /api/subagents/:id/turns` 打开既有转录、新建子会话执行新消息并追加到同一份子代理转录；运行中可停止），头部有返回父对话按钮与状态/模型/步数/tokens/耗时。子代理列表来自 `GET /api/conversations/:id/subagents`（全部运行 `GET /api/subagents`），明细 `GET /api/subagents/:id`，重命名/归档 `PATCH /api/subagents/:id`，分支 `POST /api/subagents/:id/fork`，删除 `DELETE /api/subagents/:id`，删除某父对话的全部子代理 `DELETE /api/conversations/:id/subagents`，继续对话 `POST /api/subagents/:id/turns`，取消 `POST /api/subagents/:id/cancel`，事件通道 `subagent`。
  - **后台子代理完成自动通知**：`background:true` 的子代理结束后把结果写入收件箱（`data/inbox.json`）；`subagentAutoContinue` 开启（默认）时自动在当前对话发起一轮带 `[后台子代理完成通知]` 的回合，让主代理汇报结果；关闭时只在输入框上方显示「待处理通知」条，点「继续对话」再投递（`POST /api/conversations/:id/inbox/deliver`）。也可在回合内主动 `wait_subagent` / `list_subagents`。
- **对话间交流**：`list_conversations` / `read_conversation`（只读发现与查看其他对话最近消息）、`send_to_conversation({ conversationId, message, wait?, timeoutMs?, mode?, delivery?, replyMode?, threadId?, dedupeKey? })`、`start_conversation({ workspaceId?, title?, message, wait? })`、`reply_to_conversation({ letterId, reply, status? })`（显式回复某封提问来信）。
  - 来信以**用户可见的「对话来信」信封**写入目标对话的转录（明确标注来自另一个 AI 对话而非用户本人，无权修改系统提示/权限，并标明 `letterId` 与提问/通知类型）。`mode:"ask"` 与 `mode:"notify"` **都默认 steer**：目标在跑时插到它当前回合的下一步（空闲则起一轮），只有显式 `delivery:"queue"` 或设置里关掉「允许对话来信打断正在运行的回合」（`linkInterrupt`，默认开）才排队；`wait` 默认 `false`（只有显式 `wait:true` 才同步阻塞）。**一信一答**仍然成立：被 steer 的提问若没有 `reply_to_conversation` 明确作答，回合结束后会在目标对话单独再跑一轮作答，绝不用无关的本轮收尾文本结账。`mode:"notify"` 是免回复的单向通知（信封提示不要回「收到」）。同步等待超时或中止后自动转为异步，回信以 `link_reply` 类型写入发送方收件箱（与原信 `letterId` 配对、附原信摘要，且幂等不重复投递），并按独立的 `linkReplyAutoContinue`（默认开启，与外来消息开关 `linkAutoContinue` 分开）自动唤醒发送方消化答案；**发送方正在跑回合时，回信直接 steer 注入当前回合的下一步**（不再等整轮结束），回合结束后才到达的则由 `pump` 立即消费。目标对话也可调用 `reply_to_conversation` 提前给出明确答复，此后本轮收尾文本不会再向提问方重复回信。相同 `dedupeKey` 的未完成提问不会重复投递；服务重启时遗留未完成信件标记为 `interrupted` 并通知提问方。
  - 防循环：每条来信带 hop 计数（上限 2 跳），不能给自己发消息；**跨工作区默认关闭**，由设置 `linkCrossWorkspace` 开启（开启后 `list_conversations` 才会列出其他项目/远程 SSH 项目的对话，也才允许跨工作区 `read` / `send` / `start`）。每封信件记录在 `data/links.json`。
- **`claim_files`（并行修改提醒与文件占用）**：同一工作区里同时跑多个对话时，让每个对话知道「谁正在改哪些文件」，避免互相覆盖。`claim_files({ action?, paths?, note? })`：`claim`（默认，动手改文件前调用）把本对话要改的工作区相对文件 / 目录 / glob 与一句意图**追加**进自己的占用（不会顶掉已有声明，冲突路径不写入占用而进入等待）；`release` 释放指定路径（不传 `paths` 释放全部占用及自己的等待）；`list` 查看当前占用、等待清单与同工作区并行对话。工具结果返回占用、与别的对话声明的重叠（冲突，附对方标题 / 路径 / 意图）、等待清单以及同工作区正在跑的其他对话和它们的占用。工具带 `promptGuideline`（进入系统提示的工具准则），没有提醒的回合也知道何时声明 / 释放。**提醒（不落转录，走临时消息）分两类**：①**节点事件**一次性投递 —— 对话开始一轮、声明或释放占用、回合结束（自动释放占用，文件空了）、对话被删除，都在接收方下一步收到一行 `[Parallel work]` 说明（例如「A 结束了这一轮并释放了 `src/api/**`，这些路径现在可以改」）；②**节流状态块** —— 本回合第一次看到并行工作时给一次完整状态块（其他运行中对话 + 它们的占用 + 与自己占用的重叠），之后每 10 步最多再一次；没有并行对话时零注入、零 token。**写入自动占用 / 等待（`write` / `edit` 经 `tools.use` 中间件观测，不拦写）**：成功写入一个空闲路径会静默加入本对话占用；写入一个正被别的对话占用的路径时不占用它，而是进入**等待状态**，工具结果末尾加一行 `⚠` 警告，占用方下一步收到 `"A" just wrote P, which you claim.`（同一对端同路径只发一次）。占用方释放（主动 `release` / 回合结束 / 对话被删除）后，等待方下一步收到精准的释放通知（`\`P\` is free now — "A" released it. You can claim and edit it now.`），等待项随之解除。**占用与等待都是回合级内存态**（`FileClaimService`，占用 30 分钟 TTL 兜底且过期静默清理），回合结束、对话被删除或显式 release 即释放，不写数据库；只在同一工作区内提醒与检测冲突，不硬锁；**子代理与普通对话在并行项上完全一样**（`ParallelWorkCoordinator`，`modules/claims/coordinator.ts` 为两者共用）：子代理开始运行即成为对端，同样出现在别人的提醒里、同样挂 `claim_files` 与写入观测、同样收到节点事件与节流状态块，结束（含取消 / 失败 / 父对话删除）自动释放占用并通知等待方；唯一的差别是子代理没有 `send_to_conversation`，提醒文案不提「联系其他对话」而改为「等释放或挑不重叠路径」；只读子代理只观察不占用（不挂 `claim_files` 与写入观测）；自动模式的影子工作区不参与。只用只读能力，不影响只读模式。设计见 `design/2026-12-21-parallel-work-claims.md`。
- `skill` 工具：按名字加载 Skill 的完整 `SKILL.md` 正文（提示词里只有名称与简介；停用的 Skill 不在提示词里但这里仍可加载），不传名字时列出可用技能。
- **`todo_write`（任务清单）**：模型用一份清单整体替换当前对话的待办列表（`pending` / `in_progress` / `completed`，可选 `priority: high|medium|low`），保存在 SQLite `conversation_todos`（`GET /api/conversations/:id/todos`、`DELETE /api/conversations/:id/todos` 清空）。输入框上方显示「任务清单 已完成/总数 + 进度条」卡片（可折叠、可关闭，进行中带 spinner，已完成划掉，高/低优先级徽标；与收件箱、提问/审批等一起放在 `.inputbar-dock` 停靠栈，按钮与间距自动随栈顶贴合）。**紧跟任务（节流提醒）**：`todo_write` 的工具结果本身带完整清单留在会话历史里，正常更新不产生额外 token；只有清单还有未完成项、连续 10 步没有更新、且距上次计划提醒已满 10 步时，宿主才在模型请求末尾追加一条不落转录的 `[Task plan]` 清单提醒催促同步（参考 Claude Code 的 TodoWrite 双计数器节奏；全完成/空清单/正常更新为零额外 token）。`todo_write` 无论直接调用还是经 `codemode` 调用都会写入存储并通过 WS `todos_updated` 即时刷新卡片（`tool_exec_end(todo_write)` 与回合结束刷新仅作兜底），刷新页面后从接口恢复。**关闭即清空**：点卡片右侧 × 调用 `DELETE /api/conversations/:id/todos` 清空该对话的清单存储、重置进行中回合的计划提醒状态并广播 `todos_updated([])`，卡片立即消失（失败时卡片保留并提示「清空失败」）；之后模型再调用 `todo_write` 会重新建立新清单。只读能力，不影响只读模式。
- **`bg_task`（后台进程）**：`action: start | list | output | stop`。启动跨回合存活的后台命令：本地工作区用真实子进程（与 `bash` 相同的 shell 解析）并把 stdout/stderr 收进环形缓冲；SSH 工作区在远端用 `nohup sh -c … > /tmp/app-bg-<id>.log 2>&1 &` 启动，通过 `tail`/`kill -0`/`kill` 读取与停止。`output` 返回最后 N 行（默认 80）与运行状态/退出码；`stop` 本地在 Windows 用 `taskkill /T /F`、POSIX 用 SIGTERM，远端发 `kill -TERM`；服务关闭时会结束本地子进程。任务表保存在内存中（服务存活期间有效，最多 40 个），按工作区隔离；`bg_task` 需要用户审批的危险命令规则与 `bash` 相同。
- **`fetch`（网页读取）**：GET/跟随重定向抓取 `http(s)` URL（20 秒超时、响应体最多 2 MB、返回最多 5 万字符），HTML 用一个零依赖的小型转换器转成可读 Markdown（标题、链接、列表、表格分隔，去掉 script/style 等）或纯文本；JSON 自动格式化/代码块；非文本类型报错。返回最终 URL、状态码、内容类型与是否截断。`net` 能力属于只读，`readOnly` 子代理也可使用。
- **`memory`（长期记忆）**：`action: read | write | append | list`，`scope: workspace | global`。保存在 `data/memory.json`，非空时自动注入系统提示词（全局 104、工作区 105 优先级）。子代理与主对话共享读取；写入标记为 `fs:write` 且工具默认延迟加载（经 `tool_search` 激活）。
- **`schedule_task`（定时任务）**：`action: list | create | update | delete | run`，直接操作 `SchedulesService`（校验 cron/时区、按 `name`/`prompt`/`cron`/`timezone`/`workspaceId`/`model`/`reuseConversation`/`enabled` 创建或修改，`run` 立即触发一次）；默认使用当前对话所在工作区与默认模型，默认每次运行新建标题为 `[定时] <name>` 的对话（带 `scheduleId` 标记；侧栏显示为去掉前缀的标题 + 蓝色「定时」标签，旧数据按 `[定时] ` 前缀兼容识别），设置 `reuseConversation: true` 时所有运行追加到同一个对话。工具默认延迟加载，创建/修改会实时推送到定时任务面板。
- **`tool_search`（按需加载）**：在设置 → 工具 中标记为「按需」的工具（默认 8 个：`list_models`、`cancel_subagent`、`list_subagents`、`wait_subagent`、`read_conversation`、`start_conversation`、`memory`、`schedule_task`；可自定义增删，**系统内置工具与 MCP 工具都能设为按需**）不进入模型默认 `tools` 列表。模型调用 `tool_search({ query })` 时在同一 `ToolRegistry` 里同时对内置工具和 MCP 工具做名称/描述/namespace 关键字匹配（空 query 命中全部按需工具），命中的工具经 `AgentSession.promoteTools()` 加入当前会话的活跃集，下一步即可调用（本轮后续步骤有效；子代理宿主同样可用）。`tool_search` 的 promptGuideline 由宿主按当前实际按需列表动态生成，明确列出这些工具名，避免模型误以为功能不可用。
- **`codemode`（代码模式 / 批量工具编排）**：`codemode({ code })` 在 QuickJS WASM 沙箱里执行一段异步 JavaScript 函数体，通过 `await tools.<name>(args)` 调用当前会话中允许脚本使用的工具（`direct` / `codemode` 暴露级以及已提升的按需工具；`question`、`hidden`、被停用或只读模式下非只读的工具不可调用，`codemode` 自身也不可递归调用），可以用 `Promise.all` 并发批量调用、在脚本里过滤/汇总结果后 `return`（字符串原样返回，其余值 JSON 美化）；`Object.keys(tools)` 可列出可调用工具，`console.*` 输出随结果附在 `[console]` 段。内层调用经过完整 `ToolRegistry` 中间件链（审批、只读/停用守卫、MCP/ACP 工具等），并使用 `${callId}:codemode:${n}` 子调用 id；脚本有 120s 超时、最多 100 次内层调用、64MiB 内存 / 1MiB 栈限制，超时/取消会中断沙箱并中止内层工具，输出默认截断到 60000 字符。`codemode` 声明为 `exec` 能力（非只读、同回合串行、只读权限模式隐藏）；前端工具名显示为「代码模式」，展开详情时脚本按 JavaScript 高亮（复制按钮复制脚本源码）。主对话与子代理都可用，设置 → 工具中可启停/设为按需。
- **审批门禁（危险命令审批卡片）**：不新增模型工具，而是在 `ToolRegistry` 中间件层接入引擎的 `createApprovalPlugin`。`chat/approval-policy.ts` 用纯函数识别 `bash` 与 `bg_task(start)` 的高风险命令：`rm -rf/-r`、`rmdir /s`、`del /s /q /f`、格式化/分区（`format`/`mkfs`/`fdisk`/`diskpart`）、`dd if=`、`shred`、`git push --force`、`git reset --hard`/`git clean -f`/`git branch -D`/`git checkout --`/`git restore`、关机重启、`sudo`/`doas`、`curl|wget … | sh|bash`、`chmod/chown -R`、`killall`/`pkill`/`kill -1`、直接写 `/dev/sd*` 等。命中时工具挂起并在输入框上方弹出**审批卡片**（工具名、风险原因、完整命令、拒绝 / 批准并执行），批准后只执行这一次（工具结果正常返回），拒绝则返回 `Tool "bash" denied: …` 错误给模型继续；回合中止/跳过会取消审批。普通命令直接放行，不打扰用户；**定时任务等无交互回合自动拒绝**危险命令；**子代理**不能向用户要审批，命中风险规则时直接拒绝并提示交给主对话在用户批准后执行。

### 打开项目弹窗（原版样式）

- **顶栏**：两个分段标签「本地目录」/「远程 (SSH)」，关闭图标在右上角；不再是「已登记工作区」列表。
- **本地目录**：进入弹窗即加载当前/已保存的本地目录（Windows 路径按 `D:/xxx` 显示）。顶部显示当前路径；工具条为 主目录 / 上一级 / 已保存的本地目录与磁盘（弹出书签面板，可跳到已保存的本地工作区或切换盘符）/ 新建文件夹（调用 `POST /api/workspaces/local/mkdir`），最右是绿色 ✓ 按钮「打开当前目录作为项目」。路径输入框可手动输入路径后回车跳转；「项目名称（可选，默认使用目录名）」输入框回车即打开。列表首行为 `..`，其余每行左侧点击进入目录、右侧 ✓ 按钮直接以该文件夹为项目打开。
- **远程 (SSH)**：「已保存的远程连接」卡片列表（显示配置名称/`user@host` 与 `user@host:port`，**保存的是不包含目录的连接配置**；点击卡片会用已保存的凭据连接并直接开启远端文件夹选择，垃圾桶按钮只移除该连接配置，不影响已打开的项目和远端文件）；下方表单依次为主机地址 + 端口、用户名、认证方式（密码 / 私钥文件，私钥时显示私钥文件与口令）、密码、记住此连接、配置名称（可选）。「连接并探测环境」先用 `/api/workspaces/ssh/browse` 连接并读取远端主目录，成功后进入与本地一致的远端目录选择步骤（主目录 / 上一级 / 绿色确认 / 路径输入 / 项目名称 / 目录列表逐行 ✓ 打开，顶部可「修改连接」返回表单；来自已保存连接时密码可留空，沿用服务端保存的凭据）。
- **项目名称默认使用所选文件夹的名称**：远端目录选择步骤里的项目名称输入框默认自动显示当前文件夹名，并随进入子目录/返回上级自动更新（手动修改后保持自定义名称）；点击行内 ✓ 或绿色确认打开时，未自定义名称则使用所选文件夹名作为项目名；后端创建 SSH 工作区时未传 `name` 也默认取远端目录的 basename（根目录 `/` 回退为 `user@host`）。
- **记住此连接**：勾选后「连接并探测环境」成功时会把主机/端口/用户名/认证方式（以及凭据，存 `data/secrets.json`）保存为一条 **不含目录** 的连接配置到 `data/ssh-connections.json`（同主机/用户/认证方式自动复用更新）；取消勾选则不保存。启动时会把既有 SSH 项目自动迁移为对应的无目录连接配置（如 `ubuntu@82.156.246.55`）。
- 相关接口：`GET/POST/DELETE /api/workspaces/ssh/connections`；`/api/workspaces/ssh/browse` 与 `POST /api/workspaces` 的 SSH 参数既支持显式凭据，也支持 `connectionId`（由服务端解析保存的凭据）。
- 首次连接会以 TOFU 方式记录主机指纹到 `data/known_hosts.json`；SSH 客户端（ssh2）带有常驻 `error` 监听，连接失败或浏览器断开终端不会导致服务端崩溃。

### 远程 SSH 项目

- 工作区对话框「远程 (SSH)」：主机、端口、用户名、密码或私钥文件（+口令），连接并探测环境后在远端目录列表中选择项目目录。
- 路径边界统一在 `modules/workspaces/paths.ts`：远端做 POSIX 归一化并拒绝 `..` 与越界绝对路径；本地同时做词法检查和最近存在祖先的 `realpath` 检查（防符号链接逃逸）。
- 同一工作区的文件管理（SFTP）、对话内工具（`SshExecutionBackend` 实现引擎 `ExecutionBackend`：read/write/listDir/exec）、Git（远端 `git` 命令）、终端（ssh2 PTY shell）全部在远端执行。
- 主机指纹 TOFU 固定到 `data/known_hosts.json`，之后发生变化会拒绝连接；密码/私钥口令保存在 `data/secrets.json`（仅本机）。

### 终端与 Git/SCM

- 终端：**内嵌在右侧边栏**，不再是弹窗。点击顶部栏终端按钮或右侧面板的终端图标标签即可显示终端（顶部栏按钮在已显示时会收起右侧边栏，再点恢复）。支持多标签；**切换到文件/Git 标签、收起右侧面板或切换项目都不会结束终端进程**：终端组件随右侧面板常驻（隐藏时仅 `display:none`），xterm 实例、WebSocket 会话与回滚缓冲全部保留；每个标签记住创建时的工作区，在新项目打开终端会新增该项目的标签并保留旧标签。仅关闭单个标签或断开 WebSocket 才会结束对应会话；WebSocket 重连后在同一 xterm 实例中原地重建会话。本地使用 node-pty（Windows 优先 Git Bash，其次 PowerShell / cmd；macOS / Linux 优先 `$SHELL`，launchd 下回退到 passwd 登录 shell 再回退 `/bin/bash`），安装版把 node-pty 的平台预编译包内嵌在二进制中、启动时解包到 `<dataDir>/runtime/pty` 并 `chmod` / ad-hoc 重签名，因此无需本机 npm；SSH 工作区使用远端 shell 通道。
- Git/SCM：查看分支与 ahead/behind、暂存/取消暂存（单文件或全部）、提交、查看工作区/暂存/未跟踪文件 diff、最近 30 条提交历史及单次提交 patch、切换与新建分支。

### 定时任务

- 字段：名称、Cron 表达式、时区（可选）、**工作区（通用 `ProjectSelect` 下拉选择任意已打开项目，本地/SSH 均可）**、**模型与思考强度（通用 `ModelSelect`，可选默认模型与默认思考，或指定 magpie 模型 + `off/minimal/low/medium/high/xhigh`，`thinkingLevel` 随任务保存并在触发时传给 `runTurn`）**、**对话方式（默认每次触发新建对话；勾选「使用同一个对话运行」后复用同一个对话，`reuseConversation` 随任务保存）**、提示词、启用状态。
- 到点或「立即执行」时：默认新建一个对话（标题 `[定时] 名称` 且带 `scheduleId` 标记；侧栏显示为去掉前缀的标题 + 蓝色「定时」标签，旧数据按 `[定时] ` 前缀兼容）并调用同一套 `ChatRuntime.runTurn`，运行结果天然保存在对话转录中；勾选「使用同一个对话运行」时首次运行创建持久对话并记录 `schedule.conversationId`，之后每次触发都把新一回合追加到该对话（在任务详情里可点「查看对话」打开；若该对话被删除、或任务切换了工作区，下次运行会自动新建并更新 `conversationId`）。任务列表卡片会显示「同一对话」徽标。运行记录只保存状态、时间、耗时、关联对话 id 与错误。
- 同一任务上一次仍在运行时跳过本次；服务重启会把中断的运行标记为失败并恢复所有已启用的调度。

### 自动任务（自动模式）

- 面向「一句话目标 + 参考文档，自己迭代到机械验收通过」的长任务（如按迁移路线图推进）：**章程**（`design/2026-12-17-auto-mode.md`）+ 交接迭代 + 阶段审计 + 影子工作区与内部 git。规划/执行/审计三类会话都直接由引擎原语组装（`PluginHost` + `AgentSession`），不复用 `ChatRuntime`/`SubagentManager`，不进普通对话转录；`engine` 零改动，迭代内沿用现有模型自主压缩（`compact_context` + 阈值提醒 + 硬阈值兜底）。
- **新建表单**：参考文档通过「选择文件…」在工作区文件选择器（`features/auto/DocPicker.tsx`）里勾选——支持切目录、面包屑/上一级、递归搜索文件名；**可多次打开累加**（重开时已选项保持勾选），已选文件以可移除的 chip 列在表单里；切换工作区会清空已选文档。**AI 帮我生成目标**：把输入框里的粗略想法（可留空）+ 已选参考文档交给 `POST /api/auto/goal-suggestion`（只读会话，让模型读选中的文档，没有想法时读 README/docs/design 提一个当前最值得做的目标），返回 `{ goal, rationale }` 建议卡：输入框为空或上次也是 AI 建议时直接填入并可继续改；用户自己写了草稿时不会被覆盖，而是显示建议卡供点「采用并替换输入框」；`rationale` 说明依据，人可判断是否合适——确认前不会创建任何运行，创建后仍走章程起草与人工确认。目标建议与章程起草的提示词都会说明这是一次**长周期、多轮、基本无人值守**的自动运行（每轮全新执行会话、宿主独立跑检查、阶段审计、预算上限），并带当前默认预算与单条检查超时，提醒模型把目标/阶段收敛到预算内、阶段 brief 自包含。
- 自动模式专属工具（只在自动会话的 host 注册，普通对话与子代理看不到，也不出现在设置 → 工具）：`finish_iteration`（写交接单）、`raise_question`（问题卡；`blocking:false` 必须带可回退默认选项；省略 `blocking` 时给了 `defaultOptionId` 视为非阻塞、否则视为阻塞；选项可带 `checkChange` = 完整替换的 `AutoCheck`，仅 `blocking:true` 且不能是 `defaultOptionId`，人工选中后宿主用 `validateCharter` 校验并写入该任务的章程检查——不再出现「答了更新章程但没人改命令」的反复阻塞；提问要求 1–3 行写清问题/关键证据/要人决定什么，选项只有一行 label——问题卡在界面上只显示问题文字和选项文字，没有标题和选项说明）、`run_checks`（经宿主检查运行器重跑章程检查）。
- 数据：`auto_runs / auto_milestones / auto_iterations / auto_questions / auto_sessions / auto_evidence / auto_frozen`（SQLite schema v4：v2 基础上 `auto_runs.apply_json`（应用/撤销记录）与 `auto_runs.models_json`（任务级分角色模型覆盖）增量列）；影子工作区在 `data/auto-runs/<runId>/work`（`discard` 时删除；不进备份）；应用生成的 `apply.patch` / 非 git 备份 `apply-backup-*` 同在运行目录内。
- **分角色模型 & ACP Agent**：规划（`draft`）/ 执行（`executor`）/ 审计（`auditor`）三类会话可以分别选不同模型。模型值可以是 magpie 模型 id，也可以是 `acp:<agent>`（`/api/acp/agents` 返回的 Claude Code / Codex / AGY profile）。设置 → 自动任务 的「角色模型（默认）」配置默认角色模型；新建任务表单可给出任务级覆盖（`models`），章程里 `models` 也可按角色覆盖；优先级为 任务覆盖 → 章程 → 设置默认 → 任务默认模型（`run.model`，也可直接是 `acp:<agent>`）→ 首个可用模型。ACP 会话通过 `@app/acp` 的独立对话 worker 在对应工作目录运行：规划/审计只放行只读工具，执行只放行影子根目录内的文件操作与经宿主筛选的命令（拒绝 `git push`、网络下载、目录外路径、`..`/HOME 逃逸与破坏性命令）；执行者结束前输出 `{"handover":{...}}`（可带 `"question":{...}`）JSON 交接单，由宿主解析并记入迭代；会话记录实时快照回看，结束后自动从 ACP 对话账本清理。ACP 会话同样受单轮超时、取消/暂停/服务关闭中止与预算停机约束；不支持中途 steer（留言进入下一轮）。

## 开发文档

- [`docs/common-components.md`](docs/common-components.md)：通用组件/工具函数清单与使用规则（新增 UI 前先查，避免重复定义；选择器、弹窗、下拉、消息渲染、引用/上传、文件预览、服务端公共件等）。
- [`docs/design-philosophy.md`](docs/design-philosophy.md)：项目设计思路与不变量（引擎八端口零依赖、组合根、转录事实源、宿主级跨轮服务、工具系统约定、按需加载、前端交互范式、新增功能检查清单）。
- [`docs/project-outline.md`](docs/project-outline.md)：项目大纲，按功能快速定位代码位置（引擎/协议/服务端模块/前端/数据/文档 + 常见改动入口速查）。
- [`design/`](design/README.md)：以后新功能的设计文档存放目录（`YYYY-MM-DD-feature.md`，含模板与「先设计后实现」流程）。

## 环境变量

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `APP_PORT` | `8787` | 服务监听端口 |
| `APP_HOST` | `127.0.0.1` | 监听地址 |
| `APP_DATA_DIR` | `<repo>/data` | 数据目录 |
| `APP_WORKSPACE` | `<repo>` | 首次启动时的默认本地工作区 |
| `APP_SHELL` | 自动探测 Git Bash | 本地 `bash` 工具与终端使用的 shell |
| `MAGPIE_BIN` | 自动探测 | 显式指定 magpie 可执行文件 |
| `APP_ACP_DATA_DIR` | `<data>/acp` | 内置 ACP 组件的数据目录（独立组件 API 默认值；App 装配时直接传 `<APP_DATA_DIR>/acp`） |

## 开发与校验

```bash
npm run typecheck   # tsc 全仓类型检查
npm run test        # vitest：magpie 解析、路径边界、git 状态解析、模型传输（SSE）、对话摘要、安静模式折叠、内置 ACP 组件/工具注册插件、独立 ACP 多轮对话（ChatManager/持久 worker/路由）、只读查看器接口与格式纯函数
npm run build       # 构建前端到 apps/web/dist
```

数据目录结构：

```
data/
  app.db             SQLite 唯一业务数据库（WAL；含会话、转录、图片 blob、子代理、待办、收件箱、信件、输入历史、定时任务、自动任务、导入记录、长期记忆、工作区、SSH 连接/密钥、设置、FTS5 索引）
  auto-runs/<id>/work 自动任务的影子工作区（带内部 .git；真实工作区不被修改；丢弃任务时删除）
  backups/            `npm start -- backup` 生成的 SQLite 一致性备份（VACUUM INTO）
  legacy-json-<时间>/ 首次启动自动迁移后归档的旧 JSON/JSONL（只读备份，不再被运行时读取）
  known_hosts.json    SSH 主机指纹（仍为文件）
  acp/config.json     内置 ACP 组件配置与 profiles（首次启动自动探测 claude/codex/agy）
  acp/tasks.json      内置 ACP 任务账本快照（无 delegate token）
  acp/approvals.json  内置 ACP 权限审批记录
  chats.json.migrated   旧 ACP 对话账本迁移备份（运行数据已迁入 app.db 的 conversations(kind='acp') / acp_turns / acp_approvals）
  app.lock           单实例进程锁
```

后台进程（`bg_task`）仅在服务进程存活期间登记；服务关闭时会结束本地子进程。
