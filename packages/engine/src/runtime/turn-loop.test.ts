import { describe, expect, it } from "vitest";
import type { ModelTransport, StreamChunk } from "../transport/types.js";
import { runTurnLoop } from "./turn-loop.js";

function makeOpts(streams: StreamChunk[][], extra: Partial<Parameters<typeof runTurnLoop>[0]> = {}) {
	let index = 0;
	const transport: ModelTransport = {
		async listModels() {
			return [];
		},
		getModelInfo() {
			return undefined;
		},
		validateToolArgs(_tool, _callId, args) {
			return args;
		},
		isContextOverflow() {
			return false;
		},
		async *stream() {
			const chunks = streams[Math.min(index++, streams.length - 1)] ?? [];
			for (const chunk of chunks) yield chunk;
		},
	};
	const events: string[] = [];
	const committed: string[] = [];
	const messages: unknown[] = [];
	return {
		messages,
		events,
		committed,
		opts: {
			sessionId: "s",
			transport,
			tools: { resolveActive: () => ({ schemas: [], guidelines: [] }), get: () => undefined } as never,
			promptComposer: { compose: () => "sys" } as never,
			getModel: () => ({ provider: "p", id: "m" }),
			getPolicy: () => ({}),
			messages: messages as never,
			drainSteer: () => [],
			onEvent: (e: { type: string }) => events.push(e.type),
			onMessageCommitted: (m: { role: string }) => {
				committed.push(m.role);
			},
			signal: new AbortController().signal,
			retryDelayMs: () => 0,
			...extra,
		} as Parameters<typeof runTurnLoop>[0],
	};
}

const failedInterrupted = (): StreamChunk[] => [
	{ type: "text_delta", delta: "partial " },
	{
		type: "done",
		message: {
			role: "assistant",
			content: [{ type: "text", text: "partial " }],
			stopReason: "error",
			errorMessage: "Model stream interrupted: terminated",
			timestamp: 1,
		},
	},
];
const okDone = (text: string): StreamChunk[] => [
	{ type: "text_delta", delta: text },
	{
		type: "done",
		message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 2 },
	},
];

describe("runTurnLoop", () => {
	it("retries a stream interrupted after partial deltas and commits only the successful step", async () => {
		const t = makeOpts([failedInterrupted(), okDone("complete")], { maxRetries: 2 });
		const result = await runTurnLoop(t.opts);
		expect(result.steps).toBe(1);
		expect(t.events).toContain("model_retry");
		expect(t.committed).toEqual(["assistant"]);
		expect(JSON.stringify(t.messages)).toContain("complete");
		expect(JSON.stringify(t.messages)).not.toContain("partial");
	});

	it("does not commit a failed error message once retries are exhausted", async () => {
		const t = makeOpts([failedInterrupted()], { maxRetries: 1 });
		const result = await runTurnLoop(t.opts);
		expect(result.finalMessage?.stopReason).toBe("error");
		expect(t.committed).toEqual([]);
		expect(t.messages).toEqual([]);
		expect(t.events).not.toContain("assistant_message");
	});

	it("calls onStepBoundary after tool results are committed and before steers are drained", async () => {
		const log: string[] = [];
		const toolDef = {
			name: "echo",
			description: "echo",
			parameters: { type: "object", properties: {} },
			capabilities: [],
			execute: async () => ({ content: [{ type: "text" as const, text: "ok" }] }),
		};
		const toolUse: StreamChunk[] = [
			{
				type: "done",
				message: {
					role: "assistant",
					content: [{ type: "tool_call", callId: "c1", name: "echo", args: {} }],
					stopReason: "tool_use",
					timestamp: 1,
				},
			},
		];
		const t = makeOpts([toolUse, okDone("done")], {
			tools: {
				resolveActive: () => ({ tools: [toolDef], schemas: [], guidelines: [] }),
				get: (name: string) => (name === "echo" ? toolDef : undefined),
				execute: async () => toolDef.execute(),
			} as never,
			onMessageCommitted: (m: { role: string }) => {
				log.push(`commit:${m.role}`);
			},
			onStepBoundary: () => {
				log.push("boundary");
			},
			drainSteer: () => {
				log.push("drain");
				return [];
			},
		});
		const result = await runTurnLoop(t.opts);
		expect(result.steps).toBe(2);
		expect(log).toEqual([
			"commit:assistant",
			"commit:tool_result",
			"boundary",
			"drain",
			"commit:assistant",
			"drain",
		]);
	});

	it("appends ephemeral messages to the model request only (never to messages or transcript commits)", async () => {
		const requests: Array<{ role: string; content: unknown }[]> = [];
		const t = makeOpts([]);
		const streaming: ModelTransport = {
			...t.opts.transport,
			async *stream(req) {
				requests.push(req.messages as never);
				for (const chunk of okDone("hi")) yield chunk;
			},
		};
		let calls = 0;
		const result = await runTurnLoop({
			...t.opts,
			transport: streaming,
			getEphemeralMessages: () => {
				calls++;
				return [{ role: "user", content: "[Context budget] nudge", timestamp: 9 }];
			},
		});
		expect(result.steps).toBe(1);
		expect(calls).toBe(1);
		expect(requests).toHaveLength(1);
		expect(requests[0]!.at(-1)?.content).toBe("[Context budget] nudge");
		expect(JSON.stringify(t.messages)).not.toContain("nudge");
		expect(t.committed).toEqual(["assistant"]);
	});

	it("attaches first-token and total duration timing to committed assistant messages", async () => {
		const t = makeOpts([]);
		const transport: ModelTransport = {
			...t.opts.transport,
			async *stream() {
				await new Promise((resolve) => setTimeout(resolve, 15));
				yield { type: "text_delta", delta: "hi" };
				await new Promise((resolve) => setTimeout(resolve, 15));
				yield {
					type: "done",
					message: { role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "stop", timestamp: 2 },
				};
			},
		};
		const result = await runTurnLoop({ ...t.opts, transport });
		const timing = result.finalMessage?.timing;
		expect(timing).toBeDefined();
		expect(timing!.ttftMs).toBeGreaterThanOrEqual(8);
		expect(timing!.durationMs).toBeGreaterThanOrEqual(timing!.ttftMs + 8);
		expect(JSON.stringify(t.messages)).toContain("\"timing\"");
	});

	it("stamps thinking durationMs on committed thinking blocks when thinking ends", async () => {
		const t = makeOpts([]);
		const transport: ModelTransport = {
			...t.opts.transport,
			async *stream() {
				yield { type: "thinking_delta", delta: "let me think" };
				await new Promise((resolve) => setTimeout(resolve, 20));
				yield { type: "text_delta", delta: "answer" };
				yield {
					type: "done",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "let me think" },
							{ type: "text", text: "answer" },
						],
						stopReason: "stop",
						timestamp: 2,
					},
				};
			},
		};
		const result = await runTurnLoop({ ...t.opts, transport });
		const blocks = result.finalMessage?.content ?? [];
		const thinking = blocks.find((b) => b.type === "thinking");
		const text = blocks.find((b) => b.type === "text");
		expect(thinking?.type === "thinking" ? thinking.durationMs : undefined).toBeGreaterThanOrEqual(10);
		expect(text && "durationMs" in text).toBe(false);
		const persisted = (t.messages[0] as { content: Array<{ type: string; durationMs?: number }> }).content;
		expect(persisted[0]?.durationMs).toBe(thinking?.type === "thinking" ? thinking.durationMs : undefined);
	});
});
