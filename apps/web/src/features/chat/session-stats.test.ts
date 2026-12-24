import { describe, expect, it } from "vitest";
import type { AssistantMessage, ChatMessage } from "@app/protocol";
import { deriveSessionStats, formatCompactTokens } from "./session-stats";

function assistant(overrides: Partial<AssistantMessage>): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	};
}

describe("deriveSessionStats", () => {
	it("returns empty metrics when there is no assistant usage yet", () => {
		const messages: ChatMessage[] = [{ role: "user", content: "hello", timestamp: 1 }];
		const stats = deriveSessionStats(messages, 128_000);
		expect(stats.contextTokens).toBeNull();
		expect(stats.contextWindow).toBe(128_000);
		expect(stats.responseMs).toBeNull();
		expect(stats.replyTokensPerSec).toBeNull();
		expect(stats.cacheHitRate).toBeNull();
		expect(stats.hasUsage).toBe(false);
	});

	it("uses the latest usage for context and accumulates cache hit rate across steps", () => {
		const messages: ChatMessage[] = [
			assistant({
				usage: { input: 100, output: 50, cacheRead: 300, cacheWrite: 0, totalTokens: 450 },
				timing: { ttftMs: 500, durationMs: 1500 },
			}),
			assistant({
				usage: {
					input: 50,
					output: 100,
					cacheRead: 950,
					cacheWrite: 25,
					totalTokens: 1125,
					costTotal: 0.25,
				},
				timing: { ttftMs: 200, durationMs: 1200 },
			}),
		];
		const stats = deriveSessionStats(messages, 200_000);
		// Latest context = input + cacheRead + cacheWrite + output.
		expect(stats.contextTokens).toBe(1125);
		expect(stats.contextWindow).toBe(200_000);
		// Cumulative prompt tokens = 400 + 1025 = 1425; cache reads = 300 + 950 = 1250.
		expect(stats.promptTokens).toBe(1425);
		expect(stats.cacheReadTokens).toBe(1250);
		expect(stats.cacheHitRate).toBeCloseTo(1250 / 1425, 5);
		// Latest timed step: ttft 200ms; streaming span 1000ms for 100 output tokens → 100 tok/s.
		expect(stats.responseMs).toBe(200);
		expect(stats.replyTokensPerSec).toBeCloseTo(100, 5);
		expect(stats.totalCostUSD).toBeCloseTo(0.25, 5);
	});

	it("falls back to the full step duration when the first token arrives at completion", () => {
		const messages: ChatMessage[] = [
			assistant({
				usage: { input: 7084, output: 433, cacheRead: 628096, cacheWrite: 0, totalTokens: 635613 },
				// Buffered / single-chunk step: ttftMs almost equals durationMs (1ms streaming span).
				timing: { ttftMs: 23093, durationMs: 23094 },
			}),
		];
		const stats = deriveSessionStats(messages);
		expect(stats.responseMs).toBe(23093);
		expect(stats.replyTokensPerSec).toBeCloseTo(433 / 23.094, 5);
	});

	it("ignores a streaming span that is too small a share of a long step", () => {
		const messages: ChatMessage[] = [
			assistant({
				usage: { input: 100, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 600 },
				// 20s wait then 150ms burst: 150ms >= 100ms but only 0.75% of the step; use 20.15s.
				timing: { ttftMs: 20000, durationMs: 20150 },
			}),
		];
		const stats = deriveSessionStats(messages);
		expect(stats.replyTokensPerSec).toBeCloseTo(500 / 20.15, 5);
	});

	it("keeps previous timing when old messages have no timing field", () => {
		const messages: ChatMessage[] = [
			assistant({
				usage: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 30 },
				timing: { ttftMs: 300, durationMs: 1300 },
			}),
			assistant({
				usage: { input: 5, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 10 },
			}),
		];
		const stats = deriveSessionStats(messages);
		expect(stats.responseMs).toBe(300);
		expect(stats.replyTokensPerSec).toBeCloseTo(20, 5);
		expect(stats.contextTokens).toBe(10);
		expect(stats.cacheHitRate).toBe(0);
	});
});

describe("formatCompactTokens", () => {
	it("formats counts compactly for the status bar", () => {
		expect(formatCompactTokens(840)).toBe("840");
		expect(formatCompactTokens(12_400)).toBe("12.4k");
		expect(formatCompactTokens(200_000)).toBe("200k");
		expect(formatCompactTokens(1_200_000)).toBe("1.2M");
	});
});
