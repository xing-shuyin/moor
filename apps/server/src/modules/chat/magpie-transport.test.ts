import { describe, expect, it } from "vitest";
import type { CoreMessage } from "@app/engine";
import { MagpieTransport, toOpenAiMessages } from "./magpie-transport.js";

describe("MagpieTransport", () => {
	it("maps engine messages to OpenAI chat messages", () => {
		const messages: CoreMessage[] = [
			{ role: "user", content: "hello", timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "thinking", thinking: "hmm" },
					{ type: "text", text: "checking" },
					{ type: "tool_call", callId: "c1", name: "read", args: { path: "a.txt" } },
				],
				stopReason: "tool_use",
				timestamp: 2,
			},
			{
				role: "tool_result",
				callId: "c1",
				toolName: "read",
				content: [{ type: "text", text: "file body" }],
				isError: false,
				timestamp: 3,
			},
			{ role: "user", content: "thanks", timestamp: 4 },
		];
		const out = toOpenAiMessages("You are moor.", messages);
		expect(out[0]).toEqual({ role: "system", content: "You are moor." });
		expect(out[1]).toEqual({ role: "user", content: "hello" });
		expect(out[2]).toEqual({
			role: "assistant",
			content: "checking",
			tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"a.txt"}' } }],
		});
		expect(out[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "file body" });
		expect(out[4]).toEqual({ role: "user", content: "thanks" });
	});

	it("detects context overflow errors and validates tool args object", () => {
		const transport = new MagpieTransport(async () => ({ baseUrl: "http://127.0.0.1:1", models: [] }));
		expect(
			transport.isContextOverflow({
				role: "assistant",
				content: [],
				stopReason: "error",
				errorMessage: "This model's maximum context length is 128000 tokens",
				timestamp: 1,
			}),
		).toBe(true);
		expect(transport.isContextOverflow({ role: "assistant", content: [], stopReason: "error", errorMessage: "rate limited", timestamp: 1 })).toBe(false);
		expect(transport.validateToolArgs({ name: "x", description: "", parameters: {} }, "c", { a: 1 })).toEqual({ a: 1 });
		expect(() => transport.validateToolArgs({ name: "x", description: "", parameters: {} }, "c", [] as any)).toThrow();
	});

	it("streams SSE chunks from an OpenAI-compatible gateway into engine chunks", async () => {
		const sse = [
			`data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: "think " } }] })}\n\n`,
			`data: ${JSON.stringify({ choices: [{ delta: { content: "Hel" } }] })}\n\n`,
			`data: ${JSON.stringify({ choices: [{ delta: { content: "lo" } }] })}\n\n`,
			`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
			`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } })}\n\n`,
			"data: [DONE]\n\n",
		];
		const server = (await import("node:http")).createServer((req, res) => {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			// Split each event across two writes to exercise buffering.
			const full = sse.join("");
			const mid = Math.floor(full.length / 2);
			res.write(full.slice(0, mid));
			setTimeout(() => res.end(full.slice(mid)), 5);
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		const address = server.address() as { port: number };
		try {
			const transport = new MagpieTransport(async () => ({
				baseUrl: `http://127.0.0.1:${address.port}`,
				models: [
					{
						id: "auto/test-model",
						provider: "test",
						name: "Test",
						contextWindow: 128000,
						maxTokens: 4096,
						reasoning: true,
						reasoningLevels: ["low"],
						inputModalities: ["text"],
					},
				],
			}));
			const chunks = [];
			for await (const chunk of transport.stream({
				model: { provider: "test", id: "auto/test-model" },
				systemPrompt: "sys",
				messages: [{ role: "user", content: "hi", timestamp: 1 }],
				tools: [],
				signal: new AbortController().signal,
			})) {
				chunks.push(chunk);
			}
			expect(chunks.filter((c) => c.type === "thinking_delta").map((c: any) => c.delta)).toEqual(["think "]);
			expect(chunks.filter((c) => c.type === "text_delta").map((c: any) => c.delta)).toEqual(["Hel", "lo"]);
			const done = chunks[chunks.length - 1];
			expect(done?.type).toBe("done");
			if (done?.type === "done") {
				expect(done.message.stopReason).toBe("stop");
				expect(done.message.content).toEqual([
					{ type: "thinking", thinking: "think " },
					{ type: "text", text: "Hello" },
				]);
				expect(done.message.usage).toMatchObject({ input: 10, output: 3, totalTokens: 13 });
				// this model carries no published prices → no invented cost
				expect(done.message.usage?.costTotal).toBeUndefined();
			}
		} finally {
			server.close();
		}
	});

	it("prices each step from the model catalog, using the model the gateway actually ran", async () => {
		const sse = [
			`data: ${JSON.stringify({ model: "opencode-go/priced", choices: [{ delta: { content: "ok" } }] })}\n\n`,
			`data: ${JSON.stringify({ model: "opencode-go/priced", choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`,
			`data: ${JSON.stringify({
				model: "opencode-go/priced",
				choices: [],
				usage: { prompt_tokens: 100, prompt_tokens_details: { cached_tokens: 40 }, completion_tokens: 20, total_tokens: 120 },
			})}\n\n`,
			"data: [DONE]\n\n",
		];
		const server = (await import("node:http")).createServer((_req, res) => {
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			res.end(sse.join(""));
		});
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		const address = server.address() as { port: number };
		try {
			const transport = new MagpieTransport(async () => ({
				baseUrl: `http://127.0.0.1:${address.port}`,
				models: [
					{
						id: "auto/routed",
						provider: "opencode-go",
						name: "Routed alias (unpriced)",
						contextWindow: 128000,
						maxTokens: 4096,
						reasoning: false,
						reasoningLevels: [],
						inputModalities: ["text"],
					},
					{
						id: "opencode-go/priced",
						provider: "opencode-go",
						name: "Priced",
						contextWindow: 128000,
						maxTokens: 4096,
						reasoning: false,
						reasoningLevels: [],
						inputModalities: ["text"],
						pricing: { prompt: 0.000001, completion: 0.000002, cacheRead: 0.0000005 },
					},
				],
			}));
			const chunks = [];
			for await (const chunk of transport.stream({
				model: { provider: "opencode-go", id: "auto/routed" },
				systemPrompt: "sys",
				messages: [{ role: "user", content: "hi", timestamp: 1 }],
				tools: [],
				signal: new AbortController().signal,
			})) {
				chunks.push(chunk);
			}
			const done = chunks[chunks.length - 1];
			expect(done?.type).toBe("done");
			if (done?.type === "done") {
				// input 60 × 1e-6 + output 20 × 2e-6 + cacheRead 40 × 5e-7
				expect(done.message.usage).toMatchObject({ input: 60, output: 20, cacheRead: 40, totalTokens: 120 });
				expect(done.message.usage?.costTotal).toBeCloseTo(0.00012, 12);
			}
		} finally {
			server.close();
		}
	});
});
