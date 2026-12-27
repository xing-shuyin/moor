import { describe, expect, it } from "vitest";
import { MagpieTransport } from "../src/modules/chat/magpie-transport.js";
import { startFakeGateway } from "./fake-gateway.js";

function makeTransport(baseUrl: string, models: Awaited<ReturnType<typeof startFakeGateway>>["models"]) {
	return new MagpieTransport(async () => ({ baseUrl, models }));
}

describe("startFakeGateway", () => {
	it("通过 MagpieTransport 返回分片流式文本与 reasoning", async () => {
		const fake = await startFakeGateway();
		try {
			fake.enqueue({ type: "text", text: "你好，世界！这是一个流式回复。", thinking: "先想一下", chunkSize: 3 });
			const transport = makeTransport(fake.baseUrl, fake.models);
			const chunks = [];
			for await (const c of transport.stream({
				model: { provider: "fake", id: "fake-model" },
				systemPrompt: "sys",
				messages: [{ role: "user", content: "打个招呼", timestamp: 1 }],
				tools: [],
				signal: new AbortController().signal,
			})) chunks.push(c);
			const done = chunks.at(-1);
			expect(done?.type).toBe("done");
			if (done?.type === "done") {
				expect(done.message.stopReason).toBe("stop");
				expect(done.message.content).toEqual([
					{ type: "thinking", thinking: "先想一下" },
					{ type: "text", text: "你好，世界！这是一个流式回复。" },
				]);
				expect(done.message.usage?.totalTokens).toBe(30);
			}
			expect(fake.requests).toHaveLength(1);
			expect(fake.requests[0]?.lastUserText).toBe("打个招呼");
		} finally {
			await fake.close();
		}
	});

	it("通过 MagpieTransport 拼装分片 tool_calls 参数", async () => {
		const fake = await startFakeGateway();
		try {
			fake.enqueue({ type: "tool_calls", calls: [{ name: "bash", arguments: { command: "echo hello world" } }] });
			const transport = makeTransport(fake.baseUrl, fake.models);
			const chunks = [];
			for await (const c of transport.stream({
				model: { provider: "fake", id: "fake-model" },
				systemPrompt: "sys",
				messages: [{ role: "user", content: "执行命令", timestamp: 1 }],
				tools: [],
				signal: new AbortController().signal,
			})) chunks.push(c);
			const done = chunks.at(-1);
			expect(done?.type).toBe("done");
			if (done?.type === "done") {
				const call = done.message.content.find((b) => b.type === "tool_call");
				expect(call).toMatchObject({ name: "bash", args: { command: "echo hello world" } });
			}
		} finally {
			await fake.close();
		}
	});

	it("剧本耗尽默认严格报错，支持按正则路由", async () => {
		const fake = await startFakeGateway();
		try {
			fake.addRule({ match: /专用规则/, reply: { type: "text", text: "matched" } });
			const transport = makeTransport(fake.baseUrl, fake.models);
			const collect = async (text: string) => {
				const chunks = [];
				for await (const c of transport.stream({
					model: { provider: "fake", id: "fake-model" },
					systemPrompt: "",
					messages: [{ role: "user", content: text, timestamp: 1 }],
					tools: [],
					signal: new AbortController().signal,
				})) chunks.push(c);
				return chunks.at(-1);
			};
			const ok = await collect("触发专用规则");
			expect(ok?.type === "done" && ok.message.stopReason).toBe("stop");
			const bad = await collect("未配置剧本");
			expect(bad?.type).toBe("done");
			if (bad?.type === "done") {
				expect(bad.message.stopReason).toBe("error");
				expect(bad.message.errorMessage).toContain("UNMATCHED_SCRIPT");
			}
		} finally {
			await fake.close();
		}
	});
});
