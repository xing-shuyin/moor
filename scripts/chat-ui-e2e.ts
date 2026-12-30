/**
 * 主对话真机 UI E2E：进程内真实服务端 + 假模型网关 + 真实 Chrome。
 *
 * 覆盖：
 *  1. 输入消息（真实键盘通路）→ Enter 发送 → 流式回复渲染（「停止」按钮出现/消失）→ 转录落库；
 *  2. 生成中真实点击「停止」按钮能中断本轮，被拦住的回复不会迟到渲染；
 *  3. 全程无未捕获页面异常。
 *
 * 运行：npx tsx scripts/chat-ui-e2e.ts
 */
import { assert, runE2E } from "./e2e-kit/index.js";

const COMPOSER = { selector: '.composer-editor[role="textbox"]' } as const;
const STOP_BUTTON = { selector: 'button[aria-label="停止"]' } as const;

await runE2E(
	{
		label: "chat-ui",
		device: "desktop",
		server: {
			mode: "inprocess",
			// 标题生成、记忆提取等附带模型调用没有被剧本命中时回显最后一条 user 文本，避免 500 噪音
			gateway: { fallback: "echo" },
		},
	},
	async (e2e) => {
		const { page, check, server } = e2e;
		const fake = server.fake!;
		assert(fake, "in-process server must expose fake gateway");

		// 第一轮：慢速流式文本（分片 + 间隔，让「生成中」状态可被稳定观察）
		fake.enqueue(
			{
				type: "text",
				text: "真机测试回复：输入、键盘、流式渲染、转录落库全部正常。",
				chunkSize: 2,
				chunkDelayMs: 70,
			},
			{ match: /E2E_FIRST_TURN/ },
		);

		await page.navigate(e2e.baseUrl);
		await page.waitFor(`!!document.querySelector('.composer-editor[role="textbox"]')`, 20_000, "composer mounted");

		// 1. 真实输入 + Enter 发送
		await page.typeText(COMPOSER, "E2E_FIRST_TURN 请回复一段测试文本");
		const typed = await page.evaluate<boolean>(`document.querySelector('.composer-editor').innerText.includes("E2E_FIRST_TURN")`);
		check.check("composer received typed text", typed);

		await page.press("Enter");
		await page.waitFor(`!!document.querySelector('button[aria-label="停止"]')`, 10_000, "stop button appears (streaming)");
		check.check("streaming state shows stop button", true);

		await page.waitForText("真机测试回复", 20_000);
		check.check("assistant reply rendered", true);
		await page.waitFor(`!document.querySelector('button[aria-label="停止"]')`, 20_000, "turn idle (stop button gone)");
		check.check("turn finished and stop button gone", true);

		// 2. 转录落库（服务端真实 SQLite）
		const conversations = await server.api<Array<{ id: string; title?: string }>>("/api/conversations");
		assert(conversations.length > 0, "conversation should be persisted");
		const conversationId = conversations[0]!.id;
		const payload = await server.api<{ entries?: unknown[] }>(`/api/conversations/${conversationId}/entries?limit=100`);
		const serialized = JSON.stringify(payload.entries ?? []);
		check.check("user message persisted", serialized.includes("E2E_FIRST_TURN"));
		check.check("assistant reply persisted", serialized.includes("真机测试回复"));

		// 3. 第二轮：用假网关挂起门冻结「生成中」，真实点击「停止」中断
		const gate = fake.holdNext();
		fake.enqueue({ type: "text", text: "E2E_SHOULD_NOT_APPEAR 被停止的回复" }, { match: /E2E_SECOND_TURN/, before: gate.gate });

		await page.typeText(COMPOSER, "E2E_SECOND_TURN 这一轮会被停止");
		await page.press("Enter");
		await page.waitFor(`!!document.querySelector('button[aria-label="停止"]')`, 10_000, "second turn streaming");
		await page.click(STOP_BUTTON);
		await page.waitFor(`!document.querySelector('button[aria-label="停止"]')`, 15_000, "second turn aborted");
		check.check("stop button aborts the running turn", true);

		gate.release();
		await new Promise((r) => setTimeout(r, 800));
		const bodyText = await page.text();
		check.check("aborted reply never rendered", !bodyText.includes("E2E_SHOULD_NOT_APPEAR"));

		// 4. 页面异常
		check.check("no uncaught page errors", page.pageErrors.length === 0, page.pageErrors);
		const consoleErrors = page.consoleMessages.filter((m) => m.level === "error");
		check.check("no console errors", consoleErrors.length === 0, consoleErrors.map((m) => m.text).slice(0, 5));

		await page.screenshot("final");
	},
);
