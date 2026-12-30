import { existsSync, readFileSync, renameSync } from "node:fs";
import { resolve } from "node:path";
import type {
	AcpChatRecord,
	ChatApprovalRecord,
	ChatPersistence,
	ChatTurnRecord,
	PermissionPolicy,
} from "@app/acp";
import type {
	AcpChatApprovalView,
	AcpTurnConfigOption,
	AcpTurnEvent,
	AcpToolCallRecord,
	AcpTurnView,
} from "@app/protocol";
import type { AppDatabase } from "../../infra/db/database.js";
import { previewText } from "../../infra/db/transcript-repository.js";

interface StoredAcpMeta {
	agent?: string;
	cwd?: string;
	workspaceId?: string;
	sessionId?: string;
	protocolVersion?: number;
	model?: string;
	configOptions?: AcpChatRecord["configOptions"];
	originConversationId?: string;
	permissionPolicy?: PermissionPolicy;
	timeoutMs?: number;
}

function normalizePath(value: string): string {
	return resolve(value).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function safeJson<T>(raw: unknown, fallback: T): T {
	if (typeof raw !== "string" || !raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function strOrUndef(raw: unknown): string | undefined {
	return typeof raw === "string" && raw.length > 0 ? raw : undefined;
}

function numOrUndef(raw: unknown): number | undefined {
	return typeof raw === "number" && Number.isFinite(raw) ? raw : undefined;
}

function rowToApproval(row: Record<string, unknown>): ChatApprovalRecord {
	const toolCall = row.tool_call_json ? safeJson<unknown>(row.tool_call_json, undefined) : undefined;
	const warning = strOrUndef(row.warning);
	const response = row.response_json ? safeJson<ChatApprovalRecord["response"]>(row.response_json, undefined) : undefined;
	return {
		id: String(row.id),
		chatId: String(row.conversation_id),
		turnId: String(row.turn_id),
		sessionId: String(row.session_id ?? ""),
		title: String(row.title ?? "Permission request"),
		...(toolCall !== undefined ? { toolCall } : {}),
		options: safeJson(row.options_json, [] as ChatApprovalRecord["options"]),
		...(warning !== undefined ? { warning } : {}),
		createdAt: Number(row.created_at ?? 0),
		status: (row.status as ChatApprovalRecord["status"]) ?? "cancelled",
		...(response !== undefined ? { response } : {}),
	};
}

function rowToTurn(row: Record<string, unknown>): ChatTurnRecord {
	const turn: ChatTurnRecord = {
		id: String(row.id),
		seq: Number(row.seq),
		prompt: String(row.prompt ?? ""),
		status: (row.status as ChatTurnRecord["status"]) ?? "done",
		createdAt: Number(row.created_at ?? 0),
		output: String(row.output ?? ""),
		thinking: String(row.thinking ?? ""),
		tools: safeJson(row.tools_json, [] as ChatTurnRecord["tools"]),
		events: safeJson(row.events_json, [] as ChatTurnRecord["events"]),
	};
	const startedAt = numOrUndef(row.started_at);
	const finishedAt = numOrUndef(row.finished_at);
	if (startedAt !== undefined) turn.startedAt = startedAt;
	if (finishedAt !== undefined) turn.finishedAt = finishedAt;
	const plan = row.plan_json ? safeJson<unknown>(row.plan_json, undefined) : undefined;
	const usage = row.usage_json ? safeJson<unknown>(row.usage_json, undefined) : undefined;
	if (plan !== undefined) turn.plan = plan;
	if (usage !== undefined) turn.usage = usage;
	const stopReason = strOrUndef(row.stop_reason);
	const error = strOrUndef(row.error);
	const result = strOrUndef(row.result);
	if (stopReason !== undefined) turn.stopReason = stopReason;
	if (error !== undefined) turn.error = error;
	if (result !== undefined) turn.result = result;
	const replyTo = row.reply_to_json ? safeJson<ChatTurnRecord["replyTo"]>(row.reply_to_json, undefined) : undefined;
	if (replyTo !== undefined) turn.replyTo = replyTo;
	if (row.hops !== null && row.hops !== undefined) turn.hops = Number(row.hops);
	if (row.delivery_mode === "steer" || row.delivery_mode === "queue") turn.deliveryMode = row.delivery_mode;
	return turn;
}

function toTurnView(turn: ChatTurnRecord): AcpTurnView {
	return {
		id: turn.id,
		seq: turn.seq ?? 0,
		prompt: turn.prompt,
		status: turn.status,
		createdAt: turn.createdAt,
		...(turn.startedAt !== undefined ? { startedAt: turn.startedAt } : {}),
		...(turn.finishedAt !== undefined ? { finishedAt: turn.finishedAt } : {}),
		output: turn.output,
		thinking: turn.thinking,
		tools: turn.tools as AcpToolCallRecord[],
		...(turn.plan !== undefined ? { plan: turn.plan } : {}),
		...(turn.usage !== undefined ? { usage: turn.usage } : {}),
		events: turn.events as AcpTurnEvent[],
		...(turn.stopReason !== undefined ? { stopReason: turn.stopReason } : {}),
		...(turn.error !== undefined ? { error: turn.error } : {}),
		...(turn.result !== undefined ? { result: turn.result } : {}),
	};
}

export interface AcpTurnPageQuery {
	turns: AcpTurnView[];
	hasEarlier: boolean;
	nextBeforeSeq: number | null;
	totalTurns: number;
	approvals: AcpChatApprovalView[];
	pendingApprovals: AcpChatApprovalView[];
}

/**
 * SQLite persistence for ACP chats.
 * - `conversations` (with `kind = 'acp'`) is the single metadata/list row shared with main chats.
 * - `acp_turns` / `acp_approvals` hold ACP-native turn & permission payloads (FK cascade on conversations).
 * - `transcript_entries` is NEVER written for ACP chats; an empty `transcripts` row satisfies the FK.
 */
export class SqliteAcpChatStore implements ChatPersistence {
	/** Explicit host-side title overrides win over in-memory titles until restart (prevents async rename races). */
	private readonly manualTitles = new Map<string, string>();

	constructor(private readonly db: AppDatabase) {}

	setManualTitle(conversationId: string, title: string): void {
		this.manualTitles.set(conversationId, title);
		this.db.prepare("UPDATE conversations SET title = ? WHERE id = ? AND kind = 'acp'").run(title, conversationId);
	}

	resolveWorkspaceForPath(cwd: string): string {
		const target = normalizePath(cwd);
		const rows = this.db
			.prepare("SELECT id, path FROM workspaces WHERE kind = 'local' AND archived_at IS NULL ORDER BY created_at ASC")
			.all() as Array<{ id: string; path: string }>;
		for (const row of rows) {
			if (normalizePath(String(row.path)) === target) return String(row.id);
		}
		// Fallback: longest matching workspace prefix (e.g. cwd is a subfolder of the project).
		let best: { id: string; len: number } | null = null;
		for (const row of rows) {
			const p = normalizePath(String(row.path));
			if (target.startsWith(`${p}/`) && (!best || p.length > best.len)) best = { id: String(row.id), len: p.length };
		}
		if (best) return best.id;
		const first = this.db
			.prepare("SELECT id FROM workspaces WHERE kind = 'local' AND archived_at IS NULL ORDER BY created_at ASC LIMIT 1")
			.get() as { id?: string } | undefined;
		return first?.id ? String(first.id) : "";
	}

	async load(): Promise<AcpChatRecord[]> {
		const rows = this.db
			.prepare("SELECT * FROM conversations WHERE kind = 'acp' ORDER BY created_at ASC")
			.all() as Array<Record<string, unknown>>;
		return rows.map((row) => this.hydrateChat(row));
	}

	private hydrateChat(row: Record<string, unknown>): AcpChatRecord {
		const id = String(row.id);
		const meta = safeJson<StoredAcpMeta>(row.acp_json, {});
		const turns = (this.db
			.prepare("SELECT * FROM acp_turns WHERE conversation_id = ? ORDER BY seq ASC")
			.all(id) as Array<Record<string, unknown>>).map(rowToTurn);
		turns.forEach((turn, i) => {
			if (!turn.seq) turn.seq = i + 1;
		});
		const approvals = (this.db
			.prepare("SELECT * FROM acp_approvals WHERE conversation_id = ? ORDER BY created_at ASC, rowid ASC")
			.all(id) as Array<Record<string, unknown>>).map(rowToApproval);
		const cwd = meta.cwd || String(row.cwd ?? "");
		const chat: AcpChatRecord = {
			id,
			agent: String(row.agent ?? meta.agent ?? "claude"),
			title: String(row.title ?? "ACP 对话"),
			cwd,
			createdAt: Number(row.created_at ?? Date.now()),
			updatedAt: Number(row.updated_at ?? Date.now()),
			turns,
			approvals,
		};
		const workspaceId = meta.workspaceId || strOrUndef(row.workspace_id);
		if (workspaceId) chat.workspaceId = workspaceId;
		if (meta.sessionId) chat.sessionId = meta.sessionId;
		if (meta.protocolVersion !== undefined) chat.protocolVersion = meta.protocolVersion;
		if (meta.configOptions?.length) chat.configOptions = meta.configOptions;
		const model = meta.model || strOrUndef(row.model);
		if (model) chat.model = model;
		if (meta.originConversationId) chat.originConversationId = meta.originConversationId;
		if (meta.permissionPolicy) chat.permissionPolicy = meta.permissionPolicy;
		if (meta.timeoutMs !== undefined) chat.timeoutMs = meta.timeoutMs;
		return chat;
	}

	async saveChats(chats: readonly AcpChatRecord[]): Promise<void> {
		if (chats.length === 0) return;
		this.db.transaction(() => {
			for (const chat of chats) this.upsertChat(chat);
		});
	}

	async deleteChats(chatIds: readonly string[]): Promise<void> {
		if (chatIds.length === 0) return;
		this.db.transaction(() => {
			const stmt = this.db.prepare("DELETE FROM conversations WHERE id = ? AND kind = 'acp'");
			const tStmt = this.db.prepare("DELETE FROM transcripts WHERE id = ?");
			for (const id of chatIds) {
				stmt.run(id);
				tStmt.run(id);
			}
		});
	}

	/** Host-driven metadata update (archive/title/workspace) without going through ChatManager. */
	syncWorkspaceBinding(conversationId: string, workspaceId: string): void {
		this.db.prepare("UPDATE conversations SET workspace_id = ? WHERE id = ? AND kind = 'acp'").run(workspaceId, conversationId);
	}

	private upsertChat(chat: AcpChatRecord): void {
		const existing = this.db.prepare("SELECT workspace_id, kind FROM conversations WHERE id = ?").get(chat.id) as
			| { workspace_id?: string; kind?: string }
			| undefined;
		let workspaceId = chat.workspaceId;
		if (!workspaceId && existing?.workspace_id) workspaceId = existing.workspace_id;
		if (!workspaceId) workspaceId = this.resolveWorkspaceForPath(chat.cwd);

		const meta: StoredAcpMeta = {
			agent: chat.agent,
			cwd: chat.cwd,
			...(workspaceId ? { workspaceId } : {}),
			...(chat.sessionId ? { sessionId: chat.sessionId } : {}),
			...(chat.protocolVersion !== undefined ? { protocolVersion: chat.protocolVersion } : {}),
			...(chat.model ? { model: chat.model } : {}),
			...(chat.configOptions?.length ? { configOptions: chat.configOptions } : {}),
			...(chat.originConversationId ? { originConversationId: chat.originConversationId } : {}),
			...(chat.permissionPolicy ? { permissionPolicy: chat.permissionPolicy } : {}),
			...(chat.timeoutMs !== undefined ? { timeoutMs: chat.timeoutMs } : {}),
		};

		let maxSeq = 0;
		for (const turn of chat.turns) {
			if (typeof turn.seq === "number" && turn.seq > maxSeq) maxSeq = turn.seq;
		}
		for (const turn of chat.turns) {
			if (typeof turn.seq !== "number" || turn.seq <= 0) turn.seq = ++maxSeq;
		}

		let preview = "";
		for (let i = chat.turns.length - 1; i >= 0; i--) {
			const text = chat.turns[i]!.output.trim() || chat.turns[i]!.prompt.trim();
			if (text) {
				preview = previewText(text);
				break;
			}
		}

		this.db
			.prepare(
				`INSERT INTO transcripts(id, kind, schema_version, session_id, cwd, leaf_entry_id, entry_count, message_count, created_at, updated_at)
				 VALUES (?, 'conversation', 1, ?, ?, NULL, 0, 0, ?, ?)
				 ON CONFLICT(id) DO NOTHING`,
			)
			.run(chat.id, chat.sessionId || chat.id, chat.cwd, chat.createdAt, chat.updatedAt);

		const manualTitle = this.manualTitles.get(chat.id);
		if (manualTitle !== undefined) chat.title = manualTitle;

		this.db
			.prepare(
				`INSERT INTO conversations(id, title, workspace_id, kind, model, permission, created_at, updated_at, preview, message_count, stats_json, acp_json)
				 VALUES (?, ?, ?, 'acp', ?, 'workspace', ?, ?, ?, ?, '{}', ?)
				 ON CONFLICT(id) DO UPDATE SET
				   title = excluded.title,
				   workspace_id = excluded.workspace_id,
				   model = excluded.model,
				   updated_at = excluded.updated_at,
				   preview = excluded.preview,
				   message_count = excluded.message_count,
				   acp_json = excluded.acp_json`,
			)
			.run(
				chat.id,
				chat.title,
				workspaceId,
				chat.model ?? null,
				chat.createdAt,
				chat.updatedAt,
				preview,
				chat.turns.length,
				JSON.stringify(meta),
			);

		const upsertTurn = this.db.prepare(
			`INSERT INTO acp_turns(
			   conversation_id, seq, id, status, prompt, output, thinking, tools_json, plan_json, usage_json, events_json,
			   stop_reason, error, result, reply_to_json, hops, delivery_mode, created_at, started_at, finished_at
			 ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(conversation_id, seq) DO UPDATE SET
			   id = excluded.id, status = excluded.status, prompt = excluded.prompt, output = excluded.output,
			   thinking = excluded.thinking, tools_json = excluded.tools_json, plan_json = excluded.plan_json,
			   usage_json = excluded.usage_json, events_json = excluded.events_json, stop_reason = excluded.stop_reason,
			   error = excluded.error, result = excluded.result, reply_to_json = excluded.reply_to_json,
			   hops = excluded.hops, delivery_mode = excluded.delivery_mode, started_at = excluded.started_at,
			   finished_at = excluded.finished_at`,
		);
		for (const turn of chat.turns) {
			upsertTurn.run(
				chat.id,
				turn.seq!,
				turn.id,
				turn.status,
				turn.prompt,
				turn.output,
				turn.thinking,
				JSON.stringify(turn.tools ?? []),
				turn.plan !== undefined ? JSON.stringify(turn.plan) : null,
				turn.usage !== undefined ? JSON.stringify(turn.usage) : null,
				JSON.stringify(turn.events ?? []),
				turn.stopReason ?? null,
				turn.error ?? null,
				turn.result ?? null,
				turn.replyTo ? JSON.stringify(turn.replyTo) : null,
				turn.hops ?? null,
				turn.deliveryMode ?? null,
				turn.createdAt,
				turn.startedAt ?? null,
				turn.finishedAt ?? null,
			);
		}

		const upsertApproval = this.db.prepare(
			`INSERT INTO acp_approvals(id, conversation_id, turn_id, session_id, title, tool_call_json, options_json, warning, status, response_json, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(id) DO UPDATE SET
			   status = excluded.status, response_json = excluded.response_json, options_json = excluded.options_json`,
		);
		for (const approval of chat.approvals) {
			upsertApproval.run(
				approval.id,
				chat.id,
				approval.turnId,
				approval.sessionId,
				approval.title,
				approval.toolCall !== undefined ? JSON.stringify(approval.toolCall) : null,
				JSON.stringify(approval.options ?? []),
				approval.warning ?? null,
				approval.status,
				approval.response !== undefined ? JSON.stringify(approval.response) : null,
				approval.createdAt,
			);
		}
	}

	getChatMeta(conversationId: string): { agent: string; title: string; cwd: string; sessionId?: string; model?: string; configOptions?: AcpTurnConfigOption[] } | null {
		const row = this.db.prepare("SELECT * FROM conversations WHERE id = ? AND kind = 'acp'").get(conversationId) as Record<string, unknown> | undefined;
		if (!row) return null;
		const m = safeJson<StoredAcpMeta>(row.acp_json, {});
		return {
			agent: m.agent || "claude",
			title: String(row.title ?? ""),
			cwd: m.cwd || "",
			...(m.sessionId ? { sessionId: m.sessionId } : {}),
			...(m.model || row.model ? { model: (m.model || row.model) as string } : {}),
			...(m.configOptions?.length ? { configOptions: m.configOptions as AcpTurnConfigOption[] } : {}),
		};
	}

	/** Keyset page of turns (ascending order) + approvals for those turns and all pending approvals. */
	getTurnPage(
		conversationId: string,
		options: { limit?: number; beforeSeq?: number | null; overlayTurns?: ChatTurnRecord[]; overlayApprovals?: ChatApprovalRecord[] } = {},
	): AcpTurnPageQuery {
		const limit = Math.max(1, Math.min(500, Math.floor(options.limit ?? 20)));
		const before = options.beforeSeq !== undefined && options.beforeSeq !== null ? Math.floor(options.beforeSeq) : null;
		const rows = this.db
			.prepare(
				`SELECT * FROM acp_turns
				 WHERE conversation_id = ? AND (? IS NULL OR seq < ?)
				 ORDER BY seq DESC LIMIT ?`,
			)
			.all(conversationId, before, before, limit + 1) as Array<Record<string, unknown>>;
		const hasMore = rows.length > limit;
		const slice = hasMore ? rows.slice(0, limit) : rows;
		const pageRows = [...slice].reverse();
		const turns = pageRows.map(rowToTurn).map(toTurnView);
		const hasEarlier = pageRows.length > 0
			? Boolean(this.db.prepare("SELECT 1 FROM acp_turns WHERE conversation_id = ? AND seq < ? LIMIT 1").get(conversationId, Number(pageRows[0]!.seq ?? 0)))
			: false;

		// Overlay live in-memory turns already on this page so streaming text is immediate, and append
		// genuinely newer turns (seq above the page tail) on the latest page. Never pull earlier pages' turns in.
		const liveTurns = options.overlayTurns ?? [];
		if (options.overlayTurns) {
			const byId = new Map(turns.map((t) => [t.id, t] as const));
			const pageMaxSeq = turns.length > 0 ? Math.max(...turns.map((t) => t.seq)) : 0;
			for (const lt of liveTurns) {
				const view = toTurnView(lt);
				if (byId.has(view.id)) {
					const idx = turns.findIndex((t) => t.id === view.id);
					if (idx >= 0) turns[idx] = view;
				} else if (before === null && view.seq > pageMaxSeq) {
					turns.push(view);
				}
			}
			turns.sort((a, b) => a.seq - b.seq);
		}

		const pageIds = new Set(turns.map((t) => t.id));
		const allApprovals = options.overlayApprovals
			? options.overlayApprovals
			: (this.db.prepare("SELECT * FROM acp_approvals WHERE conversation_id = ? ORDER BY created_at ASC").all(conversationId) as Array<Record<string, unknown>>).map(rowToApproval);
		const asView = (a: ChatApprovalRecord): AcpChatApprovalView => ({ ...a });
		const approvals = allApprovals.filter((a) => pageIds.has(a.turnId)).map(asView);
		const pendingApprovals = allApprovals.filter((a) => a.status === "pending").map(asView);

		const totalRow = this.db
			.prepare("SELECT COUNT(*) AS c FROM acp_turns WHERE conversation_id = ?")
			.get(conversationId) as { c: number };

		return {
			turns,
			hasEarlier,
			nextBeforeSeq: hasEarlier && pageRows.length > 0 ? Number(pageRows[0]!.seq) : null,
			totalTurns: Math.max(Number(totalRow?.c ?? 0), turns.length),
			approvals,
			pendingApprovals,
		};
	}

	/**
	 * One-time import of legacy `data/acp/chats.json` records not yet in `conversations`.
	 * Returns number of imported chats. The legacy file is renamed to `.migrated` afterwards.
	 */
	migrateLegacyChatsJson(homeDir: string): number {
		const file = resolve(homeDir, "chats.json");
		if (!existsSync(file)) return 0;
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(file, "utf8"));
		} catch {
			return 0;
		}
		if (!Array.isArray(parsed)) return 0;
		const existingIds = new Set(
			(this.db.prepare("SELECT id FROM conversations WHERE kind = 'acp'").all() as Array<{ id: string }>).map((r) => r.id),
		);
		const toImport: AcpChatRecord[] = [];
		const now = Date.now();
		for (const raw of parsed) {
			if (!raw || typeof raw !== "object") continue;
			const r = raw as Record<string, unknown>;
			if (typeof r.id !== "string" || existingIds.has(r.id)) continue;
			const turnsRaw = Array.isArray(r.turns) ? (r.turns as Array<Record<string, unknown>>) : [];
			const turns: ChatTurnRecord[] = [];
			for (const tr of turnsRaw) {
				if (!tr || typeof tr.id !== "string") continue;
				const turn: ChatTurnRecord = {
					id: String(tr.id),
					prompt: typeof tr.prompt === "string" ? tr.prompt : "",
					status: (typeof tr.status === "string" ? tr.status : "done") as ChatTurnRecord["status"],
					createdAt: typeof tr.createdAt === "number" ? tr.createdAt : now,
					output: typeof tr.output === "string" ? tr.output : "",
					thinking: typeof tr.thinking === "string" ? tr.thinking : "",
					tools: Array.isArray(tr.tools) ? (tr.tools as ChatTurnRecord["tools"]) : [],
					events: Array.isArray(tr.events) ? (tr.events as ChatTurnRecord["events"]) : [],
				};
				if (typeof tr.startedAt === "number") turn.startedAt = tr.startedAt;
				if (typeof tr.finishedAt === "number") turn.finishedAt = tr.finishedAt;
				if (tr.stopReason !== undefined) turn.stopReason = String(tr.stopReason);
				if (tr.error !== undefined) turn.error = String(tr.error);
				if (tr.result !== undefined) turn.result = String(tr.result);
				if (tr.plan !== undefined) turn.plan = tr.plan;
				if (tr.usage !== undefined) turn.usage = tr.usage;
				turns.push(turn);
			}
			turns.forEach((t, idx) => (t.seq = idx + 1));
			const cwd = typeof r.cwd === "string" && r.cwd ? r.cwd : process.cwd();
			const approvals: ChatApprovalRecord[] = Array.isArray(r.approvals)
				? (r.approvals.filter((a): a is Record<string, unknown> => Boolean(a) && typeof a === "object" && typeof a.id === "string") as unknown as ChatApprovalRecord[])
				: [];
			const chat: AcpChatRecord = {
				id: r.id,
				agent: typeof r.agent === "string" ? r.agent : "claude",
				title: typeof r.title === "string" && r.title ? r.title : "ACP 对话",
				cwd,
				createdAt: typeof r.createdAt === "number" ? r.createdAt : now,
				updatedAt: typeof r.updatedAt === "number" ? r.updatedAt : now,
				turns,
				approvals,
			};
			if (typeof r.workspaceId === "string" && r.workspaceId) chat.workspaceId = r.workspaceId;
			else chat.workspaceId = this.resolveWorkspaceForPath(cwd);
			if (typeof r.sessionId === "string") chat.sessionId = r.sessionId;
			if (typeof r.model === "string") chat.model = r.model;
			if (typeof r.originConversationId === "string") chat.originConversationId = r.originConversationId;
			if (typeof r.permissionPolicy === "string" && ["ask", "allow", "deny"].includes(r.permissionPolicy)) {
				chat.permissionPolicy = r.permissionPolicy as PermissionPolicy;
			}
			if (typeof r.timeoutMs === "number") chat.timeoutMs = r.timeoutMs;
			if (Array.isArray(r.configOptions)) chat.configOptions = r.configOptions as AcpChatRecord["configOptions"];
			// Migrate non-terminal statuses to error (worker no longer alive after restart).
			for (const t of chat.turns) {
				if (t.status === "queued" || t.status === "running") {
					t.status = "error";
					t.error = t.error ?? "service restarted before turn completed";
					t.finishedAt = t.finishedAt ?? now;
				}
			}
			for (const a of chat.approvals) {
				if (a.status === "pending") {
					a.status = "cancelled";
					a.response = { outcome: "cancelled" };
				}
			}
			toImport.push(chat);
			existingIds.add(chat.id);
		}
		this.saveChatsSync(toImport);
		try {
			let target = `${file}.migrated`;
			if (existsSync(target)) target = `${file}.migrated-${now}`;
			renameSync(file, target);
		} catch {}
		return toImport.length;
	}

	private saveChatsSync(chats: readonly AcpChatRecord[]): void {
		this.db.transaction(() => {
			for (const chat of chats) this.upsertChat(chat);
		});
	}
}
