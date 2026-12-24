/**
 * pi engine conversation import adapter.
 *
 * pi writes sessions under `<agentDir>/sessions` (per-project buckets, one JSONL per session,
 * schema v3) — different from app's transcript format. This is a host-side adapter only:
 * app engine never knows pi's format.
 *
 * Tolerance: corrupt tail lines are skipped (pi may still be appending); unsupported schema
 * versions reject the whole file; `system` prompts are not conversation turns.
 *
 * Boundary: read-only. Source files are never modified.
 */
import { open, readdir, readFile, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { argumentsText, cleanImportedUserText, ImportedMessages } from "../messages.js";
import { summarize, toMillis } from "../jsonl.js";
import type { ImportSessionMeta, ImportSource, UiContentBlock, UiMessage } from "../types.js";

/** Supported pi session schema version; unknown versions are skipped as a whole. */
const SUPPORTED_PI_SCHEMA = 3;

/**
 * pi session root: `PI_CODING_AGENT_SESSION_DIR` wins, otherwise the default layout
 * `~/.pi/agent/sessions`.
 */
export function piSessionsDir(): string {
	const override = process.env.PI_CODING_AGENT_SESSION_DIR?.trim();
	return override || join(homedir(), ".pi", "agent", "sessions");
}

interface PiRecord {
	type?: string;
	id?: string;
	parentId?: string | null;
	timestamp?: string | number;
	message?: { role?: string; content?: unknown; [key: string]: unknown };
	summary?: unknown;
	[key: string]: unknown;
}

export class UnsupportedPiSessionError extends Error {
	readonly code = "unsupported_pi_session";
	constructor(readonly reason: string) {
		super(`Unsupported pi session: ${reason}`);
		this.name = "UnsupportedPiSessionError";
	}
}

/** Parse line by line (bad lines skipped) and validate the header. */
function parsePiSession(text: string): { sessionId: string; cwd?: string; records: PiRecord[] } {
	const records: PiRecord[] = [];
	for (const line of text.split(/\r?\n/)) {
		if (!line.trim()) continue;
		try {
			const record = JSON.parse(line) as PiRecord;
			if (record && typeof record === "object") records.push(record);
		} catch {
			// Corrupt tail line (truncated append): never let it hide the rest of the history.
		}
	}
	const header = records.find((record) => record.type === "session");
	if (!header) throw new UnsupportedPiSessionError("missing session header");
	if (Number(header.version) !== SUPPORTED_PI_SCHEMA) {
		throw new UnsupportedPiSessionError(`schema v${String(header.version ?? "none")}`);
	}
	return {
		sessionId: String(header.id ?? ""),
		cwd: typeof header.cwd === "string" ? header.cwd : undefined,
		records,
	};
}

function textBlocks(content: unknown): string[] {
	if (typeof content === "string") return [content];
	if (!Array.isArray(content)) return [];
	return content.flatMap((block) => {
		if (!block || typeof block !== "object") return [];
		const item = block as Record<string, unknown>;
		return item.type === "text" && typeof item.text === "string" ? [item.text] : [];
	});
}

/** Scan read limit: enough for the header + first user message. */
const LIST_HEAD_BYTES = 64 * 1024;

/** Bounded head read: drops a half line at the truncation point. */
async function readHead(file: string, limit = LIST_HEAD_BYTES): Promise<string> {
	const handle = await open(file, "r");
	try {
		const buffer = Buffer.alloc(limit);
		const { bytesRead } = await handle.read(buffer, 0, limit, 0);
		const text = buffer.subarray(0, bytesRead).toString("utf8");
		if (bytesRead < limit) return text;
		const lastNewline = text.lastIndexOf("\n");
		return lastNewline > 0 ? text.slice(0, lastNewline) : text;
	} finally {
		await handle.close();
	}
}

interface PiFile {
	file: string;
	mtimeMs: number;
}

function normalizeCwdKey(cwd: string): string {
	return cwd.trim().replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

/**
 * Test / scratch sessions in OS temp directories or drive roots pollute the candidate list
 * (thousands of `hi` test fixtures can crowd out real history): never list them.
 */
function isScratchCwd(cwd: string): boolean {
	const key = normalizeCwdKey(cwd);
	if (!key) return true;
	const temp = normalizeCwdKey(tmpdir());
	if (key === temp || key.startsWith(`${temp}/`)) return true;
	return /^[a-z]:$/.test(key);
}

/** List session files: `sessions/--D--repo--/<timestamp>_<id>.jsonl` (newest mtime first). */
async function listPiFiles(): Promise<PiFile[]> {
	const root = piSessionsDir();
	const files: PiFile[] = [];
	let buckets: string[] = [];
	try {
		buckets = await readdir(root);
	} catch {
		return files;
	}
	for (const bucket of buckets) {
		let names: string[] = [];
		try {
			names = await readdir(join(root, bucket));
		} catch {
			continue;
		}
		for (const name of names) {
			if (!name.endsWith(".jsonl")) continue;
			const file = join(root, bucket, name);
			const info = await stat(file).catch(() => null);
			if (info) files.push({ file, mtimeMs: info.mtimeMs });
		}
	}
	return files.sort((a, b) => b.mtimeMs - a.mtimeMs || b.file.localeCompare(a.file));
}

/** Fallback session id from the filename (`<timestamp>_<id>.jsonl`). */
function idFromFileName(file: string): string {
	const base = file.split(/[\\/]/).pop() ?? "";
	return base.replace(/\.jsonl$/, "").replace(/^[^_]*_/, "");
}

export const piImportSource: ImportSource = {
	engine: "pi",

	available(): boolean {
		return true;
	},

	async list(limit: number): Promise<ImportSessionMeta[]> {
		const out: ImportSessionMeta[] = [];
		for (const { file, mtimeMs } of await listPiFiles()) {
			if (out.length >= limit) break;
			let text = "";
			try {
				text = await readHead(file);
			} catch {
				continue;
			}
			let parsed: ReturnType<typeof parsePiSession>;
			try {
				parsed = parsePiSession(text);
			} catch {
				// Unsupported version / missing header: skip this file without affecting others.
				continue;
			}
			if (!parsed.cwd || isScratchCwd(parsed.cwd)) continue;
			let firstUserText = "";
			let createdAt = 0;
			for (const record of parsed.records) {
				if (record.type !== "message" || record.message?.role !== "user") continue;
				if (!createdAt) createdAt = toMillis(record.timestamp) || toMillis(record.message.timestamp);
				const cleaned = cleanImportedUserText(textBlocks(record.message.content).join("\n")).trim();
				if (cleaned) {
					firstUserText = cleaned;
					break;
				}
			}
			if (!firstUserText) continue;
			const mtime = mtimeMs;
			out.push({
				engine: "pi",
				externalId: parsed.sessionId || idFromFileName(file),
				title: summarize(firstUserText, 80),
				cwd: parsed.cwd,
				createdAt: createdAt || mtime,
				updatedAt: mtime,
				preview: summarize(firstUserText),
				sourcePath: file,
			});
		}
		return out;
	},

	async read(meta: ImportSessionMeta): Promise<UiMessage[]> {
		const parsed = parsePiSession(await readFile(meta.sourcePath, "utf8"));
		const messages = new ImportedMessages(`imp-pi-${meta.externalId}`);
		for (const record of parsed.records) {
			if (record.type !== "message" || !record.message) continue;
			const message = record.message;
			const timestamp = toMillis(record.timestamp) || toMillis(message.timestamp);
			const role = String(message.role ?? "");
			if (role === "user") {
				messages.userText(textBlocks(message.content), timestamp);
				continue;
			}
			if (role === "assistant") {
				const content: UiContentBlock[] = [];
				for (const raw of Array.isArray(message.content) ? message.content : []) {
					if (!raw || typeof raw !== "object") continue;
					const block = raw as Record<string, unknown>;
					if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
						content.push({ type: "text", text: block.text.trim() });
					} else if (block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim()) {
						content.push({ type: "thinking", thinking: block.thinking.trim() });
					} else if (block.type === "tool_call") {
						content.push({
							type: "toolCall",
							id: String(block.callId ?? block.id ?? ""),
							name: String(block.name ?? "tool"),
							argumentsText: argumentsText(block.args ?? block.arguments),
						});
					}
				}
				if (content.length > 0) messages.push("assistant", content, timestamp);
				continue;
			}
			if (role === "toolResult" || role === "tool_result") {
				messages.toolResult(
					String(message.toolCallId ?? ""),
					textBlocks(message.content).join("\n"),
					message.isError === true,
					timestamp,
				);
			}
		}
		return messages.toArray();
	},
};
