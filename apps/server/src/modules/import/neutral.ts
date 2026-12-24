/**
 * Neutral exported-transcript parser (Markdown / neutral JSONL).
 *
 * These are the inverse of an export: plain text rather than any engine's private format.
 * Corrupt lines are skipped uniformly, unknown roles are skipped.
 */
import type { UiMessage } from "./types.js";

/**
 * Neutral JSONL: one message per line (`role` / `text` / `timestamp` / `toolCallId` / `customType`).
 */
export function parseNeutralJsonl(text: string, prefix = "neutral"): UiMessage[] {
	const messages: UiMessage[] = [];
	const known = new Set(["user", "assistant", "toolResult", "compactionSummary", "system"]);
	for (const line of String(text ?? "").split(/\r?\n/)) {
		if (!line.trim()) continue;
		let record: Record<string, unknown>;
		try {
			record = JSON.parse(line) as Record<string, unknown>;
		} catch {
			continue;
		}
		const role = typeof record?.role === "string" ? record.role : "";
		if (!known.has(role)) continue;
		const body = typeof record.text === "string" ? record.text.trim() : "";
		if (!body) continue;
		messages.push({
			id: `${prefix}-${messages.length}`,
			role,
			content: [{ type: "text", text: body }],
			...(typeof record.timestamp === "number" ? { timestamp: record.timestamp } : {}),
			...(typeof record.toolCallId === "string" ? { toolCallId: record.toolCallId } : {}),
			...(typeof record.customType === "string" ? { customType: record.customType } : {}),
			...(record.isError === true ? { isError: true } : {}),
		});
	}
	return messages;
}

/** Role headings produced by the Markdown exporter (Chinese + English). */
const MD_ROLE_BY_LABEL: Record<string, string> = {
	用户: "user",
	User: "user",
	助手: "assistant",
	Assistant: "assistant",
	工具结果: "toolResult",
	"Tool result": "toolResult",
	压缩摘要: "compactionSummary",
	"Compaction summary": "compactionSummary",
	系统: "system",
	System: "system",
};

/**
 * Markdown exported transcript -> messages (`## <role>` sections; fenced code blocks ignored).
 * Unknown role headings are kept as assistant messages with the heading text preserved.
 */
export function parseConversationMarkdown(text: string, prefix = "md"): UiMessage[] {
	const lines = String(text ?? "").split(/\r?\n/);
	const messages: UiMessage[] = [];
	let role: string | null = null;
	let buffer: string[] = [];
	let inFence = false;

	const flush = () => {
		const body = buffer.join("\n").trim();
		buffer = [];
		if (!role || !body) return;
		messages.push({
			id: `${prefix}-${messages.length}`,
			role,
			content: [{ type: "text", text: body }],
		});
	};

	for (const line of lines) {
		if (line.trimStart().startsWith("```")) inFence = !inFence;
		const heading = inFence ? null : /^##\s+(.+?)\s*$/.exec(line);
		if (heading) {
			flush();
			const label = heading[1]!.replace(/\s*\(.*\)$/, "").trim();
			role = MD_ROLE_BY_LABEL[label] ?? "assistant";
			if (!MD_ROLE_BY_LABEL[label]) buffer.push(`## ${label}`);
			continue;
		}
		// Title (`# `) and metadata blockquote do not enter messages.
		if (!role) continue;
		buffer.push(line);
	}
	flush();
	return messages;
}

/**
 * Auto-detect the exported-transcript format: first line `# ` title = Markdown,
 * otherwise neutral JSONL.
 */
export function parseExportedTranscript(text: string, prefix = "import"): UiMessage[] {
	const first = String(text ?? "")
		.split(/\r?\n/)
		.find((line) => line.trim().length > 0);
	if (first && /^#\s+/.test(first.trim())) return parseConversationMarkdown(text, prefix);
	return parseNeutralJsonl(text, prefix);
}
