# 测试与 AI 自测指南

本仓库提供三层不依赖真实模型 token、零外网请求的测试入口。

## 命令速查

| 命令 | 跑什么 | 约束 |
| --- | --- | --- |
| `npm test` | 默认分层：纯单测（node）+ 前端组件交互测试（jsdom） | 毫秒~秒级，零外部服务依赖 |
| `npm run test:it` | `tests/integration/**/*.itest.ts`：进程内完整真实后端 + 协议级假模型网关 | 用 `mkdtemp` 临时 `dataDir` 和 `port: 0`，严禁触碰默认 `data/` |
| `npm run test:all` | 串跑 `npm test` + `npm run test:it`（完整自动化测试集） | 接入 CI 或提交前全量自检用这条；**注意单独 `npm test` 不含集成测试** |
| `npm run typecheck` | TypeScript 类型检查 | 必过 |
| `npm run test:e2e` | **真机（真浏览器）E2E 总入口**：串跑 `scripts/*-e2e.ts`（chat / mobile / plugins / scroll / acp），走 `scripts/e2e-kit` | 需要本机 Chrome/Edge 与已构建的 `apps/web/dist`；失败自动产出 `.tmp/e2e/<ts>-<label>/` 现场包 |
| `npm run test:e2e -- chat mobile` | 只跑名字含关键字的 E2E 脚本 | 同上 |
| `npm run test:e2e:chat` / `:mobile` / `:plugins` / `npm run test:e2e:acp` / `npm run test:e2e:omni-plugins` | 单个 E2E 脚本（`test:e2e:acp` = `scripts/acp-conversations-e2e.ts`：ACP 共表迁移、深链分页、项目 B 新建归属、服务端真实重启恢复、右键重命名/归档/取消归档/删除级联 26 项断言；`test:e2e:omni-plugins` = `scripts/omni-plugins-e2e.ts`：独立进程 CLI 服务端 + `scripts/e2e-magpie-stub.ts` 可执行 magpie 替身 + 真实假模型网关 + 真实 Chrome，42 项断言覆盖全流程管线/内置工具包装替换禁用/插件叠插件服务总线与级联启停/前端 prompt:submit 与 13 个 UI 插槽及右键菜单、设置页真实键盘源码热改与自动回滚、在线热补丁 UI 与无刷新全量回收） | 同上 |
| `npm run test:scroll` | 滚动稳定性真浏览器 E2E（`scripts/scroll-stability-e2e.ts`，已走 e2e-kit） | 仅按需手动执行 |

> 测试隔离约定（已固化）：
> - `modules/prompts/session.test.ts` 通过 `prepareSessionPrompt` 的可选 `agentDir` / `homeDir` 传入工作区下的临时目录，**不读开发者本机 `~/.claude/skills`**；新增单测若涉及全局 skill/配置文件扫描，同样必须显式传隔离目录。
> - `modules/auto/io/delivery-bundle.test.ts` 涉及多次真实 git 子进程调用，各用例统一声明了 20s 超时，避免 Windows 高并发下误触默认 5s 超时。

## 一、写服务端集成测试（`.itest.ts`）

用 `apps/server/testkit/harness.ts` 的 `createTestEnv`：

```ts
import { expect, it } from "vitest";
import { createTestEnv } from "../../apps/server/testkit/harness.js";

it("例子", async () => {
	const env = await createTestEnv();
	// 纯顺序剧本（FIFO）：下一次模型请求返回什么
	env.fake.enqueue({ type: "text", text: "最终回复" });
	// 或先按正则匹配用户文本（优先于 FIFO 消费）：
	env.fake.addRule({ match: /删除/, reply: { type: "tool_calls", calls: [{ name: "bash", arguments: { command: "rm -f a.txt" } }] } });

	const conv = await env.createConversation({ permission: "full" }); // 自动通过 WS 订阅该会话事件，runTurn/waitForIdle 纯等 WS turn_end 事件
	await env.sendTurn(conv.id, "帮我删除文件");
	const approval = await env.waitForInteraction(conv.id, "approval");
	await env.respondInteraction(approval.id, { approve: true });
	await env.waitForIdle(conv.id);
	const entries = await env.getEntries(conv.id);
	// 断言假网关实际收到的消息（含 tool role 结果、注入的 prompt）
	expect(env.fake.requests.at(-1)?.body.messages?.some((m) => m.role === "tool")).toBe(true);
});
```

要点：
- **不要用固定 `setTimeout` 等结果**，用 `waitForInteraction`、`waitForIdle` 或导出的 `waitFor`；
- 假网关 `fallback` 默认 `"error"`：漏配剧本会以 `UNMATCHED_SCRIPT` 500 立即暴露，不会静默通过；
- 想测「生成中排队 / 点停止 / 切对话」时，给剧本传 `before: promise` 挂起门（或在 `env.fake.holdNext()` 拿到 release），把「进行中」状态稳定冻结后再发请求；
- 同 workspace 并发跑会话时，引擎会自动注入 `[Parallel work]` 提示——若测试期望干净的上下文断言，用不同 `workspaceId` 隔离。

## 二、可编程宿主 `startApp`

- 生产入口 `apps/server/src/main.ts` 只是薄 CLI 壳（解析参数、处理 `--help/status/lock`、信号与 `process.exit`）；
- 完整装配在 `apps/server/src/start-app.ts` 的 `startApp(options)`，返回 `{ baseUrl, dataDir, config, close(), services }`；
- `close()` 完整关闭 HTTP server（含 `closeAllConnections`）、插件、hub、终端、MCP、后台任务、调度/子代理/ACP/Chat 并 `database.close()`，**不调用 `process.exit`**；
- 测试专用参数：
  - `magpie: new FakeMagpieService(fake)`：通过构造参数注入测试子类（见 `apps/server/testkit/fake-magpie.ts`），多态覆盖模型列表、网关地址与状态查询等会探测/拉起本机 CLI 的方法。**生产 `MagpieService` 源码不含任何测试分支**；
  - `autostartExternal: false`：不后台执行 `magpie.init()` 与 `acp.init()`；
  - `acquireLock: false`：测试多实例并行时跳过跨进程文件锁。

## 三、写前端组件测试（`.test.tsx`）

- 放在 `apps/web/src/**/*.test.tsx`，`vitest.config.ts` 的 `web-components` 项目自动切到 `jsdom` 并加载 `apps/web/test/setup.ts`（已补齐 `matchMedia`、`ResizeObserver`、`scrollIntoView`、`URL.createObjectURL` 等）；
- 使用 `@testing-library/user-event` 走真实 `focus + click` 流程，定位按 `role + name`（如 `getByRole("button", { name: "提交" })`），参考 `QuestionCard.test.tsx`；
- 断言 jest-dom matcher 时在测试文件首行加 `/// <reference types="@testing-library/jest-dom/vitest" />`；
- **不要在 jsdom 里模拟 `contenteditable` 打字或滚动高度**：`ChatView` 输入框依赖真实光标/Selection 与布局尺寸，这类场景必须留给真实浏览器 E2E（`scripts/e2e-kit`，见第四节）。

## 四、写真机（真浏览器）E2E：`scripts/e2e-kit`

零新增 npm 依赖：系统 Chrome/Edge + Node 内置 `WebSocket` 直连 CDP。设计见 `design/2026-12-29-unified-e2e-kit.md`。

| 模块 | 职责 |
| --- | --- |
| `e2e-kit/server.ts` | `startE2EServer`：`mode:"process"`（spawn `apps/server/src/main.ts`，随机端口 + 临时 `--data-dir` + `--web-dist`）或 `mode:"inprocess"`（`startApp` + 假模型网关 + 剧本模型）；自带 `prepare(dataDir)` 种子钩子与 `plugins[]` 拷贝 |
| `e2e-kit/browser.ts` | `launchBrowser`（headless/有头、临时 profile）与 `attachBrowser`（真机/已开浏览器的 CDP 端点） |
| `e2e-kit/page.ts` | `Page`：`click`/`typeText`/`press`/`hover`/`focus` 走 **Input 域**（真实 pointer + 键盘 + `elementFromPoint` 遮挡校验）；`navigate`/`reload`/`waitFor`/`evaluate`/`text`/`waitForText`/`screenshot`/`ariaSnapshot`/`consoleMessages`/`pageErrors` |
| `e2e-kit/device.ts` | 设备档案 `desktop` / `desktop-wide` / `mobile-390` / `mobile-360` / `iphone-14` / `pixel-7`（视口 + DPR + 触摸模拟） |
| `e2e-kit/check.ts` | `Checker`：逐条 `check(name, ok, extra)` 打印 PASS/FAIL、`assert`/`near`、`failures`/`summary` |
| `e2e-kit/artifacts.ts` | 失败现场包：`screenshot.png`、`page.html`、`a11y.txt`、`console.log`、`server.log`、`checks.json`、`error.txt` |
| `e2e-kit/harness.ts` | `createE2E` / `runE2E(options, fn)`：临时根目录 + 服务端 + 浏览器 + 页面 + Checker 一把装配，失败自动 dump 并回收 |
| `e2e-kit/run-all.ts` | `npm run test:e2e` 的串行总入口（可按名字过滤） |

写新场景的模板（新文件 `scripts/<name>-e2e.ts` 即可被 `run-all` 发现需要手动登记到 `SCRIPTS`）：

```ts
import { assert, runE2E, sleep } from "./e2e-kit/index.js";

await runE2E(
	{
		label: "my-scenario",
		device: "mobile-390",                // 或 desktop / 自定义 DeviceProfile
		server: { mode: "inprocess", gateway: { fallback: "echo" } }, // 或 { mode: "process", plugins: [...] }
	},
	async (e2e) => {
		const { page, check, server } = e2e;
		await page.navigate(e2e.baseUrl);
		await page.click({ role: "button", name: "左侧栏" });         // 真实点击 + 遮挡校验
		await page.typeText({ selector: '[role="textbox"]' }, "hello"); // 聚焦 + Input.insertText
		await page.press("Enter");                                    // 真实按键
		check.check("drawer opened", await page.evaluate<boolean>(`!!document.querySelector(".open")`), extraInfo);
	},
);
```

要点与踩坑：

- **等待条件，不等固定时长**：用 `page.waitFor(expr, timeoutMs, label)` / `page.waitForText()` / `server.api()` 轮询。**平滑动画**（抽屉滑入、跟随底部滚动）要等状态收敛（矩形 `left >= 0`、`scrollHeight - scrollTop - clientHeight <= 1` 稳定），否则会抓到动画中间帧。
- **定位优先级**：`{ role, name }`（匹配 `aria-label`/文本/`placeholder`）> `{ selector, name }`（同类元素里按可见文案挑）> CSS 类名。点击被遮挡会直接报 `covered by ...`，不要退回 `el.click()` 掩盖问题。
- **环境隔离**：`startE2EServer` 会剔除宿主的 `APP_*` / `KEEL_*` 配置（`APP_PLUGINS_DIR`、`APP_DATA_DIR`、`APP_WORKSPACE` 等），否则进程模式会连到真实 `data/`。
- **真机接入**（Android，不启动新浏览器、不覆盖设备 metrics）：

```bash
adb forward tcp:9222 localabstract:chrome_devtools_remote
E2E_CDP_URL=http://127.0.0.1:9222 npx tsx scripts/mobile-ui-e2e.ts
```

- 脚本仍可单独跑：`npx tsx scripts/chat-ui-e2e.ts`；`npm run test:scroll` 保留给滚动稳定性；ACP 共表/分页专项场景跑 `npm run test:e2e:acp`（脚本自管临时 dataDir、同端口重启与真实 mock-agent worker，结束后自动清理）。
- 失败现场包默认写 `.tmp/e2e/<YYYYMMDD-HHmmss>-<label>/`（`E2E_ARTIFACTS_DIR` 可覆盖），用完按 `docs/dev-conventions.md` 清理。

## 五、安装测试依赖时的环境约束

仓库 `node_modules` 是 npm 扁平布局且手工软链了 `@app/*` workspace 包（没有 `.modules.yaml`），**不要用 `pnpm add` 直接安装**（pnpm 会因 workspace `link:` 协议校验失败并尝试重建链接）。
新增测试 devDependency 请用：
`npm install --save-dev --workspaces=false --ignore-scripts --no-audit --no-fund <pkg...>`
（不会动 `@app/*` 软链与原生模块构建）。
