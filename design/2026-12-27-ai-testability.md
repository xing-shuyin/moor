# AI 友好测试改造方案（Fake Gateway + 可编程测试宿主 + 分层 Harness）

- 日期：2026-12-27
- 状态：草案
- 涉及层：engine / server / web / scripts / docs

## 1. 背景与目标

### 现状核查（基于代码）

1. **引擎层已具备可测性底座**：`packages/engine` 定义了 `ModelTransport` 端口，且单测已有脚本化假模型写法（`packages/engine/src/runtime/turn-loop.test.ts:7`、`session.test.ts:81`）。
2. **服务端把模型通道写死在 Magpie 上**：`ChatRuntime` 构造函数直接 `new MagpieTransport(...)`（`apps/server/src/modules/chat/runtime.ts:194`）；`buildPrepared` 每次回合强制 `deps.magpie.ensureReady()` 并校验模型必须在 `ready.models` 中（`runtime.ts:596-608`）。这意味着不启动真实 magpie 网关，就无法跑通「发消息 → 工具调用 → 审批/提问 → 子代理/ACP → 转录落库」的服务端全链路。
3. **服务端进程不可被测试代码内嵌复用**：`apps/server/src/main.ts` 顶层直接执行 `main()`，内部含实例锁、`process.exit`、`void magpie.init()`（会自动检测/安装/拉起 magpie CLI）与 `acp.init()`。想测全链路只能像 `scripts/plugins-e2e.ts`、`scripts/scroll-stability-e2e.ts` 那样 spawn 子进程 + 复制 `freePort` / `chromePath` / 手写 `Cdp` / 手写 `assert`。
4. **缺前端组件测试与统一浏览器 E2E 框架**：全仓 Vitest 全是纯函数/服务/Node 测试（`vitest.config.ts` 无 jsdom/happy-dom，无 Testing Library），浏览器验证仅靠 2 个独立 tsx 脚本里的裸 CDP。
5. **外部 AI（编码 Agent）驱动测试成本高**：外部 AI 要测 Keel，目前得自己拼 HTTP/WebSocket/裸 CDP，拿不到确定性的「重置环境、注入剧本模型、导出失败现场（transcript + WS 事件 + 控制台 + DOM 快照 + 截图）」。

### 目标

让两类 AI 都能低成本、确定性地测试 Keel：
- **内层 AI（被测对象）**：不消耗真实模型 token、不依赖 magpie/外网，用「剧本化模型（Scripted Model）」驱动真实引擎 + 真实服务端 + 真实前端跑完整回合。
- **外层 AI（测试执行者，如 Keel/Claude Code/Codex）**：用简单的 CLI / MCP 工具或标准 Vitest API 完成「起隔离环境 → 注入模型剧本 → 执行 UI/HTTP 操作 → 断言稳定状态 → 失败时拿到结构化现场包」。

### 非目标（范围边界）

- 不替换现有 magpie 生产链路与默认行为；测试替身只在显式测试模式/测试配置下启用。
- 不给 `packages/engine` 引入任何 npm 依赖（守住零依赖与八端口不变量）。
- 不追求一次性把所有纯函数单测改成组件测试；先补「最能暴露回归的全链路」。
- 不把自动模式（auto）的完整章程循环作为第一期必测项（先覆盖主对话、工具、审批、question、子代理、ACP mock）。

## 2. 总体思路：四层改造，自底向上交付

```text
L0 假模型网关（OpenAI 兼容 Fake Gateway，独立进程/端口）
    ↓ 只需 HTTP 指向它，不改 ChatRuntime 内部逻辑也能跑
L1 可编程服务端宿主（startTestServer / createAppServer 组合根抽取）
    ↓ 支持内存/临时 SQLite、随机端口、禁用 magpie 自安装、注入假网关、暴露测试控制面
L2 统一测试工具箱（vitest projects + MSW/fake timers 可选 + 共享 CDP harness 或 Playwright）
    ↓
L3 外部 AI 自助测试入口（Keel Test MCP Server / CLI：`test:session` / `test:ui` / 失败现场导出）
```

关键取舍：**优先做 L0「独立 OpenAI 兼容假网关」而不是直接改 `ChatRuntime` 注入 `ModelTransport`**。
原因：`MagpieTransport` 本身负责 SSE 流解析、tool_calls 分片拼装、重试、上下文溢出识别（`magpie-transport.test.ts`），用 HTTP 假网关能连 `MagpieTransport` 一起覆盖；同时子代理、定时任务、自动模式里凡走 `magpie.ensureReady()` 的地方都能被统一接管，不需要逐个模块开注入口子。`ChatRuntime` 里硬编码的模型列表校验也天然被假网关的 `/v1/models` 满足。

## 3. 详细方案

### L0：Scripted Model Gateway（假模型网关，最高优先级）

新增 `apps/server/testkit/fake-gateway.ts`（或独立 `packages/testkit`），启动一个本地 `127.0.0.1` 随机端口的 HTTP 服务，实现 OpenAI 兼容接口：
- `GET /v1/models`：返回可配置的假模型列表（如 `fake-echo`、`fake-scripted`，带 context window / vision 等元数据，使模型校验、附件图片判断、自动压缩阈值测试可控）。
- `POST /v1/chat/completions`（`stream: true` 与 `false`）：
  - **剧本队列（script queue）**：测试通过控制接口 `POST /__test/enqueue` 压入下一步响应，例如：
    - 纯文本分片流（可指定 chunk 间隔，测流式渲染/滚动钉住/中途 steer）；
    - 工具调用（`read` / `bash` / `question` / `todo_write` / `acp_start` 等，支持多 tool_calls）；
    - 推理内容（`reasoning_content`）+ 正文混合；
    - 错误注入（429 / 500 / 流中途断开 / context overflow 文案），验证 `MODEL_STEP_MAX_RETRIES` 与恢复逻辑；
    - **阻塞门（deferred gate）**：响应前挂起直到测试显式 release，用来稳定复现「生成中切对话/刷新/中止/排队消息」等竞态，不再靠 `sleep(500)` 赌时序。
  - **默认 fallback 行为**：剧本耗尽后可配置为回显最后一条 user 消息或返回固定文本，避免未预期的额外模型调用（如会话标题生成、记忆提取、compactor 摘要）把剧本「偷走」。
    - 更稳的做法：支持 **按 prompt 匹配的路由规则**（正则匹配 system/最后 user 消息 → 返回对应响应），以及 `POST /__test/requests` 导出所有收到的请求体，供断言「模型实际看到了什么提示词/工具列表」。
  - 记录每次调用的 `body`、`authorization`、时间戳，便于测试断言上下文组装。

接入方式（零侵入生产逻辑）：
- 让测试进程把 `MagpieService.ensureReady()` 的结果指向假网关：优先在 `MagpieService` 增加一个显式 `overrideGatewayForTests?: { baseUrl, models }` 或由 `APP_MAGPIE_BASE_URL` / 配置项跳过 CLI 探测与自安装；同时 `main.ts` 增加环境变量开关 `APP_DISABLE_MAGPIE_AUTOSTART=1`、`APP_SKIP_ACP_INIT=1`（仅测试脚本设置）。
- 验收标准：不安装/不启动 magpie 的机器上，也能完整跑通主对话工具调用。

### L1：服务端组合根抽取 + 进程内 Test Server

把 `apps/server/src/main.ts` 的装配逻辑（约第 100–245 行）从 CLI 副作用中剥离：
- 新增 `apps/server/src/create-server.ts`（或 `bootstrap.ts`），导出 `startAppServer(options)`，返回 `{ baseUrl, wsUrl, dataDir, close(), services: { chat, conversations, ... } }`：
  - `close()` 只回收自身资源，**绝不调用 `process.exit`**；信号处理、`process.exit`、CLI 打印留在 `main.ts` 薄壳里。
  - 参数化：`port: 0`（随机空闲端口，替代先 `net.createServer` 探端口再释放的 TOCTOU 写法）、`dataDir`（强制 mkdtemp 临时目录）、`enableMagpieAutostart: false`、`enableAcpAutoinit: false`、`lock: false | InstanceLock`（测试进程内多实例可关掉文件锁或每实例独立 dataDir 自然隔离）。
  - 生产 `main.ts` 仍走 `startAppServer` + 原有默认值，行为不变。
- 提供 `apps/server/testkit/harness.ts`：
  - `createTestServer(opts?)`：自动建临时 dataDir 与工作区目录、连 L0 假网关、`await` `/api/health` 就绪后才返回，`afterEach` 自动 `close()` + `rm(dataDir)`。
  - `runTurnAndWait(conversationId, text, opts)`：通过 HTTP/WS 发消息并等待「回合结束」事件，返回本次新增的转录条目与工具调用摘要（测试不用再手写轮询/监听 WS 细节）。
  - `expectTranscript(conversationId)`：结构化断言工具（例如断言出现某工具调用且 `isError=false`、断言用户消息顺序），失败时直接打印可读对话摘要而非整坨 JSON。

### L2：测试分层与前端/浏览器测试能力

整理 `vitest.config.ts` 为 `projects`（或保持单配置按目录区分 environment）：
1. **unit（node，默认）**：保持现有全部 `.test.ts` 不变。
2. **server-integration（node）**：`apps/server/test/**/*.itest.ts`，用 `createTestServer` + L0 假网关，跑真实 HTTP/WS/SQLite/引擎/工具（bash 指向临时工作区），覆盖：
   - 正常多步工具调用 → 最终文本落库；
   - 审批门禁命中 → 批准/拒绝两条路径；
   - `question` 挂起 → 回答/取消；
   - 回合中止（abort）与中断恢复（`recoverInterruptedToolCalls`）；
   - 子代理后台完成 → inbox 投递 → 自动续跑（全用剧本模型，秒级完成）；
   - 服务重启后历史与未决状态恢复。
3. **web-component（jsdom/happy-dom + Testing Library，轻量引入）**：
   - 只针对交互密集、纯函数覆盖不到的组件：输入框排队/steer、审批卡片、问题卡、todo 卡片关闭、模式切换菜单、文件卡片点击打开预览。
   - 用 `vi.stubGlobal('fetch', ...)` 或小型 MSW handler mock API/WS，不引重后端。
4. **browser-e2e（真实浏览器）**：
   - 把 `scripts/scroll-stability-e2e.ts` 与 `scripts/plugins-e2e.ts` 里重复的 `chromePath` / `freePort` / `Cdp` 抽到 `scripts/e2e-kit/`（保持现有「零新增依赖 + 系统 Chrome CDP」路线完全可行，不强制引入 Playwright）。
   - 若团队接受一个 devDependency，推荐 `@playwright/test`（仅作驱动，可 `channel: "chrome"` / 指向本机 Chrome 免下载浏览器），其 trace viewer / 自动截图对 AI 阅读失败原因非常友好；两条路线在设计评审时二选一即可。
   - **可定位性契约**：给核心交互元素补齐稳定的 `data-testid`（composer、send、stop、approval-approve/reject、question-option、mode-menu、conversation-item 等），禁止测试依赖易变的 CSS 类名或中文文案。
   - E2E 也改由 Vitest 执行（`test:e2e` 单独 script，`test` 默认不跑），统一断言、超时与失败报告。

### L3：面向外部 AI 的测试接口（Test CLI + Test MCP）

外部 AI 最擅长调命令行工具或 MCP 工具，不擅长手写长 CDP 脚本。提供：

1. **`npm run test:ai -- <scenario>` 或 `scripts/testkit/cli.ts`**：
   - `scenario run <name>`：跑一个声明式场景 JSON/TS 文件（步骤为 `send`、`enqueueModel`、`click`、`expectText`、`expectTool`、`screenshot`），输出单行 JSON 结果 `{ ok, steps, failedStep, artifactsDir }`。
   - `session start`：后台起一个隔离实例（临时 dataDir + 假网关 + 构建好的 web dist 或 vite dev），打印 `{ port, dataDir, controlToken }`；AI 随后用 curl 就能操控。
   - `session dump <port>`：一键打包**失败现场包**到 `.tmp/test-runs/<ts>/`：
     - `transcript.json`（标准导出）+ `summary.txt`（人类/AI 速读对话摘要）；
     - 假网关收到的全部模型请求 `model-requests.json`（检查提示词与工具 schema 是否如预期）；
     - WS 最近 N 条事件、服务端环形日志、浏览器 console error / pageerror；
     - 当前页面截图 + 简化后的可见 DOM 文本快照（去 style/script，控制在 20KB 内）。
     - 有了这个包，AI 失败后只需读一个目录就能定位，不必反复重跑猜原因。
2. **Keel 自测 MCP Server（`scripts/testkit/mcp-server.mjs`，stdio）**：
   - 包装上面能力为少量工具：`keel_test_env_start`、`keel_test_model_enqueue`、`keel_test_send_message`、`keel_test_ui_action`（click/type/assertText/screenshot，内部走共享 CDP client）、`keel_test_dump_state`、`keel_test_env_stop`。
   - 安全约束：默认只监听 `127.0.0.1` 随机端口；仅测试模式启动；临时工作区强制限定在 `.tmp/` 或系统 tmp 下新建的目录，避免 AI 测试误改用户真实项目与 `data/app.db`。
3. **文档与 Skill**：
   - 在 `docs/` 增加 `ai-testing.md`（场景模板、常用断言、如何写剧本模型响应），并在根 `AGENTS.md` / 项目说明里加一段「如何用假网关跑端到端自测」，让新会话的 AI 不用重新探索一遍。
   - 声明式场景示例（外置在 `test/scenarios/*.scenario.ts`）：

```ts
// 示意：剧本式全链路用例
const env = await createTestServer({ scripts: [
  { match: /第一轮的请求/, reply: toolCalls([{ name: "bash", args: { command: "echo hello" } }]) },
  { match: /tool/, reply: text("命令执行完毕，结果是 hello") },
]});
const conv = await env.createConversation();
await env.runTurnAndWait(conv.id, "执行 echo hello");
await env.expectTranscript(conv.id).toolSucceeded("bash").finalTextContains("hello");
```

## 4. 备选方案与取舍

- **只 mock `ModelTransport`（不走 HTTP 假网关）**：更快、更纯，但绕过了 `MagpieTransport` 的 SSE/tool_calls 拼装和 `magpie.ensureReady()` 分支，子代理/auto/标题生成等各自取模型的地方还得分别 mock，漏检面大。结论：HTTP 假网关为主，纯引擎单测继续用内存 `ModelTransport`。
- **全面迁移 Playwright 并废弃裸 CDP**：开发体验最好，但多一个依赖和浏览器分发问题。建议先抽公共裸 CDP kit（零依赖、立刻可用），若后续场景数 >20 再评估 Playwright。
- **用真实模型 API 跑 E2E**：不可重复、慢、费钱、受网络影响，只保留极少数手动触发的 smoke（非 CI 默认），主链路全部走剧本假网关。

## 5. 对架构不变量的影响

- `packages/engine` **零改动、零新增依赖**；测试代码只放 `apps/server/testkit`、`apps/server/test`、`scripts/e2e-kit`、`test/`（或 Vitest projects 指定目录），`vitest.config.ts` 的 `include` 当前是 `packages/**/*.test.ts` 和 `apps/**/*.test.ts`，需把集成测试命名/目录规划好（例如统一 `*.itest.ts` 单独 project 跑，避免 `npm test` 默认被慢测试拖慢）。
- 生产代码仅做两处最小重构：`main.ts` 拆出可返回句柄的 `startAppServer`（不带 `process.exit`），以及 `MagpieService` 支持测试网关覆盖/关闭自安装。两者默认行为与现状完全一致。

## 6. 风险与边界

- **测试环境污染真实数据**：强制断言 `dataDir` 不是仓库默认 `data/`，`createTestServer` 内部若检测到默认路径直接抛错；临时目录测试后清理（Windows 注意 SQLite WAL 句柄必须先 `database.close()` 再 `rm`）。
- **后台定时器/自动续跑悬挂**：测试 harness 的 `close()` 复用现有 shutdown 顺序（plugins → hub → terminals → mcp → bgTasks → auto → schedules/subagents/acp → chat → db → lock），不 `process.exit`，若句柄泄漏用 `afterEach` 超时暴露。
- **假网关剧本耗尽/错序**：默认开启严格模式（剧本空了返回 500 + 明确错误并记入未匹配请求），只有显式开 `fallback: "echo"` 才兜底；配合按内容 match 路由减少顺序耦合。

## 7. 分阶段落地计划与验收

| 阶段 | 内容 | 预计工作量 | 验收标准 |
| --- | --- | --- | --- |
| P0 | `main.ts` 抽 `startAppServer`；Magpie 测试网关覆盖 + 关闭自安装开关；L0 假网关（文本/tool_calls/SSE/模型列表/请求记录/严格模式） | 1–1.5 天 | 本机无 magpie 情况下，脚本化发起 1 轮带 `bash` 工具调用的对话并落库成功 |
| P1 | `testkit/harness.ts`（自动临时目录/清理、`runTurnAndWait`、转录断言）；5 个核心集成场景进 `*.itest.ts` + `npm run test:it` | 1 天 | 审批、question、abort、子代理 inbox 续跑、重启恢复 5 条全绿，总耗时 < 20s |
| P2 | 抽 `scripts/e2e-kit`（CDP/Chrome/端口/失败截图+DOM dump 公共件），迁移现有 2 个 E2E 脚本到 Vitest 或统一 runner；补 `data-testid` | 1 天 | `npm run test:e2e` 一条命令跑通滚动 + 插件 + 主对话发消息 UI 用例，失败自动产现场包 |
| P3 | `test:ai` CLI / Test MCP Server（start/enqueue/send/dump/stop）+ `docs/ai-testing.md` | 1–1.5 天 | 外部 AI 仅用 MCP/CLI 在 5 次工具调用内完成一次「起环境→注入剧本→UI 发消息→断言回复→关停清理」闭环 |

P0+P1 是核心收益所在：先把「不依赖真模型就能测真实服务端全链路」打通，投入最小、收益最直接；P2/P3 再逐步放大到 UI 与外部 AI 自助测试。

---

## 8. 前端专项：交互、点击与模拟用户测试方案

### 8.1 前端代码对测试的真实约束（核查结论）

1. **输入框是 `contentEditable`**：`ChatView.tsx:2332`（`role="textbox" aria-label="输入消息"`），依赖真实 Selection/Range（`insertTextAtCaret`）、`onPaste`（支持文件/图片与纯文本分流，`ChatView.tsx:818-828`）和自定义 `onKeyDown`（Enter 发送、Shift+Enter 换行、斜杠命令菜单）。
   - **结论**：jsdom 没有真实光标与编辑行为，`fireEvent.input(el, { target: { value: ... } })` 对 contenteditable 无效，直接改 `innerHTML` 又不触发 React `onInput` → 状态不同步，测试会「假通过」。**输入类交互必须上真浏览器**，用 CDP `Input.insertText` / `Input.dispatchKeyEvent` 或 Playwright `locator.pressSequentially` 走真实输入管线。
2. **全局键盘快捷键与焦点判定**：`ChatView.tsx:629-675` 在 `window` 捕获阶段监听 `keydown`，并根据 `document.activeElement` 是否在 `input` / `contenteditable` / `dialog` 内决定是否拦截字符（如 `/` 聚焦输入框）。合成事件必须 `bubbles: true` 且**先把焦点放到正确元素上**，`el.focus()` 不能省。
3. **布局与滚动强依赖真实浏览器**：`useStickyScroll`（底部钉住、向上翻页锚点、回到底部按钮）依赖 `scrollHeight` / `clientHeight` / `getBoundingClientRect`。jsdom 里这些值恒为 0，单测只能测纯计算函数（现有 `useStickyScroll.test.ts` 已经是纯逻辑测试），**滚动交互只能在真实浏览器验证**。
4. **状态外置在 localStorage 与模块级单例**：`App.tsx` 从 `localStorage` 读取模型选择、侧栏折叠/宽度、workspace 等；`AppSocket`（`ws.ts`）是长连接单例，带自动重连与订阅集合。测试间必须隔离 origin（每次独立端口或清 localStorage）并控制 WS 连接生命周期，否则会出现「上一条测试选的模型泄漏到下一条」。
5. **无障碍标签基础好**：发送/停止/排队/插队、审批卡（`role="alertdialog" aria-label="需要审批"`，按钮 `拒绝` 等）、提问卡（`role="dialog" aria-label="提问"`、`其他回答`、`取消提问`）、斜杠菜单（`role="listbox" aria-label="斜杠命令"`、`role="option"`）都已有规范 role + aria-label。**优先按 role + accessible name 定位**，只对无文字的图标按钮/消息列表项补少量 `data-testid`，不要把中文文案或易变 class 当定位依据（文案改一个字测试就挂）。

### 8.2 前端测试分三层：各自测什么、不测什么

| 层级 | 工具 | 适合测 | 不适合测（别在这里硬写） |
| --- | --- | --- | --- |
| F1 纯逻辑（现状保持） | Vitest (node) | `composer-triggers`、`composer-refs`、`shortcuts`、`capsule-blocks`、文件路径解析等 | DOM 交互 |
| F2 组件交互（jsdom） | Vitest + `jsdom` + `@testing-library/react` + `@testing-library/user-event`（仅作 devDependency） | **表单与按钮逻辑**：审批卡点批准/拒绝触发回调且 loading 防重复提交；`QuestionCard` 单选/多选/「其他」输入/多题翻页/跳过/收起；`ComposerMenu` 上下键选择；`Dropdown`/`Modal` 开关与 Esc；设置页搜索过滤 | contenteditable 打字/粘贴/光标、真实滚动与高度、拖拽文件系统、跨组件真实 WS 流 |
| F3 用户级 E2E（真浏览器） | 真实 Chrome headless（Playwright 或统一 CDP kit）+ **L0 假模型网关 + 真实服务端** | 完整用户旅程（见 8.3），覆盖点击、真实键盘、粘贴、contenteditable、流式 UI、滚动、多标签页同步、断线重连 | — |

对 AI 友好度而言，F2 引入 Testing Library 时建议直接配 `userEvent` 而不是裸 `fireEvent`：它会先 `pointerover/mousedown/focus` 再 `click`，能测出「按钮因为 disabled/pointer-events 遮挡点不到」这类真实问题。

### 8.3 F3 用户级场景清单（用剧本假模型驱动，确定性强）

剧本假网关的**慢速流式**与**阻塞门（deferred）**在 UI 测试里价值最大——它们能把「生成中」这个转瞬即逝的状态变成可控窗口：

1. **基础发送与流式渲染**：在输入框输入 → Enter → 假网关逐 chunk 吐出 Markdown（含代码块/表格）→ 断言气泡逐段增长 → 回合结束后停止按钮变回发送按钮、转录持久化。
2. **排队发送 vs 插队发送（steer）**：假网关注入「第一轮调工具后阻塞」→ 用户在生成中打字，点「排队发送」（`aria-label="排队发送"`）→ 断言出现排队提示（`role="status"` inbox-strip）→ 放开阻塞，断言第二轮自动消费；另测「插队发送」立即打断当前工具链。
3. **停止与恢复**：长文本流式输出中点击「停止」→ 断言流中断、按钮复位、已输出文本保留且不会被后续迟到 chunk 篡改。
4. **审批门禁闭环**：剧本第一轮返回高风险 `bash` tool_call → 页面出现 `需要审批` 弹窗 → 点击批准/拒绝 → 断言假网关收到的下一轮请求里 `tool` 结果对应批准执行或拒绝文案。
5. **提问卡（question）交互**：剧本调用 `question` 工具（单选 + 多选 + 其他）→ 用户在弹卡里点选项、在「其他回答」输入、翻下一题、提交 → 断言工具结果回传给假网关。
6. **斜杠菜单与键盘导航**：输入 `/` → `斜杠命令` listbox 出现 → `ArrowDown` + `Enter` 选中命令 → 输入框内容变为对应命令模板。
7. **消息操作与分支/重问/编辑**：hover 消息气泡出现操作栏 → 点 `编辑并重问`（`UserMessageEditor`）修改文本提交 → 断言转录替换/分支会话创建。
8. **滚动与多标签同步**：
   - 长对话向上翻加载历史时视口不跳、底部生成时不被拉走（整合现有 `scroll-stability-e2e.ts` 断言，但由剧本假网关控制下方持续输出，不再靠预置静态数据模拟）；
   - 开两个浏览器页面订阅同一对话，A 页发消息，B 页通过 WS 实时收到流式更新；切走再切回订阅无重复消息。
9. **断线重连与刷新恢复**：生成中途 `page.reload()` → 重连 WS、重新订阅后正在生成的回合状态与已落库内容正确衔接；或重启测试服务端进程验证前端重连提示与恢复。
10. **插件与主题/快捷键**：安装示例插件后 slot 徽标出现与停用回收（整合现有 `plugins-e2e.ts`）；快捷键（`shortcuts.ts`）与 `Esc` 关弹窗优先级。

### 8.4 驱动选型建议：Playwright vs 裸 CDP

- **现状**：仓库刻意零依赖，用裸 CDP（`Runtime.evaluate` + `Input.dispatchMouseEvent`）写了两个 E2E。裸 CDP 测「点击/输入 contenteditable/粘贴/键盘快捷键」时需要自己实现：元素可见性等待、元素中心点计算与遮挡检查、React 合成事件兼容的键盘序列、粘贴 DataTransfer 构造。每写一个场景都在和浏览器基础设施搏斗，**AI 写裸 CDP 测试的失败率显著高于写 Playwright**。
- **推荐**：前端 E2E 单独引入 **`@playwright/test`（或 `playwright-core`）作为 devDependency**，用 `channel: "chrome"`（或 `executablePath` 指向系统 Chrome/Edge）**复用本机浏览器，不下载浏览器二进制**。它带来四个对 AI 极其关键的能力：
  1. `getByRole('button', { name: '停止' }).click()` 自带自动等待与可操作性检查，消灭 80% 的 `sleep`；
  2. 真实键盘输入 `pressSequentially` / `keyboard.insertText` 完美支持 contenteditable 与 React；
  3. 失败自动产出 `trace.zip`（每一步的 DOM 快照、截图、网络与 WS 帧！Playwright 自带 WebSocket 帧记录）+ 截图；
  4. `page.on('console' / 'pageerror')` 一键收集前端报错，任何未捕获异常直接判用例失败（避免「页面白屏但断言刚好没碰到」）。
- 若坚持不加 Playwright：就在 `scripts/e2e-kit` 里封装等价原语（`clickByRole`、`typeInEditor`、`pressKey`、`expectText`、`pasteFiles`、`screenshot`），内部用 CDP `Input` 域而不是 `Runtime.evaluate(el.click())`——**`el.click()` 只触发一个 click 事件，绕过了 pointer/mousedown/focus，测不出很多交互 bug**。

### 8.5 给「模拟用户的 AI」暴露的语义化接口

外层 AI 不该去算像素坐标或写 CSS 选择器。在 F3 之上封一层**角色化用户动作 API**（Playwright fixture 或 MCP 工具共用），像真人一样操作：

```ts
// 测试代码 / AI 看到的 API 长这样（内部走 Playwright，不用裸 evaluate）
await user.openWorkspace(workspacePath);          // 处理 WorkspaceDialog
await user.type("帮我列出当前目录文件");            // 点击输入框 → 真实键盘输入 → 断言 textbox 内容已同步
await user.pressEnter();                          // 发送
await user.expectStreaming();                     // 断言出现「停止」按钮
await user.clickSendMenu("排队发送");              // 测生成中下拉菜单项
await user.approveTool("拒绝");                    // 等 alertdialog「需要审批」→ 点对应按钮
await user.answerQuestion({ 0: "选项A", other: "补充说明" });
await user.expectReplyContaining("已完成");       // 等回合完成（停止按钮消失 + 目标文本出现）
```

配套三条稳定性规则：
1. **等待条件用状态不用时长**：统一封装 `waitForTurnIdle(page)`（「停止」按钮消失且 WS 无 pending turn 事件）替代 `waitForTimeout(1000)`；慢速流式用例靠假网关 gate 控制结束时机。
2. **WS 帧透传断言**：Playwright 可监听 `page.on('websocket', ws => ws.on('framereceived', ...))`，测试断言不仅能看 DOM，还能核对「后端确实推了 `turn_end` 事件」，区分「后端没推」还是「前端收到没渲染」。
3. **失败现场一键打包（对齐第 3 节 L3）**：每个 F3 失败自动落盘 `screenshot.png`、`aria-snapshot.yaml`（用 Playwright locator ariaSnapshot 或自研无障碍树导出，AI 读起来比 HTML 小 10 倍且直接对应角色）、`console.log`、`ws-frames.jsonl`、假网关收到的 `model-requests.json`、测试 trace。

### 8.6 F2（jsdom 组件测试）落地注意事项

- 配置：`vitest.config.ts` 增加 `environmentMatchGlobs`（或 projects）让 `apps/web/src/**/*.test.tsx` 走 `jsdom`，并在 setup 文件里 mock 掉 jsdom 缺失的浏览器 API：
  - `window.matchMedia`（主题/响应式判断）；
  - `Element.prototype.scrollIntoView`、`ResizeObserver`（xterm/面板/虚拟滚动用）；
  - `URL.createObjectURL`（附件预览 `uploads.ts` / 图片标注）；
  - `navigator.clipboard.writeText` 与 `ClipboardEvent`（复制按钮）；
  - `Notification` 权限与 `Audio`（`notify.ts` / `sound.ts` 在测试环境默认静默）。
- 大依赖隔离：`ChatView.tsx` / `MessageItem.tsx` 间接引到 mermaid、echarts、highlight.js、xterm，jsdom 组件测试若直接渲染整个 `ChatView` 又慢又容易炸。策略是**小组件单测优先**（`QuestionCard`、`ComposerMenu`、`Modal`、`Dropdown`、`TodoStrip` 等可独立渲染的组件），大视图 `ChatView` 交给 F3 真浏览器测；确需单测 `ChatView` 时用 `vi.mock` 替掉 `MarkdownBody` / `EChartsBlock` 这类重型富渲染子树，把测试焦点放在交互回调上。

### 8.7 前端部分落地优先级（插入总计划）

- **F2-P0（0.5–1 天）**：装 `jsdom` + `@testing-library/react` + `@testing-library/user-event`；加 `vitest.setup.web.ts` mock 上述 API；先给 `QuestionCard` 和审批卡补 8–10 个高价值交互用例（多选/其他输入/翻页/提交防重/取消，纯前端即可跑，不依赖后端改造）。
- **F3-P0（1 天，依赖后端 P0 假网关）**：引入 `playwright-core` + 系统 Chrome；建 `tests/e2e/user.ts` 封装上面的 `user.*` 动作与失败现场导出；先实现 4 条黄金旅程（基础流式发送、排队/插队、审批批准与拒绝、question 弹卡作答），替代裸 CDP 脚本里的重复基础设施。
- 现有 `scroll-stability-e2e.ts` 与 `plugins-e2e.ts` 保持可独立运行，待 F3 基建稳定后再决定是否迁移到 Playwright runner，避免一次性返工。
