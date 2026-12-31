<div align="center">

<img src="./assets/readme-banner.svg" alt="Moor — 多 Agent 共生网络 × 万物皆可插件" width="100%" />

<p>
  <a href="https://github.com/xing-shuyin/moor/releases/latest"><img src="https://img.shields.io/github/v/release/xing-shuyin/moor?style=for-the-badge&color=10b981&labelColor=111827&logo=github" alt="Release" /></a>
  <a href="https://nodejs.org/"><img src="https://img.shields.io/badge/Node_SEA-Zero%20Dependency%20Runtime-111827?style=for-the-badge&logo=node.js&logoColor=34d399" alt="Node SEA" /></a>
  <a href="./docs/plugin-development.md"><img src="https://img.shields.io/badge/Omni_Plugin-Platform_2.0-111827?style=for-the-badge&labelColor=111827&logo=webassembly&logoColor=5eead4" alt="Omni Plugin Platform 2.0" /></a>
  <a href="#multi-agent"><img src="https://img.shields.io/badge/Multi--Agent-ACP%20%C3%97%20Subagents%20%C3%97%20Links-111827?style=for-the-badge&logo=probot&logoColor=34d399" alt="Multi-Agent" /></a>
  <a href="#license"><img src="https://img.shields.io/badge/License-MIT-111827?style=for-the-badge&labelColor=111827" alt="MIT" /></a>
</p>

**不是又一个套壳聊天框，而是一台住在本机、能让异构 AI Agent 彼此通话、并让系统自身被插件实时重塑的工作台。**

[🚀 一分钟启动](#quickstart) · [🕸️ 多 Agent 协作](#multi-agent) · [🧩 Omni 插件宇宙](#plugins) · [🤖 自动模式](#auto-mode) · [📱 移动端](#mobile) · [📚 开发文档](#docs)

</div>


<p align="center">
  <img src="./assets/screenshots/desktop-workbench.png" alt="Moor 桌面工作台实机：工具卡、子代理协同、Mermaid 架构图与插件侧栏面板" width="100%" />
</p>
<p align="center"><sub>▲ 实机截图：Moor 主工作台（Silk Dark 主题）—— 工具调用卡、子代理执行、Mermaid 架构图与插件插槽面板</sub></p>

---

## 为什么是 Moor？

大多数 Agent 工具止步于「一个模型 + 一堆工具」。**Moor 把两件真正困难的事做成了底座能力：**

1. **Agent 不再是孤岛。** 原生主对话、嵌套子代理、对话间全双工信件、Claude Code / Codex / Antigravity（ACP）在同一张协作网络里互通消息、共享文件占用协调；你还可以直接把引擎换成任意 ACP Agent，开一段持久多轮会话。
2. **系统本身可以被插件「叠罗汉」。** 不靠黑盒 fork 改源码——Omni Plugin System 在**零 npm 依赖、八个固定端口的纯微内核引擎**之上，向外部插件开放了从模型请求、上下文压缩、工具执行到 WebSocket 广播的**全流程钩子**、**内置工具热替换**、**跨插件服务装饰总线**和 **21 项平台原语权限**。写两个 `.mjs` 文件，保存即热重载；改坏了，自动回滚。

> **一句话：** 内核稳如磐石（8 ports / 0 npm deps），外壳千变万化（21 permissions / 16 UI slots / 插件叠插件），网络里的每个 Agent 都能直接对话。

### 目录速览

- [✨ 全景能力](#overview)
- [🚀 快速开始](#quickstart)
- [🕸️ 多 Agent 协作网络](#multi-agent)
- [🧩 Omni 插件系统](#plugins)
- [🤖 自动模式 · 机械验收驱动的长任务](#auto-mode)
- [📱 移动端 · 口袋里指挥整支 Agent 军团](#mobile)
- [🛠️ 工程级工作台体验](#workbench)
- [🏛️ 架构与设计哲学](#architecture)
- [🌐 多语言（中英内置 + 语言包插件）](#i18n)
- [📚 架构与开发文档](#docs)

---

<a id="overview"></a>

## ✨ 全景能力一览

| 领域 | 亮点能力 |
| --- | --- |
| **🕸️ 多 Agent 协作** | 4 层协作拓扑：`spawn_subagent` 嵌套/后台子代理、对话间 `send_to_conversation` 全双工通信、`claim_files` 并行文件占用与冲突提醒、`acp_chat` 连接 Claude Code / Codex / Antigravity 并支持 **ACP ↔ ACP 点对点直连** |
| **🧩 Omni 插件系统** | 纯 JS ESM（`server.mjs` + `client.mjs`）免编译运行；21 项细粒度权限、16 个前端插槽；`pipeline` 全流程 waterfall / bail / around；`features` 包装或替换内置 `bash`/`read` 等工具；`services` 插件叠插件；Platform 2.0 会话驱动 / 模型直调 / 持久任务 / 加密密钥代理 / Outbox / 策略审批 / 观测诊断 |
| **🔥 在线热开发与分发** | 在线编辑源码热重载（失败自动回滚）、内存 `hot_patch` 不落盘实验、`fs.watch` 自动重载；支持 **GitHub URL / `.zip` / `.tar.gz` 一键安装**、`manage_plugin` 一键打包、Ed25519 签名校验与权限扩大确认 |
| **🤖 自动模式（Auto Mode）** | 一句话目标 → 章程起草与人确认 → 每轮全新执行会话 + 交接单 → **影子工作区**（独立 git）→ 宿主权威检查 + 阶段只读审计 → **终局变异反证** → 一键应用到真实工作区（可撤销、可自动推送建 PR） |
| **📱 移动端原生体验** | 390px 自适应单列布局：左滑会话抽屉（ACP 徽标混排、Agent Mesh 卡片）、右侧全屏工作台抽屉（Git / 文件 / 终端）、**手机端直接点按 ACP 权限审批**、自动模式章程审阅与移动插件中心 |
| **🧠 上下文与工具编排** | `codemode` QuickJS WASM 沙箱脚本批量并发调工具（内层仍走完整权限与审批链）；`tool_search` 按需提升工具；`compact_context` 模型自主压缩 + 结构化 State/Pinned 摘要；微压缩与 8 套提示词 Profile |
| **🖥️ 全功能 IDE 级外壳** | 本地 & 远程 SSH 工作区（SFTP / 远端 Git / 远端 PTY 终端）、专业 Git/SCM 工作台（逐块暂存、冲突合并、Stash、分支图）与 **GitHub PR 评审 / 检查日志 / Issues** 集成、**独立常驻终端工作台**（跨项目 PTY 不随切项目/断线销毁、512 KiB 输出回放、命令面板与重启守护）、对话/项目**跨项目置顶与拖拽排序**、侧栏全局搜索直达消息片段、对话导入与全文搜索、富媒体块（`mermaid` / `echarts` / `svg` / `html` / `file`） |
| **📦 零门槛交付** | Node SEA 单文件可执行程序（内嵌 Node 运行时与前端，`node-pty` 预编译包内嵌自解包），目标机器**无需安装 Node / npm**；`curl \| sh` 注册 launchd / systemd 后台服务，支持自动检查更新 |

---

<a id="quickstart"></a>

## 🚀 快速开始

### 方式一（推荐）：单文件二进制 + 一键系统服务

基于 Node SEA 打包，**目标机器不需要 Node.js 或 npm**。支持 macOS / Linux（x64 / arm64）。

```bash
# 一键安装并注册后台服务（默认监听 127.0.0.1:8787）
curl -fsSL https://github.com/xing-shuyin/moor/releases/latest/download/install.sh | sh

# 自定义安装目录、数据目录、插件目录与端口
curl -fsSL https://github.com/xing-shuyin/moor/releases/latest/download/install.sh | sh -s -- \
  --dir ~/.moor \
  --data-dir ~/.moor/data \
  --plugins-dir ~/.moor/plugins \
  --port 8787 --host 127.0.0.1
```

安装完成后，打开浏览器访问 **`http://127.0.0.1:8787`**。

<details>
<summary><b>服务管理、自动更新与 magpie 模型网关说明</b></summary>

```bash
~/.moor/bin/moorctl start|stop|restart|status     # 服务生命周期管理
~/.moor/bin/moorctl uninstall [--purge]          # 卸载（--purge 连数据一起删除）
tail -f ~/.moor/logs/server.log                  # 查看运行日志

# 也可以直接用二进制管理（支持前台/后台）
~/.moor/bin/moor start --port 9000 --data-dir /path/to/data
~/.moor/bin/moor status
```

- **自动更新**：安装版每 15 分钟检查 GitHub Release，顶栏出现「更新」按钮后一键后台下载、SHA256 校验、自检并自动重启。
- **模型网关 [magpie](https://usemagpie.ai/)**：Moor 通过 magpie 统一接入各家模型供应商（OpenAI 兼容 `/v1/chat/completions`），不绑定任何厂商 SDK。安装脚本会探测 `magpie`（可用 `MOOR_INSTALL_MAGPIE=1` 自动安装或 `--no-magpie` 跳过）；也可在「设置 → 模型供应商」中添加预设或自定义 OpenAI 兼容接口。
- **Linux 常驻提示**：使用 `systemctl --user` 且希望退出登录后继续运行，请执行 `sudo loginctl enable-linger $USER`。

</details>

### 方式二：从源码运行（开发）

要求 **Node.js >= 26**。

```bash
npm install
npm run dev          # 服务端 :8787 + 前端 Vite :5173（已代理 /api 与 /ws）

# 或者构建前端后单进程运行：
npm run build && npm start

# CLI 单实例控制（按数据目录加锁 data/app.lock）
npm start -- status
npm start -- start --port 9000 --data-dir D:/moor-data --workspace D:/work
```

### 自己构建全平台单文件产物

```bash
npm run build:sea                                 # 当前平台
npm run build:sea -- --all-platforms              # 一次打出 5 个平台（darwin-arm64/x64, linux-arm64/x64, win32-x64）
# 产物位于 dist/，也可推 tag 触发 GitHub Actions 云端打包：git tag v0.5.0 && git push origin v0.5.0
```

---

<a id="multi-agent"></a>

## 🕸️ 多 Agent 协作网络

Moor 不把「多 Agent」简化成「多开几个窗口」。它提供 **4 层互补、可互相组合的协作原语**，外加一套完整的**并行冲突避让机制**。

```mermaid
flowchart TB
  User(["👤 你 · 浏览器工作台"]) --> Main["🧠 主对话<br/>Moor Engine · 8 Ports"]

  subgraph Native["原生 Agent 生态"]
    Main -->|"spawn_subagent · 嵌套 / 后台 / 指定模型"| Sub["🌿 子代理树<br/>独立 Host / Session / Transcript"]
    Main <-->|"send_to_conversation<br/>ask 一信一答 / notify 免回 / steer 插队"| Peer["💬 其他项目对话<br/>全双工配对回信"]
    Main <-->|"acp_chat · 进程内 ToolRegistry 直连"| Claude["⚡ Claude Code"]
    Main <-->|"acp_chat"| Codex["⚡ Codex / Antigravity"]
  end

  Claude <-->|"peer-to-peer acp_chat<br/>无需主 Agent 中转"| Codex

  subgraph Coord["🛡️ 共享协作底座"]
    Claims["claim_files<br/>文件占用 · 等待队列 · 释放唤醒"]
    Inbox["Inbox & Steer<br/>异步完成自动唤醒 · 插话不丢"]
    ACPBridge["ACP Bridge（仅注入 worker 内部）<br/>App 本体不经过 MCP"]
  end

  Sub -.-> Claims
  Peer -.-> Claims
  Claude -.-> ACPBridge
```

<p align="center">
  <img src="./assets/screenshots/multi-agent-live.gif" alt="多 Agent 实时协同：主对话同时派生子代理、跨对话发信并汇总配对回信（实机录制 GIF）" width="100%" />
</p>
<p align="center"><sub>▲ 实机 GIF：一句指令同时触发 <code>spawn_subagent</code> 子代理与 <code>send_to_conversation</code> 跨对话通信，子代理报告与前端配对回信在同一条时间线上汇合</sub></p>

<p align="center">
  <img src="./assets/screenshots/multi-agent-workbench.png" alt="多 Agent 协同作战室静态全景：子代理卡片与跨对话信件回信" width="100%" />
</p>

### 1️⃣ 原生子代理（`spawn_subagent`）—— 可嵌套、可后台、可指定模型

- **独立生命周期**：每个子代理拥有独立的 `PluginHost + AgentSession + Transcript`，不随父回合销毁；父对话结束后仍可继续跑。
- **嵌套与并发**：支持嵌套派发（默认最大深度 3，可配 0–6）、后台并行执行、为不同子任务指定不同模型（例如用贵模型做架构规划、便宜快模型跑批量检索）。
- **完成即唤醒**：后台子代理完成后进入宿主 **Inbox**，自动唤醒主对话继续推进；主对话正忙时直接 **steer 注入当前回合下一步**。
- **权限收敛**：子代理不能直接向用户弹审批或提问，命中高风险命令自动拒绝并提示交回主对话处理，杜绝「无人看管的挂起」。
- **只读研究模式**：`readOnly: true` 子代理自动按工具 `capabilities` 过滤写与执行能力，只观察不改动，也不占用文件锁提醒。

### 2️⃣ 对话间全双工通信 —— 让两个长期项目互相请教

通过 `list_conversations` / `read_conversation` / `send_to_conversation` / `start_conversation` / `reply_to_conversation`，任何主对话都能给同工作区（或开启跨工作区后的任意项目）的另一个对话发信：

- **实时插话（steer by default）**：`ask`（提问）和 `notify`（单向通知）默认直接插入目标正在运行的回合下一步；目标空闲则立即起一轮。也可设 `delivery: "queue"` 排队。
- **严格「一信一答」，绝不串台**：被 steer 插入的 `ask` 如果目标没有用 `reply_to_conversation` 显式作答，回合结束后宿主会**单独再跑一轮专门作答**，绝不用无关的收尾文本糊弄提问方。
- **配对回信唤醒**：回信作为 `link_reply` 写入发送方收件箱，与 `letterId` 精确配对；发送方正忙则 steer 注入当前回合，空闲则自动唤醒。`dedupeKey` 防重复投递，`hop` 上限防循环互发。
- **安全隔离**：来信以醒目的「对话来信」信封写入转录，明确标记来自另一个 AI 而非用户本人，**不能篡改系统提示词或权限**。跨工作区通信默认关闭。

### 3️⃣ `claim_files` —— 多 Agent 并行改代码不打架

同一工作区同时跑多个对话和子代理时，谁来改 `src/auth.ts`？

- **主动声明与自动观测**：对话在改文件前调用 `claim_files` 声明路径与意图；成功执行 `write` / `edit`（含 `codemode` 内部嵌套调用）也会**自动占用**路径。
- **智能冲突提醒与等待**：写入别人已占用的文件时，工具结果附带 `⚠` 警告并自动进入**等待队列**；当对方释放占用（回合结束自动释放，或主动 `release`），等待方在下一步收到精准通知：*"`P` is free now — you can claim and edit it now."*
- **零噪音设计**：只有存在并行工作时才注入提醒，且状态块每 10 步最多一次；占用只存内存（回合级生命周期 + 30 分钟 TTL 兜底），**只做协作协调，不硬锁阻塞写操作**。子代理与主对话完全平权参与；ACP worker 内也注入了 `claim_files`。

### 4️⃣ 内置 ACP 多 Agent 组件 —— Claude Code / Codex / AGY 即插即用

`@app/acp` 是独立 workspace 包，通过 ACP（Agent Client Protocol）把外部编程 Agent 变成一等公民：

- **App 本体零 MCP 开销**：主对话只注册 **1 个统一工具 `acp_chat`**（`action: "start" | "send" | "read" | "list" | "wait" | "cancel" | "respond" | "approvals" | "agents" | "config"`），直接注册进引擎 `ToolRegistry` 调用组件方法，**不经过 MCP，也不需要启动独立 daemon**。
- **持久多轮 or 一次性任务**：`acp_chat start` 默认 `persistent: true` 开启常驻 worker + 持久 `session/new` 会话，后续 `send` 复用同一 sessionId 上下文连续；`persistent: false` 跑一次性任务不占侧栏。支持为会话指定 `model`，或运行中 `config` 热切模型（带能力表判断）。
- **ACP ↔ ACP 点对点直连（不用你当传话筒）**：每个持久 ACP worker 会被注入一个私有 MCP 桥 `acp-bridge`，暴露它自己的 `acp_chat` 工具。你只需要告诉两个 Agent 彼此的 `chatId`，它们就能**直接互相对话**（`send` + `wait=true` 内联拿回复，无重复回执唤醒；`noReply=true` 单向通知）。ACP worker 也能用 `targetConversation: true` 直接把进展发回主对话收件箱。
- **混排在侧栏的一等对话体验**：点击「新建对话」右侧小三角选择引擎，即可直接打开 Claude Code / Codex 的纯对话界面（`AcpChatView`）。ACP 对话与普通对话共用 `conversations` 表（`kind='acp'`）混排在项目列表下，带引擎徽标，支持重命名/归档/删除、`Ctrl+↑/↓` 循环切换运行中对话、面板内原生权限审批与分页历史。
- **事件驱动等待，拒绝 `sleep` 轮询**：`ChatManager.observeChat` / `waitForChatTurn` 由回合事件漏斗直接唤醒——对 Agent 和宿主代码都是硬约束（禁止 `bash sleep` 死等回话，要么结束回合让 push 唤醒，要么做一次 `wait=true` 阻塞调用）。

<p align="center">
  <img src="./assets/screenshots/acp-approval.gif" alt="ACP 原生权限审批实机：Codex 请求执行高风险命令，用户点击 Allow once 后自动续跑" width="100%" />
</p>
<p align="center"><sub>▲ 实机 GIF：Claude Code / Codex 的 <code>session/request_permission</code> 直接渲染成工作台原生审批卡，点击 <code>Allow once</code> 后 Worker 立即继续执行并流式回报结果</sub></p>

<p align="center">
  <img src="./assets/screenshots/acp-claude-code.png" alt="Claude Code 持久会话实机界面：计划、工具调用、测试通过摘要与模型选择器" width="100%" />
</p>

### 🏗️  bonus：外部生态接入（MCP 与对话导入）

- **标准 MCP 客户端**：支持 `stdio` 与 Streamable `http` MCP 服务器，自动发现工具并以 `mcp__<server>__<tool>` 注册进同一 `ToolRegistry`，同样支持按需加载、禁用与审批策略。
- **历史对话无损搬家**：一键从 `pi` / `claude` / `codex` / `agy` / `opencode` / `dsh` 扫描导入历史对话（或导出 Markdown / 中性 JSONL），直接进入 SQLite 树形转录。

---

<a id="plugins"></a>

## 🧩 Omni 插件系统

> **设计信条：桥接，而非另起炉灶。**
> 外部插件不改动引擎的八个端口，不建平行的工具框架，而是直接桥接进 `ToolRegistry`、`PromptComposer`、引擎事件总线、Express 路由、WebSocket 网关与前端 `Slot` 系统。

### 一眼看懂 Omni 的能力地图

| 层 | 权限域 | 你能做什么 |
| --- | --- | --- |
| **🎛️ 全流程控制** | `pipeline` | 用 `waterfall` / `bail` / `around` 拦截改写：**提示词组装 → 上下文消息 → 用户输入 → 模型请求参数（换模型/裁工具）→ 模型回复 → 工具调用前后 → 压缩摘要 → 转录落盘 → WebSocket 出站事件** |
| **🔧 系统热插拔** | `features` | `wrap` 给内置 `bash` 套多层洋葱中间件；`overrideTool` 临时换掉任意内置工具甚至其他插件的工具（停用自动还原）；`patchProfile` 热插拔引擎会话插件组；挂载 Express 热插拔中间件 |
| **🤝 插件叠插件** | `services`, `dependencies` | `host.services.provide / wrap / call` 跨插件服务总线与装饰器叠加；`capabilities` **能力契约路由**（按 `vector-store` 等能力名调用，带 JSON Schema 校验、版本与健康检查回退，不写死插件 ID）；强依赖自动拓扑排序与级联启停 |
| **🛠️ 基础扩展面** | `tools`, `prompt`, `http`, `storage`, `events` | 注册模型工具（全名 `plugin__<id>__<name>`，支持按需加载或动态注册）、系统提示词槽位、参数路由 HTTP hooks、SSE 流式响应、50MB 二进制上传、私有 KV、可靠事件 Outbox |
| **🎨 前端工作台** | `ui:slots`, `ui:commands`, `ui:notify`, `ui:pipeline` | **16 个开放插槽**（顶栏、底栏、消息操作、右键菜单、侧栏分组、全局浮层、设置面板…）、斜杠命令与 `@` 提及、跨插件命令总线、Toast/模态框/确认框、拦截 `prompt:submit` 与 `ws:inbound` |
| **🚀 Platform 2.0 原语** | `sessions`, `models`, `jobs`, `secrets`, `blobs`, `data`, `policy`, `telemetry` | 插件直接**编程式驱动完整 Agent 会话**、**零配置调用模型网关**（含 JSON Schema 结构化抽取）、**SQLite 持久 Cron/间隔任务**、**AES-256-GCM 密钥库 + OAuth2 自动刷新凭证代理**、内容寻址 Blob、文档集合、**策略审批与脱敏审计**、自动指标与诊断包导出 |

<p align="center">
  <img src="./assets/screenshots/plugin-hot-reload.gif" alt="插件源码在线热改实机：编辑器内改写 server.mjs 保存即热重载，HTTP 接口立即返回新数据" width="100%" />
</p>
<p align="center"><sub>▲ 实机 GIF：「设置 → 插件 → 源码热改」直接编辑运行中的 <code>server.mjs</code>，点击「保存并热重载」<strong>无需重启进程</strong>，新注册的 HTTP 接口与工具立即生效（语法/激活错误则自动回滚）</sub></p>

### 🔥 全流程管线（`host.pipeline`）—— 把模型的每一步都变成可组合的乐高

```js
// server.mjs —— 纯 JavaScript ESM，保存即生效
export default {
  async activate(host) {
    // 1. Waterfall：在模型发请求前动态替换模型 / 注入上下文
    host.pipeline.on("model:request", (req) => ({
      ...req,
      thinkingLevel: req.messages.length > 30 ? "high" : req.thinkingLevel,
    }), { priority: 50 });

    // 2. Bail：短路拦截高风险工具（返回非 undefined 立即阻断）
    host.pipeline.bail("tool:before_exec", ({ toolName, args }) => {
      if (toolName === "bash" && /DROP TABLE/i.test(String(args.command || ""))) {
        return { allow: false, reason: "Omni policy: DROP TABLE is forbidden." };
      }
    });

    // 3. Around：洋葱式包裹整个工具执行过程（计时、重试、缓存）
    host.pipeline.around("tool:after_exec", async (val, next) => {
      const out = await next(val);
      return { ...out, result: { ...out.result, content: redactSecrets(out.result.content) } };
    });
  },
};
```

核心点位一览（完整签名见 [插件开发手册](docs/plugin-development.md)）：

| 点位 | 类型 | 玩法举例 |
| --- | --- | --- |
| `prompt:compose` / `context:messages` / `turn:input` | waterfall | 注入企业规范、RAG 上下文、过滤敏感历史、改写输入 |
| `model:request` / `model:response` | waterfall | 按成本路由模型、裁剪工具 Schema、审查回复后再落盘 |
| `tool:before_exec` / `tool:after_exec` | bail / waterfall | 自定义权限门禁（`{ allow: false, reason }`）、工具结果脱敏与后处理（含 `codemode` 内层调用） |
| `submit:before` / `turn:before_prompt` / `turn:before_step` | bail | 输入入队前拒绝、模型调用前拦截、按自定义条件提前终止循环步 |
| `compaction:before` / `compaction:before_exec` | waterfall / bail | 自定义压缩摘要策略、禁止特定场景压缩上下文 |
| `transcript:append` / `ws:publish` | waterfall（后者**同步**） | 落盘前脱敏、改写或丢弃（返回 `null`）发往浏览器的实时广播 |

### 🧬 Platform 2.0：把宿主基础设施直接交给插件用

以前写个「定时同步 GitHub Issue 并自动开 Agent 修复」的插件，你得自己实现加密存 Token、Cron 持久化、调模型、重试队列。在 Moor 里：

```js
export default {
  async activate(host) {
    // AES-256-GCM 加密存 GitHub Token（主密钥与数据库分离），请求时自动注入且日志脱敏
    host.secrets.request({
      secretKey: "github_token",
      url: "https://api.github.com/repos/owner/repo/issues?state=open",
      allowedHosts: ["api.github.com"],
      allowMethods: ["GET"],
    });

    // SQLite 持久定时任务：支持超时、指数退避重试、overlap 策略与历史记录，重启不丢
    host.jobs.schedule(
      { name: "triage-issues", cron: "*/15 * * * *", overlap: "skip", retry: { maxAttempts: 3 } },
      async ({ signal }) => {
        const data = await host.data.query("issues", { where: { triaged: false } });
        const triage = await host.models.completeJson({
          prompt: `请对以下 issues 分类优先级：\n${JSON.stringify(data)}`,
          schema: { type: "object", properties: { items: { type: "array" } } },
        });
        await host.data.put("triage-runs", { at: Date.now(), triage });
      }
    );

    // 编程式驱动一个完整 Agent 会话去干活（事件驱动等待终态）
    const session = await host.sessions.create({ title: "Issue 修复专员", permission: "interactive" });
    await host.sessions.submit(session.id, "检查当前仓库的高优先级 issue 并给出修复补丁");
  },
};
```

### 🧱 插件叠插件：生态不是孤岛

- **装饰器式服务叠加**：插件 A `host.services.provide("formatter", impl)`；插件 B 用 `host.services.wrap("formatter", orig => ...)` 给 A 套一层增强（支持延迟装饰——B 比 A 先加载也能在 A 上线时自动生效）。B 被停用时装饰自动摘除，恢复 A 的原貌。
- **能力契约（Capabilities）路由**：调用方不绑定具体插件 ID，只声明「我要 `vector-store` 能力」，宿主按版本、优先级、健康检查自动选择实例，并用 JSON Schema 校验参数与返回值。
- **强依赖拓扑与级联**：`manifest.dependencies` 声明上游依赖后，启用下游会自动启用上游；停用上游会级联停用下游（标记 `cascadeDisabled`），重新启用上游时下游**自动恢复**。

### ⚡ 热改、热补丁与在线分发

| 开发/分发场景 | 方式 |
| --- | --- |
| **让 AI 帮你写并装插件** | 在提示词配置里切到内置 **「插件开发（Plugin Dev）」**，直接说人话需求。Agent 会自动调用 `manage_plugin`（`docs` 查手册、`write_code` 热改并自动回滚、`hot_patch` 内存试钩子、`package` 打 zip、`install` 在线安装） |
| **在线包 / GitHub 一键安装** | `POST /api/plugins/install { "url": "https://github.com/owner/repo" }` 支持 GitHub 仓库、`/tree/<branch>/<subdir>` 子目录链接、`.zip` / `.tar.gz` / `.tgz` 直链。纯 Node 安全解压（防 Zip Slip / 符号链接 / 压缩炸弹），覆盖升级走 `.staging` 原子替换 |
| **源码热改与自动回滚** | 「设置 → 插件 → 源码热改」直接编辑运行副本，保存即热重载；语法或激活失败**自动回滚旧代码并恢复旧实例**。默认开启 `fs.watch`，改文件 300ms 内自动重载 |
| **内存级热补丁** | `manage_plugin({ action: "hot_patch", id, patches: [...] })` 不落盘直接往运行时管线注入临时钩子，验证想法后再决定要不要写进文件 |
| **可信供应链治理** | `manifest.nodeModules` 声明敏感 Node 内建模块（未声明静态导入在激活前拦截）；`PLUGIN_SIG.json` **Ed25519 签名 + SHA-256 文件哈希**校验；覆盖安装若扩大权限返回 `409 PERMISSION_ESCALATION` 要求显式确认 |
| **插件文档同步纪律** | 插件任何代码/权限/接口变动必须同轮更新插件目录内的 `README.md`（已写入开发手册与 AI 开发提示词硬约束）——文档随包分发，永不脱节 |

<p align="center">
  <img src="./assets/screenshots/plugin-center.png" alt="Omni 插件中心：能力总线自省、Policy Guardian、Plugin Observatory 与在线热补丁管理" width="100%" />
</p>

<table>
  <tr>
    <td width="100%">
      <img src="./assets/screenshots/plugin-slots-in-workbench.png" alt="插件挂载前端插槽实机：顶栏 Mesh Pulse 胶囊与侧栏 Agent Mesh 卡片" />
      <div align="center"><sub>插件通过 <code>ui:slots</code> 将顶栏胶囊、侧栏「⚡ Agent Mesh」面板直接挂进工作台，零改宿主源码</sub></div>
    </td>
  </tr>
</table>

### 📦 内置与示例插件

| 插件 | 位置 | 说明 |
| --- | --- | --- |
| **Policy Guardian** | `plugins/policy-guardian/` | 基于 `host.policy` 的策略审批与审计中心：`allow / deny / ask` 规则、实时审批面板、敏感信息自动脱敏与可查询审计日志 |
| **Plugin Observatory** | `plugins/plugin-observatory/` | 基于 `host.telemetry` 的观测与健康中心：汇总插件钩子耗时、错误率、任务状态与能力契约，一键导出**脱敏诊断包** |
| **QQ 消息服务** | `plugins/qq/` | 接收 QQ 官方机器人全量消息并推送 Webhook，通过工具与 HTTP hooks 让其他程序/Agent 收发 QQ 文本与富媒体，自带管理工作台与 `/qq-send` 命令 |
| **Hello Tools / Hello Panel** | `examples/plugins/` | 最小可运行示例：工具注册 + HTTP 钩子，以及前端底栏徽标 + 斜杠命令 |

> ⚠️ **路径纪律（新手最常踩的一点）**：Moor 运行时只加载 **`<pluginsDir>/<id>/`**（安装版默认 `~/.moor/plugins/<id>/`，源码版默认 `<dataDir>/plugins/<id>/`）。仓库里的 `plugins/` 和 `examples/plugins/` 只是源码目录，「安装」是**复制**过去。本地用 `manage_plugin({ action: "introspect" })` 可随时查到精确的 `pluginsDir`。

### 30 秒写出你的第一个插件

```text
my-plugin/
  manifest.json
  server.mjs
  client.mjs
```

`manifest.json`：
```json
{
  "id": "my-plugin",
  "name": "My First Omni Plugin",
  "version": "1.0.0",
  "permissions": ["tools", "http", "ui:slots", "ui:notify"],
  "contributes": {
    "tools": [{ "name": "hello", "description": "Say hello", "readOnly": true, "exposure": "direct" }],
    "slots": [{ "slot": "topbar.primary", "align": "end", "title": "Hello" }]
  }
}
```

`server.mjs`：
```js
export default {
  async activate(host) {
    host.tools.register({
      name: "hello",
      parameters: { type: "object", properties: { name: { type: "string" } } },
      async execute(args) { return `Hello, ${args.name || "Moor"}!`; },
    });
    host.http.handle("GET", "/ping", () => ({ body: { pong: true } }));
  },
};
```

`client.mjs`：
```js
export default {
  activate(host) {
    host.slots.mount({
      slot: "topbar.primary",
      id: "hello-btn",
      mount(el) {
        const btn = document.createElement("button");
        btn.className = "icon-btn";
        btn.textContent = "👋 Hello";
        btn.onclick = () => host.ui.notify("Omni Plugin is alive!", "info");
        el.appendChild(btn);
        return () => btn.remove();
      },
    });
  },
};
```

然后用一条命令安装并启用：

```bash
curl -X POST http://127.0.0.1:8787/api/plugins/install \
  -H 'Content-Type: application/json' \
  -d '{"sourcePath":"/abs/path/to/my-plugin","enable":true}'
```

> 📖 **完整开发手册**：[docs/plugin-development.md](docs/plugin-development.md)。安装版用户无需仓库文件，手册已**内嵌进二进制**——在「设置 → 插件 → 查看完整插件开发手册」、接口 `GET /api/plugins/docs/guide` 或 `manage_plugin({ action: "docs" })` 中随时可读。
> 🧪 **离线测试与校验**：`@app/plugin-sdk/mock` 提供离线 Mock Host；测试命令 `npm run test:e2e:plugins` 与 `npm run test:e2e:omni-plugins`。

---

<a id="auto-mode"></a>

## 🤖 自动模式 · 机械验收驱动的长任务

当你有一个「按这份迁移文档把旧接口全部迁完，并保证测试全绿」的长任务，不想守在旁边盯着模型闲聊时，用 **自动模式（Auto Mode）**：

```mermaid
sequenceDiagram
  autonumber
  participant U as 👤 人（只在关键节点出现）
  participant P as 📝 规划会话（只读）
  participant H as ⚙️ 宿主 AutoRunner（权威执行）
  participant E as 🛠️ 执行会话（每轮全新）
  participant A as 🔍 审计会话（独立只读）

  P->>U: 起草章程（目标 / 约束 / 阶段 / 验收检查 / 预算）
  U->>H: 确认章程（可直接改 JSON）
  loop 每个阶段，按迭代推进
    H->>E: 确定性组装提示词 + 上一轮交接单（不看旧聊天）
    E->>H: finish_iteration 交接单
    H->>H: 提交到影子工作区（独立 git）<br/>宿主独立运行检查命令
    alt 阶段检查全绿
      H->>A: 只读审查目标 + diff + 检查证据
      A-->>H: met → 冻结检查文件哈希 & 打 tag → 下一阶段
    end
  end
  H->>H: done 全量检查 + 🧬 终局变异反证（改坏必须红→还原必须绿）
  H->>U: 交付报告 + 一键「应用到工作区」（可撤销 / 自动 PR）
```

它为什么靠谱：

- **真实工作区零污染**：执行全部发生在影子副本 `<dataDir>/auto-runs/<runId>/work`（带独立内部 git）。只有你点「应用到工作区」时，宿主才核对基线漂移、建 `auto/<short>` 分支应用补丁、在真实工作区复跑 `done` 检查，失败自动回滚，还可以一键「撤销应用」。
- **验收由宿主说了算，不由模型嘴说**：检查支持 `cmd` + reporter JSON 用例数、`successMarker` 或静态 `expect`（`contains` / `notContains` / `jsonPath`）；检查文件在阶段通过后**冻结哈希**，模型改测试放水会被立即发现并暂停询问你。
- **🧬 终局变异反证（Mutation Testing）**：全部阶段完成后，宿主在干净提交上**故意改坏实现 → 验证检查必须变红 → 还原后必须变绿**，防止「写了等于没写」的摆设测试。
- **跨迭代记忆靠交接单，不靠无限塞历史**：每个迭代开全新执行会话，上下文干净专注；单轮超时前 90 秒提醒收尾，超时保存 WIP 提交下一轮接着干；连续失败触发熔断暂停并给问题卡（非阻塞问题带默认选项自动继续）。
- **人只在三处出现**：确认章程、回答问题卡、收尾审阅（可选开启「起草完自动确认」「完成后自动应用」「应用后自动接续下一任务」「推送并创建 PR」）。
- **分角色混编模型与 ACP Agent**：规划（`draft`）、执行（`executor`）、审计（`auditor`）可分别指定不同模型，甚至指定 `acp:<agent>` 让 **Claude Code 当执行者、Codex 当审计员**，宿主按角色施加确定性权限白名单。

<p align="center">
  <img src="./assets/screenshots/auto-mode-charter.png" alt="自动模式章程确认界面：阶段拆解、机械验收检查、预算上限与待确认状态" width="100%" />
</p>
<p align="center"><sub>▲ 自动模式实机：规划会话起草的「目标 / 约束 / 阶段里程碑 / 验收命令 / 预算上限」章程，确认后才进入影子工作区迭代</sub></p>

---

<a id="mobile"></a>

## 📱 移动端 · 口袋里指挥整支 Agent 军团

Moor 不是「电脑上跑个桌面端、手机浏览器凑合能开」。针对手机窄屏做了**原生级抽屉式工作台与触控交互**——你在电脑上让 Claude Code 跑迁移脚本，出门后在手机上收到审批卡片、看一眼命令、点一下 **Allow once**，Agent 接着干活。

### 手机端实机巡礼（390 × 844 视口实拍）

<table>
  <tr>
    <td align="center" width="25%"><img src="./assets/screenshots/mobile-chat.png" alt="手机端流式对话与工具胶囊" /><br /><sub><b>📱 胶囊流对话</b><br />工具卡折叠、Markdown 与代码块</sub></td>
    <td align="center" width="25%"><img src="./assets/screenshots/mobile-acp-approval.png" alt="手机端 ACP 权限审批卡" /><br /><sub><b>🛡️ ACP 原生审批</b><br />高风险命令一键 Allow / Reject</sub></td>
    <td align="center" width="25%"><img src="./assets/screenshots/mobile-auto-mode.png" alt="手机端自动模式章程" /><br /><sub><b>🤖 自动模式审阅</b><br />阶段章程与验收条件随身查看</sub></td>
    <td align="center" width="25%"><img src="./assets/screenshots/mobile-git-workbench.png" alt="手机端 Git 工作台" /><br /><sub><b>🌿 移动 Git 工作台</b><br />分支、改动列表与逐块操作</sub></td>
  </tr>
</table>

<table>
  <tr>
    <td width="42%" align="center">
      <img src="./assets/screenshots/mobile-approval.gif" alt="手机端 ACP 权限审批实机 GIF" width="300" />
    </td>
    <td width="58%">
      <h4>在手机上给 Codex 批权限是什么体验？</h4>
      <p>左侧是<strong>手机端实机录制 GIF</strong>：向 Codex 发送执行迁移脚本的请求 → 弹出 <code>session/request_permission</code> 原生审批卡 → 手指点下 <code>Allow once</code> → 工具执行完成、流式回复续写。</p>
      <ul>
        <li><b>不跳 App、不等电脑端</b>：ACP 持久 worker 跑在 Moor 服务端，手机浏览器只是随时接入的视图。</li>
        <li><b>审批不超时挂死</b>：权限超时时间可配，手机离线断连不影响后台 worker 生命周期。</li>
        <li><b>跨设备全局提问弹窗</b>：模型发起的 <code>question</code> 问卷同样支持全局弹层，在手机上直接作答。</li>
      </ul>
    </td>
  </tr>
</table>

<p align="center">
  <img src="./assets/screenshots/mobile-plugin-center.png" alt="手机端插件中心：查看插件权限、状态与在线热改" width="280" />
</p>
<p align="center"><sub>▲ 手机端「设置 → 插件」：在移动端也能启停插件、查看权限声明、展开源码热改</sub></p>

---

<a id="workbench"></a>

## 🛠️ 工程级工作台体验

- **💎 精致且克制的 UI**：React 19 + 原生 CSS 主题变量（无笨重 UI 框架），`Pure Flow · Silk Dark / Silk Light` 双主题，翡翠强调色与玻璃拟态。18px 左侧悬挂轨道光学对齐，让工具卡、思考块、正文与引用共享一条精确的视觉轴线。
- **⚡ 丝滑流式与滚动**：rAF 合并流式 delta、按窗口挂载超长对话（默认最近 80 项）、图片按 sha256 懒加载、`content-visibility` 跳过屏外渲染；`useStickyScroll` 三档智能贴底（逐行零滞后 / 块落地缓动滑行 / 翻页直接贴底），向上滚动立即停跟，阅读历史时加载更早内容视口纹丝不动。Mermaid / ECharts / SVG / HTML 富媒体块按需懒加载，主题切换自动重绘。
- **📝 为 AI 交互设计的输入框**：Contenteditable 富编辑器 + 原子文件/行号引用 token、`/` 斜杠命令与 `@` 提及注册表、↑/↓ 翻阅按工作区持久化的输入历史、输入法组词与全局键入聚焦保护、图片附件上传与视觉桥 OCR（文本模型也能看图）。生成中继续发消息可选 **插队（steer）** 或 **排队（follow_up）**，排队气泡支持撤回。
- **🧠 上下文工程**：`tool_search` 按需加载工具 schema（省 token 利器）；`codemode` 让你在 QuickJS WASM 沙箱里写一段 JS `await Promise.all([...])` 批量并发调工具、过滤完再返回结果；`compact_context` 支持模型主动在阶段边界压缩上下文，结构化 `State / Pinned` 由代码确定性拼装跨次携带。
- **🌐 本地与远程 SSH 统一体验**：打开本地文件夹或 SSH 远程目录（密码/私钥、主机指纹 TOFU 固定），文件管理（SFTP）、Git、Agent 文件/bash 工具和 PTY 终端全部透明地在远端执行，路径边界防符号链接逃逸。
- **🌿 专业 Git / GitHub 工作台**：内嵌右侧栏（也可放大成弹窗）的完整 Git 客户端——分支上下文条（ahead/behind / PR chip）、逐块暂存/丢弃 diff、Amend、撤销提交、Stash 预览、Cherry-pick / Revert / Rebase / Merge 的 continue/skip/abort、三路冲突（ours/theirs/**both**）解决。GitHub 集成直接走工作区执行后端的 `gh` CLI（**App 不存你的 Token**），支持 PR 评审（批准/要求修改/行内评论回复/8 种表情反应）、检查失败日志内联查看、Issues 管理与「从议题建分支」、OAuth 设备流一键登录。
- **💻 独立常驻终端工作台**：本地 `node-pty`（Windows 优先 Git Bash，macOS/Linux 登录 shell）或 SSH 远端 shell。PTY 会话绑定独立 `terminalId` 而非浏览器连接——**切换项目、切换标签、最小化浮窗、甚至刷新页面/断网重连都不会杀掉终端进程**，重连后自动回放 512 KiB 环形缓冲。支持浮层 / 最大化 / 侧栏内嵌三态切换、按项目过滤多标签、自定义命令面板与一键重启 Moor 服务。
- **📌 项目与对话管理（最新升级）**：对话和项目都支持右键或悬停一键**置顶**（置顶对话跨项目聚合在顶部独立「置顶」区，项目组内不再重复出现，状态落 SQLite 刷新/多端一致）；置顶区内支持**拖拽排序**与右键「上移 / 下移」持久化顺序；侧栏**全局搜索**同时检索标题与消息全文（FTS），点击命中片段**直接跳转定位并高亮该条消息**；归档项目中的置顶对话自动隐藏、取消归档即恢复。
- **🧠 对话级模型与思考强度记忆**：每条对话独立记住自己选择的模型与思考档位（切换对话互不串台、刷新与服务重启后保留），模型选择器支持搜索过滤、最近使用优先与已下线模型缺失保护；语言面板支持热切换中英与第三方语言包。
- **🔔 细节拉满**：`todo_write` 实时任务清单卡片与节流提醒、危险命令审批卡（`rm -rf` / `git reset --hard` 等）、跨设备全局提问弹窗（在手机上也能回答电脑端 Agent 的问题）、Web Audio 合成提示音与系统通知、自定义全局快捷键、4 种对话显示模式（普通 / 极简 / 安静折叠 / 安静）与纯前端对话耗时/花费分析图表。

<table>
  <tr>
    <td width="50%">
      <img src="./assets/screenshots/git-workbench.png" alt="Git 管理工作台：分支 feat/auth-hardening、工作区改动与差异暂存" />
      <div align="center"><sub><b>专业 Git 工作台</b>：分支上下文、未暂存/已暂存改动与 Diff</sub></div>
    </td>
    <td width="50%">
      <img src="./assets/screenshots/terminal-workbench.png" alt="独立常驻终端工作台浮层：跨项目 PTY 与命令面板" />
      <div align="center"><sub><b>独立终端工作台浮层</b>：与侧栏共享单实例 PTY，最小化/切换项目不丢进程</sub></div>
    </td>
  </tr>
</table>

<p align="center">
  <img src="./assets/screenshots/conversation-analysis.png" alt="对话分析弹窗：耗时分布、工具统计、Token 与花费时间线" width="90%" />
</p>
<p align="center"><sub>▲ 内置「对话分析」：无需外部监控即可查看本轮耗时拆解、工具调用统计、Token 缓存命中率与生成速度时间线</sub></p>

---

<a id="architecture"></a>

## 🏛️ 架构与设计哲学

Moor 的底层是一份极克制的契约。无论外部插件和 Agent 怎么折腾，内核不变量始终成立。

### 单向依赖与组合根

```text
packages/engine   (@app/engine)     纯运行时 · 0 npm 依赖 · 恰好 8 个端口 · 微内核 PluginHost + AgentSession
packages/protocol (@app/protocol)   前后端共享实体 / Zod 输入 / ServerEvent 联合类型（含插件契约单源 Zod schema）
packages/acp      (@app/acp)        独立 ACP 组件（只依赖 @agentclientprotocol/sdk，不依赖 engine / protocol）
packages/plugin-sdk                 纯类型与 defineServerPlugin / defineClientPlugin 辅助 + 离线 Mock Host
apps/server       (@app/server)     Express + ws + node:sqlite · 组合根 startApp() 统一装配注入
apps/web          (@app/web)        React 19 + Vite · 纯 CSS token 主题 · ClientRuntime 插件宿主
```

- **八个端口，永不膨胀**：`ModelTransport`、`ExecutionBackend`、`ToolRegistry`、`PromptComposer`、`TranscriptStore`、事件流、`Clock`、`Id`（由 `ports.test.ts` 守卫）。新增能力通过 `tools.register`、中间件、回调 options 或宿主服务扩展，**绝不给引擎加业务端口，也不引第三方插件加载器**。
- **模块不互相 `new`**：所有依赖在 `apps/server/src/start-app.ts` 的 `startApp()` 里创建并注入，`close()` 可回收全部资源且不 `process.exit`——这让测试可以在进程内起完整真实后端。
- **SQLite 是唯一事实源**：`data/app.db`（`node:sqlite`，WAL 模式）存全部业务数据。对话转录以树形条目存在 `transcript_entries`，图片按 sha256 内容寻址存 `blobs`，支持事务性 fork / rewind、全文搜索（FTS5）与 `VACUUM INTO` 一致性备份（`npm start -- backup`）。ACP 对话轮次存 `acp_turns` 并分页读取，不污染主引擎转录。
- **桥接式插件生命周期**：`permissions` 决定 `host` 门面挂载哪些域，`contributes` 白名单严格约束工具、命令与插槽；所有注册函数返回幂等 `DisposeFn` 并绑定 `epoch` 与 `host.signal`，停用时逆序回收副作用，前端以服务端快照 reconcile 为唯一真源（`epoch` + `requestSeq` 防乱序）。
- **诚实的安全边界**：权限裁剪、`nodeModules` 静态扫描与签名校验是**治理与供应链透明度机制**，防误用和权限漂移；插件运行在服务进程内，**不是对抗恶意代码的进程级沙箱**。不可信代码请在容器/虚拟机中运行。危险 shell 操作则有独立的规则审批层兜底（无交互回合与子代理自动拒绝）。

### 项目目录导览

```text
packages/
  engine/          微内核、AgentSession、回合循环、工具注册表与策略、内置工具插件、上下文压缩
  protocol/        前后端共享类型与 Zod schema（含 plugin.ts 21 权限与 16 插槽定义）
  acp/             ACP profiles 探测、ChatManager 持久会话、统一 acp_chat 工具、worker 内点对点桥
  plugin-sdk/      外部插件类型契约与测试 Mock
apps/
  server/          start-app.ts 组合根；modules/{chat,subagents,links,claims,auto,plugins,acp-chat,scm,github,...}
  web/             React 工作台；src/plugins/ 前端插件宿主；src/features/ 各功能面板；styles/ 模块化 CSS
plugins/           官方参考插件源码（policy-guardian、plugin-observatory、qq）
examples/plugins/  最小插件示例与打包脚本
docs/              开发手册、设计哲学、项目地图、通用组件清单、AI 测试指南
design/            新功能设计文档（先设计后实现）
scripts/           SEA 构建、安装脚本、真机浏览器 E2E 套件
```

### 环境变量速查

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `APP_PORT` / `APP_HOST` | `8787` / `127.0.0.1` | 服务监听端口与地址（CLI `--port` / `--host` 优先） |
| `APP_DATA_DIR` | `<repo>/data`（源码）/ `~/.moor/data`（安装版） | 数据目录（SQLite、ACP 账本、插件业务数据） |
| `APP_PLUGINS_DIR` | `<dataDir>/plugins`（源码）/ `~/.moor/plugins`（安装版） | **插件运行时加载目录**（可用 `--plugins-dir` 指定） |
| `APP_WORKSPACE` | `<repo>` | 首次启动默认打开的本地工作区 |
| `APP_SHELL` | 自动探测 | 本地 `bash` 工具与终端使用的 shell |
| `MAGPIE_BIN` | 自动探测 | 显式指定 `magpie` CLI 路径 |
| `MOOR_RELEASE_URL` / `MOOR_UPDATE_REPO` | 官方 GitHub Release | 自定义安装包下载源 / 自更新仓库 |

---

<a id="docs"></a>

## 📚 架构与开发文档

> **给人类与 AI 开发者的硬规则**：动手改代码前，先读 [`docs/README.md`](docs/README.md)。

| 文档 | 内容 |
| --- | --- |
| **[插件开发手册（Omni Plugin System）](docs/plugin-development.md)** | manifest 全字段、21 项权限签名、管线点位、插件叠插件、在线安装与打包、热改与排错（内嵌于 SEA 二进制） |
| [设计哲学与不变量](docs/design-philosophy.md) | 引擎八端口、分层边界、SQLite 事实源、跨轮服务、审批与协作原则、新增功能检查清单 |
| [项目大纲 / 代码地图](docs/project-outline.md) | 按功能精确定位源码文件与入口（维护地图是所有改代码 Agent 的强制职责） |
| [通用组件与公共工具清单](docs/common-components.md) | 前端可复用组件、选择器、弹层规范与样式约定（写 UI 前先查，避免重复造轮子） |
| [测试与 AI 自测指南](docs/ai-testing.md) | 协议级假模型网关、`startApp` 进程内集成测试、组件测试与真机 E2E 分层指南 |
| [开发公约（临时产物卫生）](docs/dev-conventions.md) | 临时脚本/截图/测试数据该放哪、如何清理 |
| [设计与架构决策记录](design/README.md) | 每个重大特性的原始设计文档（自动模式、插件系统、ACP 协作、并行占用等） |

### 常用开发校验命令

```bash
npm run typecheck                # tsc 全仓类型检查
npm run test                     # 单元测试 + Web 组件测试（vitest）
npm run test:it                  # 进程内集成测试（假网关驱动真实后端与 SQLite）
npm run build                    # 构建前端生产产物
npm run test:e2e:omni-plugins     # Omni 插件系统真机端到端断言（42 项）
```

---

<a id="i18n"></a>

## 多语言（中英内置 + 语言包插件）

- 默认「跟随系统」：浏览器语言含中文（`zh*`）显示简体中文，其它一律显示 English。
- 在 **设置 → 语言与地区** 可随时热切换「跟随系统 / 简体中文 / English / 已安装的语言包」，无需刷新页面；语言偏好保存在服务端 `settings.locale`，并在同源多标签页同步。
- 内置只维护 `zh-CN` 与 `en` 两套目录（100% 键同步、ICU MessageFormat 复数/选择/富文本标签、原生 `Intl` 数字日期格式化）。**其它语言（如繁体中文、日语、法语）通过语言包插件提供**：
  - 仓库附带最小纯 JSON 参考插件 `plugins/moor-lang-ja/`（只有 `manifest.json` + `locales/ja.json`）。可在 **设置 → 插件** 通过本地目录安装启用后，到 **语言与地区** 显式选择「日本語」。
  - 停用/删除当前使用的语言包会立即回退到系统解析出的内置语言并提示，重新启用后自动恢复。
  - 也可以在「插件开发（Plugin Dev）」提示词模式下让 AI 帮你生成其它语言的语言包插件；制作语言包时可通过 `GET /api/plugins/locales/builtin-keys` 获取完整内置键清单，或运行 `npm run i18n:report` 校验内置一致性。
  - 界面切换语言只影响界面文案与按钮提示，不会改写对话历史、用户输入、文件路径或已生成的报告；后端错误提示按错误码随当前语言渲染（QQ 等离开浏览器的外部消息在发送时按当时语言渲染并冻结）。
- 开发者/AI 新增或修改界面文案时，必须遵守 [`docs/i18n.md`](docs/i18n.md)（内置中英同步、类型安全键名、零中文硬编码门禁）。

---

## License

MIT License. 欢迎 Issue、PR，以及写出让你惊艳的 Omni 插件。
