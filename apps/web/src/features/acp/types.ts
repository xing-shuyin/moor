/**
 * Local DTOs for the independent ACP sidebar, read-only task viewer and independent ACP chats.
 * Intentionally not imported from @app/protocol: this feature only talks to /api/acp/* over HTTP.
 */

export type AcpTaskStatus = "queued" | "running" | "done" | "error" | "cancelled";

export interface AcpTaskSummary {
	id: string;
	agent: string;
	status: AcpTaskStatus;
	parentTaskId?: string;
	depth: number;
	promptPreview: string;
	resultPreview: string;
	cwd: string;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	sessionId?: string;
	stopReason?: string;
	error?: string;
	eventCount: number;
	toolCount: number;
	pendingApprovalCount: number;
}

export interface AcpToolCallRecord {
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

export interface AcpTaskEvent {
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

export interface AcpTaskDetail {
	id: string;
	agent: string;
	prompt: string;
	cwd: string;
	status: AcpTaskStatus;
	parentTaskId?: string;
	depth: number;
	sessionId?: string;
	protocolVersion?: number;
	stopReason?: string;
	result?: string;
	error?: string;
	output: string;
	thinking: string;
	tools: AcpToolCallRecord[];
	plan?: unknown;
	usage?: unknown;
	events: AcpTaskEvent[];
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
}

export interface AcpApprovalOption {
	optionId: string;
	name: string;
	kind: string;
}

export interface AcpApproval {
	id: string;
	taskId: string;
	sessionId: string;
	title: string;
	toolCall?: unknown;
	options: AcpApprovalOption[];
	warning?: string;
	createdAt: number;
	status: "pending" | "answered" | "cancelled" | "timeout";
	response?: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
}

export interface AcpTaskListResponse {
	tasks: AcpTaskSummary[];
}

export interface AcpTaskDetailResponse {
	task: AcpTaskDetail;
	approvals: AcpApproval[];
	children: AcpTaskSummary[];
}

// ---------------------------------------------------------------------------
// Independent ACP chats (multi-turn, persistent agent session; not part of main App conversations)

export type AcpChatStatus = "idle" | AcpTaskStatus;

export interface AcpChatTurn {
	id: string;
	prompt: string;
	status: AcpTaskStatus;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	output: string;
	thinking: string;
	tools: AcpToolCallRecord[];
	plan?: unknown;
	usage?: unknown;
	events: AcpTaskEvent[];
	stopReason?: string;
	error?: string;
	result?: string;
}

export interface AcpChatApproval {
	id: string;
	chatId: string;
	turnId: string;
	sessionId: string;
	title: string;
	toolCall?: unknown;
	options: AcpApprovalOption[];
	warning?: string;
	createdAt: number;
	status: "pending" | "answered" | "cancelled" | "timeout";
	response?: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
}

export interface AcpChatConfigOptionValue {
	value: string;
	name: string;
	description?: string;
	group?: string;
}

export interface AcpChatConfigOption {
	id: string;
	name: string;
	description?: string;
	category?: string;
	type: "select" | "boolean";
	currentValue: string | boolean;
	options?: AcpChatConfigOptionValue[];
}

export interface AcpChatRecord {
	id: string;
	agent: string;
	title: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
	sessionId?: string;
	protocolVersion?: number;
	model?: string;
	configOptions?: AcpChatConfigOption[];
	turns: AcpChatTurn[];
	approvals: AcpChatApproval[];
}

export interface AcpMagpieModel {
	id: string;
	name: string;
	provider: string;
	free?: boolean;
}

export interface AcpMagpieAgentResponse {
	supported: boolean;
	agent: string;
	currentModel: string | null;
	models: AcpMagpieModel[];
}

export interface AcpChatSummary {
	id: string;
	agent: string;
	title: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
	status: AcpChatStatus;
	preview: string;
	turnCount: number;
	pendingApprovalCount: number;
	sessionId?: string;
}

export interface AcpChatListResponse {
	chats: AcpChatSummary[];
}

export interface AcpChatDetailResponse {
	chat: AcpChatRecord;
}

export interface AcpAgentOption {
	id: string;
	name: string;
	description?: string;
	permissionPolicy?: "ask" | "deny" | "allow";
	maxConcurrent?: number;
	cwd?: string;
	authMethodId?: string;
	dialect?: string;
}

export interface AcpAgentListResponse {
	agents: AcpAgentOption[];
}

/** What the main column currently shows when the ACP view is active (null = normal chat). */
export type AcpOpenTarget =
	| { kind: "task"; id: string }
	| { kind: "chat"; id: string }
	/** Blank new ACP chat for one chosen engine (the conversation is created on first send). */
	| { kind: "new"; agent: string };

export function acpTargetMatchesTask(target: AcpOpenTarget | null | undefined, taskId: string): boolean {
	return Boolean(target && target.kind === "task" && target.id === taskId);
}

export function acpTargetMatchesChat(target: AcpOpenTarget | null | undefined, chatId: string): boolean {
	return Boolean(target && target.kind === "chat" && target.id === chatId);
}
