import type { InboxItem, InboxItemKind } from "@app/protocol";
import type { AppDatabase } from "../../infra/db/database.js";
import { newId } from "../../infra/ids.js";

export interface AddInboxInput {
	readonly conversationId: string;
	readonly kind: InboxItemKind;
	readonly title: string;
	/** Full notice text injected into the conversation when delivered. */
	readonly body: string;
	readonly sourceId?: string;
}

const MAX_ITEMS = 400;

function rowToItem(row: Record<string, unknown>): InboxItem {
	return {
		id: String(row.id),
		conversationId: String(row.conversation_id ?? ""),
		kind: String(row.kind ?? "subagent") as InboxItemKind,
		title: String(row.title ?? ""),
		body: String(row.body ?? ""),
		...(typeof row.source_id === "string" && row.source_id ? { sourceId: row.source_id } : {}),
		createdAt: Number(row.created_at ?? 0),
		...(row.delivered_at !== null && row.delivered_at !== undefined ? { deliveredAt: Number(row.delivered_at) } : {}),
	};
}

/** Per-conversation inbox for asynchronous agent notifications (background subagent completions and link replies). */
export class InboxService {
	constructor(private readonly db: AppDatabase) {}

	async add(input: AddInboxInput): Promise<InboxItem> {
		const item: InboxItem = {
			id: newId("inb"),
			conversationId: input.conversationId,
			kind: input.kind,
			title: input.title,
			body: input.body,
			...(input.sourceId ? { sourceId: input.sourceId } : {}),
			createdAt: Date.now(),
		};
		this.db.transaction(() => {
			const exists = Boolean(this.db.prepare("SELECT 1 AS ok FROM conversations WHERE id = ?").get(input.conversationId));
			if (!exists) return;
			this.db
				.prepare(
					`INSERT INTO inbox_items(id, conversation_id, kind, title, body, source_id, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
				)
				.run(item.id, item.conversationId, item.kind, item.title, item.body, item.sourceId ?? null, item.createdAt);
			this.db
				.prepare(
					`DELETE FROM inbox_items WHERE id IN (SELECT id FROM inbox_items ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)`,
				)
				.run(MAX_ITEMS);
		});
		return item;
	}

	async undelivered(conversationId: string): Promise<InboxItem[]> {
		const rows = this.db
			.prepare("SELECT * FROM inbox_items WHERE conversation_id = ? AND delivered_at IS NULL ORDER BY created_at ASC, rowid ASC")
			.all(conversationId) as Array<Record<string, unknown>>;
		return rows.map(rowToItem);
	}

	async markDelivered(ids: readonly string[]): Promise<InboxItem[]> {
		if (ids.length === 0) return [];
		const now = Date.now();
		const delivered: InboxItem[] = [];
		this.db.transaction(() => {
			const select = this.db.prepare("SELECT * FROM inbox_items WHERE id = ?");
			const update = this.db.prepare("UPDATE inbox_items SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL");
			for (const id of ids) {
				const row = select.get(id) as Record<string, unknown> | undefined;
				if (!row || row.delivered_at !== null) continue;
				update.run(now, id);
				delivered.push(rowToItem({ ...row, delivered_at: now }));
			}
		});
		return delivered;
	}

	/** Undelivered counts per conversation (drives sidebar unread badges). */
	async counts(): Promise<Record<string, number>> {
		const rows = this.db
			.prepare("SELECT conversation_id, COUNT(*) AS c FROM inbox_items WHERE delivered_at IS NULL GROUP BY conversation_id")
			.all() as Array<{ conversation_id: string; c: number }>;
		const counts: Record<string, number> = {};
		for (const row of rows) counts[String(row.conversation_id)] = Number(row.c ?? 0);
		return counts;
	}

	async removeForConversation(conversationId: string): Promise<void> {
		this.db.prepare("DELETE FROM inbox_items WHERE conversation_id = ?").run(conversationId);
	}
}
