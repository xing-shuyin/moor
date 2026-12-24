import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import type { CompactionDirectives } from "../runtime/compactor.js";
import { textResult, type ToolExecContext } from "../runtime/tool-registry.js";

/** Normalized input of the `compact_context` tool: model-authored compaction directives plus an optional keep_recent override. */
export interface CompactContextInput extends CompactionDirectives {
	readonly keepRecent?: number;
}

export type CompactContextRequestResult =
	| { readonly ok: true }
	| { readonly ok: false; readonly reason: string };

export interface CompactContextToolOptions {
	/** Host callback: register the compaction request on the session (applied at the next step boundary). */
	readonly request: (
		input: CompactContextInput,
		ctx: ToolExecContext,
	) => CompactContextRequestResult | Promise<CompactContextRequestResult>;
}

export const COMPACT_CONTEXT_GUIDELINE =
	"Use `compact_context` to drop older history you no longer need and replace it with a compact summary. Good moments: when the user starts a new top-level task and the old task's details are no longer needed; when a phase is wrapping up and you are about to start a large new phase (e.g. research done, starting implementation); or when earlier exploration and large tool outputs are stale. Fill `handoff` with the current goal, confirmed decisions, unfinished items and next steps, and `preserve` with exact facts that must survive (file paths, IDs, constraints, commands, conclusions); use `focus` to say what the summary should emphasize. Do not compact in the middle of tightly coupled debugging where recent details still matter. Compaction is scheduled now and applied before your next step; the raw history stays in the transcript for the user.";

const MAX_KEEP_RECENT = 50;
const MAX_PRESERVE_ITEMS = 20;
const MAX_PRESERVE_CHARS = 500;
const MAX_HANDOFF_CHARS = 4000;
const MAX_FOCUS_CHARS = 2000;
const MAX_REASON_CHARS = 500;

function trimmedString(value: unknown, maxChars: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.trim();
	return text ? text.slice(0, maxChars) : undefined;
}

/**
 * `compact_context` tool: lets the model decide what to compress and hand off before the next step.
 * Execution only schedules a compaction request on the session; the actual summary replaces older history
 * at the safe step boundary after tool results are committed, so tool_call/tool_result pairing stays valid.
 */
export function createCompactContextToolPlugin(options: CompactContextToolOptions): PluginDef {
	return {
		id: "plugin-compact-context-tool",
		description: "Model-initiated context compaction (compact_context)",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "compact_context",
					capabilities: [],
					namespace: "core",
					// Top-level model calls only: codemode scripts cannot supply a valid anchor callId and the tool renders a card.
					defaultExposure: "model-only",
					description: BUILTIN_TOOL_DESCRIPTIONS.compact_context,
					promptGuideline: COMPACT_CONTEXT_GUIDELINE,
					parameters: {
						type: "object",
						properties: {
							reason: {
								type: "string",
								description: "Why compaction is appropriate now (for the event log).",
							},
							keep_recent: {
								type: "integer",
								minimum: 0,
								maximum: MAX_KEEP_RECENT,
								description:
									"Number of most recent messages to keep verbatim (defaults to the configured value). The in-flight tool call and its result are always kept.",
							},
							preserve: {
								type: "array",
								items: { type: "string" },
								maxItems: MAX_PRESERVE_ITEMS,
								description:
									"Facts that must survive verbatim: file paths, IDs, constraints, commands, conclusions (each at most 500 chars).",
							},
							handoff: {
								type: "string",
								description:
									"Note to your post-compaction self: current goal, confirmed decisions, unfinished items, next steps (at most 4000 chars).",
							},
							focus: {
								type: "string",
								description: "What the summary should emphasize (at most 2000 chars).",
							},
						},
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const raw = (args ?? {}) as Record<string, unknown>;
						const reason = trimmedString(raw.reason, MAX_REASON_CHARS);
						const focus = trimmedString(raw.focus, MAX_FOCUS_CHARS);
						const handoff = trimmedString(raw.handoff, MAX_HANDOFF_CHARS);
						const keepRecent =
							typeof raw.keep_recent === "number" && Number.isFinite(raw.keep_recent)
								? Math.min(MAX_KEEP_RECENT, Math.max(0, Math.round(raw.keep_recent)))
								: typeof raw.keep_recent === "string" && raw.keep_recent.trim() !== "" && Number.isFinite(Number(raw.keep_recent))
									? Math.min(MAX_KEEP_RECENT, Math.max(0, Math.round(Number(raw.keep_recent))))
									: undefined;
						const preserve: string[] = [];
						if (Array.isArray(raw.preserve)) {
							for (const item of raw.preserve) {
								const text = trimmedString(item, MAX_PRESERVE_CHARS);
								if (text && !preserve.includes(text) && preserve.length < MAX_PRESERVE_ITEMS) preserve.push(text);
							}
						}
						const input: CompactContextInput = {
							...(reason ? { reason } : {}),
							...(focus ? { focus } : {}),
							...(handoff ? { handoff } : {}),
							...(keepRecent !== undefined ? { keepRecent } : {}),
							...(preserve.length > 0 ? { preserve } : {}),
						};
						const result = await options.request(input, execCtx);
						if (!result.ok) return textResult(`compact_context was not applied: ${result.reason}`, true);
						return textResult(
							[
								"Compaction scheduled: older messages will be replaced by a compact summary before your next step.",
								keepRecent !== undefined ? `keep_recent=${keepRecent}.` : "",
								"Continue the task after this tool result; the summary and kept tail will be visible from your next step.",
							]
								.filter(Boolean)
								.join(" "),
							false,
							{
								scheduled: true,
								...(keepRecent !== undefined ? { keepRecent } : {}),
								preserveCount: preserve.length,
								hasHandoff: Boolean(handoff),
							},
						);
					},
				}),
			);
		},
	};
}
