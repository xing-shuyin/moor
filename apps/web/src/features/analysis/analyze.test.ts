import { describe, expect, it } from "vitest";
import type { AssistantMessage, ChatMessage, ToolResultMessage, UserMessage } from "@app/protocol";
import { analyzeConversation } from "./analyze";

const user = (timestamp: number, content: string): UserMessage => ({ role: "user", content, timestamp });

function assistant(overrides: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	};
}

function toolResult(overrides: Partial<ToolResultMessage> & { toolName: string; timestamp: number }): ToolResultMessage {
	return {
		role: "tool_result",
		callId: `call-${overrides.timestamp}`,
		content: [{ type: "text", text: "done" }],
		isError: false,
		...overrides,
	};
}

const usage = (input: number, output: number, cacheRead = 0, costTotal?: number) => ({
	input,
	output,
	cacheRead,
	cacheWrite: 0,
	totalTokens: input + output + cacheRead,
	...(costTotal === undefined ? {} : { costTotal }),
});

describe("analyzeConversation", () => {
	it("returns an empty model for a transcript without messages", () => {
		const analysis = analyzeConversation([]);
		expect(analysis.turns).toHaveLength(0);
		expect(analysis.segments).toHaveLength(0);
		expect(analysis.totalMs).toBe(0);
		expect(analysis.cacheHitRate).toBeNull();
		expect(analysis.avgTtftMs).toBeNull();
		expect(analysis.hasTiming).toBe(false);
	});

	it("splits a model step into ttft + output and totals them", () => {
		const messages: ChatMessage[] = [
			user(1_000, "hello"),
			assistant({
				// request started at 1_000, finished at 3_000 → 2000ms step with 500ms ttft
				timestamp: 3_000,
				timing: { ttftMs: 500, durationMs: 2_000 },
				usage: usage(100, 200, 300, 0.5),
			}),
		];
		const analysis = analyzeConversation(messages);
		expect(analysis.turns).toHaveLength(1);
		const turn = analysis.turns[0]!;
		expect(turn.prompt).toBe("hello");
		expect(turn.steps).toBe(1);
		expect(turn.costUSD).toBe(0.5);
		const kinds = turn.segments.map((s) => s.kind);
		expect(kinds).toEqual(["ttft", "output"]);
		expect(turn.segments[0]!.durationMs).toBe(500);
		expect(turn.segments[1]!.durationMs).toBe(1_500);
		expect(analysis.modelMs).toBe(2_000);
		expect(analysis.totalMs).toBe(2_000);
		expect(analysis.avgTtftMs).toBe(500);
		// 200 output tokens over the 1500ms streaming span
		expect(analysis.avgTokensPerSec).toBeCloseTo(200 / 1.5, 5);
		expect(analysis.cacheHitRate).toBeCloseTo(300 / 400, 5);
		expect(analysis.peakContextTokens).toBe(600);
	});

	it("falls back to the whole step duration when the streaming span is too short", () => {
		const analysis = analyzeConversation([
			user(0, "hi"),
			assistant({
				timestamp: 1_000,
				timing: { ttftMs: 995, durationMs: 1_000 },
				usage: usage(10, 433),
			}),
		]);
		// 5ms streaming span < 100ms → use the 1000ms step duration instead of exploding the rate
		expect(analysis.avgTokensPerSec).toBeCloseTo(433, 5);
	});

	it("attributes tool time from timestamps and aggregates per tool", () => {
		const messages: ChatMessage[] = [
			user(0, "run"),
			assistant({
				timestamp: 1_000,
				stopReason: "tool_use",
				timing: { ttftMs: 200, durationMs: 1_000 },
				usage: usage(50, 20),
			}),
			toolResult({ toolName: "bash", timestamp: 2_500 }),
			assistant({ timestamp: 3_000, timing: { ttftMs: 100, durationMs: 500 }, usage: usage(60, 30) }),
		];
		const analysis = analyzeConversation(messages);
		expect(analysis.toolCalls).toBe(1);
		expect(analysis.toolMs).toBe(1_500);
		expect(analysis.tools).toHaveLength(1);
		const bash = analysis.tools[0]!;
		expect(bash.name).toBe("bash");
		expect(bash.calls).toBe(1);
		expect(bash.totalMs).toBe(1_500);
		expect(bash.share).toBe(1);
		expect(analysis.modelMs).toBe(1_500);
		expect(analysis.steps).toBe(2);
		expect(analysis.series.map((s) => s.index)).toEqual([1, 2]);
		expect(analysis.series[0]!.turnIndex).toBe(1);
		// Two segments in the timeline order: model step, tool, then the next model step.
		expect(analysis.turns[0]!.segments.map((s) => s.kind)).toEqual(["ttft", "output", "tool", "ttft", "output"]);
	});

	it("splits a parallel read-only tool batch across the shared wall-clock span", () => {
		const messages: ChatMessage[] = [
			user(0, "read both"),
			assistant({ timestamp: 1_000, timing: { ttftMs: 100, durationMs: 1_000 }, usage: usage(10, 10) }),
			toolResult({ toolName: "read", timestamp: 2_000 }),
			toolResult({ toolName: "grep", timestamp: 2_005 }),
		];
		const analysis = analyzeConversation(messages);
		expect(analysis.toolCalls).toBe(2);
		// Each call reports the whole ~1000ms span (they ran concurrently)…
		expect(analysis.tools.map((t) => t.totalMs)).toEqual([502.5, 502.5]);
		// …but the bar width and total tool time stay at the real elapsed span (1005ms, 1000 → 2005).
		expect(analysis.toolMs).toBe(1_005);
		const toolSegments = analysis.segments.filter((s) => s.kind === "tool");
		expect(toolSegments).toHaveLength(2);
		expect(toolSegments.every((s) => s.parallel === true)).toBe(true);
		expect(toolSegments.every((s) => s.durationMs === 1_005)).toBe(true);
		expect(toolSegments.reduce((sum, s) => sum + s.barMs, 0)).toBe(1_005);
	});

	it("keeps turns separate and records idle gaps between steps", () => {
		const messages: ChatMessage[] = [
			user(0, "first"),
			assistant({ timestamp: 1_000, timing: { ttftMs: 100, durationMs: 1_000 }, usage: usage(10, 10) }),
			user(5_000, "second"),
			assistant({ timestamp: 8_000, timing: { ttftMs: 300, durationMs: 2_000 }, usage: usage(10, 10) }),
		];
		const analysis = analyzeConversation(messages);
		expect(analysis.turns).toHaveLength(2);
		expect(analysis.turns[0]!.prompt).toBe("first");
		expect(analysis.turns[1]!.prompt).toBe("second");
		// Turn 2: request started at 6000, user message at 5000 → 1000ms prep idle.
		expect(analysis.turns[1]!.segments[0]!.kind).toBe("prep");
		expect(analysis.turns[1]!.segments[0]!.durationMs).toBe(1_000);
		expect(analysis.idleMs).toBe(1_000);
		expect(analysis.totalMs).toBe(3_000 + 1_000);
		expect(analysis.wallMs).toBe(8_000);
	});

	it("counts tool and model failures and keeps cost cumulative in the series", () => {
		const messages: ChatMessage[] = [
			user(0, "go"),
			assistant({ timestamp: 1_000, timing: { ttftMs: 100, durationMs: 1_000 }, usage: usage(10, 10, 0, 0.25) }),
			toolResult({ toolName: "bash", timestamp: 1_500, isError: true }),
			assistant({ timestamp: 2_000, stopReason: "error", timing: { ttftMs: 50, durationMs: 500 }, usage: usage(10, 0, 0, 0.75) }),
		];
		const analysis = analyzeConversation(messages);
		expect(analysis.toolErrors).toBe(1);
		expect(analysis.modelErrors).toBe(1);
		expect(analysis.tools[0]!.errors).toBe(1);
		expect(analysis.costUSD).toBe(1);
		expect(analysis.series.map((s) => s.cumulativeCostUSD)).toEqual([0.25, 1]);
		expect(analysis.pricedSteps).toBe(2);
		expect(analysis.turns[0]!.toolErrors).toBe(1);
	});

	it("reports how many steps were priced so a flat-zero cost chart can say why", () => {
		// legacy transcripts carry tokens but no costTotal → nothing priced
		const legacy = analyzeConversation([user(0, "old"), assistant({ timestamp: 5_000, usage: usage(100, 50) })]);
		expect(legacy.costUSD).toBe(0);
		expect(legacy.pricedSteps).toBe(0);

		// a free model records costTotal 0 explicitly → it counts as priced
		const free = analyzeConversation([user(0, "hi"), assistant({ timestamp: 5_000, usage: usage(100, 50, 0, 0) })]);
		expect(free.costUSD).toBe(0);
		expect(free.pricedSteps).toBe(1);
	});

	it("degrades gracefully for legacy messages without timing", () => {
		const messages: ChatMessage[] = [user(0, "old"), assistant({ timestamp: 5_000, usage: usage(100, 50) })];
		const analysis = analyzeConversation(messages);
		expect(analysis.hasTiming).toBe(false);
		expect(analysis.modelMs).toBe(0);
		expect(analysis.outputTokens).toBe(50);
		expect(analysis.avgTtftMs).toBeNull();
		expect(analysis.series[0]!.ttftMs).toBeNull();
		expect(analysis.series[0]!.tokensPerSec).toBeNull();
		expect(analysis.series[0]!.cacheHitRate).toBe(0);
	});

	it("flattens text content blocks into the turn prompt preview", () => {
		const analysis = analyzeConversation([
			{ role: "user", content: [{ type: "text", text: "a".repeat(200) }], timestamp: 0 },
		]);
		expect(analysis.turns[0]!.prompt.endsWith("…")).toBe(true);
		expect(analysis.turns[0]!.prompt.length).toBeLessThanOrEqual(81);
	});
});
