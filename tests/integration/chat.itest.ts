import { describe, expect, it } from "vitest";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTestEnv, waitFor, type TranscriptItem } from "../../apps/server/testkit/harness.js";

function messageTexts(entries: TranscriptItem[]): string[] {
	return entries
		.map((e) => e.message)
		.filter((m): m is NonNullable<TranscriptItem["message"]> => Boolean(m))
		.flatMap((m) => (Array.isArray(m.content) ? m.content : []))
		.filter((b) => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text!);
}

describe("服务端全链路集成测试（真实服务 + 协议级假模型网关）", () => {
	it("纯文本回合：sendTurn → 假网关流式返回 → 落库 transcript 且模型收到 system 与 user 消息", async () => {
		const env = await createTestEnv({
			scripts: [{ reply: { type: "text", text: "这是集成测试的确定性回复" } }],
		});
		const conv = await env.createConversation();
		const entries = await env.runTurn(conv.id, "你好假模型");

		expect(messageTexts(entries)).toContain("这是集成测试的确定性回复");
		expect(env.fake.requests).toHaveLength(1);
		expect(env.fake.requests[0]!.body.messages!.some((m) => m.role === "user")).toBe(true);
	});

	it("工具调用闭环：假模型先调 bash 再总结，真实工具在临时工作区执行并把结果回传给模型", async () => {
		const env = await createTestEnv();
		await writeFile(join(env.workspaceDir, "hello.txt"), "workspace-secret-content", "utf8");
		env.fake.enqueue({ type: "tool_calls", calls: [{ name: "bash", arguments: { command: "cat hello.txt" } }] });
		env.fake.enqueue({ type: "text", text: "工具输出已读取" });

		const conv = await env.createConversation({ permission: "full" });
		const entries = await env.runTurn(conv.id, "请读取 hello.txt");
		expect(messageTexts(entries)).toContain("工具输出已读取");
		expect(env.fake.requests).toHaveLength(2);
		const toolMsg = env.fake.requests[1]!.body.messages!.find((m) => m.role === "tool");
		expect(JSON.stringify(toolMsg?.content)).toContain("workspace-secret-content");
	});

	it("审批门禁：pending-interaction 返回 approval，批准后命令真正执行", async () => {
		const env = await createTestEnv({
			scripts: [
				{ reply: { type: "tool_calls", calls: [{ name: "bash", arguments: { command: "rm -f dummy.txt" } }] } },
				{ reply: { type: "text", text: "审批流程结束" } },
			],
		});
		await writeFile(join(env.workspaceDir, "dummy.txt"), "to be removed", "utf8");
		const conv = await env.createConversation({ permission: "full" });
		await env.sendTurn(conv.id, "请删除 dummy.txt");
		const approval = await env.waitForInteraction(conv.id, "approval");
		expect(approval.kind).toBe("approval");
		await env.respondInteraction(approval.id, { approve: true });

		await env.waitForIdle(conv.id, 20_000);
		const existsAfter = await readFile(join(env.workspaceDir, "dummy.txt"), "utf8").then(() => true, () => false);
		expect(existsAfter).toBe(false);
		const entries = await env.getEntries(conv.id);
		expect(messageTexts(entries)).toContain("审批流程结束");
	});

	it("审批拒绝：用户拒绝后命令不执行，模型收到拒绝类工具结果并结束回合", async () => {
		const env = await createTestEnv();
		env.fake.enqueue({ type: "tool_calls", calls: [{ name: "bash", arguments: { command: "rm -f keep.txt" } }] });
		env.fake.enqueue({ type: "text", text: "用户拒绝执行，已停止删除" });

		await writeFile(join(env.workspaceDir, "keep.txt"), "must-survive", "utf8");
		const conv = await env.createConversation({ permission: "full" });
		await env.sendTurn(conv.id, "删除 keep.txt");
		const approval = await env.waitForInteraction(conv.id, "approval");
		await env.respondInteraction(approval.id, { approve: false });

		await env.waitForIdle(conv.id, 20_000);
		expect(await readFile(join(env.workspaceDir, "keep.txt"), "utf8")).toBe("must-survive");
		expect(messageTexts(await env.getEntries(conv.id))).toContain("用户拒绝执行，已停止删除");

		// 验证模型确实收到了 isError / denied 类的 tool 结果
		const sawToolMsg = env.fake.requests
			.flatMap((r) => r.body.messages ?? [])
			.filter((m) => m.role === "tool")
			.some((m) => /denied|refus|reject|拒绝|审批/i.test(JSON.stringify(m.content)));
		expect(sawToolMsg).toBe(true);
	});

	it("question 工具闭环：模型提问 → pending-interaction 返回问题 → 用户作答 → 模型收到答案", async () => {
		const env = await createTestEnv();
		env.fake.enqueue({
			type: "tool_calls",
			calls: [{
				name: "question",
				arguments: {
					questions: [{
						id: "choice",
						question: "选哪个数据库？",
						options: [{ label: "SQLite" }, { label: "Postgres" }],
						allowCustom: true,
					}],
				},
			}],
		});
		env.fake.enqueue({ type: "text", text: "选型完成，已按用户答案记录" });

		const conv = await env.createConversation({ permission: "full" });
		await env.sendTurn(conv.id, "帮我做一个选型决策");
		const q = await env.waitForInteraction(conv.id, "question");
		expect(q.kind).toBe("question");
		await env.respondInteraction(q.id, { answers: { choice: "SQLite" } });

		await env.waitForIdle(conv.id, 20_000);
		expect(messageTexts(await env.getEntries(conv.id))).toContain("选型完成，已按用户答案记录");
		const sawToolMsg = env.fake.requests
			.flatMap((r) => r.body.messages ?? [])
			.filter((m) => m.role === "tool")
			.some((m) => JSON.stringify(m.content).includes("SQLite"));
		expect(sawToolMsg).toBe(true);
	});

	it("真中止语义：模型挂起期间不放开挂起门直接调 /abort，模型流被 AbortSignal 打断且以 aborted 收尾", async () => {
		const env = await createTestEnv();
		const { gate, release } = env.fake.holdNext();
		env.fake.enqueue({ type: "text", text: "被中止后不应完整产出的长回复" }, { before: gate });
		env.fake.enqueue({ type: "text", text: "中止后的新回合正常回复" });

		const conv = await env.createConversation();
		await env.sendTurn(conv.id, "先发一个会被挂起的请求");
		await waitFor(async () => (env.fake.requests.length >= 1 ? true : null), 5_000, "request reached fake gateway");
		expect((await env.api<{ running?: boolean }>(`/api/conversations/${conv.id}?slim=1`)).running).toBe(true);

		// 关键：先 abort，利用中断信号断开正在等待的假网关 SSE，而不是靠手动 release 让它自然完成
		await env.api(`/api/conversations/${conv.id}/abort`, { method: "POST", json: {} });
		await env.waitForIdle(conv.id, 15_000);
		release(); // 清理测试服务端挂起 Promise 防悬挂

		expect(env.lastTurnEnd(conv.id)).toBeDefined();
		expect(env.lastTurnEnd(conv.id)?.reason).toBe("aborted");
		const entriesNow = await env.getEntries(conv.id);
		expect(messageTexts(entriesNow)).not.toContain("被中止后不应完整产出的长回复");

		const entriesAfter = await env.runTurn(conv.id, "再来一轮");
		expect(messageTexts(entriesAfter)).toContain("中止后的新回合正常回复");
	});
});
