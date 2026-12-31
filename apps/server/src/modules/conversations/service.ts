import { DEFAULT_CONVERSATION_PERMISSION } from "@app/protocol";
import type {
	ChatMessage,
	Conversation,
	ConversationDetail,
	ConversationImportOrigin,
	ConversationPermission,
	ConversationSummary,
	CreateConversationInput,
	ThinkingLevel,
	ForkConversationInput,
	UpdateConversationInput,
} from "@app/protocol";
import type { TranscriptEntry } from "@app/engine";
import { newId } from "../../infra/ids.js";
import { badRequest, HttpError, notFound } from "../../infra/errors.js";
import type { AppDatabase } from "../../infra/db/database.js";
import {
	TranscriptRepository,
	rowToConversation,
	type EntryPage,
	type ForkConversationMeta,
} from "../../infra/db/transcript-repository.js";
import type { WorkspaceService } from "../workspaces/index.js";

export const DEFAULT_TITLE = "新对话";

type DeleteListener = (id: string) => Promise<void> | void;

export class ConversationsService {
	readonly transcripts: TranscriptRepository;
	private readonly deleteListeners = new Set<DeleteListener>();

	constructor(
		readonly db: AppDatabase,
		private readonly workspaces: WorkspaceService,
		transcripts?: TranscriptRepository,
		private readonly onModelChanged?: (conversation: Conversation) => void,
	) {
		this.transcripts = transcripts ?? new TranscriptRepository(db);
	}

	onDeleted(listener: DeleteListener): void {
		this.deleteListeners.add(listener);
	}

	async list(options: { workspaceId?: string; limit?: number; excludeArchived?: boolean; kind?: "main" | "acp" | "all" } = {}): Promise<ConversationSummary[]> {
		return this.transcripts.listConversationSummaries(new Set(), options);
	}

	/** Full detail convenience (tests / internal export). Web/API uses getDetailPage. */
	async get(id: string): Promise<ConversationDetail> {
		const meta = await this.require(id);
		const entries = this.transcripts.getBranchMessageEntries(id);
		return { ...meta, messages: entries.map((e) => e.message), entries };
	}

	getDetailPage(id: string, options: { limit?: number; beforeSeq?: number | null } = {}): ConversationDetail {
		return this.transcripts.getConversationDetailPage(id, options);
	}

	getMessageEntry(conversationId: string, entryId: string) {
		return this.transcripts.getMessageEntry(conversationId, entryId);
	}

	/** Last N branch messages as plain ChatMessage[] (used by links read_conversation). */
	getRecentMessages(conversationId: string, limit?: number): ChatMessage[] {
		return this.transcripts.getBranchMessages(conversationId, limit);
	}

	/** Raw image block for one transcript entry (0-based image index within that entry's content). */
	async getEntryImage(id: string, entryId: string, index: number): Promise<{ data: Buffer; mimeType: string; sha256: string }> {
		if (!Number.isInteger(index) || index < 0) throw badRequest("Invalid image index");
		await this.require(id);
		const image = this.transcripts.getEntryImage(id, entryId, index);
		if (!image) throw notFound("Image");
		return image;
	}

	async create(input: CreateConversationInput): Promise<Conversation> {
		await this.workspaces.getRecord(input.workspaceId);
		const id = newId("conv");
		const now = Date.now();
		const meta: Conversation = {
			id,
			title: input.title?.trim() || DEFAULT_TITLE,
			workspaceId: input.workspaceId,
			model: input.model ?? null,
			thinkingLevel: input.thinkingLevel ?? null,
			permission: input.permission ?? DEFAULT_CONVERSATION_PERMISSION,
			createdAt: now,
			updatedAt: now,
			...(input.scheduleId ? { scheduleId: input.scheduleId } : {}),
			...(input.extraSystemPrompt ? { extraSystemPrompt: input.extraSystemPrompt } : {}),
		};
		this.db.transaction(() => {
			this.transcripts.createTranscriptRow({ id, kind: "conversation", sessionId: id, createdAt: now, updatedAt: now });
			this.insertConversationRow(meta);
		});
		return meta;
	}

	private insertConversationRow(meta: Conversation): void {
		this.db
			.prepare(
				`INSERT INTO conversations(id, title, workspace_id, model, thinking_level, permission, created_at, updated_at, forked_from, schedule_id, archived_at, imported_from_json, preview, message_count, stats_json, extra_system_prompt)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, '{}', ?)`,
			)
			.run(
				meta.id,
				meta.title,
				meta.workspaceId,
				meta.model,
				meta.thinkingLevel ?? null,
				meta.permission ?? DEFAULT_CONVERSATION_PERMISSION,
				meta.createdAt,
				meta.updatedAt,
				meta.forkedFrom ?? null,
				meta.scheduleId ?? null,
				meta.archivedAt ?? null,
				meta.importedFrom ? JSON.stringify(meta.importedFrom) : null,
				meta.extraSystemPrompt ?? null,
			);
	}

	/** Metadata only (no transcript reads): used by import de-duplication and similar lookups. */
	async listMeta(): Promise<Conversation[]> {
		const rows = this.db.prepare("SELECT * FROM conversations WHERE kind = 'main' OR kind IS NULL").all() as Array<Record<string, unknown>>;
		return rows.map((row) => rowToConversation(row));
	}

	/**
	 * Create a conversation from imported messages atomically (transcript + metadata + entries in one transaction).
	 */
	async createImported(input: {
		title: string;
		workspaceId: string;
		model?: string | null;
		messages: readonly ChatMessage[];
		createdAt?: number;
		updatedAt?: number;
		importedFrom: ConversationImportOrigin;
	}): Promise<Conversation> {
		await this.workspaces.getRecord(input.workspaceId);
		const id = newId("conv");
		const now = Date.now();
		const stamps = input.messages.map((m) => m.timestamp).filter((t) => Number.isFinite(t) && t > 0);
		const createdAt = input.createdAt ?? stamps[0] ?? now;
		const updatedAt = input.updatedAt ?? stamps[stamps.length - 1] ?? now;
		const meta: Conversation = {
			id,
			title: input.title.trim() || DEFAULT_TITLE,
			workspaceId: input.workspaceId,
			model: input.model ?? null,
			permission: DEFAULT_CONVERSATION_PERMISSION,
			createdAt,
			updatedAt,
			importedFrom: input.importedFrom,
		};
		this.db.transaction(() => {
			this.transcripts.createTranscriptRow({ id, kind: "conversation", sessionId: id, createdAt, updatedAt });
			this.insertConversationRow(meta);
			this.transcripts.insertMessagesUnsafe(id, input.messages, createdAt);
			this.transcripts.refreshConversationDerived(id);
		});
		return meta;
	}

	/** Replace the transcript (and optionally title/origin) of an already-imported conversation atomically. */
	async replaceImported(
		id: string,
		input: {
			title?: string;
			messages: readonly ChatMessage[];
			updatedAt?: number;
			importedFrom?: ConversationImportOrigin;
		},
	): Promise<Conversation> {
		const existing = await this.require(id);
		const updatedAt = input.updatedAt ?? Date.now();
		const title = input.title?.trim() ? input.title.trim().slice(0, 200) : existing.title;
		const importedFrom = input.importedFrom ?? existing.importedFrom;
		this.transcripts.replaceTranscriptMessages(id, input.messages, () => {
			this.db
				.prepare("UPDATE conversations SET title = ?, updated_at = ?, imported_from_json = ? WHERE id = ?")
				.run(title, updatedAt, importedFrom ? JSON.stringify(importedFrom) : null, id);
		});
		const row = this.transcripts.getConversationRow(id);
		if (!row) throw notFound("Conversation");
		return rowToConversation(row);
	}

	async update(id: string, input: UpdateConversationInput): Promise<Conversation> {
		const result = this.db.transaction(() => {
			const existing = this.requireSync(id);
			const isAcp = existing.kind === "acp";
			const next: Conversation = { ...existing };
			if (input.title !== undefined) next.title = input.title;
			if (input.model !== undefined) next.model = input.model;
			if (input.thinkingLevel !== undefined) next.thinkingLevel = input.thinkingLevel;
			if (input.permission !== undefined) next.permission = input.permission;
			if (input.extraSystemPrompt !== undefined) {
				if (input.extraSystemPrompt) next.extraSystemPrompt = input.extraSystemPrompt;
				else delete next.extraSystemPrompt;
			}
			if (input.archived === true) next.archivedAt = existing.archivedAt ?? Date.now();
			else if (input.archived === false) delete next.archivedAt;
			// Changing model / thinking effort is a preference switch, not conversation activity: keep list order.
			if (input.title !== undefined || (!isAcp && input.permission !== undefined)) next.updatedAt = Date.now();
			this.db
				.prepare("UPDATE conversations SET title = ?, model = ?, thinking_level = ?, permission = ?, archived_at = ?, updated_at = ?, extra_system_prompt = ? WHERE id = ?")
				.run(next.title, next.model, next.thinkingLevel ?? null, next.permission ?? DEFAULT_CONVERSATION_PERMISSION, next.archivedAt ?? null, next.updatedAt, next.extraSystemPrompt ?? null, id);
			const row = this.transcripts.getConversationRow(id);
			if (!row) throw notFound("Conversation");
			return { conversation: rowToConversation(row), modelChanged: (existing.model ?? null) !== (next.model ?? null) || (existing.thinkingLevel ?? null) !== (next.thinkingLevel ?? null) };
		});
		if (result.modelChanged) this.onModelChanged?.(result.conversation);
		return result.conversation;
	}

	async touch(id: string, patch: { title?: string; model?: string | null; thinkingLevel?: ThinkingLevel | null; permission?: ConversationPermission } = {}): Promise<Conversation | null> {
		const result = this.db.transaction(() => {
			const row = this.transcripts.getConversationRow(id);
			if (!row) return null;
			const existing = rowToConversation(row);
			const next: Conversation = {
				...existing,
				...(patch.title !== undefined && patch.title.trim() ? { title: patch.title.trim().slice(0, 120) } : {}),
				...(patch.model !== undefined ? { model: patch.model } : {}),
				...(patch.thinkingLevel !== undefined ? { thinkingLevel: patch.thinkingLevel } : {}),
				...(patch.permission !== undefined ? { permission: patch.permission } : {}),
				updatedAt: Date.now(),
			};
			this.db
				.prepare("UPDATE conversations SET title = ?, model = ?, thinking_level = ?, permission = ?, updated_at = ? WHERE id = ?")
				.run(next.title, next.model, next.thinkingLevel ?? null, next.permission ?? DEFAULT_CONVERSATION_PERMISSION, next.updatedAt, id);
			const updatedRow = this.transcripts.getConversationRow(id);
			return updatedRow
				? {
						conversation: rowToConversation(updatedRow),
						modelChanged: (existing.model ?? null) !== (next.model ?? null) || (existing.thinkingLevel ?? null) !== (next.thinkingLevel ?? null),
					}
				: null;
		});
		if (result?.modelChanged && result.conversation) this.onModelChanged?.(result.conversation);
		return result?.conversation ?? null;
	}

	async fork(id: string, input: ForkConversationInput): Promise<Conversation> {
		const source = await this.requireMain(id);
		const hasEntries = this.transcripts.getBranchMessageEntries(id).length > 0 || this.transcripts.getTranscriptRow(id)?.entry_count;
		if (!hasEntries) throw badRequest("Nothing to fork yet");
		const now = Date.now();
		const meta: ForkConversationMeta = {
			id: newId("conv"),
			title: input.title?.trim() || `${source.title} 副本`,
			workspaceId: source.workspaceId,
			model: source.model,
			thinkingLevel: source.thinkingLevel ?? null,
			permission: source.permission ?? DEFAULT_CONVERSATION_PERMISSION,
			...(source.extraSystemPrompt ? { extraSystemPrompt: source.extraSystemPrompt } : {}),
			createdAt: now,
			updatedAt: now,
			forkedFrom: source.id,
			sourceLeafId: input.leafId ?? null,
		};
		return this.transcripts.forkConversation(id, meta);
	}

	async remove(id: string): Promise<void> {
		await this.require(id);
		// Let live runtimes abort and clean up subagents BEFORE the database cascade removes the rows, so
		// late callbacks can never write into a deleted conversation transcript.
		for (const listener of this.deleteListeners) {
			try {
				await listener(id);
			} catch {}
		}
		this.transcripts.deleteConversationCascade(id);
	}

	async require(id: string): Promise<Conversation> {
		return this.requireSync(id);
	}

	/** Require an engine ("main") conversation; rejects ACP rows so engine paths never run on them. */
	async requireMain(id: string): Promise<Conversation> {
		const meta = this.requireSync(id);
		if (meta.kind === "acp") throw new HttpError(400, "ACP conversations cannot run on the main engine", "not_main_conversation");
		return meta;
	}

	isMainSync(id: string): boolean {
		const row = this.db.prepare("SELECT kind FROM conversations WHERE id = ?").get(id) as { kind?: string } | undefined;
		return Boolean(row && row.kind !== "acp");
	}

	private requireSync(id: string): Conversation {
		const row = this.transcripts.getConversationRow(id);
		if (!row) throw notFound("Conversation");
		return rowToConversation(row);
	}

	async exists(id: string): Promise<boolean> {
		return Boolean(this.db.prepare("SELECT 1 AS ok FROM conversations WHERE id = ?").get(id));
	}
}

export function summarize(messages: readonly ChatMessage[]): { preview: string; messageCount: number } {
	let preview = "";
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i]!;
		const text = messageText(msg);
		if (text) {
			preview = text.replace(/\s+/g, " ").trim().slice(0, 120);
			break;
		}
	}
	return { preview, messageCount: messages.length };
}

function messageText(message: ChatMessage): string {
	if (message.role === "user") {
		if (typeof message.content === "string") return message.content;
		return message.content
			.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
			.map((b) => b.text)
			.join(" ");
	}
	if (message.role === "assistant") {
		return message.content
			.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
			.map((b) => b.text)
			.join(" ");
	}
	return "";
}

export type { EntryPage, TranscriptEntry };
