import type { ChatMessage, TokenUsage } from "@app/protocol";

/** Session-level statistics shown in the bottom status bar (derived from persisted transcript messages). */
export interface SessionStats {
	/** Latest context occupancy reported by the model (prompt + completion tokens). */
	readonly contextTokens: number | null;
	readonly contextWindow: number | null;
	/** Time to first token of the latest timed model step (ms). */
	readonly responseMs: number | null;
	/** Output speed of the latest timed model step (output tokens per second). */
	readonly replyTokensPerSec: number | null;
	/** Cumulative prompt cache hit ratio across the conversation (0..1). */
	readonly cacheHitRate: number | null;
	readonly promptTokens: number;
	readonly cacheReadTokens: number;
	readonly totalInputTokens: number;
	readonly totalOutputTokens: number;
	readonly totalCacheWriteTokens: number;
	readonly totalCostUSD: number;
	readonly hasUsage: boolean;
}

export const EMPTY_SESSION_STATS: SessionStats = {
	contextTokens: null,
	contextWindow: null,
	responseMs: null,
	replyTokensPerSec: null,
	cacheHitRate: null,
	promptTokens: 0,
	cacheReadTokens: 0,
	totalInputTokens: 0,
	totalOutputTokens: 0,
	totalCacheWriteTokens: 0,
	totalCostUSD: 0,
	hasUsage: false,
};

/** A streaming span shorter than this (or than 10% of the step duration) is treated as buffered. */
const MIN_STREAMING_SPAN_MS = 100;
const MIN_STREAMING_DURATION_SHARE = 0.1;

/**
 * Derive status-bar statistics from conversation messages.
 * - Context = the most recent step's input + cacheRead + cacheWrite + output (matches engine SessionMeter).
 * - Cache hit rate = cumulative cacheRead / (input + cacheRead + cacheWrite) (OpenAI prompt_tokens).
 * - Response / reply speed use the newest assistant message that carries engine-recorded `timing`.
 */
export function deriveSessionStats(
	messages: readonly ChatMessage[],
	contextWindow?: number | null,
): SessionStats {
	const window = typeof contextWindow === "number" && contextWindow > 0 ? contextWindow : null;
	let lastUsage: TokenUsage | null = null;
	let totalInputTokens = 0;
	let totalOutputTokens = 0;
	let totalCacheReadTokens = 0;
	let totalCacheWriteTokens = 0;
	let totalCostUSD = 0;
	let promptTokens = 0;
	let cacheReadTokens = 0;
	let responseMs: number | null = null;
	let replyTokensPerSec: number | null = null;

	for (const message of messages) {
		if (message.role !== "assistant") continue;
		const usage = message.usage;
		if (usage) {
			lastUsage = usage;
			totalInputTokens += usage.input;
			totalOutputTokens += usage.output;
			totalCacheReadTokens += usage.cacheRead;
			totalCacheWriteTokens += usage.cacheWrite;
			promptTokens += usage.input + usage.cacheRead + usage.cacheWrite;
			cacheReadTokens += usage.cacheRead;
			if (typeof usage.costTotal === "number") totalCostUSD += usage.costTotal;
		}
		const timing = message.timing;
		if (timing) {
			responseMs = Math.max(0, timing.ttftMs);
			replyTokensPerSec = null;
			const output = usage?.output ?? 0;
			const durationMs = Math.max(0, timing.durationMs);
			const ttftMs = Math.max(0, timing.ttftMs);
			const streamingMs = Math.max(0, durationMs - ttftMs);
			// When the first visible token arrives at (or right before) completion — non-streaming
			// providers, buffered tool-call deltas, single-chunk replies — the streaming span is only a
			// few milliseconds and dividing by it explodes the rate (e.g. 433 tokens / 1ms = 433k tok/s).
			// Fall back to the whole step duration whenever the streaming span is too short to be reliable.
			const reliableStreaming =
				streamingMs >= MIN_STREAMING_SPAN_MS && streamingMs >= durationMs * MIN_STREAMING_DURATION_SHARE;
			const spanMs = reliableStreaming ? streamingMs : durationMs;
			if (output > 0 && spanMs > 0) replyTokensPerSec = output / (spanMs / 1000);
		}
	}

	return {
		contextTokens: lastUsage
			? lastUsage.input + lastUsage.cacheRead + lastUsage.cacheWrite + lastUsage.output
			: null,
		contextWindow: window,
		responseMs,
		replyTokensPerSec,
		cacheHitRate: promptTokens > 0 ? cacheReadTokens / promptTokens : null,
		promptTokens,
		cacheReadTokens,
		totalInputTokens,
		totalOutputTokens,
		totalCacheWriteTokens,
		totalCostUSD,
		hasUsage: lastUsage !== null,
	};
}

/** Compact token counts for the status bar: 840 / 12.4k / 128k / 1.2M. */
export function formatCompactTokens(n: number): string {
	if (!Number.isFinite(n) || n < 0) return "0";
	const rounded = Math.round(n);
	if (rounded < 1000) return String(rounded);
	if (rounded < 100_000) return `${(rounded / 1000).toFixed(1).replace(/\.0$/, "")}k`;
	if (rounded < 1_000_000) return `${Math.round(rounded / 1000)}k`;
	return `${(rounded / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
}
