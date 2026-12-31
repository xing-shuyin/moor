# 独立终端模块（跨项目 / 跨连接持久会话 + 独立工作台面板）

- 日期：2026-12-31
- 状态：已实现
- 涉及层：protocol / server / web / i18n / docs

## 1. 背景与目标

旧终端把 PTY 会话绑定在「WebSocket clientId + 当前右侧栏 workspaceId + TerminalPane React 组件生命周期」上：

- 切换项目 → `TerminalPanel` 清空 `tabs` 且 `TerminalPane` cleanup 发送 `terminal_close` → 服务端杀 PTY；
- WS 断线 / 服务重启重连 → `closeClient` 杀光该连接的全部 PTY；
- 终端只能显示当前项目目录的 shell，无法跨项目管理多个终端。

目标（可验证）：

1. 切换项目、切换右侧栏 Tab、折叠侧栏、切换终端标签、WS 断线重连，**都不会终止**已打开的 PTY 进程。
2. 终端会话在服务端按独立 `terminalId` 管理（不绑定 clientId），归属创建时的 `workspaceId`（仅作为标签与默认 cwd），可在多项目会话间自由切换、按项目过滤。
3. 会话拥有输出环形缓冲（默认 512 KiB）：浏览器断线期间输出不丢，重新 attach 时回放缓冲并继续实时流。
4. 提供**独立于右侧栏**的终端工作台浮层（Portal 到 body，可最小化成胶囊、可最大化、可拖动调整大小），右侧栏「终端」标签与独立工作台共享同一个会话 store 与 xterm runtime（单实例挂载点切换，不重建终端）。
5. 只有显式关闭标签（或重跑旧命令替换旧会话）、进程自身退出才结束 PTY；隐藏面板/关闭工作台只隐藏视图，绝不杀进程。

## 2. 不做什么（范围边界）

- 不做服务端进程重启后跨 OS 进程的 PTY 复活（服务端退出即 `terminals.shutdown()` 终止 PTY）。
- 不引入 tmux 外部依赖；不做多浏览器实时协同光标（支持多客户端 attach 同一会话同时收流）。

## 3. 方案

### 协议（`packages/protocol/src/index.ts`）

`TerminalSessionInfo`：`{ terminalId, workspaceId, cwd, title, command?, pid?, running, exitCode?, createdAt, cols, rows }`。

`TerminalServerMessage` 扩展：

- `sessions`：`{ channel:"terminal", type:"sessions", sessions: TerminalSessionInfo[] }`（`terminal_list` 响应）；
- `replay`：`{ channel:"terminal", terminalId, type:"replay", data }`（attach 时先于实时 `data` 发送）；
- `session`：`{ channel:"terminal", type:"session", event:"created"|"updated"|"exited"|"closed", session: TerminalSessionInfo }`；
- `ready` 增加 `replayed?: boolean`；
- `TerminalClientMessage` 增加 `terminal_attach`（attach 已有会话，不存在则报错不新建）、`terminal_detach`（仅取消输出订阅，不杀进程）、`terminal_list`；`terminal_open` 若 `terminalId` 已存在则直接 attach 而不 kill；`terminal_close` 仍是显式终止并销毁会话。

### 服务端（`apps/server/src/modules/terminal/service.ts`）

- `sessions` 以 `terminalId` 为键（不拼 clientId）；`clients: Map<string, TerminalClient>` 记录当前在线 WS client sender，`session.clients: Set<string>` 记录订阅者。
- `closeClient(clientId)` 只从各 session 的 `clients` 移除并清理 `clients` 表，**不 kill PTY**；`terminal_detach` 同理。
- `attach`：先同步 `client.send({type:"replay", data: buffer})` 再 `client.send({type:"ready", ...})` 并加入订阅集合，单线程顺序保证 replay 与后续 `data` 不交错。
- 输出同时写环形缓冲并广播给所有订阅 client；exit 标记 `running=false, exitCode` 并广播 `session(exited)`，保留缓冲供重连查看；已退出会话超 50 个时清理最老缓冲。
- 会话变化广播给所有在线且 `wantsEvents`（发过 list/open/attach）的客户端。

### 前端（`apps/web/src/features/terminal/`）

- `terminal-runtime.ts`：模块级单例管理所有会话的 xterm `Terminal` 实例与 WS 订阅；xterm 实例只随显式 close/rerun 销毁，不随组件卸载销毁；支持 `attachHost(sessionId, el)` 把 DOM 挂载到当前可见容器。
- `terminal-store.ts`：`useSyncExternalStore` 状态：会话列表（合并服务端 `session` 事件与本地标签）、`activeId`、`projectFilter: "all" | "current"`、持久化到 `localStorage`（`moor.terminals.v2`）的标签元数据（刷新页面后重连 attach 仍活着的会话）。不持久化「打开状态」，切项目不清空 tabs。
- 右栏 `TerminalPanel` 与独立工作台 `TerminalWorkbench` 共享 store 与 runtime；同一时刻活跃会话的 xterm DOM 挂载到当前可见的面板容器（右栏可见且工作台未全屏覆盖时归右栏；工作台打开时右栏提示「终端工作台已打开」并可一键切回/聚焦，避免双容器争抢 DOM）。简化：**工作台打开期间，右栏内嵌的活跃 xterm 容器不挂载（渲染占位卡），工作台持有 DOM；关闭工作台后右栏自动接回 DOM**，会话不中断。

## 4. 备选方案与取舍

- 仅去掉前端 `useEffect([workspaceId])` 清空 tabs：WS 断线仍 `closeClient` 杀 PTY → 否决。
- 用 tmux 保活：依赖外部工具、Windows 不可用 → 否决。
- 移动 DOM 节点让右栏/工作台共用一个 React 子树：React 卸载会执行 effect cleanup → 用 runtime 直接持有 xterm DOM 并手动 `el.appendChild(term.element)`，React 只提供空容器 div。

## 5. 风险与边界情况

- 重放含旧输出重复：runtime 每次会话首次 attach 建立新 xterm 时回放完整缓冲；运行中 WS 重连时为避免重放叠加，重连 attach 使用 `sinceOffset`？简化：runtime 维护 `receivedBytes` 或重连时 `term.reset()` 后重放全量缓冲（视图干净且准确）。采用重连 attach 前 `term.reset()` 后重放全量缓冲，简单可靠且不错字。
- 多客户端 attach 同一终端：双方都收到输出；任一方 `terminal_close` 会终止会话（显式语义，与 VS Code 关闭终端一致）；只关面板/切项目用 `detach`/DOM 解绑，不发 close。

## 6. 验证计划

- `npm run typecheck`、`npm run i18n:report`。
- 新增 `apps/server/src/modules/terminal/service.test.ts`：模拟 client 断开不杀 PTY、attach 重放历史输出、显式 close 杀 PTY、跨 workspace 会话共存、环形缓冲裁剪。
- 新增前端 store/runtime 纯逻辑测试并跑 `npm run test`。
