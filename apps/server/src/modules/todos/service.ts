import type { TodoItem, TodoPriority, TodoStatus } from "@app/protocol";
import type { AppDatabase } from "../../infra/db/database.js";
import { newId } from "../../infra/ids.js";

export interface TodoInputItem {
	readonly id?: string;
	readonly content: string;
	readonly status?: TodoStatus;
	readonly priority?: TodoPriority;
}

/** Per-conversation task checklist written by the `todo_write` tool and shown above the composer. */
export class TodoService {
	constructor(private readonly db: AppDatabase) {}

	async get(conversationId: string): Promise<TodoItem[]> {
		const row = this.db.prepare("SELECT items_json FROM conversation_todos WHERE conversation_id = ?").get(conversationId) as
			| { items_json?: string }
			| undefined;
		if (!row?.items_json) return [];
		try {
			const parsed = JSON.parse(row.items_json) as unknown;
			return Array.isArray(parsed) ? (parsed as TodoItem[]) : [];
		} catch {
			return [];
		}
	}

	async set(conversationId: string, items: readonly TodoInputItem[]): Promise<TodoItem[]> {
		const todos: TodoItem[] = items.map((item) => ({
			id: item.id?.trim() || newId("td"),
			content: item.content.trim().slice(0, 500),
			status: item.status ?? "pending",
			...(item.priority ? { priority: item.priority } : {}),
		}));
		if (todos.length === 0) {
			this.db.prepare("DELETE FROM conversation_todos WHERE conversation_id = ?").run(conversationId);
		} else {
			const exists = Boolean(this.db.prepare("SELECT 1 AS ok FROM conversations WHERE id = ?").get(conversationId));
			if (!exists) return todos;
			this.db
				.prepare(
					`INSERT INTO conversation_todos(conversation_id, items_json, updated_at) VALUES (?, ?, ?)
					 ON CONFLICT(conversation_id) DO UPDATE SET items_json=excluded.items_json, updated_at=excluded.updated_at`,
				)
				.run(conversationId, JSON.stringify(todos), Date.now());
		}
		return todos;
	}

	async removeForConversation(conversationId: string): Promise<void> {
		this.db.prepare("DELETE FROM conversation_todos WHERE conversation_id = ?").run(conversationId);
	}
}
