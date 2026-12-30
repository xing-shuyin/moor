export type PermissionPolicy = "ask" | "deny" | "allow";

/** Profile-level adapters for agent-specific ACP quirks. */
export type AgentDialect = "antigravity";

export interface ProfileConfig {
	id: string;
	name?: string;
	command: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	permissionPolicy?: PermissionPolicy;
	/** Optional ACP auth method id to call after initialize when configured. */
	authMethodId?: string;
	maxConcurrent?: number;
	description?: string;
	/** Agent-specific normalization (e.g. "antigravity" for `agy acp`). */
	dialect?: AgentDialect;
}

export interface GatewayLimits {
	maxDepth: number;
	maxConcurrent: number;
	taskTimeoutMs: number;
	permissionTimeoutMs: number;
	maxOutputChars: number;
	maxEvents: number;
	retainTasks: number;
	waitMaxSec: number;
}

export interface GatewayConfig {
	host: string;
	port: number;
	token: string;
	cwd: string;
	profiles: ProfileConfig[];
	limits: GatewayLimits;
	delegateMcpEnabled: boolean;
}

export type TaskStatus = "queued" | "running" | "done" | "error" | "cancelled";

export interface ToolCallRecord {
	toolCallId: string;
	title: string;
	name?: string | null;
	kind?: string | null;
	status?: string | null;
	rawInput?: unknown;
	rawOutput?: unknown;
	content?: unknown;
	locations?: unknown;
	updatedAt?: number;
}

export interface TaskEvent {
	seq: number;
	at: number;
	kind: string;
	text?: string;
	toolCallId?: string;
	title?: string;
	status?: string;
	approvalId?: string;
	optionId?: string;
	raw?: unknown;
}

export interface TaskRecord {
	id: string;
	agent: string;
	prompt: string;
	cwd: string;
	status: TaskStatus;
	/** Requested model for session/new (applied before first prompt). */
	model?: string;
	parentTaskId?: string;
	depth: number;
	sessionId?: string;
	protocolVersion?: number;
	stopReason?: string;
	result?: string;
	error?: string;
	output: string;
	thinking: string;
	tools: ToolCallRecord[];
	plan?: unknown;
	usage?: unknown;
	events: TaskEvent[];
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	/** Internal only: never returned by HTTP/MCP public views or persisted. */
	delegateToken?: string;
}

export type PublicTask = Omit<TaskRecord, "delegateToken">;

export interface ApprovalOption {
	optionId: string;
	name: string;
	kind: string;
}

export interface ApprovalRecord {
	id: string;
	taskId: string;
	sessionId: string;
	title: string;
	toolCall?: unknown;
	options: ApprovalOption[];
	/** Agent-specific warning attached to the permission options (e.g. agy security warning). */
	warning?: string;
	createdAt: number;
	status: "pending" | "answered" | "cancelled" | "timeout";
	response?: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
}

export function publicTask(task: TaskRecord): PublicTask {
	const { delegateToken: _delegateToken, ...rest } = task;
	return rest;
}

// ---------------------------------------------------------------------------
// Independent ACP conversations (persistent worker per chat; no main-engine involvement)

/** One permission request inside an independent ACP chat turn. Mirrors ApprovalRecord with chat/turn ownership. */
export interface ChatApprovalRecord {
	id: string;
	chatId: string;
	turnId: string;
	sessionId: string;
	title: string;
	toolCall?: unknown;
	options: ApprovalOption[];
	/** Agent-specific warning attached to the permission options (e.g. agy security warning). */
	warning?: string;
	createdAt: number;
	status: "pending" | "answered" | "cancelled" | "timeout";
	response?: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
}

export type ChatReplyTarget =
	| { kind: "chat"; chatId: string }
	| { kind: "conversation"; conversationId: string };

export interface ChatPromptOptions {
	/** steer (default): interrupt a running turn with session/cancel and run this prompt next. queue: append after current turn. */
	mode?: "steer" | "queue";
	/** Where the agent's completed reply is automatically delivered. */
	replyTo?: ChatReplyTarget;
	hops?: number;
}

export interface ChatTurnRecord {
	id: string;
	/** Monotonic 1-based position assigned on first persistence (used for keyset paging). */
	seq?: number;
	prompt: string;
	status: TaskStatus;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	output: string;
	thinking: string;
	tools: ToolCallRecord[];
	plan?: unknown;
	usage?: unknown;
	events: TaskEvent[];
	stopReason?: string;
	error?: string;
	result?: string;
	replyTo?: ChatReplyTarget;
	hops?: number;
	deliveryMode?: "steer" | "queue";
}

/** One selectable value of an ACP session config option (model / effort / mode ...). */
export interface ChatConfigOptionValue {
	value: string;
	name: string;
	description?: string;
	/** Optional group label for grouped ACP select options (flattened for UIs). */
	group?: string;
}

/** Sanitized ACP `configOptions` entry advertised by the agent for the live session. */
export interface ChatConfigOption {
	id: string;
	name: string;
	description?: string;
	/** ACP semantic category: model, thought_level, speed, mode, model_config or custom. */
	category?: string;
	type: "select" | "boolean";
	currentValue: string | boolean;
	options?: ChatConfigOptionValue[];
}

export interface AcpChatRecord {
	id: string;
	agent: string;
	title: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
	/** Host project (workspace) this chat belongs to when listed alongside main conversations. */
	workspaceId?: string;
	/** Persisted per-chat permission policy override (survives restarts). */
	permissionPolicy?: PermissionPolicy;
	/** Persisted per-chat turn timeout override in ms (survives restarts). */
	timeoutMs?: number;
	/** Main conversation that spawned this chat (used by bridge tools to reach the main conversation). */
	originConversationId?: string;
	sessionId?: string;
	protocolVersion?: number;
	/** Requested model to apply before the first prompt of a new session. */
	model?: string;
	/** Latest session config options reported by the ACP agent (model / effort / mode ...). */
	configOptions?: ChatConfigOption[];
	turns: ChatTurnRecord[];
	approvals: ChatApprovalRecord[];
}

/** Derived status of an independent ACP chat (from its latest turn). */
export type AcpChatStatus = "idle" | TaskStatus;
