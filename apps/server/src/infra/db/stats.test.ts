import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@app/protocol";
import { deriveStatsFromMessages } from "./transcript-repository.js";

function assistant(overrides: Record<string, unknown>): ChatMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		stopReason: "stop",
		timestamp: 1,
		...overrides,
	} as unknown as ChatMessage;
}

describe("persisted conversation stats (output speed)", () => {
	it("falls back to full step duration when first token arrives at completion (buffered stream)", () => {
		const stats = deriveStatsFromMessages([
			assistant({
				usage: { input: 8261, output: 156, cacheRead: 132992, cacheWrite: 0, totalTokens: 141409 },
				// Buffered tool-call step: 14.359s wait, 8ms streaming span -> not 19.5k tok/s.
				timing: { ttftMs: 14359, durationMs: 14367 },
			}),
		]);
		expect(stats.responseMs).toBe(14359);
		expect(stats.replyTokensPerSec).toBeCloseTo(156 / 14.367, 3);
		expect(stats.replyTokensPerSec!).toBeLessThan(20);
	});

	it("ignores a short burst relative to a long step", () => {
		const stats = deriveStatsFromMessages([
			assistant({
				usage: { input: 100, output: 500, cacheRead: 0, cacheWrite: 0, totalTokens: 600 },
				timing: { ttftMs: 20000, durationMs: 20150 },
			}),
		]);
		expect(stats.replyTokensPerSec).toBeCloseTo(500 / 20.15, 4);
	});

	it("uses the streaming span for a genuinely streamed response", () => {
		const stats = deriveStatsFromMessages([
			assistant({
				usage: { input: 100, output: 100, cacheRead: 300, cacheWrite: 0, totalTokens: 500 },
				timing: { ttftMs: 200, durationMs: 1200 },
			}),
		]);
		expect(stats.responseMs).toBe(200);
		expect(stats.replyTokensPerSec).toBeCloseTo(100, 4);
	});
});
