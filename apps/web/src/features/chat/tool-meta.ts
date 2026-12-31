import type { MessageKey } from "./../../i18n";
import { hasMessage, t as i18nT } from "../../i18n";

export type ToolTone = "exec" | "read" | "edit" | "search" | "code" | "agent" | "default";

export interface ToolVisual {
	readonly icon: string;
	readonly tone: ToolTone;
}

/**
 * Basic filesystem/shell tools intentionally keep their raw English names.
 * Every other built-in tool must have an explicit localized label in `TOOL_LABELS`
 * (guarded by `tool-meta.test.ts` against the engine's built-in tool descriptions).
 */
export const RAW_NAME_TOOLS: readonly string[] = ["read", "write", "edit", "ls", "grep", "find", "bash"];

/** Tool names that have a localized label in TOOL_LABELS. */
const LABELLED_TOOLS = new Set<string>([
	"question",
	"spawn_subagent",
	"cancel_subagent",
	"list_subagents",
	"wait_subagent",
	"list_models",
	"list_conversations",
	"read_conversation",
	"send_to_conversation",
	"reply_to_conversation",
	"start_conversation",
	"claim_files",
	"skill",
	"todo_write",
	"bg_task",
	"fetch",
	"memory",
	"schedule_task",
	"tool_search",
	"compact_context",
	"codemode",
	"go_to_definition",
	"find_references",
	"get_diagnostics",
	"checkpoint",
]);

/** Short localized labels for the collaboration / orchestration tools (resolved dynamically). */
export const TOOL_LABELS: Record<string, string> = new Proxy({} as Record<string, string>, {
	get: (_, key) => {
		if (typeof key !== "string" || !LABELLED_TOOLS.has(key)) return undefined;
		const msgKey = `tool.label.${key}`;
		return hasMessage(msgKey) ? i18nT((msgKey) as MessageKey) : undefined;
	},
	has: (_, key) => typeof key === "string" && LABELLED_TOOLS.has(key),
	ownKeys: () => [...LABELLED_TOOLS],
	getOwnPropertyDescriptor: (_, key) =>
		typeof key === "string" && LABELLED_TOOLS.has(key)
			? { configurable: true, enumerable: true, value: i18nT((`tool.label.${key}`) as MessageKey) }
			: undefined,
});

export function toolDisplayName(name: string): string {
	return TOOL_LABELS[name] ?? name;
}

/** Icon + tone per tool (mirrors the capsule tone table: exec / read / edit / search / code / agent). */
export const TOOL_VISUALS: Record<string, ToolVisual> = {
	bash: { icon: "terminal", tone: "exec" },
	shell: { icon: "terminal", tone: "exec" },
	exec: { icon: "terminal", tone: "exec" },
	terminal: { icon: "terminal", tone: "exec" },
	bg_task: { icon: "terminal", tone: "exec" },
	read: { icon: "file-text", tone: "read" },
	view_image: { icon: "file-text", tone: "read" },
	skill: { icon: "file-text", tone: "read" },
	ls: { icon: "folder", tone: "read" },
	grep: { icon: "search", tone: "search" },
	find: { icon: "search", tone: "search" },
	write: { icon: "file-plus", tone: "edit" },
	edit: { icon: "edit", tone: "edit" },
	patch: { icon: "edit", tone: "edit" },
	apply_patch: { icon: "edit", tone: "edit" },
	codemode: { icon: "code", tone: "code" },
	go_to_definition: { icon: "search", tone: "read" },
	find_references: { icon: "search", tone: "search" },
	get_diagnostics: { icon: "code", tone: "code" },
	checkpoint: { icon: "layers", tone: "edit" },
	eval: { icon: "code", tone: "code" },
	subagent: { icon: "layers", tone: "agent" },
	delegate_task: { icon: "layers", tone: "agent" },
	spawn_subagent: { icon: "layers", tone: "agent" },
	cancel_subagent: { icon: "layers", tone: "agent" },
	list_subagents: { icon: "layers", tone: "agent" },
	wait_subagent: { icon: "layers", tone: "agent" },
	question: { icon: "help", tone: "default" },
	list_models: { icon: "cpu", tone: "default" },
	list_conversations: { icon: "chat", tone: "read" },
	read_conversation: { icon: "chat", tone: "read" },
	send_to_conversation: { icon: "link", tone: "agent" },
	reply_to_conversation: { icon: "link", tone: "agent" },
	start_conversation: { icon: "link", tone: "agent" },
	claim_files: { icon: "lock", tone: "read" },
	schedule_task: { icon: "clock", tone: "agent" },
	todo_write: { icon: "list", tone: "read" },
	fetch: { icon: "globe", tone: "read" },
	memory: { icon: "bookmark", tone: "read" },
	tool_search: { icon: "search", tone: "read" },
	compact_context: { icon: "archive", tone: "read" },
};

export function toolVisual(name: string): ToolVisual {
	return TOOL_VISUALS[name] ?? { icon: "terminal", tone: "default" };
}
