# 统一真机（真浏览器）测试组件 e2e-kit

- 日期：2026-12-29
- 状态：已实现
- 涉及层：scripts / docs（不碰 engine / protocol / server / web 生产代码）

## 1. 背景与目标

`design/2026-12-27-ai-testability.md` 的 L2/P2 要求把真实浏览器 E2E 的公共设施收进 `scripts/e2e-kit/`。现状：

- `scripts/scroll-stability-e2e.ts`、`scripts/plugins-e2e.ts`、`scripts/mobile-ui-e2e.mjs` 各自复制了 `freePort` / `chromePath` / `Cdp` / `assert` / 启动服务端 / 启动 Chrome / 关闭清理；
- 三个脚本的失败现场只有一行 `console.error`，没有截图、DOM、控制台日志，AI 无法读现场定位；
- 点击全部走 `Runtime.evaluate("el.click()")`（绕过 pointer/mousedown/focus，测不出遮挡与禁用 bug），输入没有真实键盘通路；
- 移动端视口（390x844 / 360x740）写死在一个脚本里，无法复用；真机/已启动浏览器无法接入。

目标：一套**零新增 npm 依赖**、可被任意 E2E 脚本复用的真机测试组件：

| 能力 | 组件 |
| --- | --- |
| 隔离服务端（子进程 CLI 或进程内 `startApp` + 假模型网关） | `e2e-kit/server.ts` |
| 浏览器驱动（本机 headless/有头 Chrome、或 attach 到真机/已开浏览器 CDP） | `e2e-kit/browser.ts`、`e2e-kit/device.ts` |
| 原生 CDP 客户端（请求/事件/控制台与页面异常采集） | `e2e-kit/cdp.ts` |
| 页面对象（Input 域真实点击/输入/按键、等待、截图、快照） | `e2e-kit/page.ts` |
| 断言清单（PASS/FAIL 逐条打印、`near` 容差、失败汇总） | `e2e-kit/check.ts` |
| 失败现场包（截图 / DOM / 无障碍快照 / console / 服务端日志 / 断言） | `e2e-kit/artifacts.ts` |
| 一站式入口（临时 dataDir + 服务端 + 浏览器 + 页面 + 自动 dump） | `e2e-kit/harness.ts` |

## 2. 不做什么（范围边界）

- 不引入 Playwright/Puppeteer：保持仓库零新增依赖，复用系统 Chrome/Edge，`GlobalThis.WebSocket` 直连 CDP。
- 不改生产代码、不加 `data-testid`（本轮不碰 `apps/web`）：先按现有 `role` / `aria-label` / 稳定 class 定位。
- 不把 E2E 塞进 `npm test`：真浏览器脚本仍单独手动/按需执行。
- 不实现 adb 自举：真机接入只提供「attach 到已有 CDP 端点」，adb forward 命令写进文档。

## 3. 方案

### 3.1 目录与职责（`scripts/e2e-kit/`）

- `net.ts`：`sleep`、`freePort`、`waitFor`（条件轮询）、`waitForHttp`。
- `cdp.ts`：`CdpClient` —— `send` / `evaluate` / `waitFor`、CDP 事件环形缓冲、`on(method)` 订阅、`consoleMessages` / `pageErrors` 采集（`Runtime.enable` + `Log.enable`）。
- `device.ts`：设备档案（`desktop` / `mobile-390` / `mobile-360` / `iphone-14` / `pixel-7`）；`applyDevice` 同时设置 `Emulation.setDeviceMetricsOverride` 与 `setTouchEmulationEnabled`。
- `browser.ts`：`resolveBrowserPath`（本机 Chrome/Edge 候选 + `E2E_BROWSER` 覆盖）、`launchBrowser`（headless/有头、临时 profile、随机调试端口）、`attachBrowser`（`E2E_CDP_URL` 或显式 CDP base，用于真机/已开浏览器）；`close()` 在 Windows 用 `taskkill /T /F` 杀进程树。
- `page.ts`：`Page` 页面对象。
  - 真实输入通路：`click(target)` 先算可见元素中心点 + `elementFromPoint` 命中校验（被遮挡会在报错里带 `blockedBy`），再用 `Input.dispatchMouseEvent`（mouseMoved → mousePressed → mouseReleased）；`typeText` 用 `Input.insertText`；`press` 用 `Input.dispatchKeyEvent`（Enter/Escape/Tab/方向键等键表）。
  - 定位：`Target = "css selector" | { selector } | { role, name } | { testId } | { text }`，role 匹配 aria `role` 或隐式标签角色，name 匹配 `aria-label` / 文本 / `title` / `placeholder`。
  - 其它：`navigate` / `reload` / `waitFor` / `evaluate` / `text` / `screenshot` / `ariaSnapshot`（交互元素清单）/ `cdp` 逃生口。
- `check.ts`：`Checker`（`check` / `assert` / `near` / `failures` / `summary` / `throwIfFailed`）。
- `artifacts.ts`：现场包目录默认 `.tmp/e2e/<date>-<label>/`（可用 `E2E_ARTIFACTS_DIR` 覆盖）；`dump()` 写 `screenshot.png`、`page.html`、`a11y.txt`、`console.log`、`checks.json`、`meta.json`、`error.txt`（服务端日志由 harness 追加为 `server.log`）。
- `server.ts`：`startE2EServer`
  - `mode: "process"`：spawn `apps/server/src/main.ts`（随机端口 + 临时 `--data-dir` + `--web-dist`），采集 stdout/stderr 作为失败诊断日志；
  - `mode: "inprocess"`：进程内 `startApp({ port: 0, magpie: new FakeMagpieService(fake), autostartExternal: false, acquireLock: false })`，同时起 `testkit/fake-gateway`，可用剧本模型驱动真实 UI；
  - `prepare(dataDir)` 钩子允许启动前直接写 SQLite 种子数据（滚动 E2E 用）；
  - `plugins[]` 把示例插件拷进 `<dataDir>/plugins/`（插件 E2E 用）。
- `harness.ts`：`createE2E(options)` / `runE2E(options, fn)` —— mkdtemp 临时根目录、起服务端、（可选）建工作区、起/attach 浏览器、套设备档案、绑定 `Checker`；`runE2E` 失败时自动 `dump()` 并打印现场目录，结束无论成败都 `close()`（先关浏览器、再关服务端、最后删临时目录，Windows 顺序敏感）。

### 3.2 迁移与新增脚本

| 脚本 | 变化 |
| --- | --- |
| `scripts/scroll-stability-e2e.ts` | 保留全部断言，基础件换成 kit（`prepare` 播种 + `runE2E`） |
| `scripts/plugins-e2e.ts` | 换成 kit（`plugins[]` 拷贝 + 页面/HTTP 断言用 `Checker`） |
| `scripts/mobile-ui-e2e.mjs` → `scripts/mobile-ui-e2e.ts` | 视口循环用 `device` 档案；`check` 改用 `Checker`；加入 `page.click` 真实点击抽屉按钮 |
| `scripts/chat-ui-e2e.ts`（新） | 进程内真实服务端 + 假模型网关 + 真浏览器：输入 → Enter 发送 → 流式出现「停止」→ 回复渲染 → 回合落库 → 无控制台异常；再测「生成中点停止」 |
| `scripts/e2e-kit/run-all.ts`（新） | `npm run test:e2e` 串跑 chat/mobile/scroll/plugins，汇总退出码 |

### 3.3 对设计原则的影响

零新增依赖、零生产代码改动；引擎八端口与端口闭合不受影响；测试隔离沿用 `dev-conventions.md`（系统临时目录 + 随机端口 + 默认 `data/` 不被触碰）。

## 4. 备选方案与取舍

- **引入 Playwright**：自动等待/trace 更强，但需要新增依赖与浏览器分发，违背仓库零依赖路线；design/2026-12-27 §4 已选择先抽裸 CDP kit。kit 的 `Page` API（click/type/press/waitFor/screenshot）刻意与 Playwright 语义对齐，后续切换成本低。
- **继续让每个脚本各自维护 CDP**：重复且失败无现场包，无法被新场景复用。
- **把假网关塞进 process 模式**：CLI 无法注入 `FakeMagpieService`，因此拆成 process/inprocess 两种模式，按场景选。

## 5. 风险与边界情况

- Windows 下 Chrome/服务端进程必须杀进程树（`taskkill /T /F`），否则残留进程占住临时 user-data-dir 导致 `rm` 失败；`browser.close()` 后 sleep 再删目录。
- `Input.dispatchMouseEvent` 坐标是 CSS 像素；设备档案的 `deviceScaleFactor` 只影响渲染分辨率，不影响点击坐标换算。
- 真机/已开浏览器 attach 模式不能新建标签页：`attachBrowser` 复用现有 page target；`adb forward` 命令写在 `docs/ai-testing.md`。
- 现场包目录在 `.tmp/`（已忽略），非失败路径只在显式 `screenshot()` 时写文件；收尾按 `dev-conventions.md` 清理。
- **宿主环境变量会击穿隔离**：`loadConfig` 读 `APP_DATA_DIR` / `APP_PLUGINS_DIR` / `APP_WEB_DIST` / `APP_WORKSPACE` / `APP_PORT` / `APP_HOST` / `APP_NAME`（含 `KEEL_*` 旧前缀），开发机若全局导出了这些变量，子进程/进程内服务会连到真实 `data/` 与真实工作区。`server.ts` 因此统一剔除这批键（进程模式 sanitize env；进程内模式显式覆盖 `pluginsDir`/`defaultWorkspace`/`webDist`）。
- 点击/等待必须对动画友好：抽屉与工作台是 0.24s transform 过渡，跟随底部是 rAF 指数缓动（约 48ms 时间常数）。kit 的 `click()` 在超时内重试命中校验；涉及几何/滚动数值的断言要先等收敛（见 `scroll-stability-e2e.ts` 的 `settleValue`）。

## 6. 验证计划

- `npm run typecheck`；
- `npx tsx scripts/chat-ui-e2e.ts`、`npx tsx scripts/mobile-ui-e2e.ts`、`npx tsx scripts/scroll-stability-e2e.ts`、`npx tsx scripts/plugins-e2e.ts`；
- 临时目录：系统 tmp 下 `app-e2e-*`；现场包：`.tmp/e2e/`（本次跑完删除）。

## 7. 实施记录

- 新增 `scripts/e2e-kit/{net,cdp,device,browser,page,check,artifacts,server,harness,run-all,index}.ts`。
- 四个脚本全部走 kit，`mobile-ui-e2e.mjs` 改写为 `.ts` 并删除 `.mjs`。
- `package.json` 增加 `test:e2e` / `test:e2e:chat|mobile|plugins`，保留 `test:scroll`（滚动脚本改走 kit）。
- 文档：`docs/ai-testing.md` §四（kit 用法 + 真机 attach）、`docs/project-outline.md`（scripts / 测试条目 + 「改/新增真机 E2E 场景」索引行）、`docs/dev-conventions.md`（`.tmp/e2e/` 现场包位置）。
- 迁移过程中修掉的真实问题：
  1. **环境变量击穿隔离**：开发机导出的 `APP_PLUGINS_DIR=D:\moor\data\plugins` 让进程模式服务端列出仓库内置 `qq` 插件而不是临时目录里的示例插件；`server.ts` 改为 sanitize 这批 env 并显式传 `--workspace`，进程内模式显式覆盖 `pluginsDir`/`defaultWorkspace`。
  2. **插件 E2E 契约过期**：`/api/plugins` 现在总会带上仓库内置插件（`qq`），断言由「列表长度 == 2」改为「两个示例插件存在且默认未启用」。
  3. **`FakeMagpieService` 类型报错**：kit 首次把 `apps/server/testkit` 纳入 tsc program，暴露出 `{ publish() {} } as EventBus` 需经 `unknown` 中转，已修。
  4. **滚动 E2E 断言与平滑跟随不兼容**：应用改为 rAF 指数缓动跟随底部（`useStickyScroll` `follow()`，时间常数约 48ms），旧脚本在增高 90px 后固定等 100ms 就断言 `distance <= 3`，必然读到缓动尾巴（实测 11px）；HEAD 原脚本在本机同样失败（场景 1 锚点 4.2px 漂移）。改为「等待数值收敛再断言」（`settleValue`），两个场景断言口径不变（仍要求贴底 `<= 1px`、锚点 `<= 2px`）。
- 验证结果（Windows，系统 Chrome headless）：
  - `npm run typecheck` 通过；
  - `npx tsx scripts/chat-ui-e2e.ts` → 10/10 PASS；
  - `npx tsx scripts/mobile-ui-e2e.ts` → 30/30 PASS；
  - `npx tsx scripts/plugins-e2e.ts` → 17/17 PASS；
  - `npx tsx scripts/scroll-stability-e2e.ts` → 4 个场景全部 PASS；
  - `npm run test:e2e`（串跑）→ chat 10/10、mobile 30/30、plugins 17/17 PASS；scroll 有一次失败的残留情况：载入更早一页后锚点漂移 3.2px（断言容差 2px）。该漂移在**迁移前 HEAD 原脚本**上同样出现（4.2px），属应用侧锚点补偿的既有精度问题，本轮未改断言口径，需要应用侧确认是收紧补偿还是放宽容差。
- 临时产物：系统 tmp 下 `app-e2e-*` 由 harness 回收；`.tmp/e2e/` 现场包与 `.tmp/scripts/` 调试脚本跑完已清理。
