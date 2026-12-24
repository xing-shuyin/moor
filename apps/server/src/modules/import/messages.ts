import type { ChatMessage, ContentBlock } from "@app/protocol";
import { stripAnsi } from "./jsonl.js";
import type { UiContentBlock, UiMessage } from "./types.js";

/** Max tool-result text stored: importing history does not need full grep output in a conversation. */
export const MAX_TOOL_OUTPUT_CHARS = 4000;

/** Max messages kept per imported conversation (extra history is dropped with no partial state). */
export const MAX_IMPORTED_MESSAGES = 4000;

/* ------------------------------------------------------------------ */
/* Injected-preamble cleaning (single source for "what the user said")  */
/* ------------------------------------------------------------------ */

const INJECTED_PROMPT_PREFIXES = [
	"# AGENTS.md instructions",
	"<user_instructions>",
	"<environment_context>",
	"<INSTRUCTIONS>",
	"<skills_instructions>",
	"<system-reminder>",
	"<world_state>",
	"<multi_agent_",
	"<user_query>",
] as const;

const PREAMBLE_HEAD = /^\s*[─—-]{3,}.*Inline Markers/i;
const RULE_LINE = /^\s*[─-]{4,}\s*$/;

export function isInjectedPromptText(text: string): boolean {
	const head = text.trimStart();
	return INJECTED_PROMPT_PREFIXES.some((prefix) => head.startsWith(prefix));
}

export function stripInjectedPromptPreamble(text: string): string {
	const lines = text
		.replace(/\r\n/g, "\n")
		.replace(/^\s*\n+/, "")
		.split("\n");
	if (!PREAMBLE_HEAD.test(lines[0] ?? "")) return text;
	for (let index = 1; index < lines.length; index += 1) {
		if (RULE_LINE.test(lines[index]!)) {
			return lines
				.slice(index + 1)
				.join("\n")
				.trim();
		}
	}
	return text;
}

export function stripInjectedSkillBlocks(text: string): string {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const marker = lines.findIndex((line) => /^\s*\[User Prompt\]\s*$/.test(line));
	if (marker <= 0 || !lines.slice(0, marker).some((line) => /^\s*\[Skill:/.test(line))) return text;
	return lines
		.slice(marker + 1)
		.join("\n")
		.replace(/^\s*\n+/, "");
}

export function stripInjectedBriefing(text: string): string {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	const head = lines.findIndex((line) => /^\s*\[Parallel (?:runs|claims)\]/.test(line));
	if (head < 0) return text;
	const tail = lines.slice(head + 1).filter((line) => line.trim());
	if (tail.some((line) => !/^\s*-\s/.test(line))) return text;
	if (head === 0) return "";
	return lines
		.slice(0, head)
		.join("\n")
		.replace(/\s+$/, "");
}

/** Normalise a user transcript entry: drop injected banners/blocks; empty means "not a human message". */
export function cleanTranscriptUserText(text: string): string {
	const stripped = stripInjectedBriefing(stripInjectedSkillBlocks(stripInjectedPromptPreamble(text)));
	const candidate = stripped === text ? text : stripped.trim();
	if (!candidate.trim() || isInjectedPromptText(candidate)) return "";
	return candidate;
}

/** Cleaning applied to every imported user message. */
export function cleanImportedUserText(text: string): string {
	return cleanTranscriptUserText(stripAnsi(text)).trim();
}

/** Safely serialise a JSON value onto one line for `toolCall.argumentsText`. */
export function argumentsText(value: unknown): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "";
	try {
		return JSON.stringify(value);
	} catch {
		return "";
	}
}

/* ------------------------------------------------------------------ */
/* Collector: adapters push neutral messages; ids are stable per session */
/* ------------------------------------------------------------------ */

export class ImportedMessages {
	private readonly items: UiMessage[] = [];
	constructor(private readonly prefix: string) {}

	get length(): number {
		return this.items.length;
	}

	push(role: string, content: UiContentBlock[], timestamp?: number, extra?: Partial<UiMessage>): void {
		if (content.length === 0) return;
		const message: UiMessage = {
			id: `${this.prefix}-${this.items.length}`,
			role,
			content,
		};
		if (timestamp && Number.isFinite(timestamp)) message.timestamp = timestamp;
		if (extra) Object.assign(message, extra);
		this.items.push(message);
	}

	text(role: string, text: string, timestamp?: number, extra?: Partial<UiMessage>): void {
		const trimmed = role === "user" ? cleanImportedUserText(text) : stripAnsi(text).trim();
		if (!trimmed) return;
		this.push(role, [{ type: "text", text: trimmed }], timestamp, extra);
	}

	/** User message helper: joins text parts, then drops injected messages. */
	userText(parts: readonly string[], timestamp?: number): void {
		this.text("user", parts.join("\n"), timestamp);
	}

	toolResult(callId: string, output: string, isError: boolean, timestamp?: number): void {
		if (!callId) return;
		const trimmed = stripAnsi(output).trim();
		const content: UiContentBlock[] = [];
		if (trimmed) {
			const truncated = trimmed.length > MAX_TOOL_OUTPUT_CHARS;
			content.push({
				type: "text",
				text: truncated ? `${trimmed.slice(0, MAX_TOOL_OUTPUT_CHARS)}…` : trimmed,
				...(truncated ? { truncated: true } : {}),
			});
		}
		this.push("toolResult", content, timestamp, { toolCallId: callId, isError });
	}

	toArray(): UiMessage[] {
		return this.items.slice(-MAX_IMPORTED_MESSAGES);
	}
}

/* ------------------------------------------------------------------ */
/* Neutral -> app ChatMessage conversion                               */
/* ------------------------------------------------------------------ */

function parseArgs(raw: string): Record<string, unknown> {
	const trimmed = raw.trim();
	if (!trimmed) return {};
	try {
		const parsed = JSON.parse(trimmed) as unknown;
		if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
		return { value: parsed };
	} catch {
		return { raw: raw };
	}
}

/**
 * Convert neutral imported messages into app's `ChatMessage` shape.
 * System / compaction-summary messages are dropped (they are not conversation turns);
 * tool-result tool names are resolved from the preceding tool-call blocks by call id.
 */
export function toChatMessages(messages: readonly UiMessage[]): ChatMessage[] {
	const callNames = new Map<string, string>();
	for (const message of messages) {
		for (const block of message.content) {
			if (block.type === "toolCall" && block.id) callNames.set(block.id, block.name || "tool");
		}
	}
	const now = Date.now();
	let lastTimestamp = 0;
	const stamp = (value: number | undefined): number => {
		if (typeof value === "number" && Number.isFinite(value) && value > 0) {
			lastTimestamp = value;
			return value;
		}
		return lastTimestamp || now;
	};

	const out: ChatMessage[] = [];
	for (const message of messages) {
		const timestamp = stamp(message.timestamp);
		if (message.role === "user") {
			const text = message.content
				.filter((block): block is Extract<UiContentBlock, { type: "text" }> => block.type === "text")
				.map((block) => block.text)
				.join("\n")
				.trim();
			if (!text) continue;
			out.push({ role: "user", content: text, timestamp });
			continue;
		}
		if (message.role === "assistant") {
			const content: ContentBlock[] = [];
			let hasToolCall = false;
			for (const block of message.content) {
				if (block.type === "text") {
					const text = block.text.trim();
					if (text) content.push({ type: "text", text });
				} else if (block.type === "thinking") {
					const thinking = block.thinking.trim();
					if (thinking) content.push({ type: "thinking", thinking });
				} else if (block.type === "toolCall") {
					hasToolCall = true;
					content.push({
						type: "tool_call",
						callId: block.id,
						name: block.name || "tool",
						args: parseArgs(block.argumentsText),
					});
				}
			}
			if (content.length === 0) continue;
			out.push({
				role: "assistant",
				content,
				stopReason: hasToolCall ? "tool_use" : "stop",
				timestamp,
			});
			continue;
		}
		if (message.role === "toolResult" || message.role === "tool_result") {
			const callId = message.toolCallId ?? "";
			if (!callId) continue;
			const content: ContentBlock[] = message.content
				.filter((block): block is Extract<UiContentBlock, { type: "text" }> => block.type === "text")
				.map((block) => ({ type: "text", text: block.text }));
			out.push({
				role: "tool_result",
				callId,
				toolName: callNames.get(callId) ?? "tool",
				content,
				isError: message.isError === true,
				timestamp,
			});
		}
	}
	return out;
}
