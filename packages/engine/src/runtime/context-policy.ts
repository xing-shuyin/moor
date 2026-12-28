import type { PluginDef } from "../kernel/types.js";
import type { CoreContentBlock, CoreMessage, CoreToolResultMessage } from "../transport/types.js";
import { getCheckpointRefForSession } from "../plugins/checkpoint.js";

export interface ContextPolicyOptions {
	/** Session id used to look up per-session checkpoint refs for compacted file tool results. */
	readonly sessionId?: string;
	/** Replace old (non-error) tool results with a placeholder in model requests. */
	readonly microcompact?: boolean;
	/** Number of most recent tool results kept verbatim when microcompact is on. */
	readonly keepRecentToolResults?: number;
	/** Max characters per tool result sent to the model; 0 = unlimited. */
	readonly toolResultMaxChars?: number;
}

export const CLEARED_TOOL_RESULT_TEXT =
	"[Old tool result content cleared to save context. Re-run the tool if this result is needed again.]";

function truncateToolText(text: string, maxChars: number): string {
	if (maxChars <= 0 || text.length <= maxChars) return text;
	const head = Math.floor(maxChars * 0.6);
	const tail = Math.max(0, maxChars - head);
	const omitted = text.length - head - tail;
	return `${text.slice(0, head)}\n...[tool output truncated: ${omitted} chars omitted; showing first ${head} and last ${tail} of ${text.length} chars]...\n${
		tail > 0 ? text.slice(-tail) : ""
	}`;
}

/**
 * Pure per-turn context transform applied only to the messages sent to the model (never mutates the
 * transcript): microcompaction clears old tool results, and oversized tool results are head/tail truncated.
 */
export function applyContextPolicy(messages: readonly CoreMessage[], options: ContextPolicyOptions): readonly CoreMessage[] {
	const next: CoreMessage[] = [...messages];
	if (options.microcompact) {
		// Map callId -> file path (from the originating tool_call args) so cleared edit/read results
		// carry evidence of which file and checkpoint they belonged to (prevents hallucinated line numbers).
		const pathByCallId = new Map<string, string>();
		for (const m of messages) {
			if (m.role !== "assistant") continue;
			for (const block of m.content) {
				if (block.type === "tool_call" && typeof block.args.path === "string") {
					pathByCallId.set(block.callId, block.args.path.replace(/\\/g, "/"));
				}
			}
		}

		const keep = Math.max(0, Math.round(options.keepRecentToolResults ?? 6));
		const toolIndexes: number[] = [];
		for (let i = 0; i < next.length; i++) {
			if (next[i]!.role === "tool_result") toolIndexes.push(i);
		}
		const clearCount = toolIndexes.length - keep;
		for (let k = 0; k < clearCount; k++) {
			const index = toolIndexes[k]!;
			const message = next[index] as CoreToolResultMessage;
			// Keep failed tool outputs: they are usually short and often needed for debugging.
			if (message.isError) continue;
			const filePath = pathByCallId.get(message.callId);
			const normPath = filePath?.replace(/^\.\//, "");
			const cp = normPath ? getCheckpointRefForSession(options.sessionId, normPath) : undefined;
			const checkpointTag = cp ? ` [Checkpoint #${cp.id} | ${normPath} | hash: ${cp.hash}]` : filePath ? ` [File: ${filePath}]` : "";
			const note = filePath
				? `[Old ${message.toolName} result for ${filePath} cleared to save context.]${checkpointTag}\nDo NOT rely on memorized line numbers from this cleared result; re-run read or go_to_definition before editing, or roll back via checkpoint tool if needed.`
				: CLEARED_TOOL_RESULT_TEXT;
			next[index] = {
				...message,
				content: [{ type: "text", text: note }],
			};
		}
	}
	const maxChars = options.toolResultMaxChars ?? 0;
	if (maxChars > 0) {
		for (let i = 0; i < next.length; i++) {
			const message = next[i]!;
			if (message.role !== "tool_result") continue;
			let changed = false;
			const content: CoreContentBlock[] = message.content.map((block) => {
				if (block.type !== "text" || block.text.length <= maxChars) return block;
				changed = true;
				return { type: "text" as const, text: truncateToolText(block.text, maxChars) };
			});
			if (changed) next[i] = { ...message, content };
		}
	}
	return next;
}

/** Registers the per-turn context policy on the `context:messages` waterfall. */
export function createContextPolicyPlugin(options: ContextPolicyOptions): PluginDef {
	return {
		id: "core-context-policy",
		description: "Per-turn context policy: microcompact old tool results and truncate oversized tool outputs",
		apply(ctx) {
			const enabled = Boolean(options.microcompact) || (options.toolResultMaxChars ?? 0) > 0;
			if (!enabled) return;
			ctx.effect(
				ctx.onWaterfall("context:messages", (value) => ({
					sessionId: value.sessionId,
					messages: applyContextPolicy(value.messages, { ...options, sessionId: value.sessionId }),
				})),
			);
		},
	};
}
