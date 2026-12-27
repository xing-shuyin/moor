# 测试与 AI 自测指南

本仓库提供三层不依赖真实模型 token、零外网请求的测试入口。

## 命令速查

| 命令 | 跑什么 | 约束 |
| --- | --- | --- |
| `npm test` | 默认分层：纯单测（node）+ 前端组件交互测试（jsdom） | 毫秒~秒级，零外部服务依赖 |
| `npm run test:it` | `tests/integration/**/*.itest.ts`：进程内完整真实后端 + 协议级假模型网关 | 用 `mkdtemp` 临时 `dataDir` 和 `port: 0`，严禁触碰默认 `data/` |
| `npm run test:all` | 串跑 `npm test` + `npm run test:it`（完整自动化测试集） | 接入 CI 或提交前全量自检用这条；**注意单独 `npm test` 不含集成测试** |
| `npm run typecheck` | TypeScript 类型检查 | 必过 |
| `npm run test:scroll` | 独立的滚动稳定性真浏览器 E2E（裸 CDP + 系统 Chrome） | 仅按需手动执行 |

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
- **不要在 jsdom 里模拟 `contenteditable` 打字或滚动高度**：`ChatView` 输入框依赖真实光标/Selection 与布局尺寸，这类场景必须留给真实浏览器 E2E（后续接入 Playwright / 共享 CDP kit）。

## 四、安装测试依赖时的环境约束

仓库 `node_modules` 是 npm 扁平布局且手工软链了 `@app/*` workspace 包（没有 `.modules.yaml`），**不要用 `pnpm add` 直接安装**（pnpm 会因 workspace `link:` 协议校验失败并尝试重建链接）。
新增测试 devDependency 请用：
`npm install --save-dev --workspaces=false --ignore-scripts --no-audit --no-fund <pkg...>`
（不会动 `@app/*` 软链与原生模块构建）。
