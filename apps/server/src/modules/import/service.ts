import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
	IMPORT_ENGINE_IDS,
	type ChatMessage,
	type Conversation,
	type ImportApplyInput,
	type ImportCandidate,
	type ImportEngineInfo,
	type ImportNeutralInput,
	type ImportNeutralResult,
	type ImportRunRecord,
	type ImportRunsView,
	type ImportScanInput,
	type ImportScanResult,
} from "@app/protocol";
import { badRequest, describeError } from "../../infra/errors.js";
import { newId } from "../../infra/ids.js";
import type { AppDatabase } from "../../infra/db/database.js";
import type { ConversationsService } from "../conversations/index.js";
import type { WorkspaceService } from "../workspaces/index.js";
import { MAX_TRANSCRIPT_BYTES } from "./jsonl.js";
import { toChatMessages } from "./messages.js";
import { parseExportedTranscript } from "./neutral.js";
import { IMPORT_SOURCES } from "./sources/index.js";
import type { ImportSessionMeta, UiMessage } from "./types.js";

/** Max candidates listed per scan (external stores can be huge). */
export const MAX_SCAN_SESSIONS = 200;
/** Max sessions imported per request. */
export const MAX_IMPORT_PER_REQUEST = 100;
/** Recent import runs kept in `data/imports.json`. */
const MAX_IMPORT_RUNS = 30;

export interface ImportServiceOptions {
	readonly dataDir?: string;
	readonly db: AppDatabase;
	readonly conversations: ConversationsService;
	readonly workspaces: WorkspaceService;
}

function normalizePathKey(path: string): string {
	const flat = path.trim().replace(/\\/g, "/").replace(/\/+$/, "");
	return process.platform === "win32" ? flat.toLowerCase() : flat;
}

function errorMessage(error: unknown): string {
	return describeError(error);
}

function deriveTitle(message: ChatMessage | undefined): string {
	if (!message || message.role !== "user") return "";
	const text =
		typeof message.content === "string"
			? message.content
			: message.content
					.filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
					.map((block) => block.text)
					.join(" ");
	return text.replace(/\s+/g, " ").trim().slice(0, 80);
}

function latestTimestamp(messages: readonly ChatMessage[]): number {
	let latest = 0;
	for (const message of messages) {
		if (Number.isFinite(message.timestamp) && message.timestamp > latest) latest = message.timestamp;
	}
	return latest;
}

async function assertSourceSize(meta: ImportSessionMeta): Promise<void> {
	// SQLite-backed engines (agy/opencode) read bounded rows, not the whole file.
	if (meta.engine === "agy" || meta.engine === "opencode") return;
	const info = await stat(meta.sourcePath).catch(() => null);
	if (info && info.size > MAX_TRANSCRIPT_BYTES) {
		throw new Error(`transcript is too large (${info.size} bytes > ${MAX_TRANSCRIPT_BYTES})`);
	}
}

export class ImportService {
	private readonly db: AppDatabase;

	constructor(private readonly options: ImportServiceOptions) {
		this.db = options.db;
	}

	engineInfos(): ImportEngineInfo[] {
		return IMPORT_ENGINE_IDS.map((engine) => ({ engine, available: IMPORT_SOURCES[engine].available() }));
	}

	async listRuns(): Promise<ImportRunsView> {
		const rows = this.db.prepare("SELECT data_json FROM import_runs ORDER BY at DESC LIMIT ?").all(MAX_IMPORT_RUNS) as Array<{ data_json: string }>;
		const runs: ImportRunRecord[] = [];
		for (const row of rows) {
			try {
				runs.push(JSON.parse(row.data_json) as ImportRunRecord);
			} catch {}
		}
		return { engines: this.engineInfos(), runs };
	}

	async scan(input: ImportScanInput): Promise<ImportScanResult> {
		const source = IMPORT_SOURCES[input.engine];
		if (!source.available()) return { engine: input.engine, available: false, candidates: [] };
		const limit = Math.max(1, Math.min(input.limit ?? MAX_SCAN_SESSIONS, MAX_SCAN_SESSIONS));
		let listed: ImportSessionMeta[];
		try {
			listed = await source.list(limit);
		} catch (error) {
			return { engine: input.engine, available: true, candidates: [], warning: errorMessage(error) };
		}
		const wanted = input.cwd ? normalizePathKey(input.cwd) : "";
		const byExternal = new Map<string, Conversation>();
		for (const meta of await this.options.conversations.listMeta()) {
			if (meta.importedFrom?.engine === input.engine) byExternal.set(meta.importedFrom.externalId, meta);
		}
		const candidates: ImportCandidate[] = [];
		for (const meta of listed) {
			if (!meta.cwd) continue;
			if (wanted && normalizePathKey(meta.cwd) !== wanted) continue;
			const existing = byExternal.get(meta.externalId);
			// "behind": the engine side was updated later than the imported conversation.
			const status: ImportCandidate["status"] = !existing
				? "new"
				: existing.updatedAt + 1000 < meta.updatedAt
					? "behind"
					: "same";
			candidates.push({
				engine: meta.engine,
				externalId: meta.externalId,
				title: meta.title,
				cwd: meta.cwd,
				createdAt: meta.createdAt,
				updatedAt: meta.updatedAt,
				...(meta.messageCount !== undefined ? { messageCount: meta.messageCount } : {}),
				preview: meta.preview,
				sourcePath: meta.sourcePath,
				...(existing ? { importedId: existing.id } : {}),
				status,
			});
		}
		candidates.sort((a, b) => b.updatedAt - a.updatedAt);
		return { engine: input.engine, available: true, candidates };
	}

	async apply(input: ImportApplyInput): Promise<ImportRunRecord> {
		const source = IMPORT_SOURCES[input.engine];
		const wanted = [...new Set(input.externalIds)].slice(0, MAX_IMPORT_PER_REQUEST);
		const run: ImportRunRecord = {
			id: newId("imp"),
			at: Date.now(),
			engine: input.engine,
			...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
			applied: [],
			skipped: [],
			failed: [],
		};
		if (!source.available()) {
			for (const externalId of wanted) run.failed.push({ externalId, error: "engine store not found on this machine" });
			await this.recordRun(run);
			return run;
		}
		const scanned = await this.scan({ engine: input.engine });
		const byId = new Map(scanned.candidates.map((candidate) => [candidate.externalId, candidate]));
		const existingByExternal = new Map<string, Conversation>();
		for (const meta of await this.options.conversations.listMeta()) {
			if (meta.importedFrom?.engine === input.engine) existingByExternal.set(meta.importedFrom.externalId, meta);
		}
		for (const externalId of wanted) {
			const meta = byId.get(externalId);
			if (!meta) {
				run.failed.push({ externalId, error: "session not found in engine store" });
				continue;
			}
			const existing = existingByExternal.get(externalId);
			if (existing && meta.status === "same") {
				run.skipped.push({ externalId, error: "already imported and up to date" });
				continue;
			}
			let neutral: UiMessage[];
			try {
				await assertSourceSize(meta);
				neutral = await source.read(meta);
			} catch (error) {
				run.failed.push({ externalId, error: errorMessage(error) });
				continue;
			}
			const messages = toChatMessages(neutral);
			if (messages.length === 0) {
				run.failed.push({ externalId, error: "transcript has no readable messages" });
				continue;
			}
			const origin = { engine: input.engine, externalId, cwd: meta.cwd, sourcePath: meta.sourcePath } as const;
			try {
				if (existing) {
					const updated = await this.options.conversations.replaceImported(existing.id, {
						title: existing.title || meta.title,
						messages,
						updatedAt: Math.max(meta.updatedAt || 0, existing.updatedAt, latestTimestamp(messages)),
						importedFrom: origin,
					});
					existingByExternal.set(externalId, updated);
					run.applied.push({
						externalId,
						id: updated.id,
						title: updated.title,
						workspaceId: updated.workspaceId,
						status: "behind",
						messages: messages.length,
					});
				} else {
					const workspace = await this.resolveWorkspace(input.workspaceId, meta.cwd);
					const created = await this.options.conversations.createImported({
						title: meta.title || "Imported conversation",
						workspaceId: workspace.id,
						model: input.model ?? null,
						messages,
						...(meta.createdAt ? { createdAt: meta.createdAt } : {}),
						updatedAt: Math.max(meta.updatedAt || 0, latestTimestamp(messages)),
						importedFrom: origin,
					});
					existingByExternal.set(externalId, created);
					run.applied.push({
						externalId,
						id: created.id,
						title: created.title,
						workspaceId: created.workspaceId,
						status: "new",
						messages: messages.length,
					});
				}
			} catch (error) {
				run.failed.push({ externalId, error: errorMessage(error) });
			}
		}
		await this.recordRun(run);
		return run;
	}

	async importText(input: ImportNeutralInput): Promise<ImportNeutralResult> {
		const workspace = await this.options.workspaces.getRecord(input.workspaceId);
		const messages = toChatMessages(parseExportedTranscript(input.text, "neutral"));
		if (messages.length === 0) throw badRequest("Exported transcript has no readable messages");
		const firstUser = messages.find((message) => message.role === "user");
		const hash = createHash("sha1").update(input.text).digest("hex").slice(0, 12);
		const created = await this.options.conversations.createImported({
			title: input.title?.trim() || deriveTitle(firstUser) || "Imported transcript",
			workspaceId: workspace.id,
			model: input.model ?? null,
			messages,
			importedFrom: { engine: "neutral", externalId: `neutral-${hash}`, cwd: workspace.path, sourcePath: "inline-text" },
		});
		await this.recordRun({
			id: newId("imp"),
			at: Date.now(),
			engine: "neutral",
			workspaceId: workspace.id,
			applied: [
				{
					externalId: `neutral-${hash}`,
					id: created.id,
					title: created.title,
					workspaceId: created.workspaceId,
					status: "new",
					messages: messages.length,
				},
			],
			skipped: [],
			failed: [],
		});
		return { id: created.id, title: created.title, workspaceId: created.workspaceId, messages: messages.length };
	}

	private async resolveWorkspace(explicitId: string | undefined, cwd: string): Promise<{ id: string }> {
		const workspaces = await this.options.workspaces.list();
		if (explicitId) {
			const chosen = workspaces.find((workspace) => workspace.id === explicitId);
			if (!chosen) throw badRequest(`Workspace "${explicitId}" not found`);
			return chosen;
		}
		const key = normalizePathKey(cwd);
		const matched = workspaces.find(
			(workspace) => workspace.kind === "local" && !workspace.archivedAt && normalizePathKey(workspace.path) === key,
		);
		if (matched) return matched;
		try {
			return await this.options.workspaces.create({ kind: "local", path: cwd });
		} catch {
			// The source cwd may not exist on this machine (moved project / old machine): keep the history usable.
			const fallback =
				workspaces.find((workspace) => workspace.kind === "local" && !workspace.archivedAt) ??
				workspaces.find((workspace) => workspace.kind === "local");
			if (fallback) return fallback;
			throw badRequest(`No local workspace available to import "${cwd}" into; pass workspaceId explicitly`);
		}
	}

	private async recordRun(run: ImportRunRecord): Promise<void> {
		this.db.transaction(() => {
			this.db
				.prepare("INSERT OR REPLACE INTO import_runs(id, at, engine, data_json) VALUES (?, ?, ?, ?)")
				.run(run.id, run.at, run.engine, JSON.stringify(run));
			this.db
				.prepare(
					"DELETE FROM import_runs WHERE id NOT IN (SELECT id FROM import_runs ORDER BY at DESC, rowid DESC LIMIT ?)",
				)
				.run(MAX_IMPORT_RUNS);
		});
	}
}
