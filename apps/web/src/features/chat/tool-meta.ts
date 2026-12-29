export type ToolTone = "exec" | "read" | "edit" | "search" | "code" | "agent" | "default";

export interface ToolVisual {
	readonly icon: string;
	readonly tone: ToolTone;
}

/**
 * Basic filesystem/shell tools intentionally keep their raw English names.
 * Every other built-in tool must have an explicit Chinese label in `TOOL_LABELS`
 * (guarded by `tool-meta.test.ts` against the engine's built-in tool descriptions).
 */
export const RAW_NAME_TOOLS: readonly string[] = ["read", "write", "edit", "ls", "grep", "find", "bash"];

/** Short Chinese labels for the collaboration / orchestration tools. */
export const TOOL_LABELS: Record<string, string> = {
	question: "提问",
	spawn_subagent: "子代理",
	cancel_subagent: "取消子代理",
	list_subagents: "子代理列表",
	wait_subagent: "等待子代理",
	list_models: "模型列表",
	list_conversations: "对话列表",
	read_conversation: "读取对话",
	send_to_conversation: "对话消息",
	reply_to_conversation: "回复会话来信",
	start_conversation: "新建对话",
	claim_files: "文件占用",
	skill: "技能",
	todo_write: "任务清单",
	bg_task: "后台任务",
	fetch: "网页读取",
	memory: "记忆",
	schedule_task: "定时任务",
	tool_search: "工具搜索",
	compact_context: "压缩上下文",
	codemode: "代码模式",
	go_to_definition: "跳转定义",
	find_references: "查找引用",
	get_diagnostics: "代码诊断",
	checkpoint: "快照回滚",
};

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
