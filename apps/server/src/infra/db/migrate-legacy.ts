import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { TRANSCRIPT_SCHEMA_VERSION, UnsupportedTranscriptVersionError, type TranscriptEntry } from "@app/engine";
import type { ConversationImportOrigin } from "@app/protocol";
import { createSqliteDatabaseAt, type AppDatabase } from "./database.js";
import { TranscriptRepository } from "./transcript-repository.js";

const LEGACY_ENTRIES = [
	"conversations.json",
	"conversations",
	"subagents.json",
	"subagents",
	"todos.json",
	"inbox.json",
	"links.json",
	"prompt-history.json",
	"schedules.json",
	"schedule-runs.json",
	"imports.json",
	"memory.json",
	"workspaces.json",
	"ssh-connections.json",
	"secrets.json",
	"settings.json",
];

export function hasLegacyData(dataDir: string): boolean {
	return LEGACY_ENTRIES.some((name) => existsSync(join(dataDir, name)));
}

function readJsonSync(dataDir: string, name: string, fallback: unknown): unknown {
	const path = join(dataDir, name);
	if (!existsSync(path)) return fallback;
	const raw = readFileSync(path, "utf8");
	if (!raw.trim()) return fallback;
	try {
		return JSON.parse(raw) as unknown;
	} catch (error) {
		throw new Error(`Cannot migrate legacy file ${path}: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
	}
}

function readLegacyTranscript(path: string): { header: Record<string, unknown>; entries: TranscriptEntry[] } | null {
	if (!existsSync(path)) return null;
	const raw = readFileSync(path, "utf8");
	const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
	if (lines.length === 0) throw new UnsupportedTranscriptVersionError(path, "empty");
	let header: unknown;
	try {
		header = JSON.parse(lines[0]!);
	} catch {
		throw new UnsupportedTranscriptVersionError(path, "corrupt-header");
	}
	if (!header || typeof header !== "object") throw new UnsupportedTranscriptVersionError(path, "invalid-header");
	const rec = header as Record<string, unknown>;
	if (rec.type !== "header" || rec.schemaVersion !== TRANSCRIPT_SCHEMA_VERSION || typeof rec.sessionId !== "string") {
		throw new UnsupportedTranscriptVersionError(path, rec.schemaVersion);
	}
	const entries: TranscriptEntry[] = [];
	for (let i = 1; i < lines.length; i++) {
		try {
			const parsed = JSON.parse(lines[i]!) as Partial<TranscriptEntry>;
			if (!parsed || typeof parsed !== "object" || typeof parsed.id !== "string") continue;
			if (parsed.type !== "message" && parsed.type !== "compaction" && parsed.type !== "custom") continue;
			entries.push(parsed as TranscriptEntry);
		} catch {
			// Skip corrupt tail/line; keep migrating the readable prefix.
		}
	}
	return { header: rec, entries };
}

function asRecord(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
	return Array.isArray(value) ? value : [];
}

function str(v: unknown, fallback = ""): string {
	return typeof v === "string" ? v : fallback;
}

function num(v: unknown, fallback = 0): number {
	return typeof v === "number" && Number.isFinite(v) ? v : fallback;
}

function numOrNull(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function strOrNull(v: unknown): string | null {
	return typeof v === "string" && v.length > 0 ? v : null;
}

function migrateSync(db: AppDatabase, dataDir: string): void {
	const repo = new TranscriptRepository(db);
	const now = Date.now();
	const raw = (sql: string, ...params: Array<string | number | null | Uint8Array>) => db.prepare(sql).run(...params);
	const existsConversation = (id: string) => Boolean(db.prepare("SELECT 1 AS ok FROM conversations WHERE id = ?").get(id));
	const existsSchedule = (id: string) => Boolean(db.prepare("SELECT 1 AS ok FROM schedules WHERE id = ?").get(id));

	db.transaction(() => {
		// ---- conversations + transcripts ----
		const pendingForks: Array<{ id: string; forkedFrom: string }> = [];
		for (const item of asArray(readJsonSync(dataDir, "conversations.json", []))) {
			const meta = asRecord(item);
			const id = str(meta.id);
			if (!id) continue;
			const transcript = readLegacyTranscript(join(dataDir, "conversations", `${id}.jsonl`));
			const header = transcript?.header;
			const createdAt = num(meta.createdAt, num(header?.createdAt, now));
			const updatedAt = num(meta.updatedAt, createdAt);
			const imported = meta.importedFrom as ConversationImportOrigin | undefined;
			const parentSession =
				typeof header?.parentSession === "string"
					? header.parentSession
					: typeof meta.forkedFrom === "string"
						? meta.forkedFrom
						: null;
			raw(
				`INSERT INTO transcripts(id, kind, schema_version, session_id, cwd, parent_session, owner_conversation_id, leaf_entry_id, entry_count, message_count, created_at, updated_at)
				 VALUES (?, 'conversation', ?, ?, ?, ?, NULL, NULL, 0, 0, ?, ?)`,
				id,
				num(header?.schemaVersion, TRANSCRIPT_SCHEMA_VERSION),
				str(header?.sessionId, id),
				strOrNull(header?.cwd),
				parentSession,
				createdAt,
				updatedAt,
			);
			if (transcript && transcript.entries.length > 0) repo.insertRawEntriesUnsafe(id, transcript.entries, createdAt);
			raw(
				`INSERT INTO conversations(id, title, workspace_id, model, permission, created_at, updated_at, forked_from, schedule_id, archived_at, imported_from_json, preview, message_count, stats_json)
				 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, '', 0, '{}')`,
				id,
				str(meta.title, "新对话"),
				str(meta.workspaceId),
				strOrNull(meta.model),
				str(meta.permission, "workspace"),
				createdAt,
				updatedAt,
				strOrNull(meta.scheduleId),
				numOrNull(meta.archivedAt),
				imported ? JSON.stringify(imported) : null,
			);
			const forkedFrom = strOrNull(meta.forkedFrom);
			if (forkedFrom) pendingForks.push({ id, forkedFrom });
			repo.refreshConversationDerived(id);
		}
		// Legacy data may keep forkedFrom pointing at a conversation that was deleted earlier; only link
		// existing sources (and resolve after all rows exist regardless of file order).
		for (const fork of pendingForks) {
			if (!existsConversation(fork.forkedFrom)) continue;
			raw("UPDATE conversations SET forked_from = ? WHERE id = ?", fork.forkedFrom, fork.id);
		}

		// ---- subagent runs + transcripts ----
		const runItems = asArray(readJsonSync(dataDir, "subagents.json", [])).map(asRecord);
		runItems.sort((a, b) => num(a.depth, 1) - num(b.depth, 1) || num(a.startedAt, 0) - num(b.startedAt, 0));
		const knownRunIds = new Set(runItems.map((r) => str(r.id)).filter(Boolean));
		for (const run of runItems) {
			const id = str(run.id);
			const parentConv = str(run.parentConversationId);
			if (!id || !parentConv || !existsConversation(parentConv)) continue;
			const transcript = readLegacyTranscript(join(dataDir, "subagents", `${id}.jsonl`));
			const startedAt = num(run.startedAt, now);
			raw(
				`INSERT INTO transcripts(id, kind, schema_version, session_id, cwd, parent_session, owner_conversation_id, leaf_entry_id, entry_count, message_count, created_at, updated_at)
				 VALUES (?, 'subagent', ?, ?, NULL, NULL, ?, NULL, 0, 0, ?, ?)`,
				id,
				num(transcript?.header?.schemaVersion, TRANSCRIPT_SCHEMA_VERSION),
				str(transcript?.header?.sessionId, id),
				parentConv,
				startedAt,
				num(run.finishedAt, startedAt),
			);
			if (transcript && transcript.entries.length > 0) repo.insertRawEntriesUnsafe(id, transcript.entries, startedAt);
			const parentSub = strOrNull(run.parentSubagentId);
			const usage = run.usage && typeof run.usage === "object" ? JSON.stringify(run.usage) : null;
			raw(
				`INSERT OR IGNORE INTO subagent_runs(id, parent_conversation_id, parent_subagent_id, parent_call_id, title, task, read_only, background, model, depth, status, started_at, finished_at, duration_ms, summary, error, steps, usage_json, last_activity, current_tool, archived_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				id,
				parentConv,
				parentSub && knownRunIds.has(parentSub) ? parentSub : null,
				str(run.parentCallId),
				str(run.title, "子代理"),
				str(run.task),
				run.readOnly === true ? 1 : 0,
				run.background === true ? 1 : 0,
				str(run.model),
				num(run.depth, 1),
				str(run.status, "done"),
				startedAt,
				numOrNull(run.finishedAt),
				numOrNull(run.durationMs),
				strOrNull(run.summary),
				strOrNull(run.error),
				numOrNull(run.steps),
				usage,
				strOrNull(run.lastActivity),
				strOrNull(run.currentTool),
				numOrNull(run.archivedAt),
			);
		}

		// ---- todos ----
		for (const [conversationId, items] of Object.entries(asRecord(readJsonSync(dataDir, "todos.json", {})))) {
			if (!existsConversation(conversationId) || !Array.isArray(items)) continue;
			raw(
				"INSERT INTO conversation_todos(conversation_id, items_json, updated_at) VALUES (?, ?, ?) ON CONFLICT(conversation_id) DO UPDATE SET items_json=excluded.items_json, updated_at=excluded.updated_at",
				conversationId,
				JSON.stringify(items),
				now,
			);
		}

		// ---- inbox ----
		for (const item of asArray(readJsonSync(dataDir, "inbox.json", []))) {
			const r = asRecord(item);
			const id = str(r.id);
			const conversationId = str(r.conversationId);
			if (!id || !existsConversation(conversationId)) continue;
			raw(
				"INSERT OR IGNORE INTO inbox_items(id, conversation_id, kind, title, body, source_id, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				id,
				conversationId,
				str(r.kind, "subagent"),
				str(r.title),
				str(r.body),
				strOrNull(r.sourceId),
				num(r.createdAt, now),
				numOrNull(r.deliveredAt),
			);
		}

		// ---- letters ----
		for (const item of asArray(readJsonSync(dataDir, "links.json", []))) {
			const r = asRecord(item);
			const id = str(r.id);
			const from = str(r.fromConversationId);
			const to = str(r.toConversationId);
			if (!id || !existsConversation(from) || !existsConversation(to)) continue;
			raw(
				`INSERT OR IGNORE INTO letters(id, from_conversation_id, to_conversation_id, message, wait, hop, status, reply, error, created_at, replied_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				id,
				from,
				to,
				str(r.message),
				r.wait === true ? 1 : 0,
				num(r.hop, 0),
				str(r.status, "running"),
				strOrNull(r.reply),
				strOrNull(r.error),
				num(r.createdAt, now),
				numOrNull(r.repliedAt),
			);
		}

		// ---- prompt history ----
		const historyMap = asRecord(readJsonSync(dataDir, "prompt-history.json", {}));
		const insertHistory = db.prepare("INSERT OR REPLACE INTO prompt_history(workspace_key, seq, text, refs_json, ts) VALUES (?, ?, ?, ?, ?)");
		for (const [key, list] of Object.entries(historyMap)) {
			if (!Array.isArray(list)) continue;
			list.slice(-100).forEach((entry, index) => {
				const r = asRecord(entry);
				if (typeof r.text !== "string") return;
				insertHistory.run(key, index + 1, r.text, JSON.stringify(Array.isArray(r.refs) ? r.refs : []), num(r.ts, 0));
			});
		}

		// ---- schedules / runs ----
		for (const item of asArray(readJsonSync(dataDir, "schedules.json", []))) {
			const r = asRecord(item);
			const id = str(r.id);
			if (!id) continue;
			const conversationId = strOrNull(r.conversationId);
			raw(
				`INSERT OR IGNORE INTO schedules(id, name, cron, timezone, prompt, workspace_id, model, thinking_level, reuse_conversation, conversation_id, enabled, created_at, updated_at, last_run_at, last_status, next_run_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
				id,
				str(r.name),
				str(r.cron),
				strOrNull(r.timezone),
				str(r.prompt),
				str(r.workspaceId),
				strOrNull(r.model),
				strOrNull(r.thinkingLevel),
				r.reuseConversation === true ? 1 : 0,
				conversationId && existsConversation(conversationId) ? conversationId : null,
				r.enabled !== false ? 1 : 0,
				num(r.createdAt, now),
				num(r.updatedAt, now),
				numOrNull(r.lastRunAt),
				strOrNull(r.lastStatus),
			);
		}
		for (const item of asArray(readJsonSync(dataDir, "schedule-runs.json", []))) {
			const r = asRecord(item);
			const id = str(r.id);
			const scheduleId = str(r.scheduleId);
			if (!id || !existsSchedule(scheduleId)) continue;
			const conversationId = strOrNull(r.conversationId);
			raw(
				"INSERT OR IGNORE INTO schedule_runs(id, schedule_id, status, conversation_id, started_at, finished_at, error) VALUES (?, ?, ?, ?, ?, ?, ?)",
				id,
				scheduleId,
				str(r.status, "ok"),
				conversationId && existsConversation(conversationId) ? conversationId : null,
				num(r.startedAt, now),
				numOrNull(r.finishedAt),
				strOrNull(r.error),
			);
		}

		// ---- import runs ----
		for (const item of asArray(readJsonSync(dataDir, "imports.json", []))) {
			const r = asRecord(item);
			const id = str(r.id);
			if (!id) continue;
			raw("INSERT OR REPLACE INTO import_runs(id, at, engine, data_json) VALUES (?, ?, ?, ?)", id, num(r.at, now), str(r.engine), JSON.stringify(r));
		}

		// ---- memory ----
		for (const [key, content] of Object.entries(asRecord(readJsonSync(dataDir, "memory.json", {})))) {
			if (typeof content !== "string") continue;
			raw(
				"INSERT INTO memories(scope_key, content, updated_at) VALUES (?, ?, ?) ON CONFLICT(scope_key) DO UPDATE SET content=excluded.content, updated_at=excluded.updated_at",
				key,
				content,
				now,
			);
		}

		// ---- workspaces / connections / secrets ----
		for (const item of asArray(readJsonSync(dataDir, "workspaces.json", []))) {
			const r = asRecord(item);
			const id = str(r.id);
			if (!id) continue;
			const ssh = r.ssh && typeof r.ssh === "object" ? JSON.stringify(r.ssh) : null;
			raw(
				"INSERT OR REPLACE INTO workspaces(id, name, path, kind, archived_at, ssh_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
				id,
				str(r.name),
				str(r.path),
				str(r.kind, "local"),
				numOrNull(r.archivedAt),
				ssh,
				num(r.createdAt, now),
				num(r.updatedAt, num(r.createdAt, now)),
			);
		}
		for (const item of asArray(readJsonSync(dataDir, "ssh-connections.json", []))) {
			const r = asRecord(item);
			const id = str(r.id);
			if (!id) continue;
			raw(
				`INSERT OR REPLACE INTO ssh_connections(id, name, host, port, username, auth_type, private_key_path, has_secret, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
				id,
				str(r.name),
				str(r.host),
				num(r.port, 22),
				str(r.username),
				str(r.authType, "password"),
				strOrNull(r.privateKeyPath),
				num(r.createdAt, now),
				num(r.updatedAt, now),
			);
		}
		for (const [ownerId, secret] of Object.entries(asRecord(readJsonSync(dataDir, "secrets.json", {})))) {
			if (!secret || typeof secret !== "object") continue;
			raw(
				"INSERT INTO app_secrets(key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
				`workspace:${ownerId}`,
				JSON.stringify(secret),
				now,
			);
			const s = secret as { password?: string; passphrase?: string };
			if (s.password || s.passphrase) raw("UPDATE ssh_connections SET has_secret = 1 WHERE id = ?", ownerId);
		}

		// ---- settings (stored raw; SettingsService normalizes on read) ----
		if (existsSync(join(dataDir, "settings.json"))) {
			const parsed = readJsonSync(dataDir, "settings.json", null);
			if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
				raw(
					"INSERT INTO app_settings(id, data_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json, updated_at=excluded.updated_at",
					JSON.stringify(parsed),
					now,
				);
			}
		}
	});
}

/**
 * Build a fresh temp SQLite database from legacy JSON/JSONL files, validate it, then atomically move it to
 * `dbPath` and archive the old files into `data/legacy-json-<timestamp>/`.
 */
export function migrateLegacyData(dataDir: string, dbPath: string): void {
	mkdirSync(dataDir, { recursive: true });
	const tmpPath = `${dbPath}.migrating`;
	for (const suffix of ["", "-wal", "-shm"]) rmSync(`${tmpPath}${suffix}`, { force: true });
	const db = createSqliteDatabaseAt(tmpPath);
	try {
		migrateSync(db, dataDir);
		const integrity = db.prepare("PRAGMA integrity_check").get() as { integrity_check?: string } | undefined;
		if (integrity?.integrity_check !== "ok") throw new Error(`SQLite integrity_check failed during migration: ${integrity?.integrity_check}`);
		const fk = db.prepare("PRAGMA foreign_key_check").all() as unknown[];
		if (fk.length > 0) throw new Error(`SQLite foreign_key_check failed during migration (${fk.length} rows)`);
	} catch (error) {
		db.close();
		for (const suffix of ["", "-wal", "-shm"]) rmSync(`${tmpPath}${suffix}`, { force: true });
		throw error;
	}
	db.close();
	// Temp database is closed and checkpointed; move main file (any remaining WAL sidecars move too).
	renameSync(tmpPath, dbPath);
	for (const suffix of ["-wal", "-shm"]) {
		if (existsSync(`${tmpPath}${suffix}`)) {
			try {
				renameSync(`${tmpPath}${suffix}`, `${dbPath}${suffix}`);
			} catch {
				rmSync(`${tmpPath}${suffix}`, { force: true });
			}
		}
	}
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const backupDir = join(dataDir, `legacy-json-${stamp}`);
	const present = LEGACY_ENTRIES.filter((name) => existsSync(join(dataDir, name)));
	if (present.length > 0) {
		mkdirSync(backupDir, { recursive: true });
		for (const name of present) {
			try {
				renameSync(join(dataDir, name), join(backupDir, name));
			} catch (error) {
				console.warn(`[app][migrate] could not archive legacy ${name}: ${error instanceof Error ? error.message : String(error)}`);
			}
		}
	}
}
