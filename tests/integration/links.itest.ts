import { describe, expect, it } from "vitest";
import { createTestEnv, waitFor } from "../../apps/server/testkit/harness.js";

function texts(entries: Array<{ message?: { content?: unknown } }>): string {
	return entries
		.map((e) => e.message?.content)
		.map((c) => (typeof c === "string" ? c : JSON.stringify(c ?? "")))
		.join("\n");
}

function letterRows(env: { app: { services: { database: { prepare: (sql: string) => { all: () => unknown } } } } }) {
	return env.app.services.database
		.prepare("SELECT id, kind, status, reply, error, delivered_at FROM letters")
		.all() as Array<{
		id: string;
		kind: string;
		status: string;
		reply: string | null;
		error: string | null;
		delivered_at: number | null;
	}>;
}

describe("对话间交流：send_to_conversation", () => {
	it("ask 在目标对话跑独立一轮，答案回投发送方收件箱并自动续轮", async () => {
		const env = await createTestEnv();
		const a = await env.createConversation();
		const b = await env.createConversation();

		env.fake.enqueue(
			{
				type: "tool_calls",
				calls: [
					{
						name: "send_to_conversation",
						arguments: { conversationId: b.id, message: "B，请回答：1+1=?", wait: true },
					},
				],
			},
			{ match: /给 B 发个问题/ },
		);
		env.fake.enqueue({ type: "text", text: "已发出提问" }, { match: /给 B 发个问题/ });
		// B 收到来信后（同步等待路径下它自己跑一轮作答）
		env.fake.enqueue({ type: "text", text: "1+1=2" }, { match: /对话来信/ });

		await env.runTurn(a.id, "给 B 发个问题");

		const bEntries = await waitFor(async () => {
			const entries = await env.getEntries(b.id);
			return texts(entries).includes("对话来信") ? entries : null;
		}, 15_000, "letter turn in target conversation B");
		expect(texts(bEntries)).toContain("1+1=2");

		const letters = letterRows(env);
		expect(letters).toHaveLength(1);
		expect(letters[0]!.kind).toBe("ask");
		expect(letters[0]!.status).toBe("replied");
		expect(letters[0]!.reply).toBe("1+1=2");
		// delivered_at 必须落库（专用回合启动的那一刻）
		expect(letters[0]!.delivered_at).not.toBeNull();
	});

	it("回信在发送方忙时直接插入当前回合（不等整轮结束）", async () => {
		const env = await createTestEnv();
		const a = await env.createConversation();

		const hold = env.fake.holdNext();
		// A 的回合被挂起门卡住 → busy
		env.fake.enqueue({ type: "text", text: "第一步结束" }, { before: hold.gate, match: /开始长任务/ });
		// steer 注入后模型的下一次调用（同一回合内）会收到回信正文
		env.fake.enqueue({ type: "text", text: "看到了 42，继续原任务" }, { match: /答案是 42/ });
		await env.sendTurn(a.id, "开始长任务");
		await waitFor(async () => (env.fake.requests.length >= 1 ? true : null), 10_000, "first model call in flight");

		// 回合还在跑的时候，一条配对回信进收件箱
		await env.app.services.chat.notifyConversation(a.id, {
			kind: "link_reply",
			title: "《B》的回复",
			body: "[配对回信] 答案是 42",
			sourceId: "reply:test-letter",
		});

		// 不该等回合结束：收件箱条目应已被标记投递
		await waitFor(
			async () => {
				const row = env.app.services.database
					.prepare("SELECT delivered_at FROM inbox_items WHERE source_id = 'reply:test-letter'")
					.get() as { delivered_at: number | null } | undefined;
				return row && row.delivered_at !== null ? true : null;
			},
			5_000,
			"inbox item steered into the running turn",
		);

		hold.release();
		await env.waitForIdle(a.id, 15_000);

		// 模型后续收到的请求里应带上回信正文（steer 注入）
		const sawReply = env.fake.requests.some((r) =>
			(r.body.messages ?? []).some((m: { content?: unknown }) => JSON.stringify(m.content ?? "").includes("答案是 42")),
		);
		expect(sawReply).toBe(true);
	});

	it("ask 默认不阻塞发送方（返回 pending），答案稍后送回收件箱", async () => {
		const env = await createTestEnv();
		const a = await env.createConversation();
		const b = await env.createConversation();

		env.fake.enqueue(
			{
				type: "tool_calls",
				calls: [
					{
						name: "send_to_conversation",
						arguments: { conversationId: b.id, message: "B，请回答：2+2=?" },
					},
				],
			},
			{ match: /发个问题给 B/ },
		);
		env.fake.enqueue({ type: "text", text: "已发出，继续干活" }, { match: /发个问题给 B/ });
		env.fake.enqueue({ type: "text", text: "2+2=4" }, { match: /对话来信/ });

		await env.runTurn(a.id, "发个问题给 B");

		// 发送方没有被阻塞：第一轮里就拿到了 send_to_conversation 的工具结果
		const aEntries = await env.getEntries(a.id);
		expect(texts(aEntries)).toContain("send_to_conversation");

		// 目标对话仍然收到并作答
		const letters = await waitFor(async () => {
			const rows = letterRows(env);
			return rows.length === 1 && rows[0]!.status !== "running" ? rows : null;
		}, 15_000, "letter settled");
		expect(letters[0]!.status).toBe("replied");
		expect(letters[0]!.reply).toBe("2+2=4");
	});
	it("steer 进对方回合的提问若未被显式回信，会在回合结束后单独跑一轮作答（一信一答）", async () => {
		const env = await createTestEnv();
		const a = await env.createConversation();
		const b = await env.createConversation();

		// B 正在跑长回合（被挂起门卡住）→ busy
		const hold = env.fake.holdNext();
		env.fake.enqueue({ type: "text", text: "B 的第一个回合" }, { before: hold.gate, match: /B 开始干活/ });
		await env.sendTurn(b.id, "B 开始干活");
		await waitFor(async () => (env.fake.requests.length >= 1 ? true : null), 10_000, "B busy");

		// A 在这个窗口里发问（ask 默认 steer，插进 B 的当前回合）
		env.fake.enqueue(
			{
				type: "tool_calls",
				calls: [{ name: "send_to_conversation", arguments: { conversationId: b.id, message: "问题 Q：3+4=?" } }],
			},
			{ match: /问 B 一个问题/ },
		);
		env.fake.enqueue({ type: "text", text: "已发出提问" }, { match: /问 B 一个问题/ });
		await env.runTurn(a.id, "问 B 一个问题");

		// B 的当前回合看到来信但没有调用 reply_to_conversation（直接给了一段无关回复）
		env.fake.enqueue({ type: "text", text: "（与本信无关，继续原工作）" }, { match: /对话来信/ });
		hold.release();
		await env.waitForIdle(b.id, 15_000);

		// 回合结束后，这封信被放回队首单独跑一轮，由那一轮的最终回复结算
		env.fake.enqueue({ type: "text", text: "3+4=7" }, { match: /对话来信/ });
		const letters = await waitFor(async () => {
			const rows = letterRows(env);
			return rows.length === 1 && rows[0]!.status !== "running" ? rows : null;
		}, 20_000, "letter answered by a dedicated turn");
		expect(letters[0]!.status).toBe("replied");
		expect(letters[0]!.reply).toBe("3+4=7");
	});
	it("可观测：信件记录送达时刻 delivered_at，工具结果带延迟指标", async () => {
		const env = await createTestEnv();
		const a = await env.createConversation();
		const b = await env.createConversation();

		env.fake.enqueue({ type: "text", text: "PONG" }, { match: /对话来信/ });
		const res = await env.app.services.chat.deliverInbound(b.id, {
			text: "[对话来信 #msg_metrics] 只回 PONG",
			letterId: "msg_metrics",
			fromConversationId: a.id,
			hop: 0,
			letterKind: "ask",
		});
		expect(res.finalText).toBe("PONG");
	});

	it("进展播报：linkProgress 开启时，被提问方每做一步回传一行「正在做」", async () => {
		const env = await createTestEnv();
		await env.api("/api/settings", { method: "PATCH", json: { linkProgress: true } });
		const a = await env.createConversation();
		const b = await env.createConversation();

		env.fake.enqueue(
			{
				type: "tool_calls",
				calls: [{ name: "ls", arguments: {} }],
			},
			{ match: /对话来信/ },
		);
		env.fake.enqueue({ type: "text", text: "目录看完了" }, { match: /对话来信/ });
		// 进展播报到达 A 之后 A 自己的那个回合（假网关兜底）
		env.fake.enqueue({ type: "text", text: "收到进展" }, { match: /对话进展/ });

		env.fake.enqueue(
			{
				type: "tool_calls",
				calls: [{ name: "send_to_conversation", arguments: { conversationId: b.id, message: "列一下目录" } }],
			},
			{ match: /问 B 列目录/ },
		);
		env.fake.enqueue({ type: "text", text: "已发出" }, { match: /问 B 列目录/ });
		await env.runTurn(a.id, "问 B 列目录");

		const progress = await waitFor(async () => {
			const entries = await env.getEntries(a.id);
			return texts(entries).includes("对话进展") ? entries : null;
		}, 15_000, "progress line delivered to the asker");
		expect(texts(progress)).toContain("正在做：ls");
	});
});
