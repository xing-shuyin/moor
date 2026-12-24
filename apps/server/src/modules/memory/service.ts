import type { AppDatabase } from "../../infra/db/database.js";
import type { PromptSection } from "../prompts/index.js";

type MemoryMap = Record<string, string>;

const MAX_MEMORY_CHARS = 20_000;

/** Persistent agent memory: `global` notes shared by every conversation, and `workspace:<id>` notes for one project. */
export class MemoryService {
	constructor(private readonly db: AppDatabase) {}

	private key(scope: "global" | "workspace", workspaceId: string | undefined): string {
		return scope === "global" ? "global" : `workspace:${workspaceId ?? ""}`;
	}

	private readOne(key: string): string {
		const row = this.db.prepare("SELECT content FROM memories WHERE scope_key = ?").get(key) as { content?: string } | undefined;
		return typeof row?.content === "string" ? row.content : "";
	}

	private writeOne(key: string, content: string): void {
		if (content) {
			this.db
				.prepare(
					"INSERT INTO memories(scope_key, content, updated_at) VALUES (?, ?, ?) ON CONFLICT(scope_key) DO UPDATE SET content=excluded.content, updated_at=excluded.updated_at",
				)
				.run(key, content, Date.now());
		} else {
			this.db.prepare("DELETE FROM memories WHERE scope_key = ?").run(key);
		}
	}

	async read(scope: "global" | "workspace", workspaceId: string | undefined): Promise<string> {
		return this.readOne(this.key(scope, workspaceId));
	}

	async write(scope: "global" | "workspace", workspaceId: string | undefined, content: string): Promise<string> {
		const trimmed = content.trim().slice(0, MAX_MEMORY_CHARS);
		this.writeOne(this.key(scope, workspaceId), trimmed);
		return trimmed;
	}

	async append(scope: "global" | "workspace", workspaceId: string | undefined, content: string): Promise<string> {
		const key = this.key(scope, workspaceId);
		const addition = content.trim().slice(0, MAX_MEMORY_CHARS);
		const existing = this.readOne(key).trim();
		const result = (existing ? `${existing}\n${addition}` : addition).slice(-MAX_MEMORY_CHARS);
		this.writeOne(key, result);
		return result;
	}

	async list(workspaceId: string | undefined): Promise<{ global: string; workspace: string }> {
		return { global: this.readOne("global"), workspace: this.readOne(`workspace:${workspaceId ?? ""}`) };
	}

	/** Prompt sections for global + workspace memory (empty when nothing is stored). */
	async sections(workspaceId: string | undefined): Promise<PromptSection[]> {
		const { global, workspace } = await this.list(workspaceId);
		const sections: PromptSection[] = [];
		if (global.trim()) {
			sections.push({
				id: "memory-global",
				title: "长期记忆（全局）",
				priority: 104,
				content: `## Persistent memory (global)\nFacts and preferences remembered from earlier conversations (manage with the \`memory\` tool):\n${global.trim()}`,
			});
		}
		if (workspace.trim()) {
			sections.push({
				id: "memory-workspace",
				title: "长期记忆（当前工作区）",
				priority: 105,
				content: `## Persistent memory (this workspace)\nProject facts remembered from earlier conversations (manage with the \`memory\` tool):\n${workspace.trim()}`,
			});
		}
		return sections;
	}

	async all(): Promise<MemoryMap> {
		const rows = this.db.prepare("SELECT scope_key, content FROM memories").all() as Array<{ scope_key: string; content: string }>;
		const map: MemoryMap = {};
		for (const row of rows) map[String(row.scope_key)] = String(row.content ?? "");
		return map;
	}
}
