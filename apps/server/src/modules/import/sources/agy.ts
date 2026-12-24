/** Antigravity (agy) conversation import adapter (reads its SQLite summary db + transcript JSONL). */
import { homedir } from "node:os";
import { join } from "node:path";
import { ImportedMessages, argumentsText, cleanImportedUserText } from "../messages.js";
import { asArray, asRecord, asString, pathKind, readJsonl, summarize, toMillis } from "../jsonl.js";
import { queryReadonly, sqlNumber, sqlString } from "../sqlite.js";
import type { ImportSessionMeta, ImportSource, UiContentBlock, UiMessage } from "../types.js";

/**
 * Antigravity has two local stores (desktop App `~/.gemini/antigravity` and CLI
 * `~/.gemini/antigravity-cli`); both roots are scanned, App root first.
 */
export function agyHomes(): string[] {
	const app = process.env.ANTIGRAVITY_HOME?.trim();
	const cli = process.env.ANTIGRAVITY_CLI_HOME?.trim();
	if (app || cli) return [...new Set([app, cli].filter((item): item is string => Boolean(item)))];
	const base = join(homedir(), ".gemini");
	return [join(base, "antigravity"), join(base, "antigravity-cli")];
}

/** Session body: `<root>/brain/<conversation_id>/.system_generated/logs/transcript_full.jsonl`. */
export function agyTranscriptPath(conversationId: string, home?: string): string {
	const root = home ?? agyHomes()[0] ?? join(homedir(), ".gemini", "antigravity");
	return join(root, "brain", conversationId, ".system_generated", "logs", "transcript_full.jsonl");
}

function cwdFromWorkspaceUris(raw: string): string {
	if (!raw.trim()) return "";
	try {
		const parsed = JSON.parse(raw) as unknown;
		const list = Array.isArray(parsed) ? parsed : [parsed];
		for (const item of list) {
			if (typeof item !== "string") continue;
			const path = item.startsWith("file://") ? item.slice("file://".length) : item;
			if (!path) continue;
			try {
				return decodeURIComponent(path);
			} catch {
				return path;
			}
		}
	} catch {}
	return "";
}

/** agy wraps user input in `<USER_REQUEST>…</USER_REQUEST>` plus runtime noise blocks. */
export function stripAgyUserEnvelope(content: string): string {
	const trimmed = content.trim();
	const match = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(trimmed);
	if (match) return match[1]!.trim();
	return trimmed
		.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, "")
		.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, "")
		.trim();
}

/** Tool results carry repeated `Created At:/Completed At:` lines; strip them on import. */
const AGY_STEP_NOISE_LINE = /^(?:Created At|Completed At):\s.*$/;

export function stripAgyStepNoise(content: string): string {
	const lines = content.replace(/\r\n/g, "\n").split("\n");
	let index = 0;
	while (index < lines.length && AGY_STEP_NOISE_LINE.test(lines[index]!.trim())) index++;
	if (index === 0) return content.trim();
	return lines.slice(index).join("\n").trim();
}

interface AgyRow {
	id: string;
	title: string;
	cwd: string;
	updatedAt: number;
	messageCount: number;
	sourcePath: string;
}

async function listRows(limit: number): Promise<AgyRow[]> {
	const out: AgyRow[] = [];
	const seen = new Set<string>();
	for (const home of agyHomes()) {
		const dbFile = join(home, "conversation_summaries.db");
		if (pathKind(dbFile) !== "file") continue;
		const rows = await queryReadonly(
			dbFile,
			`select conversation_id, title, workspace_uris, last_modified_time, step_count, parent_conversation_id
			 from conversation_summaries order by last_modified_time desc limit ?`,
			[Math.max(1, Math.min(limit * 2, 500))],
		);
		if (!rows) continue;
		for (const row of rows) {
			const id = sqlString(row, "conversation_id");
			if (!id || seen.has(id)) continue;
			if (sqlString(row, "parent_conversation_id")) continue;
			const cwd = cwdFromWorkspaceUris(sqlString(row, "workspace_uris"));
			if (!cwd) continue;
			const sourcePath = agyTranscriptPath(id, home);
			if (pathKind(sourcePath) !== "file") continue;
			seen.add(id);
			out.push({
				id,
				title: sqlString(row, "title"),
				cwd,
				updatedAt: toMillis(sqlString(row, "last_modified_time")),
				messageCount: sqlNumber(row, "step_count"),
				sourcePath,
			});
		}
	}
	return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

/** Stop at the first USER_INPUT (for list preview/title). */
async function peekFirstUser(file: string): Promise<{ text: string; at: number }> {
	let text = "";
	let at = 0;
	await readJsonl(
		file,
		(entry) => {
			if (asString(entry.type) !== "USER_INPUT") return undefined;
			const candidate = cleanImportedUserText(stripAgyUserEnvelope(asString(entry.content)));
			if (!candidate) return undefined;
			text = candidate;
			at = toMillis(entry.created_at);
			return false;
		},
		{ maxBytes: 2 * 1024 * 1024 },
	);
	return { text, at };
}

/** `tool_calls` have no id: synthesize a stable one from session id + step index + call index. */
function synthesizedCallId(conversationId: string, step: unknown, index: number): string {
	const at = typeof step === "number" && Number.isFinite(step) ? String(step) : "x";
	return `${conversationId}:${at}:${index}`;
}

export const agyImportSource: ImportSource = {
	engine: "agy",

	available(): boolean {
		return agyHomes().some((home) => pathKind(join(home, "conversation_summaries.db")) === "file");
	},

	async list(limit: number): Promise<ImportSessionMeta[]> {
		const rows = await listRows(limit);
		const out: ImportSessionMeta[] = [];
		for (const row of rows) {
			const first = await peekFirstUser(row.sourcePath);
			if (!first.text) continue;
			out.push({
				engine: "agy",
				externalId: row.id,
				title: summarize(row.title || first.text, 80),
				cwd: row.cwd,
				createdAt: first.at || row.updatedAt,
				updatedAt: row.updatedAt,
				messageCount: row.messageCount || undefined,
				preview: summarize(first.text),
				sourcePath: row.sourcePath,
			});
			if (out.length >= limit) break;
		}
		return out;
	},

	async read(meta: ImportSessionMeta): Promise<UiMessage[]> {
		const messages = new ImportedMessages(`imp-agy-${meta.externalId}`);
		const pending: string[] = [];
		await readJsonl(meta.sourcePath, (entry) => {
			const type = asString(entry.type);
			const timestamp = toMillis(entry.created_at);
			if (type === "USER_INPUT") {
				pending.length = 0;
				messages.userText([stripAgyUserEnvelope(asString(entry.content))], timestamp);
				return;
			}
			if (type === "PLANNER_RESPONSE") {
				const content: UiContentBlock[] = [];
				const thinking = asString(entry.thinking).trim();
				if (thinking) content.push({ type: "thinking", thinking });
				const text = asString(entry.content).trim();
				if (text) content.push({ type: "text", text });
				asArray(entry.tool_calls).forEach((raw, index) => {
					const call = asRecord(raw);
					if (!call) return;
					const id = synthesizedCallId(meta.externalId, entry.step_index, index);
					pending.push(id);
					content.push({
						type: "toolCall",
						id,
						name: asString(call.name) || "tool",
						argumentsText: argumentsText(call.args),
					});
				});
				const model = asString(entry.model);
				if (content.length > 0) messages.push("assistant", content, timestamp, model ? { model } : undefined);
				return;
			}
			if (type === "GENERIC") {
				const callId = pending.shift();
				if (!callId) return;
				const output = stripAgyStepNoise(asString(entry.content));
				messages.toolResult(callId, output, asString(entry.error).length > 0, timestamp);
			}
		});
		return messages.toArray();
	},
};
