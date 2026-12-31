import { createHash } from "node:crypto";
import {
	TRANSCRIPT_SCHEMA_VERSION,
	TranscriptHeldError,
	TranscriptNotFoundError,
	UnsupportedTranscriptVersionError,
	projectMessages,
	type CoreMessage,
	type TranscriptCompactionEntry,
	type TranscriptCustomEntry,
	type TranscriptEntry,
	type TranscriptMessageEntry,
	type TranscriptStore,
} from "@app/engine";
import type {
	ChatMessage,
	ThinkingLevel,
	CompactionMark,
	Conversation,
	ConversationDetail,
	ConversationImportOrigin,
	ConversationPermission,
	ConversationSummary,
	MessageEntry,
	SubagentRun,
} from "@app/protocol";
import { badRequest, HttpError, notFound } from "../errors.js";
import { newId } from "../ids.js";
import type { AppDatabase } from "./database.js";

export interface ExtractedImage {
	readonly index: number;
	readonly mimeType: string;
	readonly bytes: Buffer;
	readonly sha256: string;
}

const AUX_TEXT_RE = /^\s*<(?:vision-bridge|file\s|image\s|attachment\s)/;

function contentBlocks(content: unknown): unknown[] | null {
	if (typeof content === "string") return null;
	return Array.isArray(content) ? content : null;
}

/** Extract and strip image payloads from a message (content blocks keep `{type:"image", data:"", mimeType}`). */
export function extractMessageForStorage(message: CoreMessage | ChatMessage): { stripped: ChatMessage; images: ExtractedImage[] } {
	const clone = structuredClone(message) as unknown as Record<string, unknown>;
	const blocks = contentBlocks(clone.content);
	const images: ExtractedImage[] = [];
	if (blocks) {
		let imageIndex = 0;
		for (const raw of blocks) {
			if (!raw || typeof raw !== "object") continue;
			const block = raw as Record<string, unknown>;
			if (block.type !== "image") continue;
			const data = typeof block.data === "string" ? block.data : "";
			const mimeType = typeof block.mimeType === "string" && block.mimeType ? block.mimeType : "application/octet-stream";
			if (data) {
				const bytes = Buffer.from(data, "base64");
				const sha256 = createHash("sha256").update(bytes).digest("hex");
				images.push({ index: imageIndex, mimeType, bytes, sha256 });
			}
			block.data = "";
			imageIndex++;
		}
	}
	return { stripped: clone as unknown as ChatMessage, images };
}

/** Human-visible text used for previews, summaries and FTS (user/assistant prose, aux blocks excluded). */
export function textContentOfMessage(message: ChatMessage | CoreMessage): string {
	const content = (message as { content?: unknown }).content;
	const role = (message as { role?: unknown }).role;
	if (role === "user") {
		if (typeof content === "string") return content;
		const blocks = contentBlocks(content);
		if (!blocks) return "";
		return blocks
			.filter(
				(b): b is { type: "text"; text: string } =>
					Boolean(b) &&
					typeof b === "object" &&
					(b as { type?: unknown }).type === "text" &&
					typeof (b as { text?: unknown }).text === "string" &&
					!AUX_TEXT_RE.test((b as { text: string }).text),
			)
			.map((b) => b.text)
			.join("\n");
	}
	if (role === "assistant") {
		const blocks = contentBlocks(content);
		if (!blocks) return "";
		return blocks
			.filter(
				(b): b is { type: "text"; text: string } =>
					Boolean(b) &&
					typeof b === "object" &&
					(b as { type?: unknown }).type === "text" &&
					typeof (b as { text?: unknown }).text === "string",
			)
			.map((b) => b.text)
			.join("\n");
	}
	return "";
}

export function previewText(text: string): string {
	return text.replace(/\s+/g, " ").trim().slice(0, 120);
}

/** A streaming span shorter than this (or than 10% of the step duration) is treated as buffered. */
const MIN_STREAMING_SPAN_MS = 100;
const MIN_STREAMING_DURATION_SHARE = 0.1;

export interface StoredStats {
	contextTokens: number | null;
	responseMs: number | null;
	replyTokensPerSec: number | null;
	cacheHitRate: number | null;
	promptTokens: number;
	cacheReadTokens: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheWriteTokens: number;
	totalCostUSD: number;
	hasUsage: boolean;
}

export function emptyStats(): StoredStats {
	return {
		contextTokens: null,
		responseMs: null,
		replyTokensPerSec: null,
		cacheHitRate: null,
		promptTokens: 0,
		cacheReadTokens: 0,
		totalInputTokens: 0,
		totalOutputTokens: 0,
		totalCacheWriteTokens: 0,
		totalCostUSD: 0,
		hasUsage: false,
	};
}

export function parseStoredStats(raw: unknown): StoredStats {
	const base = emptyStats();
	if (!raw || typeof raw !== "object") return base;
	const r = raw as Partial<StoredStats>;
	const num = (v: unknown, d = 0) => (typeof v === "number" && Number.isFinite(v) ? v : d);
	const nnum = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
	return {
		contextTokens: nnum(r.contextTokens),
		responseMs: nnum(r.responseMs),
		replyTokensPerSec: nnum(r.replyTokensPerSec),
		cacheHitRate: nnum(r.cacheHitRate),
		promptTokens: num(r.promptTokens),
		cacheReadTokens: num(r.cacheReadTokens),
		totalInputTokens: num(r.totalInputTokens),
		totalOutputTokens: num(r.totalOutputTokens),
		totalCacheWriteTokens: num(r.totalCacheWriteTokens),
		totalCostUSD: num(r.totalCostUSD),
		hasUsage: r.hasUsage === true,
	};
}

function applyAssistantStats(stats: StoredStats, message: Record<string, unknown>): void {
	const usage = message.usage as Record<string, unknown> | undefined;
	if (usage && typeof usage === "object") {
		const input = typeof usage.input === "number" ? usage.input : 0;
		const output = typeof usage.output === "number" ? usage.output : 0;
		const cacheRead = typeof usage.cacheRead === "number" ? usage.cacheRead : 0;
		const cacheWrite = typeof usage.cacheWrite === "number" ? usage.cacheWrite : 0;
		stats.totalInputTokens += input;
		stats.totalOutputTokens += output;
		stats.totalCacheWriteTokens += cacheWrite;
		stats.promptTokens += input + cacheRead + cacheWrite;
		stats.cacheReadTokens += cacheRead;
		if (typeof usage.costTotal === "number" && Number.isFinite(usage.costTotal)) stats.totalCostUSD += usage.costTotal;
		stats.hasUsage = true;
		stats.contextTokens = input + cacheRead + cacheWrite + output;
	}
	const timing = message.timing as Record<string, unknown> | undefined;
	if (timing && typeof timing === "object") {
		const ttftMs = typeof timing.ttftMs === "number" && Number.isFinite(timing.ttftMs) ? Math.max(0, timing.ttftMs) : null;
		const durationMs = typeof timing.durationMs === "number" && Number.isFinite(timing.durationMs) ? Math.max(0, timing.durationMs) : 0;
		if (ttftMs !== null) {
			stats.responseMs = ttftMs;
			const output = usage && typeof usage.output === "number" ? usage.output : 0;
			const streamingMs = Math.max(0, durationMs - ttftMs);
			// Buffered / non-streaming steps deliver the first visible chunk only a few ms before completion:
			// dividing output tokens by that tiny span explodes the rate (e.g. 305 tokens / 1ms = 305k tok/s).
			// Only trust the streaming span when it is long enough (and a meaningful share of the whole step);
			// otherwise use the full step duration as the end-to-end output rate.
			const reliableStreaming =
				streamingMs >= MIN_STREAMING_SPAN_MS && streamingMs >= durationMs * MIN_STREAMING_DURATION_SHARE;
			const spanMs = reliableStreaming ? streamingMs : durationMs;
			stats.replyTokensPerSec = output > 0 && spanMs > 0 ? output / (spanMs / 1000) : null;
		}
	}
	if (stats.promptTokens > 0) {
		stats.cacheHitRate = stats.cacheReadTokens / stats.promptTokens;
	} else if (stats.hasUsage) {
		stats.cacheHitRate = null;
	}
}

export function deriveStatsFromMessages(messages: readonly ChatMessage[]): StoredStats {
	const stats = emptyStats();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		applyAssistantStats(stats, message as unknown as Record<string, unknown>);
	}
	return stats;
}

function nowMs(): number {
	return Date.now();
}

function cleanupOrphanBlobs(db: AppDatabase): void {
	db.prepare("DELETE FROM blobs WHERE sha256 NOT IN (SELECT DISTINCT blob_hash FROM entry_images)").run();
}

function writeEntryImages(db: AppDatabase, transcriptId: string, entryId: string, images: readonly ExtractedImage[], at: number): void {
	if (images.length === 0) return;
	const insertBlob = db.prepare(
		"INSERT INTO blobs(sha256, mime_type, byte_size, data, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(sha256) DO NOTHING",
	);
	const insertLink = db.prepare(
		"INSERT INTO entry_images(transcript_id, entry_id, image_index, blob_hash) VALUES (?, ?, ?, ?)",
	);
	for (const image of images) {
		insertBlob.run(image.sha256, image.mimeType, image.bytes.length, image.bytes, at);
		insertLink.run(transcriptId, entryId, image.index, image.sha256);
	}
}

function rowMessage(row: Record<string, unknown>): ChatMessage | null {
	if (typeof row.message_json !== "string" || !row.message_json) return null;
	try {
		return JSON.parse(row.message_json) as ChatMessage;
	} catch {
		return null;
	}
}

function rowToTranscriptEntry(row: Record<string, unknown>): TranscriptEntry | null {
	const type = row.type as string;
	const id = row.id as string;
	const parentId = (row.parent_id as string | null) ?? null;
	const timestamp = Number(row.timestamp ?? 0);
	if (type === "message") {
		const message = rowMessage(row);
		if (!message) return null;
		return { type: "message", id, parentId, message: message as unknown as CoreMessage, timestamp } as TranscriptMessageEntry;
	}
	if (type === "compaction") {
		return {
			type: "compaction",
			id,
			parentId,
			summary: (row.summary as string) ?? "",
			keepFromId: (row.keep_from_id as string | null) ?? null,
			timestamp,
		} satisfies TranscriptCompactionEntry;
	}
	if (type === "custom") {
		let data: unknown = null;
		try {
			data = typeof row.custom_data_json === "string" ? JSON.parse(row.custom_data_json) : null;
		} catch {
			data = null;
		}
		return {
			type: "custom",
			id,
			parentId,
			customType: (row.custom_type as string) ?? "",
			data,
			timestamp,
		} satisfies TranscriptCustomEntry;
	}
	return null;
}

function transcriptEntryToRow(entry: TranscriptEntry): {
	id: string;
	parentId: string | null;
	type: "message" | "compaction" | "custom";
	timestamp: number;
	role: string | null;
	textContent: string;
	messageJson: string | null;
	summary: string | null;
	keepFromId: string | null;
	customType: string | null;
	customDataJson: string | null;
	images: ExtractedImage[];
} {
	if (entry.type === "message") {
		const message = entry.message as unknown as ChatMessage;
		const { stripped, images } = extractMessageForStorage(message);
		return {
			id: entry.id,
			parentId: entry.parentId,
			type: "message",
			timestamp: entry.timestamp,
			role: message.role,
			textContent: textContentOfMessage(message),
			messageJson: JSON.stringify(stripped),
			summary: null,
			keepFromId: null,
			customType: null,
			customDataJson: null,
			images,
		};
	}
	if (entry.type === "compaction") {
		return {
			id: entry.id,
			parentId: entry.parentId,
			type: "compaction",
			timestamp: entry.timestamp,
			role: null,
			textContent: "",
			messageJson: null,
			summary: entry.summary,
			keepFromId: entry.keepFromId,
			customType: null,
			customDataJson: null,
			images: [],
		};
	}
	return {
		id: entry.id,
		parentId: entry.parentId,
		type: "custom",
		timestamp: entry.timestamp,
		role: null,
		textContent: "",
		messageJson: null,
		summary: null,
		keepFromId: null,
		customType: entry.customType,
		customDataJson: JSON.stringify(entry.data ?? null),
		images: [],
	};
}

export interface CreateTranscriptInput {
	readonly id: string;
	readonly kind: "conversation" | "subagent";
	readonly sessionId?: string;
	readonly cwd?: string | null;
	readonly parentSession?: string | null;
	readonly ownerConversationId?: string | null;
	readonly schemaVersion?: number;
	readonly createdAt?: number;
	readonly updatedAt?: number;
}

interface TranscriptRow {
	id: string;
	kind: "conversation" | "subagent";
	schema_version: number;
	session_id: string;
	cwd: string | null;
	parent_session: string | null;
	owner_conversation_id: string | null;
	leaf_entry_id: string | null;
	entry_count: number;
	message_count: number;
	created_at: number;
	updated_at: number;
}

export interface EntryPage {
	readonly entries: MessageEntry[];
	/** Compaction nodes in the same seq range as `entries` (rendered as transcript dividers). */
	readonly compactions: CompactionMark[];
	readonly hasEarlier: boolean;
	readonly nextBeforeSeq: number | null;
	readonly totalEntries: number;
	readonly leafId: string | null;
	readonly messageCount: number;
	readonly stats: StoredStats | null;
}

export interface EntryImageResult {
	readonly data: Buffer;
	readonly mimeType: string;
	readonly sha256: string;
}

export interface ForkConversationMeta {
	readonly id: string;
	readonly title: string;
	readonly workspaceId: string;
	readonly model: string | null;
	readonly thinkingLevel?: ThinkingLevel | null;
	readonly permission: ConversationPermission;
	readonly extraSystemPrompt?: string;
	readonly createdAt: number;
	readonly updatedAt: number;
	readonly forkedFrom: string;
	readonly sourceLeafId?: string | null;
}

export class TranscriptRepository {
	private readonly leases = new Map<string, string>();

	constructor(readonly db: AppDatabase) {}

	// ---- leases ----

	claimLease(transcriptId: string, owner: string): () => void {
		const existing = this.leases.get(transcriptId);
		if (existing && existing !== owner) throw new TranscriptHeldError(transcriptId, existing);
		this.leases.set(transcriptId, owner);
		let released = false;
		return () => {
			if (released) return;
			released = true;
			if (this.leases.get(transcriptId) === owner) this.leases.delete(transcriptId);
		};
	}

	// ---- transcript rows ----

	getTranscriptRow(id: string): TranscriptRow | null {
		const row = this.db.prepare("SELECT * FROM transcripts WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ? (row as unknown as TranscriptRow) : null;
	}

	createTranscriptRow(input: CreateTranscriptInput): TranscriptRow {
		const now = input.createdAt ?? nowMs();
		this.db
			.prepare(
				`INSERT INTO transcripts(id, kind, schema_version, session_id, cwd, parent_session, owner_conversation_id, leaf_entry_id, entry_count, message_count, created_at, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 0, 0, ?, ?)`,
			)
			.run(
				input.id,
				input.kind,
				input.schemaVersion ?? TRANSCRIPT_SCHEMA_VERSION,
				input.sessionId ?? input.id,
				input.cwd ?? null,
				input.parentSession ?? null,
				input.ownerConversationId ?? null,
				now,
				input.updatedAt ?? now,
			);
		return this.getTranscriptRow(input.id)!;
	}

	deleteTranscripts(ids: readonly string[]): void {
		if (ids.length === 0) return;
		this.db.transaction(() => {
			for (const id of ids) this.db.prepare("DELETE FROM transcripts WHERE id = ?").run(id);
			cleanupOrphanBlobs(this.db);
		});
	}

	/** Delete a conversation and all subagent transcripts owned by it in one transaction. */
	deleteConversationCascade(conversationId: string): void {
		this.db.transaction(() => {
			this.db.prepare("DELETE FROM transcripts WHERE owner_conversation_id = ?").run(conversationId);
			this.db.prepare("DELETE FROM transcripts WHERE id = ?").run(conversationId);
			cleanupOrphanBlobs(this.db);
		});
	}

	// ---- session store ----

	async open(
		transcriptId: string,
		options: { owner?: string; create?: CreateTranscriptInput } = {},
	): Promise<SqliteTranscript> {
		let row = this.getTranscriptRow(transcriptId);
		if (!row) {
			if (!options.create) throw new TranscriptNotFoundError(transcriptId);
			this.createTranscriptRow(options.create);
			row = this.getTranscriptRow(transcriptId)!;
		}
		if (row.schema_version !== TRANSCRIPT_SCHEMA_VERSION) {
			throw new UnsupportedTranscriptVersionError(transcriptId, row.schema_version);
		}
		const release = options.owner ? this.claimLease(transcriptId, options.owner) : null;
		try {
			const rows = this.db
				.prepare("SELECT * FROM transcript_entries WHERE transcript_id = ? ORDER BY seq ASC")
				.all(transcriptId) as Record<string, unknown>[];
			const entries = rows.map(rowToTranscriptEntry).filter((e): e is TranscriptEntry => e !== null);
			const leafId = row.leaf_entry_id ?? entries[entries.length - 1]?.id ?? null;
			return new SqliteTranscript(this, this.db, row, entries, leafId, release);
		} catch (error) {
			release?.();
			throw error;
		}
	}

	loadEntryImages(transcriptId: string, entryId: string): Array<{ index: number; mimeType: string; bytes: Buffer }> {
		const rows = this.db
			.prepare(
				`SELECT ei.image_index, b.mime_type, b.data FROM entry_images ei JOIN blobs b ON b.sha256 = ei.blob_hash
				 WHERE ei.transcript_id = ? AND ei.entry_id = ? ORDER BY ei.image_index ASC`,
			)
			.all(transcriptId, entryId) as Array<Record<string, unknown>>;
		return rows
			.map((r) => {
				const raw = r.data;
				const bytes = raw instanceof Uint8Array ? Buffer.from(raw) : Buffer.from(raw as ArrayBuffer);
				return { index: Number(r.image_index), mimeType: typeof r.mime_type === "string" ? r.mime_type : "application/octet-stream", bytes };
			})
			.filter((r) => Number.isInteger(r.index) && r.index >= 0);
	}

	// ---- append operations used by SqliteTranscript ----

	nextSeq(transcriptId: string): number {
		const row = this.db.prepare("SELECT COALESCE(MAX(seq), 0) AS maxSeq FROM transcript_entries WHERE transcript_id = ?").get(transcriptId) as { maxSeq: number | null };
		return Number(row?.maxSeq ?? 0) + 1;
	}

	appendEntryInTransaction(
		transcriptId: string,
		entry: TranscriptEntry,
		options: { updateConversationStats?: boolean } = {},
	): { entry: TranscriptEntry; seq: number } {
		const transcript = this.getTranscriptRow(transcriptId);
		if (!transcript) throw new TranscriptNotFoundError(transcriptId);
		const seq = this.nextSeq(transcriptId);
		const parentId = transcript.leaf_entry_id ?? null;
		const normalized: TranscriptEntry = { ...entry, parentId } as TranscriptEntry;
		const row = transcriptEntryToRow(normalized);
		const now = nowMs();
		const insert = this.db.prepare(
			`INSERT INTO transcript_entries(transcript_id, seq, id, parent_id, type, timestamp, role, text_content, message_json, summary, keep_from_id, custom_type, custom_data_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		insert.run(
			transcriptId,
			seq,
			row.id,
			row.parentId,
			row.type,
			row.timestamp,
			row.role,
			row.textContent,
			row.messageJson,
			row.summary,
			row.keepFromId,
			row.customType,
			row.customDataJson,
		);
		writeEntryImages(this.db, transcriptId, row.id, row.images, now);
		const isMessage = row.type === "message" ? 1 : 0;
		this.db
			.prepare(
				`UPDATE transcripts SET leaf_entry_id = ?, entry_count = entry_count + 1, message_count = message_count + ?, updated_at = ? WHERE id = ?`,
			)
			.run(row.id, isMessage, now, transcriptId);
		if (options.updateConversationStats !== false && transcript.kind === "conversation" && row.type === "message") {
			this.updateConversationOnAppend(transcriptId, row.role, row.textContent, row.messageJson);
		}
		return { entry: normalized, seq };
	}

	private updateConversationOnAppend(transcriptId: string, role: string | null, textContent: string, messageJson: string | null): void {
		const row = this.db.prepare("SELECT preview, message_count, stats_json FROM conversations WHERE id = ?").get(transcriptId) as
			| Record<string, unknown>
			| undefined;
		if (!row) return;
		let preview = typeof row.preview === "string" ? row.preview : "";
		const messageCount = Number(row.message_count ?? 0) + 1;
		if ((role === "user" || role === "assistant") && textContent.trim()) preview = previewText(textContent);
		const stats = parseStoredStats(safeJson(row.stats_json));
		if (role === "assistant" && messageJson) {
			try {
				applyAssistantStats(stats, JSON.parse(messageJson) as Record<string, unknown>);
			} catch {}
		}
		this.db
			.prepare("UPDATE conversations SET preview = ?, message_count = ?, stats_json = ? WHERE id = ?")
			.run(preview, messageCount, JSON.stringify(stats), transcriptId);
	}

	/** Recompute preview/message_count/stats_json for a conversation from its current transcript entries. */
	refreshConversationDerived(conversationId: string): void {
		const row = this.db.prepare("SELECT kind FROM conversations WHERE id = ?").get(conversationId) as { kind?: string } | undefined;
		if (!row || row.kind === "acp") return;
		const rows = this.db
			.prepare("SELECT role, text_content, message_json FROM transcript_entries WHERE transcript_id = ? AND type = 'message' ORDER BY seq ASC")
			.all(conversationId) as Array<Record<string, unknown>>;
		let messageCount = 0;
		let preview = "";
		const messages: ChatMessage[] = [];
		for (const r of rows) {
			messageCount++;
			const role = typeof r.role === "string" ? r.role : "";
			const text = typeof r.text_content === "string" ? r.text_content : "";
			if ((role === "user" || role === "assistant") && text.trim()) preview = previewText(text);
			if (typeof r.message_json === "string" && r.message_json) {
				try {
					messages.push(JSON.parse(r.message_json) as ChatMessage);
				} catch {}
			}
		}
		const stats = deriveStatsFromMessages(messages);
		this.db
			.prepare("UPDATE conversations SET preview = ?, message_count = ?, stats_json = ? WHERE id = ?")
			.run(preview, messageCount, JSON.stringify(stats), conversationId);
		this.db
			.prepare("UPDATE transcripts SET message_count = ?, entry_count = (SELECT COUNT(*) FROM transcript_entries WHERE transcript_id = ?) WHERE id = ?")
			.run(messageCount, conversationId, conversationId);
	}

	// ---- reads for API / services ----

	/** All message entries on the active branch in chronological order (images stripped). */
	getBranchMessageEntries(transcriptId: string): MessageEntry[] {
		const leaf = this.getTranscriptLeafSeq(transcriptId);
		if (leaf === 0) return [];
		const rows = this.db
			.prepare(
				`SELECT id, seq, message_json FROM transcript_entries
				 WHERE transcript_id = ? AND type = 'message' AND seq <= ? ORDER BY seq ASC`,
			)
			.all(transcriptId, leaf) as Array<Record<string, unknown>>;
		return rows
			.map((r) => ({ id: String(r.id), seq: Number(r.seq ?? 0), message: rowMessage(r) as ChatMessage }))
			.filter((e) => Boolean(e.message));
	}

	getBranchMessages(transcriptId: string, limit?: number): ChatMessage[] {
		const entries = this.getBranchMessageEntries(transcriptId);
		return (limit && limit > 0 ? entries.slice(-limit) : entries).map((e) => e.message);
	}

	getMessageEntry(transcriptId: string, entryId: string): MessageEntry | null {
		const row = this.db
			.prepare("SELECT id, message_json FROM transcript_entries WHERE transcript_id = ? AND id = ? AND type = 'message'")
			.get(transcriptId, entryId) as Record<string, unknown> | undefined;
		if (!row) return null;
		const message = rowMessage(row);
		return message ? { id: String(row.id), message } : null;
	}

	getEntryPage(transcriptId: string, options: { limit?: number; beforeSeq?: number | null } = {}): EntryPage {
		const transcript = this.getTranscriptRow(transcriptId);
		if (!transcript) {
			return {
				entries: [],
				compactions: [],
				hasEarlier: false,
				nextBeforeSeq: null,
				totalEntries: 0,
				leafId: null,
				messageCount: 0,
				stats: null,
			};
		}
		const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 80)));
		const leafSeq = this.getTranscriptLeafSeq(transcriptId);
		const before = options.beforeSeq !== undefined && options.beforeSeq !== null ? Math.floor(options.beforeSeq) : null;
		const upperExclusive = before !== null && Number.isFinite(before) ? Math.min(before, leafSeq + 1) : leafSeq + 1;
		const emptyPage = (stats: StoredStats | null = null): EntryPage => ({
			entries: [],
			compactions: [],
			hasEarlier: false,
			nextBeforeSeq: null,
			totalEntries: 0,
			leafId: transcript.leaf_entry_id,
			messageCount: Number(transcript.message_count ?? 0),
			stats,
		});
		if (leafSeq <= 0 || upperExclusive <= 1) {
			let stats0: StoredStats | null = null;
			if (transcript.kind === "conversation") {
				const conv0 = this.db.prepare("SELECT stats_json FROM conversations WHERE id = ?").get(transcriptId) as { stats_json?: string } | undefined;
				if (conv0) stats0 = parseStoredStats(safeJson(conv0.stats_json));
			}
			return emptyPage(stats0);
		}
		// Pick at most `limit` message entries from the tail of the requested range, then snap the page start
		// back to the beginning of the turn (nearest user message) so a page never cuts a turn's assistant
		// step sequence or a tool_call/tool_result pair. Page sizes are therefore dynamic: a turn with many
		// steps is returned whole; a few short turns fit in one page.
		const candidateRows = this.db
			.prepare(
				`SELECT seq FROM transcript_entries
				 WHERE transcript_id = ? AND type = 'message' AND seq < ?
				 ORDER BY seq DESC LIMIT ?`,
			)
			.all(transcriptId, upperExclusive, limit + 1) as Array<{ seq: number }>;
		if (candidateRows.length === 0) {
			const conv0 = transcript.kind === "conversation"
				? (this.db.prepare("SELECT stats_json FROM conversations WHERE id = ?").get(transcriptId) as { stats_json?: string } | undefined)
				: undefined;
			return emptyPage(conv0 ? parseStoredStats(safeJson(conv0.stats_json)) : null);
		}
		const hasMoreCandidates = candidateRows.length > limit;
		const candidate = hasMoreCandidates ? candidateRows.slice(0, limit) : candidateRows;
		let startSeq = Number(candidate[candidate.length - 1]?.seq ?? 1);
		if (hasMoreCandidates) {
			const userBoundary = this.db
				.prepare(
					`SELECT seq FROM transcript_entries
					 WHERE transcript_id = ? AND type = 'message' AND role = 'user' AND seq <= ? AND seq < ?
					 ORDER BY seq DESC LIMIT 1`,
				)
				.get(transcriptId, startSeq, upperExclusive) as { seq?: number } | undefined;
			// No user message before the cut (leading imported/assistant-only prefix): include from seq 1.
			startSeq = userBoundary?.seq ? Number(userBoundary.seq) : 1;
		}
		const pageRows = this.db
			.prepare(
				`SELECT seq, id, message_json FROM transcript_entries
				 WHERE transcript_id = ? AND type = 'message' AND seq >= ? AND seq < ?
				 ORDER BY seq ASC`,
			)
			.all(transcriptId, startSeq, upperExclusive) as Array<Record<string, unknown>>;
		const earlierRow = this.db
			.prepare("SELECT 1 AS ok FROM transcript_entries WHERE transcript_id = ? AND type = 'message' AND seq < ? AND seq <= ? LIMIT 1")
			.get(transcriptId, startSeq, leafSeq);
		const hasEarlier = Boolean(earlierRow);
		const entries: MessageEntry[] = [];
		for (const r of pageRows) {
			const message = rowMessage(r);
			if (message) entries.push({ id: String(r.id), seq: Number(r.seq ?? 0), message });
		}
		const compactionRows = this.db
			.prepare(
				`SELECT id, seq, summary, keep_from_id, timestamp FROM transcript_entries
				 WHERE transcript_id = ? AND type = 'compaction' AND seq >= ? AND seq < ?
				 ORDER BY seq ASC`,
			)
			.all(transcriptId, startSeq, upperExclusive) as Array<Record<string, unknown>>;
		const compactions: CompactionMark[] = compactionRows.map((r) => ({
			id: String(r.id),
			seq: Number(r.seq ?? 0),
			timestamp: Number(r.timestamp ?? 0),
			summary: typeof r.summary === "string" ? r.summary : "",
			keepFromId: typeof r.keep_from_id === "string" && r.keep_from_id ? r.keep_from_id : null,
		}));
		const totalRow = this.db
			.prepare("SELECT COUNT(*) AS c FROM transcript_entries WHERE transcript_id = ? AND type = 'message' AND seq <= ?")
			.get(transcriptId, leafSeq) as { c: number };
		let stats: StoredStats | null = null;
		if (transcript.kind === "conversation") {
			const conv = this.db.prepare("SELECT stats_json FROM conversations WHERE id = ?").get(transcriptId) as { stats_json?: string } | undefined;
			if (conv) stats = parseStoredStats(safeJson(conv.stats_json));
		}
		return {
			entries,
			compactions,
			hasEarlier,
			nextBeforeSeq: hasEarlier ? Number(pageRows[0]?.seq ?? startSeq) || startSeq || null : null,
			totalEntries: Number(totalRow?.c ?? 0),
			leafId: transcript.leaf_entry_id,
			messageCount: Number(transcript.message_count ?? 0),
			stats,
		};
	}

	private getTranscriptLeafSeq(transcriptId: string): number {
		const transcript = this.getTranscriptRow(transcriptId);
		if (!transcript) return 0;
		if (!transcript.leaf_entry_id) return 0;
		const row = this.db
			.prepare("SELECT seq FROM transcript_entries WHERE transcript_id = ? AND id = ?")
			.get(transcriptId, transcript.leaf_entry_id) as { seq?: number } | undefined;
		return Number(row?.seq ?? 0);
	}

	// ---- images ----

	getEntryImage(transcriptId: string, entryId: string, index: number): EntryImageResult | null {
		const row = this.db
			.prepare(
				`SELECT b.data, b.mime_type, b.sha256 FROM entry_images ei JOIN blobs b ON b.sha256 = ei.blob_hash
				 WHERE ei.transcript_id = ? AND ei.entry_id = ? AND ei.image_index = ?`,
			)
			.get(transcriptId, entryId, index) as Record<string, unknown> | undefined;
		if (!row) return null;
		const raw = row.data;
		const data = raw instanceof Uint8Array ? Buffer.from(raw) : Buffer.from(raw as ArrayBuffer);
		return { data, mimeType: typeof row.mime_type === "string" ? row.mime_type : "application/octet-stream", sha256: String(row.sha256 ?? "") };
	}

	// ---- fork / rewind / replace ----

	/** Copy a branch of `sourceId` into `targetId` inside an existing transaction. Returns copied entry count. */
	copyBranch(sourceId: string, targetId: string, leafId?: string | null): number {
		const rows = this.db
			.prepare("SELECT * FROM transcript_entries WHERE transcript_id = ? ORDER BY seq ASC")
			.all(sourceId) as Array<Record<string, unknown>>;
		if (rows.length === 0) throw badRequest("Nothing to fork yet");
		const byId = new Map<string, Record<string, unknown>>();
		for (const row of rows) byId.set(String(row.id), row);
		const source = this.getTranscriptRow(sourceId);
		const leaf = leafId ?? source?.leaf_entry_id ?? String(rows[rows.length - 1]!.id);
		if (!byId.has(leaf)) throw badRequest("Message is not on the current conversation branch");
		const path: Record<string, unknown>[] = [];
		const seen = new Set<string>();
		let cur: string | null = leaf;
		while (cur && !seen.has(cur)) {
			seen.add(cur);
			const row = byId.get(cur);
			if (!row) break;
			path.push(row);
			cur = typeof row.parent_id === "string" ? row.parent_id : null;
		}
		path.reverse();
		const insert = this.db.prepare(
			`INSERT INTO transcript_entries(transcript_id, seq, id, parent_id, type, timestamp, role, text_content, message_json, summary, keep_from_id, custom_type, custom_data_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		let seq = 1;
		for (const r of path) {
			insert.run(
				targetId,
				seq++,
				String(r.id),
				typeof r.parent_id === "string" ? r.parent_id : null,
				String(r.type),
				Number(r.timestamp ?? 0),
				typeof r.role === "string" ? r.role : null,
				typeof r.text_content === "string" ? r.text_content : "",
				typeof r.message_json === "string" ? r.message_json : null,
				typeof r.summary === "string" ? r.summary : null,
				typeof r.keep_from_id === "string" ? r.keep_from_id : null,
				typeof r.custom_type === "string" ? r.custom_type : null,
				typeof r.custom_data_json === "string" ? r.custom_data_json : null,
			);
		}
		const copyImages = this.db.prepare(
			`INSERT INTO entry_images(transcript_id, entry_id, image_index, blob_hash)
			 SELECT ?, entry_id, image_index, blob_hash FROM entry_images WHERE transcript_id = ? AND entry_id = ?`,
		);
		for (const r of path) {
			if (String(r.type) === "message") copyImages.run(targetId, sourceId, String(r.id));
		}
		const last = path[path.length - 1]!;
		const now = nowMs();
		const messageCount = path.filter((r) => String(r.type) === "message").length;
		this.db
			.prepare(
				`UPDATE transcripts SET leaf_entry_id = ?, entry_count = ?, message_count = ?, updated_at = ? WHERE id = ?`,
			)
			.run(String(last.id), path.length, messageCount, now, targetId);
		return path.length;
	}

	forkConversation(sourceId: string, meta: ForkConversationMeta): Conversation {
		return this.db.transaction(() => {
			this.createTranscriptRow({
				id: meta.id,
				kind: "conversation",
				sessionId: meta.id,
				parentSession: sourceId,
				createdAt: meta.createdAt,
				updatedAt: meta.updatedAt,
			});
			this.db
				.prepare(
					`INSERT INTO conversations(id, title, workspace_id, model, thinking_level, permission, created_at, updated_at, forked_from)
					 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				)
				.run(meta.id, meta.title, meta.workspaceId, meta.model, meta.thinkingLevel ?? null, meta.permission, meta.createdAt, meta.updatedAt, meta.forkedFrom);
			this.copyBranch(sourceId, meta.id, meta.sourceLeafId ?? null);
			this.refreshConversationDerived(meta.id);
			const row = this.getConversationRow(meta.id)!;
			return rowToConversation(row);
		});
	}

	forkSubagentTranscript(sourceId: string, targetId: string, ownerConversationId: string, createdAt: number): void {
		this.db.transaction(() => {
			this.createTranscriptRow({
				id: targetId,
				kind: "subagent",
				sessionId: targetId,
				ownerConversationId,
				parentSession: sourceId,
				createdAt,
				updatedAt: createdAt,
			});
			const source = this.getTranscriptRow(sourceId);
			if (source) {
				try {
					this.copyBranch(sourceId, targetId);
				} catch {
					// Source may legitimately have no transcript entries yet.
				}
			}
		});
	}

	/** Delete the target entry and all entries after it (re-ask rewind); recompute summary/stats. */
	rewindBefore(transcriptId: string, entryId: string): void {
		this.dropFrom(transcriptId, entryId, "user");
	}

	/**
	 * Delete the target message entry and all entries after it, whatever role it has
	 * (used by question re-answer: the `question` tool result is replaced by the new answers).
	 */
	rewindFromMessage(transcriptId: string, entryId: string): void {
		this.dropFrom(transcriptId, entryId, null);
	}

	/** Shared rewind: `requiredRole` null = any message role is acceptable. */
	private dropFrom(transcriptId: string, entryId: string, requiredRole: "user" | null): void {
		this.db.transaction(() => {
			const transcript = this.getTranscriptRow(transcriptId);
			if (!transcript) throw notFound("Conversation");
			const target = this.db
				.prepare("SELECT seq, type, role FROM transcript_entries WHERE transcript_id = ? AND id = ?")
				.get(transcriptId, entryId) as { seq: number; type: string; role: string | null } | undefined;
			if (!target) throw new HttpError(404, "Message is not on the current conversation branch", "message_not_found");
			const leafSeq = this.getTranscriptLeafSeq(transcriptId);
			if (Number(target.seq) > leafSeq) throw new HttpError(404, "Message is not on the current conversation branch", "message_not_found");
			if (target.type !== "message") {
				throw new HttpError(400, "Only messages can be re-asked", "not_user_message");
			}
			if (requiredRole && target.role !== requiredRole) {
				throw new HttpError(400, "Only user messages can be re-asked", "not_user_message");
			}
			this.db.prepare("DELETE FROM transcript_entries WHERE transcript_id = ? AND seq >= ?").run(transcriptId, target.seq);
			const last = this.db
				.prepare("SELECT id FROM transcript_entries WHERE transcript_id = ? ORDER BY seq DESC LIMIT 1")
				.get(transcriptId) as { id?: string } | undefined;
			const counts = this.db
				.prepare(
					"SELECT COUNT(*) AS total, SUM(CASE WHEN type = 'message' THEN 1 ELSE 0 END) AS messages FROM transcript_entries WHERE transcript_id = ?",
				)
				.get(transcriptId) as { total: number; messages: number | null } | undefined;
			this.db
				.prepare("UPDATE transcripts SET leaf_entry_id = ?, entry_count = ?, message_count = ?, updated_at = ? WHERE id = ?")
				.run(last?.id ?? null, Number(counts?.total ?? 0), Number(counts?.messages ?? 0), nowMs(), transcriptId);
			cleanupOrphanBlobs(this.db);
			if (transcript.kind === "conversation") this.refreshConversationDerived(transcriptId);
		});
	}

	/** Replace all entries of a transcript from imported messages (single transaction; old entries/images dropped). */
	replaceTranscriptMessages(transcriptId: string, messages: readonly ChatMessage[], inTransaction?: () => void): void {
		this.db.transaction(() => {
			this.deleteEntriesAndImages(transcriptId);
			this.insertMessagesUnsafe(transcriptId, messages);
			inTransaction?.();
			this.refreshConversationDerived(transcriptId);
		});
	}

	private deleteEntriesAndImages(transcriptId: string): void {
		this.db.prepare("DELETE FROM transcript_entries WHERE transcript_id = ?").run(transcriptId);
		cleanupOrphanBlobs(this.db);
	}

	/** Insert a linear chain of messages as entries. Caller must be inside a transaction (or accept autocommit). */
	insertMessagesUnsafe(transcriptId: string, messages: readonly ChatMessage[], createdAt?: number): number {
		let parentId: string | null = null;
		let seq = 1;
		const now = createdAt ?? nowMs();
		const insert = this.db.prepare(
			`INSERT INTO transcript_entries(transcript_id, seq, id, parent_id, type, timestamp, role, text_content, message_json)
			 VALUES (?, ?, ?, ?, 'message', ?, ?, ?, ?)`,
		);
		for (const message of messages) {
			const id = newId("ent");
			const { stripped, images } = extractMessageForStorage(message);
			const timestamp = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : now;
			insert.run(
				transcriptId,
				seq,
				id,
				parentId,
				timestamp,
				message.role,
				textContentOfMessage(message),
				JSON.stringify(stripped),
			);
			writeEntryImages(this.db, transcriptId, id, images, now);
			parentId = id;
			seq++;
		}
		const entryCount = messages.length;
		this.db
			.prepare("UPDATE transcripts SET leaf_entry_id = ?, entry_count = ?, message_count = ?, updated_at = ? WHERE id = ?")
			.run(parentId, entryCount, entryCount, now, transcriptId);
		return entryCount;
	}

	/** Insert raw legacy/engine entries preserving ids, parent links/types (used by migration). */
	insertRawEntriesUnsafe(transcriptId: string, entries: readonly TranscriptEntry[], createdAt?: number): void {
		const insert = this.db.prepare(
			`INSERT INTO transcript_entries(transcript_id, seq, id, parent_id, type, timestamp, role, text_content, message_json, summary, keep_from_id, custom_type, custom_data_json)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
		);
		let seq = 1;
		let parentId: string | null = null;
		const now = createdAt ?? nowMs();
		for (const entry of entries) {
			const row = transcriptEntryToRow({ ...entry, parentId: entry.parentId ?? parentId } as TranscriptEntry);
			insert.run(
				transcriptId,
				seq++,
				row.id,
				row.parentId,
				row.type,
				row.timestamp,
				row.role,
				row.textContent,
				row.messageJson,
				row.summary,
				row.keepFromId,
				row.customType,
				row.customDataJson,
			);
			writeEntryImages(this.db, transcriptId, row.id, row.images, now);
			parentId = row.id;
		}
		const last = entries[entries.length - 1];
		const messageCount = entries.filter((e) => e.type === "message").length;
		this.db
			.prepare("UPDATE transcripts SET leaf_entry_id = ?, entry_count = ?, message_count = ?, updated_at = ? WHERE id = ?")
			.run(last?.id ?? null, entries.length, messageCount, now, transcriptId);
	}

	// ---- search ----

	ftSMode(): "trigram" | "none" {
		const row = this.db.prepare("SELECT value FROM schema_meta WHERE key = 'fts'").get() as { value?: string } | undefined;
		return row?.value === "trigram" ? "trigram" : "none";
	}

	searchMessages(input: {
		query: string;
		workspaceId?: string;
		conversationId?: string;
		limit?: number;
		beforeSeq?: number | null;
	}): Array<{ conversationId: string; title: string; entryId: string; seq: number; role: string; snippet: string; timestamp: number }> {
		const q = input.query.trim();
		if (!q) return [];
		const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 30)));
		const filters: string[] = [];
		const params: Array<string | number> = [];
		if (input.workspaceId) {
			filters.push("c.workspace_id = ?");
			params.push(input.workspaceId);
		}
		if (input.conversationId) {
			filters.push("te.transcript_id = ?");
			params.push(input.conversationId);
		}
		const filterSql = filters.length > 0 ? ` AND ${filters.join(" AND ")}` : "";
		const mode = this.ftSMode();
		let rows: Array<Record<string, unknown>>;
		if (mode === "trigram" && q.length >= 3 && !q.includes('"')) {
			try {
				rows = this.db
					.prepare(
						`SELECT te.transcript_id, te.id, te.seq, te.role, te.text_content, te.timestamp, c.title
						 FROM transcript_entries_fts f
						 JOIN transcript_entries te ON te.rowid = f.rowid
						 JOIN conversations c ON c.id = te.transcript_id
						 WHERE f.text_content MATCH ?${filterSql}
						 ORDER BY te.timestamp DESC, te.seq DESC LIMIT ?`,
					)
					.all(`"${q.replace(/"/g, '""')}"`, ...params, limit) as Array<Record<string, unknown>>;
			} catch {
				rows = this.searchLike(q, filterSql, params, limit);
			}
		} else {
			rows = this.searchLike(q, filterSql, params, limit);
		}
		return rows.map((r) => {
			const text = typeof r.text_content === "string" ? r.text_content : "";
			return {
				conversationId: String(r.transcript_id),
				title: typeof r.title === "string" ? r.title : "",
				entryId: String(r.id),
				seq: Number(r.seq ?? 0),
				role: typeof r.role === "string" ? r.role : "",
				snippet: makeSnippet(text, q),
				timestamp: Number(r.timestamp ?? 0),
			};
		});
	}

	private searchLike(q: string, filterSql: string, params: Array<string | number>, limit: number): Array<Record<string, unknown>> {
		return this.db
			.prepare(
				`SELECT te.transcript_id, te.id, te.seq, te.role, te.text_content, te.timestamp, c.title
				 FROM transcript_entries te JOIN conversations c ON c.id = te.transcript_id
				 WHERE te.text_content LIKE ? ESCAPE '\\'${filterSql}
				 ORDER BY te.timestamp DESC, te.seq DESC LIMIT ?`,
			)
			.all(`%${q.replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`, ...params, limit) as Array<Record<string, unknown>>;
	}

	// ---- conversation rows helper (kept here for repository coordination) ----

	getConversationRow(id: string): Record<string, unknown> | null {
		const row = this.db.prepare("SELECT * FROM conversations WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return row ?? null;
	}

	listConversationSummaries(
		busyIds: ReadonlySet<string>,
		options: { workspaceId?: string; limit?: number; excludeArchived?: boolean; kind?: "main" | "acp" | "all" } = {},
	): ConversationSummary[] {
		const clauses: string[] = [];
		const params: Array<string | number> = [];
		const kind = options.kind ?? "main";
		if (kind !== "all") {
			clauses.push("kind = ?");
			params.push(kind);
		}
		if (options.workspaceId) {
			clauses.push("workspace_id = ?");
			params.push(options.workspaceId);
		}
		if (options.excludeArchived) {
			clauses.push("archived_at IS NULL");
		}
		const where = clauses.length > 0 ? ` WHERE ${clauses.join(" AND ")}` : "";
		const limitSql = options.limit !== undefined ? " LIMIT ?" : "";
		if (options.limit !== undefined) params.push(Math.max(1, Math.floor(options.limit)));
		const rows = this.db
			.prepare(`SELECT * FROM conversations${where} ORDER BY updated_at DESC${limitSql}`)
			.all(...params) as Array<Record<string, unknown>>;
		return rows.map((row) => rowToSummary(row, busyIds.has(String(row.id))));
	}

	getConversationDetailPage(
		id: string,
		options: { limit?: number; beforeSeq?: number | null } = {},
	): ConversationDetail {
		const page = this.getEntryPage(id, options);
		const row = this.getConversationRow(id);
		if (!row) throw notFound("Conversation");
		const meta = rowToConversation(row);
		return {
			...meta,
			messages: [],
			entries: page.entries,
			compactions: page.compactions,
			preview: typeof row.preview === "string" ? row.preview : "",
			messageCount: Number(row.message_count ?? 0),
			hasEarlier: page.hasEarlier,
			nextBeforeSeq: page.nextBeforeSeq,
			totalEntries: page.totalEntries,
			leafId: page.leafId,
			stats: page.stats,
		};
	}

}

function safeJson(raw: unknown): unknown {
	if (raw && typeof raw === "object") return raw;
	if (typeof raw !== "string") return null;
	try {
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

function makeSnippet(text: string, query: string): string {
	const flat = text.replace(/\s+/g, " ").trim();
	if (!flat) return "";
	const idx = flat.toLowerCase().indexOf(query.toLowerCase());
	if (idx < 0) return flat.slice(0, 120);
	const start = Math.max(0, idx - 40);
	const end = Math.min(flat.length, idx + query.length + 80);
	return `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
}

export function rowToConversation(row: Record<string, unknown>): Conversation {
	let importedFrom: ConversationImportOrigin | undefined;
	if (typeof row.imported_from_json === "string" && row.imported_from_json) {
		try {
			importedFrom = JSON.parse(row.imported_from_json) as ConversationImportOrigin;
		} catch {}
	}
	const kind = row.kind === "acp" ? "acp" : "main";
	let agent: string | undefined;
	if (kind === "acp" && typeof row.acp_json === "string" && row.acp_json) {
		try {
			const meta = JSON.parse(row.acp_json) as { agent?: unknown };
			// `agent` lives in acp_json or dedicated column; fallback below
			if (typeof meta.agent === "string") agent = meta.agent;
		} catch {}
	}
	return {
		id: String(row.id),
		title: String(row.title ?? ""),
		workspaceId: String(row.workspace_id ?? ""),
		kind,
		...(agent ? { agent } : {}),
		model: (row.model as string | null) ?? null,
		thinkingLevel: typeof row.thinking_level === "string" && row.thinking_level ? (row.thinking_level as ThinkingLevel) : null,
		permission: (row.permission as ConversationPermission | null) ?? "workspace",
		...(typeof row.extra_system_prompt === "string" && row.extra_system_prompt ? { extraSystemPrompt: row.extra_system_prompt } : {}),
		createdAt: Number(row.created_at ?? 0),
		updatedAt: Number(row.updated_at ?? 0),
		...(typeof row.forked_from === "string" && row.forked_from ? { forkedFrom: row.forked_from } : {}),
		...(typeof row.schedule_id === "string" && row.schedule_id ? { scheduleId: row.schedule_id } : {}),
		...(row.archived_at !== null && row.archived_at !== undefined ? { archivedAt: Number(row.archived_at) } : {}),
		...(importedFrom ? { importedFrom } : {}),
	};
}

export function rowToSummary(row: Record<string, unknown>, running: boolean): ConversationSummary {
	return {
		...rowToConversation(row),
		preview: typeof row.preview === "string" ? row.preview : "",
		messageCount: Number(row.message_count ?? 0),
		...(running ? { running: true } : {}),
	};
}

export function rowToSubagentRun(row: Record<string, unknown>): SubagentRun {
	let usage: SubagentRun["usage"];
	if (typeof row.usage_json === "string" && row.usage_json) {
		try {
			usage = JSON.parse(row.usage_json) as SubagentRun["usage"];
		} catch {}
	}
	return {
		id: String(row.id),
		parentConversationId: String(row.parent_conversation_id ?? ""),
		...(typeof row.parent_subagent_id === "string" && row.parent_subagent_id ? { parentSubagentId: row.parent_subagent_id } : {}),
		parentCallId: String(row.parent_call_id ?? ""),
		title: String(row.title ?? ""),
		task: String(row.task ?? ""),
		readOnly: Number(row.read_only ?? 0) !== 0,
		background: Number(row.background ?? 0) !== 0,
		model: String(row.model ?? ""),
		depth: Number(row.depth ?? 1),
		status: String(row.status ?? "running") as SubagentRun["status"],
		startedAt: Number(row.started_at ?? 0),
		...(row.finished_at !== null && row.finished_at !== undefined ? { finishedAt: Number(row.finished_at) } : {}),
		...(row.duration_ms !== null && row.duration_ms !== undefined ? { durationMs: Number(row.duration_ms) } : {}),
		...(typeof row.summary === "string" && row.summary ? { summary: row.summary } : {}),
		...(typeof row.error === "string" && row.error ? { error: row.error } : {}),
		...(row.steps !== null && row.steps !== undefined ? { steps: Number(row.steps) } : {}),
		...(usage ? { usage } : {}),
		...(typeof row.last_activity === "string" && row.last_activity ? { lastActivity: row.last_activity } : {}),
		...(typeof row.current_tool === "string" && row.current_tool ? { currentTool: row.current_tool } : {}),
		...(row.archived_at !== null && row.archived_at !== undefined ? { archivedAt: Number(row.archived_at) } : {}),
	} as SubagentRun;
}

/** Session-scoped TranscriptStore backed by SQLite; created by TranscriptRepository.open(). */
export class SqliteTranscript implements TranscriptStore {
	private readonly hydrated = new Map<string, TranscriptEntry>();
	private released = false;

	constructor(
		private readonly repo: TranscriptRepository,
		private readonly db: AppDatabase,
		private readonly row: TranscriptRow,
		private readonly entries: TranscriptEntry[],
		private leafId: string | null,
		private readonly releaseLease: (() => void) | null,
	) {}

	get sessionId(): string {
		return this.row.session_id;
	}

	getEntries(): readonly TranscriptEntry[] {
		return this.entries;
	}

	getBranchPath(targetLeafId: string | null = this.leafId): TranscriptEntry[] {
		const byId = new Map<string, TranscriptEntry>();
		for (const entry of this.entries) byId.set(entry.id, entry);
		const path: TranscriptEntry[] = [];
		const seen = new Set<string>();
		let curId = targetLeafId;
		while (curId) {
			if (seen.has(curId)) break;
			seen.add(curId);
			const entry = byId.get(curId);
			if (!entry) break;
			path.push(entry);
			curId = entry.parentId;
		}
		path.reverse();
		return path.map((entry) => this.hydrateForEngine(entry));
	}

	private hydrateForEngine(entry: TranscriptEntry): TranscriptEntry {
		if (entry.type !== "message") return entry;
		const cached = this.hydrated.get(entry.id);
		if (cached) return cached;
		const images = this.repo.loadEntryImages(this.row.id, entry.id);
		if (images.length === 0) return entry;
		const message = structuredClone(entry.message) as unknown as ChatMessage;
		const blocks = contentBlocks((message as { content?: unknown }).content);
		if (blocks) {
			let imageIndex = 0;
			const byIndex = new Map(images.map((img) => [img.index, img]));
			for (const raw of blocks) {
				const block = raw as Record<string, unknown>;
				if (!block || typeof block !== "object" || block.type !== "image") continue;
				const img = byIndex.get(imageIndex);
				if (img) {
					block.data = img.bytes.toString("base64");
					if (typeof block.mimeType !== "string" || !block.mimeType) block.mimeType = img.mimeType;
				}
				imageIndex++;
			}
		}
		const hydrated = { ...entry, message: message as unknown as CoreMessage } as TranscriptMessageEntry;
		this.hydrated.set(entry.id, hydrated);
		return hydrated;
	}

	getActiveMessages(): CoreMessage[] {
		return projectMessages(this.getBranchPath());
	}

	async appendMessage(message: CoreMessage): Promise<TranscriptMessageEntry> {
		const { entry } = this.db.transaction(() => {
			const candidate: TranscriptMessageEntry = {
				type: "message",
				id: newId("ent"),
				parentId: this.leafId,
				message,
				timestamp: message.timestamp ?? nowMs(),
			};
			const appended = this.repo.appendEntryInTransaction(this.row.id, candidate);
			return appended;
		});
		const result = entry as TranscriptMessageEntry;
		this.remember(result);
		return result;
	}

	async appendCompaction(summary: string, keepFromId: string | null): Promise<TranscriptCompactionEntry> {
		const { entry } = this.db.transaction(() => {
			const candidate: TranscriptCompactionEntry = {
				type: "compaction",
				id: newId("ent"),
				parentId: this.leafId,
				summary,
				keepFromId,
				timestamp: nowMs(),
			};
			return this.repo.appendEntryInTransaction(this.row.id, candidate);
		});
		const result = entry as TranscriptCompactionEntry;
		this.remember(result);
		return result;
	}

	async appendCustom(customType: string, data: unknown): Promise<TranscriptCustomEntry> {
		const { entry } = this.db.transaction(() => {
			const candidate: TranscriptCustomEntry = {
				type: "custom",
				id: newId("ent"),
				parentId: this.leafId,
				customType,
				data,
				timestamp: nowMs(),
			};
			return this.repo.appendEntryInTransaction(this.row.id, candidate);
		});
		const result = entry as TranscriptCustomEntry;
		this.remember(result);
		return result;
	}

	private remember(entry: TranscriptEntry): void {
		this.entries.push(entry);
		this.leafId = entry.id;
	}

	release(): void {
		if (this.released) return;
		this.released = true;
		this.releaseLease?.();
	}
}
