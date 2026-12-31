import type { ChatMessage, ToolResultMessage } from "@app/protocol";
import { t } from "../../i18n";

/**
 * Conversation analytics derived purely from the persisted transcript (no server round-trip model,
 * no storage): step timings, per-tool wall-clock time, cost / cache / speed series per model step.
 * Mirrors the derivation rules of `features/chat/session-stats.ts` (same usage & ttft semantics).
 */

export type SegmentKind = "prep" | "ttft" | "output" | "tool" | "gap";

export interface TimelineSegment {
	readonly kind: SegmentKind;
	/** Human label shown in tooltips/details ("首字延迟" / "生成" / tool name / "空档"). */
	readonly label: string;
	readonly toolName?: string;
	readonly callId?: string;
	readonly startAt: number;
	readonly endAt: number;
	/** Real elapsed time attributed to this segment (ms). */
	readonly durationMs: number;
	/** Width contribution inside the stacked bar (ms); tool batches split their span across calls. */
	readonly barMs: number;
	/** Model steps that produced output tokens in this segment. */
	readonly tokens?: number;
	readonly isError?: boolean;
	/** Tool ran in a read-only parallel batch (its own duration equals the whole batch span). */
	readonly parallel?: boolean;
	/** 1-based model step index this segment belongs to. */
	readonly stepIndex?: number;
}

export interface TurnAnalysis {
	/** 1-based turn index. */
	readonly index: number;
	readonly startAt: number;
	readonly endAt: number;
	readonly durationMs: number;
	readonly segments: readonly TimelineSegment[];
	readonly steps: number;
	readonly toolCalls: number;
	readonly toolErrors: number;
	readonly promptTokens: number;
	readonly outputTokens: number;
	readonly costUSD: number;
	readonly prompt: string;
}

export interface ToolStat {
	readonly name: string;
	readonly calls: number;
	/** Wall-clock time attributed to the tool (sorted-batch spans split per parallel call). */
	readonly totalMs: number;
	readonly avgMs: number;
	readonly maxMs: number;
	readonly errors: number;
	/** Share of the total tool time (0..1). */
	readonly share: number;
}

export interface StepMetric {
	/** 1-based model step index. */
	readonly index: number;
	readonly turnIndex: number;
	readonly at: number;
	readonly ttftMs: number | null;
	readonly durationMs: number | null;
	readonly outputTokens: number;
	readonly tokensPerSec: number | null;
	readonly cacheHitRate: number | null;
	readonly contextTokens: number | null;
	readonly costUSD: number;
	readonly cumulativeCostUSD: number;
}

export interface ConversationAnalysis {
	readonly turns: readonly TurnAnalysis[];
	readonly segments: readonly TimelineSegment[];
	readonly tools: readonly ToolStat[];
	readonly series: readonly StepMetric[];
	/** Sum of all segment bar times (model + tool + idle). */
	readonly totalMs: number;
	/** Wall-clock span from the first to the last transcript event. */
	readonly wallMs: number;
	readonly modelMs: number;
	readonly toolMs: number;
	readonly idleMs: number;
	readonly steps: number;
	readonly toolCalls: number;
	readonly toolErrors: number;
	readonly modelErrors: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly cacheReadTokens: number;
	readonly cacheWriteTokens: number;
	readonly promptTokens: number;
	readonly cacheHitRate: number | null;
	readonly costUSD: number;
	/** Steps with a real `usage.costTotal`; 0 means nothing in the transcript was priced (old data / unpriced model). */
	readonly pricedSteps: number;
	readonly peakContextTokens: number | null;
	readonly avgTtftMs: number | null;
	readonly avgTokensPerSec: number | null;
	readonly hasTiming: boolean;
}

/** Same thresholds as `session-stats.ts`: below this the streaming span is treated as buffered. */
const MIN_STREAMING_SPAN_MS = 100;
const MIN_STREAMING_DURATION_SHARE = 0.1;
/** Tool results completing within this window of each other are considered one parallel batch. */
const PARALLEL_TOOL_TOLERANCE_MS = 50;
/** Upper bound for a "gap" segment: longer gaps are treated as user/agent idle and clamped out. */
const MAX_GAP_MS = 10 * 60_000;

export const EMPTY_ANALYSIS: ConversationAnalysis = {
	turns: [],
	segments: [],
	tools: [],
	series: [],
	totalMs: 0,
	wallMs: 0,
	modelMs: 0,
	toolMs: 0,
	idleMs: 0,
	steps: 0,
	toolCalls: 0,
	toolErrors: 0,
	modelErrors: 0,
	inputTokens: 0,
	outputTokens: 0,
	cacheReadTokens: 0,
	cacheWriteTokens: 0,
	promptTokens: 0,
	cacheHitRate: null,
	costUSD: 0,
	pricedSteps: 0,
	peakContextTokens: null,
	avgTtftMs: null,
	avgTokensPerSec: null,
	hasTiming: false,
};

/** Output speed with the buffered-provider guard (see `session-stats.ts`). */
function stepTokensPerSec(durationMs: number, ttftMs: number, output: number): number | null {
	if (output <= 0) return null;
	const duration = Math.max(0, durationMs);
	const streamingMs = Math.max(0, duration - Math.max(0, ttftMs));
	const reliable = streamingMs >= MIN_STREAMING_SPAN_MS && streamingMs >= duration * MIN_STREAMING_DURATION_SHARE;
	const spanMs = reliable ? streamingMs : duration;
	if (spanMs <= 0) return null;
	return output / (spanMs / 1000);
}

/** Plain-text preview of a user message. */
function userPromptText(content: string | readonly { type: string; text?: string }[]): string {
	const raw =
		typeof content === "string"
			? content
			: content
					.map((block) => (block.type === "text" ? (block.text ?? "") : ""))
					.join(" ")
					.trim();
	const text = raw.replace(/\s+/g, " ").trim();
	return text.length > 80 ? `${text.slice(0, 80)}…` : text;
}

interface MutableTurn {
	index: number;
	startAt: number;
	endAt: number;
	segments: TimelineSegment[];
	steps: number;
	toolCalls: number;
	toolErrors: number;
	promptTokens: number;
	outputTokens: number;
	costUSD: number;
	prompt: string;
}

interface MutableTool {
	name: string;
	calls: number;
	totalMs: number;
	maxMs: number;
	errors: number;
}

/**
 * Derive the full analysis model for one conversation.
 *
 * Turn = one user message plus everything until the next user message. Within a turn the timeline is
 * composed of: prep idle → per model step (ttft + streamed output) → tool executions → gap idle.
 * Tool durations come from `tool_result.timestamp` deltas because the engine does not persist
 * per-call execution durations; they are therefore labelled as approximations in the UI.
 */
export function analyzeConversation(messages: readonly ChatMessage[]): ConversationAnalysis {
	const turns: MutableTurn[] = [];
	const segments: TimelineSegment[] = [];
	const toolMap = new Map<string, MutableTool>();
	const series: StepMetric[] = [];

	let stepIndex = 0;
	let prevAt: number | null = null;
	let firstAt: number | null = null;
	let lastAt: number | null = null;
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let promptTokens = 0;
	let costUSD = 0;
	/** Steps carrying a real per-step cost (`usage.costTotal`); 0 means the transcript predates cost tracking or no model was priced. */
	let pricedSteps = 0;
	let toolCalls = 0;
	let toolErrors = 0;
	let modelErrors = 0;
	let hasTiming = false;
	let peakContextTokens: number | null = null;
	let ttftSum = 0;
	let ttftCount = 0;
	let speedSum = 0;
	let speedCount = 0;

	const noteTime = (at: number) => {
		if (firstAt === null || at < firstAt) firstAt = at;
		if (lastAt === null || at > lastAt) lastAt = at;
	};

	const startTurn = (at: number, prompt: string): MutableTurn => {
		const existing = turns[turns.length - 1];
		if (prompt && existing && existing.prompt === prompt && existing.startAt === at) return existing;
		const turn: MutableTurn = {
			index: turns.length + 1,
			startAt: at,
			endAt: at,
			segments: [],
			steps: 0,
			toolCalls: 0,
			toolErrors: 0,
			promptTokens: 0,
			outputTokens: 0,
			costUSD: 0,
			prompt,
		};
		turns.push(turn);
		return turn;
	};

	const pushSegment = (turn: MutableTurn, segment: TimelineSegment) => {
		// Zero-length idle segments carry no information; zero-length tool/model segments stay as thin slivers.
		if (segment.barMs <= 0 && segment.kind !== "tool" && segment.kind !== "ttft" && segment.kind !== "output") return;
		turn.segments.push(segment);
		segments.push(segment);
		if (segment.endAt > turn.endAt) turn.endAt = Math.max(turn.endAt, segment.endAt);
	};

	let activeTurn: MutableTurn | null = null;

	const pushIdle = (from: number, to: number, kind: SegmentKind, label: string) => {
		const span = to - from;
		if (span <= 0 || span > MAX_GAP_MS) return;
		const turn = activeTurn;
		if (!turn) return;
		pushSegment(turn, {
			kind,
			label,
			startAt: from,
			endAt: to,
			durationMs: span,
			barMs: span,
		});
	};

	const recordToolBatch = (turn: MutableTurn, batch: readonly ToolResultMessage[], batchStart: number | null, stepNo: number) => {
		const times = batch.map((r) => r.timestamp);
		const minTs = Math.min(...times);
		const maxTs = Math.max(...times);
		const parallel = batch.length > 1 && maxTs - minTs <= PARALLEL_TOOL_TOLERANCE_MS;
		const from = batchStart ?? minTs;
		const span = Math.max(0, maxTs - from);

		batch.forEach((result, i) => {
			const previous = i === 0 ? from : times[i - 1]!;
			const measured = parallel ? span : Math.max(0, result.timestamp - previous);
			const barMs = parallel ? span / batch.length : measured;
			const segment: TimelineSegment = {
				kind: "tool",
				label: result.toolName,
				toolName: result.toolName,
				callId: result.callId,
				startAt: parallel ? from : previous,
				endAt: result.timestamp,
				durationMs: measured,
				barMs,
				isError: result.isError || undefined,
				parallel: parallel || undefined,
				stepIndex: stepNo,
			};
			// Zero-length calls (instant tools) still deserve a thin sliver in the bar.
			pushSegment(turn, segment);
			turn.toolCalls += 1;
			toolCalls += 1;
			if (result.isError) {
				turn.toolErrors += 1;
				toolErrors += 1;
			}
			const stat = toolMap.get(result.toolName) ?? {
				name: result.toolName,
				calls: 0,
				totalMs: 0,
				maxMs: 0,
				errors: 0,
			};
			stat.calls += 1;
			stat.totalMs += barMs;
			stat.maxMs = Math.max(stat.maxMs, measured);
			if (result.isError) stat.errors += 1;
			toolMap.set(result.toolName, stat);
		});
	};

	for (let i = 0; i < messages.length; i++) {
		const message = messages[i]!;
		noteTime(message.timestamp);

		if (message.role === "user") {
			activeTurn = startTurn(message.timestamp, userPromptText(message.content));
			prevAt = message.timestamp;
			continue;
		}

		if (message.role === "tool_result") {
			// Orphan tool results (no assistant step right before): fold them into the current turn.
			const turn: MutableTurn = activeTurn ?? startTurn(message.timestamp, "");
			activeTurn = turn;
			recordToolBatch(turn, [message], prevAt, stepIndex);
			prevAt = message.timestamp;
			continue;
		}

		// assistant step
		const turn: MutableTurn = activeTurn ?? startTurn(message.timestamp, "");
		activeTurn = turn;
		stepIndex += 1;
		const step = stepIndex;
		turn.steps += 1;
		const timing = message.timing;
		const usage = message.usage;
		const output = usage?.output ?? 0;

		if (usage) {
			const stepPrompt = usage.input + usage.cacheRead + usage.cacheWrite;
			inputTokens += usage.input;
			outputTokens += usage.output;
			cacheReadTokens += usage.cacheRead;
			cacheWriteTokens += usage.cacheWrite;
			promptTokens += stepPrompt;
			turn.promptTokens += stepPrompt;
			turn.outputTokens += usage.output;
			const context = stepPrompt + usage.output;
			if (peakContextTokens === null || context > peakContextTokens) peakContextTokens = context;
		}
		const stepCost = typeof usage?.costTotal === "number" && Number.isFinite(usage.costTotal) ? usage.costTotal : 0;
		if (typeof usage?.costTotal === "number" && Number.isFinite(usage.costTotal)) pricedSteps += 1;
		costUSD += stepCost;
		turn.costUSD += stepCost;

		let ttftMs: number | null = null;
		let durationMs: number | null = null;
		if (timing) {
			hasTiming = true;
			durationMs = Math.max(0, timing.durationMs);
			ttftMs = Math.min(durationMs, Math.max(0, timing.ttftMs));
			const requestStart = message.timestamp - durationMs;
			if (prevAt !== null) {
				pushIdle(prevAt, requestStart, turn.segments.length === 0 ? "prep" : "gap", turn.segments.length === 0 ? t("analysis.seg.prep") : t("analysis.seg.gap"));
			}
			const start = requestStart;
			pushSegment(turn, {
				kind: "ttft",
				label: t("analysis.seg.ttft"),
				startAt: start,
				endAt: start + ttftMs,
				durationMs: ttftMs,
				barMs: ttftMs,
				stepIndex: step,
			});
			const outputMs = durationMs - ttftMs;
			if (outputMs > 0) {
				pushSegment(turn, {
					kind: "output",
					label: t("analysis.seg.output"),
					startAt: start + ttftMs,
					endAt: start + durationMs,
					durationMs: outputMs,
					barMs: outputMs,
					tokens: output || undefined,
					stepIndex: step,
				});
			}
			ttftSum += ttftMs;
			ttftCount += 1;
		}
		prevAt = message.timestamp;

		if (message.stopReason === "error" || message.stopReason === "aborted") modelErrors += 1;

		const prompt = usage ? usage.input + usage.cacheRead + usage.cacheWrite : 0;
		const tokensPerSec = timing && durationMs !== null && ttftMs !== null ? stepTokensPerSec(durationMs, ttftMs, output) : null;
		if (tokensPerSec !== null) {
			speedSum += tokensPerSec;
			speedCount += 1;
		}
		const usageCacheHit = prompt > 0 ? (usage?.cacheRead ?? 0) / prompt : null;
		series.push({
			index: step,
			turnIndex: turn.index,
			at: message.timestamp,
			ttftMs,
			durationMs,
			outputTokens: output,
			tokensPerSec,
			cacheHitRate: usageCacheHit,
			contextTokens: usage ? prompt + usage.output : null,
			costUSD: stepCost,
			cumulativeCostUSD: costUSD,
		});

		// Consume the following tool_result batch.
		let j = i + 1;
		const batch: ToolResultMessage[] = [];
		while (j < messages.length && messages[j]!.role === "tool_result") {
			batch.push(messages[j] as ToolResultMessage);
			j += 1;
		}
		if (batch.length > 0) {
			recordToolBatch(turn, batch, timing ? message.timestamp : prevAt, step);
			for (const item of batch) noteTime(item.timestamp);
			prevAt = batch[batch.length - 1]!.timestamp;
			if (prevAt > turn.endAt) turn.endAt = prevAt;
			i = j - 1;
		}
	}

	const turnList: TurnAnalysis[] = turns.map((turn) => {
		const durationMs = turn.segments.reduce((sum, seg) => sum + seg.barMs, 0);
		return {
			index: turn.index,
			startAt: turn.startAt,
			endAt: Math.max(turn.endAt, turn.startAt + durationMs),
			durationMs,
			segments: turn.segments,
			steps: turn.steps,
			toolCalls: turn.toolCalls,
			toolErrors: turn.toolErrors,
			promptTokens: turn.promptTokens,
			outputTokens: turn.outputTokens,
			costUSD: turn.costUSD,
			prompt: turn.prompt,
		};
	});

	let modelMs = 0;
	let toolMs = 0;
	let idleMs = 0;
	for (const segment of segments) {
		if (segment.kind === "ttft" || segment.kind === "output") modelMs += segment.barMs;
		else if (segment.kind === "tool") toolMs += segment.barMs;
		else idleMs += segment.barMs;
	}
	const totalMs = modelMs + toolMs + idleMs;
	const toolTotal = [...toolMap.values()].reduce((sum, stat) => sum + stat.totalMs, 0);
	const tools: ToolStat[] = [...toolMap.values()]
		.map((stat) => ({
			name: stat.name,
			calls: stat.calls,
			totalMs: stat.totalMs,
			avgMs: stat.calls > 0 ? stat.totalMs / stat.calls : 0,
			maxMs: stat.maxMs,
			errors: stat.errors,
			share: toolTotal > 0 ? stat.totalMs / toolTotal : 0,
		}))
		.sort((a, b) => b.totalMs - a.totalMs || b.calls - a.calls || a.name.localeCompare(b.name));

	return {
		turns: turnList,
		segments,
		tools,
		series,
		totalMs,
		wallMs: firstAt !== null && lastAt !== null ? Math.max(0, lastAt - firstAt) : 0,
		modelMs,
		toolMs,
		idleMs,
		steps: stepIndex,
		toolCalls,
		toolErrors,
		modelErrors,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		promptTokens,
		cacheHitRate: promptTokens > 0 ? cacheReadTokens / promptTokens : null,
		costUSD,
		pricedSteps,
		peakContextTokens,
		avgTtftMs: ttftCount > 0 ? ttftSum / ttftCount : null,
		avgTokensPerSec: speedCount > 0 ? speedSum / speedCount : null,
		hasTiming,
	};
}
