import type { PluginDef } from "../kernel/types.js";
import type { CoreMessage, ModelInfo, ModelRef, ModelTransport } from "../transport/types.js";
import { COMPACTION_SUMMARY_PREFIX } from "./replay.js";

/** Model-authored compaction directives: what the summary must keep and what the agent hands off to its future self. */
export interface CompactionDirectives {
	/** Why compaction happens now (observability only). */
	readonly reason?: string;
	/** What the summary should emphasize. */
	readonly focus?: string;
	/** Facts (paths, IDs, constraints, commands, conclusions) that must survive verbatim. */
	readonly preserve?: readonly string[];
	/** Handoff note for the post-compaction self: current goal, decisions, next steps. */
	readonly handoff?: string;
}

/** What caused a compaction run. */
export type CompactionTrigger = "model" | "auto" | "overflow" | "manual";

export interface CompactionInput {
	readonly messages: readonly CoreMessage[];
	readonly model: ModelRef;
	readonly transport: ModelTransport;
	readonly signal: AbortSignal;
	readonly customInstructions?: string;
	/** 会话 id：压缩请求与主回合必须走同一个 provider 会话（OpenCode 路由头）。 */
	readonly sessionId?: string;
	/** Per-call override of the configured `keepRecent` (model-requested keep_recent / anchor preservation). */
	readonly keepRecent?: number;
	/** Optional model-authored directives merged into the structured summary. */
	readonly directives?: CompactionDirectives;
	/**
	 * Model-authored compaction (`compact_context`): `handoff` / `preserve` / `focus` are already the
	 * summary content — assemble it directly without a second LLM request.
	 */
	readonly directSummary?: boolean;
}

export interface CompactionOutput {
	readonly summary: string;
	/** 压缩后仍需保留的尾部消息（按原顺序）。 */
	readonly keptMessages: readonly CoreMessage[];
	/** 保留的尾部消息条数（用于定位 transcript 的 keepFromId）。 */
	readonly keptCount: number;
}

export interface Compactor {
	shouldCompact(messages: readonly CoreMessage[], model?: ModelInfo, softCapTokens?: number): boolean;
	compact(input: CompactionInput): Promise<CompactionOutput>;
}

export interface DefaultCompactorOptions {
	/** 压缩时尽量保留的最近消息条数（默认 4）。 */
	readonly keepRecent?: number;
	/** 触发强制压缩的上下文占比阈值（默认 0.8）。 */
	readonly softCapRatio?: number;
}

/** Structured summary section headings (parsed back on the next compaction to carry State/Pinned forward). */
export const SUMMARY_STATE_HEADING = "## State";
export const SUMMARY_PINNED_HEADING = "## Pinned";
export const SUMMARY_DIGEST_HEADING = "## Digest";
const MAX_SECTION_CHARS = 4000;

export function estimateTokens(messages: readonly CoreMessage[]): number {
	let chars = 0;
	for (const m of messages) {
		if (typeof m.content === "string") {
			chars += m.content.length;
		} else {
			for (const b of m.content) {
				if (b.type === "text") chars += b.text.length;
				else if (b.type === "thinking") chars += b.thinking.length;
				else if (b.type === "tool_call") chars += b.name.length + JSON.stringify(b.args).length;
			}
		}
	}
	return Math.ceil(chars / 4);
}

function formatForSummary(messages: readonly CoreMessage[]): string {
	const lines: string[] = [];
	for (const m of messages) {
		if (m.role === "user") {
			const text =
				typeof m.content === "string"
					? m.content
					: m.content
							.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
							.map((b) => b.text)
							.join("\n");
			lines.push(`User: ${text}`);
		} else if (m.role === "assistant") {
			const text = m.content
				.map((b) => (b.type === "text" ? b.text : b.type === "tool_call" ? `[tool_call:${b.name}]` : ""))
				.filter(Boolean)
				.join(" ");
			lines.push(`Assistant: ${text}`);
		} else if (m.role === "tool_result") {
			const text = m.content
				.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
				.map((b) => b.text)
				.join("\n");
			lines.push(`Tool(${m.toolName}): ${text}`);
		}
	}
	return lines.join("\n");
}

function messageText(message: CoreMessage): string {
	if (typeof message.content === "string") return message.content;
	return message.content
		.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
		.map((b) => b.text)
		.join("\n");
}

interface SummarySections {
	readonly state?: string;
	readonly pinned: readonly string[];
	readonly digest?: string;
}

/** Parse the State/Pinned/Digest sections from a stored compaction summary body. */
function parseSummarySections(body: string): SummarySections {
	let current: "state" | "pinned" | "digest" | "other" | null = null;
	let stateLines: string[] | null = null;
	const pinned: string[] = [];
	const digestLines: string[] = [];
	for (const line of body.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed === SUMMARY_STATE_HEADING) {
			current = "state";
			stateLines = [];
			continue;
		}
		if (trimmed === SUMMARY_PINNED_HEADING) {
			current = "pinned";
			continue;
		}
		if (trimmed === SUMMARY_DIGEST_HEADING) {
			current = "digest";
			continue;
		}
		if (trimmed.startsWith("## ")) {
			current = "other";
			continue;
		}
		if (current === "state" && stateLines) {
			stateLines.push(line);
		} else if (current === "pinned") {
			const match = /^\s*[-*]\s+(.*\S)\s*$/.exec(line);
			if (match) pinned.push(match[1]!);
		} else if (current === "digest") {
			digestLines.push(line);
		}
	}
	const state = stateLines ? stateLines.join("\n").trim() : "";
	const digest = digestLines.join("\n").trim();
	return { ...(state ? { state } : {}), pinned, ...(digest && digest !== "(empty summary)" ? { digest } : {}) };
}

/** Find the most recent `[Conversation Summary]` message and extract its carried State/Pinned sections. */
function findPreviousSummarySections(messages: readonly CoreMessage[]): SummarySections {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role !== "user") continue;
		const text = messageText(message);
		if (!text.startsWith(COMPACTION_SUMMARY_PREFIX)) continue;
		const parsed = parseSummarySections(text.slice(COMPACTION_SUMMARY_PREFIX.length));
		if (parsed.state || parsed.pinned.length > 0 || parsed.digest) return parsed;
	}
	return { pinned: [] };
}

function truncateSection(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, maxChars)}\n…(truncated)`;
}

/** Deterministically assemble the structured summary: model/carried State and Pinned stay verbatim, code never relies on the LLM for them. */
function assembleSummary(digest: string, state: string | undefined, pinned: readonly string[]): string {
	const sections: string[] = [];
	if (state?.trim()) sections.push(`${SUMMARY_STATE_HEADING}\n${truncateSection(state.trim(), MAX_SECTION_CHARS)}`);
	const pinnedLines: string[] = [];
	let budget = MAX_SECTION_CHARS;
	let truncated = false;
	for (const item of pinned) {
		const line = `- ${item}`;
		if (line.length + 1 > budget) {
			truncated = true;
			continue;
		}
		pinnedLines.push(line);
		budget -= line.length + 1;
	}
	if (pinnedLines.length > 0 || truncated) {
		if (truncated) pinnedLines.push("- …(older pinned items truncated)");
		sections.push(`${SUMMARY_PINNED_HEADING}\n${pinnedLines.join("\n")}`);
	}
	sections.push(`${SUMMARY_DIGEST_HEADING}\n${digest.trim() || "(empty summary)"}`);
	return sections.join("\n\n");
}

/**
 * 寻找安全的尾部切分点：避免把 `tool_result` 与其前方的 `assistant(tool_call)` 拆开。
 */
export function findSafeKeepStart(messages: readonly CoreMessage[], keepRecent: number): number {
	if (messages.length <= keepRecent) return 0;
	let start = Math.max(0, messages.length - Math.max(0, keepRecent));
	while (start > 0 && messages[start]!.role === "tool_result") {
		start--;
	}
	return start;
}

/**
 * 默认压缩器：
 * - 将早期历史交由 ModelTransport 生成精简摘要（Digest），并保留安全的尾部消息；
 * - State / Pinned 由调用方指令（模型自主压缩）或上一份摘要确定性拼装，不经模型转述；
 * - 任何需要更复杂压缩策略的场景，只需在 Profile 里 `replace: { "core-compactor": ... }`。
 */
export class DefaultCompactor implements Compactor {
	private readonly keepRecent: number;
	private readonly softCapRatio: number;

	constructor(options: DefaultCompactorOptions = {}) {
		this.keepRecent = options.keepRecent ?? 4;
		this.softCapRatio = options.softCapRatio ?? 0.8;
	}

	shouldCompact(messages: readonly CoreMessage[], model?: ModelInfo, softCapTokens?: number): boolean {
		const est = estimateTokens(messages);
		if (typeof softCapTokens === "number" && softCapTokens > 0 && est >= softCapTokens) {
			return true;
		}
		if (!model || model.contextWindow <= 0) return false;
		return est >= Math.floor(model.contextWindow * this.softCapRatio);
	}

	async compact(input: CompactionInput): Promise<CompactionOutput> {
		const keepRecent = Math.max(0, Math.round(input.keepRecent ?? this.keepRecent));
		const keepStart = findSafeKeepStart(input.messages, keepRecent);
		const older = keepStart > 0 ? input.messages.slice(0, keepStart) : input.messages;
		const kept = keepStart > 0 ? input.messages.slice(keepStart) : [];

		const previous = findPreviousSummarySections(older);
		const handoff = input.directives?.handoff?.trim();
		const state = handoff || previous.state;
		const newPinned: string[] = [];
		for (const raw of input.directives?.preserve ?? []) {
			const item = raw.trim();
			if (item && !newPinned.includes(item)) newPinned.push(item);
		}
		const carried = previous.pinned.filter((item) => !newPinned.includes(item));
		const pinned = [...newPinned, ...carried];

		if (input.directSummary) {
			// compact_context: the agent already authored the summary in its tool arguments.
			const digest =
				input.directives?.focus?.trim() ||
				previous.digest ||
				handoff ||
				"(no additional focus notes)";
			return {
				summary: assembleSummary(digest, state, pinned),
				keptMessages: kept,
				keptCount: kept.length,
			};
		}

		const focus = input.directives?.focus?.trim();

		const prompt = [
			"Summarize the earlier conversation concisely for continuing the task.",
			"Preserve key decisions, file paths, constraints, errors, and unresolved items.",
			...(focus ? [`Focus especially on: ${focus}`] : []),
			...(newPinned.length > 0
				? ["", "Facts that must be preserved accurately in the digest:", ...newPinned.map((item) => `- ${item}`)]
				: []),
			...(handoff
				? [
						"",
						"Current handoff written by the agent (for consistency; the digest does not need to repeat it):",
						handoff,
					]
				: []),
			...(input.customInstructions?.trim() ? ["", `Additional instructions: ${input.customInstructions.trim()}`] : []),
			"",
			"Return only the digest of the earlier conversation as plain text. Do not add a State or Pinned section.",
			formatForSummary(older),
		].join("\n");

		let digest = "";
		for await (const chunk of input.transport.stream({
			model: input.model,
			systemPrompt: "You are a concise conversation compactor. Output plain summary text only.",
			messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
			tools: [],
			signal: input.signal,
			...(input.sessionId ? { sessionId: input.sessionId } : {}),
		})) {
			if (chunk.type === "text_delta") {
				digest += chunk.delta;
			} else if (chunk.type === "done") {
				if (chunk.message.stopReason === "error" || chunk.message.stopReason === "aborted") {
					throw new Error(`Compaction failed (${chunk.message.stopReason}): ${chunk.message.errorMessage ?? ""}`);
				}
				if (!digest.trim()) {
					digest = chunk.message.content
						.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
						.map((b) => b.text)
						.join("\n");
				}
			}
		}

		return {
			summary: assembleSummary(digest, state, pinned),
			keptMessages: kept,
			keptCount: kept.length,
		};
	}
}

export function createCompactorPlugin(options?: DefaultCompactorOptions): PluginDef {
	return {
		id: "core-compactor",
		description: "Replaceable conversation context compactor service",
		provides: ["compactor"],
		apply(ctx) {
			ctx.provide("compactor", new DefaultCompactor(options));
		},
	};
}
