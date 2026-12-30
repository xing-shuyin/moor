/**
 * DTOs for the ACP read-only task viewer and ACP chat controls.
 * Chat turn / approval / pagination types are unified with the main protocol (`@app/protocol`).
 */
import type {
	AcpApprovalOption as ProtoAcpApprovalOption,
	AcpChatApprovalView,
	AcpTurnConfigOption,
	AcpTurnEvent,
	AcpToolCallRecord,
	AcpTurnStatus,
	AcpTurnView,
} from "@app/protocol";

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

export type { AcpToolCallRecord };

export type AcpTaskEvent = AcpTurnEvent;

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

export type AcpApprovalOption = ProtoAcpApprovalOption;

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
// ACP chats (unified turn/approval types from @app/protocol; metadata rows live in `conversations`)

export type AcpChatStatus = "idle" | AcpTaskStatus;
export type AcpChatTurn = AcpTurnView & { seq?: number };
export type AcpChatApproval = AcpChatApprovalView;
export type AcpChatConfigOption = AcpTurnConfigOption;
export type { AcpTurnStatus };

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
