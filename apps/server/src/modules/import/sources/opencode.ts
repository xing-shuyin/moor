/** OpenCode conversation import adapter (reads `opencode.db` SQLite store, read-only). */
import { homedir } from "node:os";
import { join } from "node:path";
import { ImportedMessages, argumentsText, cleanImportedUserText } from "../messages.js";
import { asRecord, asString, pathKind, summarize } from "../jsonl.js";
import { queryReadonly, sqlNumber, sqlString } from "../sqlite.js";
import type { ImportSessionMeta, ImportSource, UiContentBlock, UiMessage } from "../types.js";

/** OpenCode data root (XDG: `~/.local/share/opencode`), sessions live in `opencode.db`. */
export function opencodeDbPath(): string {
	const dataHome = process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share");
	return join(dataHome, "opencode", "opencode.db");
}

function jsonOf(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "string" || !value.trim()) return undefined;
	try {
		return asRecord(JSON.parse(value));
	} catch {
		return undefined;
	}
}

/** OpenCode V2 stores sessions/messages/parts in `session_v2` / `session_message` / `session_part`. */
async function hasV2Schema(db: string): Promise<boolean> {
	const rows = await queryReadonly(db, "select name from sqlite_master where type = 'table' and name = 'session_v2'");
	return !!rows && rows.length > 0;
}

interface OpencodeRow {
	id: string;
	title: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
}

async function listRows(limit: number): Promise<OpencodeRow[]> {
	const db = opencodeDbPath();
	const v2 = await hasV2Schema(db);
	const rows = await queryReadonly(
		db,
		v2
			? `select id, title, directory, time_created, time_updated from session_v2
			 where parent_id is null order by time_updated desc limit ?`
			: `select id, title, directory, time_created, time_updated from session
			 where parent_id is null order by time_updated desc limit ?`,
		[Math.max(1, Math.min(limit, 500))],
	);
	if (!rows) return [];
	const out: OpencodeRow[] = [];
	for (const row of rows) {
		const id = sqlString(row, "id");
		const cwd = sqlString(row, "directory");
		if (!id || !cwd) continue;
		out.push({
			id,
			title: sqlString(row, "title"),
			cwd,
			createdAt: sqlNumber(row, "time_created"),
			updatedAt: sqlNumber(row, "time_updated"),
		});
	}
	return out;
}

function userTextFromMessage(data: Record<string, unknown>): string {
	const direct = asString(data.text);
	if (direct) return direct;
	const metadata = asRecord(data.metadata);
	return metadata ? asString(metadata.displayText) : "";
}

/** First user text: used only for list preview (bounded query). */
async function peekFirstUserText(sessionId: string, v2: boolean): Promise<string> {
	const db = opencodeDbPath();
	if (v2) {
		const rows = await queryReadonly(
			db,
			`select data from session_message
			 where session_id = ? and type = 'user' order by time_created, seq limit 20`,
			[sessionId],
		);
		if (!rows) return "";
		for (const row of rows) {
			const data = jsonOf(row.data);
			if (!data) continue;
			const text = cleanImportedUserText(userTextFromMessage(data));
			if (text) return text;
		}
		return "";
	}
	const rows = await queryReadonly(
		db,
		`select p.data from part p join message m on m.id = p.message_id
		 where p.session_id = ? and p.data like '%"type":"text"%' order by m.time_created, p.time_created limit 20`,
		[sessionId],
	);
	if (!rows) return "";
	for (const row of rows) {
		const data = jsonOf(row.data);
		if (!data || data.type !== "text") continue;
		const text = cleanImportedUserText(asString(data.text));
		if (text) return text;
	}
	return "";
}

/** Extract readable text from a tool result payload (string, text block array, or error object). */
function outputText(value: unknown): string {
	if (typeof value === "string") return value;
	if (Array.isArray(value)) {
		return value
			.map((item) => {
				if (typeof item === "string") return item;
				const record = asRecord(item);
				return record ? asString(record.text) || asString(record.message) || "" : "";
			})
			.filter(Boolean)
			.join("\n");
	}
	const record = asRecord(value);
	if (!record) return "";
	return asString(record.text) || asString(record.message) || asString(record.error) || "";
}

async function readV2(db: string, meta: ImportSessionMeta): Promise<UiMessage[]> {
	const messageRows = await queryReadonly(
		db,
		`select id, type, data, time_created from session_message
		 where session_id = ? and type in ('user', 'assistant') order by time_created, seq`,
		[meta.externalId],
	);
	const partRows = await queryReadonly(
		db,
		`select message_id, type, call_id, data, time_created from session_part
		 where session_id = ? order by message_id, ordinal`,
		[meta.externalId],
	);
	if (!messageRows || !partRows) return [];
	const partsByMessage = new Map<string, Record<string, unknown>[]>();
	for (const row of partRows) {
		const id = sqlString(row, "message_id");
		const data = jsonOf(row.data);
		if (!id || !data) continue;
		// Columns on session_part are authoritative when the JSON payload omits them.
		if (!asString(data.type)) data.type = asString(row.type);
		if (!asString(data.call_id) && sqlString(row, "call_id")) data.call_id = sqlString(row, "call_id");
		const list = partsByMessage.get(id) ?? [];
		list.push(data);
		partsByMessage.set(id, list);
	}
	const messages = new ImportedMessages(`imp-opencode-${meta.externalId}`);
	for (const row of messageRows) {
		const id = sqlString(row, "id");
		const data = jsonOf(row.data);
		if (!id || !data) continue;
		const type = sqlString(row, "type") || asString(data.role);
		const timestamp = sqlNumber(row, "time_created");
		if (type === "user") {
			const text = userTextFromMessage(data);
			if (text) messages.userText([text], timestamp);
			continue;
		}
		if (type !== "assistant") continue;
		const content: UiContentBlock[] = [];
		const toolResults: { callId: string; output: string; isError: boolean }[] = [];
		for (const part of partsByMessage.get(id) ?? []) {
			const partType = asString(part.type);
			if (partType === "text") {
				const text = asString(part.text).trim();
				if (text) content.push({ type: "text", text });
			} else if (partType === "reasoning") {
				const thinking = asString(part.text).trim();
				if (thinking) content.push({ type: "thinking", thinking });
			} else if (partType === "tool") {
				const state = asRecord(part.state) ?? {};
				const callId = asString(part.call_id) || asString(part.id);
				const name = asString(part.name) || "tool";
				content.push({
					type: "toolCall",
					id: callId,
					name,
					argumentsText: argumentsText(state.input),
				});
				const status = asString(state.status);
				if (status === "completed" || status === "error") {
					const output =
						status === "error"
							? outputText(state.error ?? state.output ?? state.content)
							: outputText(state.content ?? state.output);
					toolResults.push({ callId, output, isError: status === "error" });
				}
			}
		}
		if (content.length > 0) messages.push("assistant", content, timestamp);
		for (const result of toolResults) messages.toolResult(result.callId, result.output, result.isError, timestamp);
	}
	return messages.toArray();
}

async function readLegacy(db: string, meta: ImportSessionMeta): Promise<UiMessage[]> {
	const messageRows = await queryReadonly(
		db,
		"select id, data, time_created from message where session_id = ? order by time_created",
		[meta.externalId],
	);
	const partRows = await queryReadonly(
		db,
		"select message_id, data, time_created from part where session_id = ? order by time_created",
		[meta.externalId],
	);
	if (!messageRows || !partRows) return [];
	const partsByMessage = new Map<string, Record<string, unknown>[]>();
	for (const row of partRows) {
		const id = sqlString(row, "message_id");
		const data = jsonOf(row.data);
		if (!id || !data) continue;
		const list = partsByMessage.get(id) ?? [];
		list.push(data);
		partsByMessage.set(id, list);
	}
	const messages = new ImportedMessages(`imp-opencode-${meta.externalId}`);
	for (const row of messageRows) {
		const id = sqlString(row, "id");
		const data = jsonOf(row.data);
		if (!id || !data) continue;
		const role = asString(data.role);
		if (role !== "user" && role !== "assistant") continue;
		const timestamp = sqlNumber(row, "time_created");
		const content: UiContentBlock[] = [];
		const userParts: string[] = [];
		const toolResults: { callId: string; output: string; isError: boolean }[] = [];
		for (const part of partsByMessage.get(id) ?? []) {
			const type = asString(part.type);
			if (type === "text") {
				const text = asString(part.text).trim();
				if (!text) continue;
				if (role === "user") userParts.push(text);
				else content.push({ type: "text", text });
			} else if (type === "reasoning") {
				const thinking = asString(part.text).trim();
				if (thinking) content.push({ type: "thinking", thinking });
			} else if (type === "tool") {
				const state = asRecord(part.state) ?? {};
				const callId = asString(part.callID) || asString(part.callId);
				const name = asString(part.tool) || "tool";
				content.push({
					type: "toolCall",
					id: callId,
					name,
					argumentsText: argumentsText(state.input),
				});
				const status = asString(state.status);
				if (status === "completed" || status === "error") {
					const output = asString(state.output) || asString(state.error);
					toolResults.push({ callId, output, isError: status === "error" });
				}
			}
		}
		if (role === "user") {
			if (userParts.length > 0) messages.userText(userParts, timestamp);
			continue;
		}
		if (content.length > 0) messages.push(role, content, timestamp);
		for (const result of toolResults) messages.toolResult(result.callId, result.output, result.isError, timestamp);
	}
	return messages.toArray();
}

export const opencodeImportSource: ImportSource = {
	engine: "opencode",

	available(): boolean {
		return pathKind(opencodeDbPath()) === "file";
	},

	async list(limit: number): Promise<ImportSessionMeta[]> {
		const rows = await listRows(limit);
		const db = opencodeDbPath();
		const v2 = await hasV2Schema(db);
		const out: ImportSessionMeta[] = [];
		for (const row of rows) {
			const text = await peekFirstUserText(row.id, v2);
			if (!text) continue;
			out.push({
				engine: "opencode",
				externalId: row.id,
				title: summarize(row.title || text, 80),
				cwd: row.cwd,
				createdAt: row.createdAt || row.updatedAt,
				updatedAt: row.updatedAt || row.createdAt,
				preview: summarize(text),
				sourcePath: db,
			});
		}
		return out;
	},

	async read(meta: ImportSessionMeta): Promise<UiMessage[]> {
		const db = opencodeDbPath();
		return (await hasV2Schema(db)) ? readV2(db, meta) : readLegacy(db, meta);
	},
};
