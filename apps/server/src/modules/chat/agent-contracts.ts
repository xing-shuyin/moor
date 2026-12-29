import type { ConversationPermission } from "@app/protocol";
import type {
	ConversationLinkListInput,
	ConversationLinkReadInput,
	ConversationLinkSendInput,
	ConversationLinkStartInput,
	ModelRef,
	SubagentSpawnInput,
	ThinkingLevel,
	ToolResult,
} from "@app/engine";

/** Who is calling a subagent tool and in which context (bound per turn host / per subagent session). */
export interface SubagentCallerContext {
	/** Root conversation that owns the UI, persistence and the subagent tree. */
	readonly rootConversationId: string;
	/** Conversation used for workspace / model resolution (always the root conversation today). */
	readonly conversationId: string;
	/** Direct parent subagent run id when called from inside a subagent. */
	readonly parentSubagentId?: string;
	readonly parentCallId: string;
	/** 0 = main conversation, 1 = first-level subagent, ... */
	readonly depth: number;
	readonly workspaceId: string;
	readonly model: ModelRef;
	readonly thinkingLevel?: ThinkingLevel;
	/** Permission mode of the parent conversation (subagents inherit it; `readOnly: true` clamps to readonly). */
	readonly permission?: ConversationPermission;
	readonly interactive: boolean;
}

export interface SubagentFacade {
	spawn(input: SubagentSpawnInput, caller: SubagentCallerContext, signal: AbortSignal | undefined): Promise<ToolResult>;
	cancel(sessionId: string, caller: SubagentCallerContext): Promise<ToolResult>;
	list(filter: { status?: "running" | "done" | "all" }, caller: SubagentCallerContext): Promise<ToolResult>;
	wait(sessionId: string, timeoutMs: number, caller: SubagentCallerContext, signal: AbortSignal): Promise<ToolResult>;
}

export interface LinkCallerContext {
	readonly conversationId: string;
	/** Hop count a letter sent from this turn would carry (0 for a normal user turn). */
	readonly hop: number;
	readonly interactive: boolean;
}

export interface ConversationLinkFacade {
	reply?(input: { letterId: string; reply: string; status?: "answered" | "partial" | "declined" }, caller: LinkCallerContext): Promise<ToolResult>;
	list(input: ConversationLinkListInput, caller: LinkCallerContext): Promise<ToolResult>;
	read(input: ConversationLinkReadInput, caller: LinkCallerContext): Promise<ToolResult>;
	send(input: ConversationLinkSendInput, caller: LinkCallerContext, signal: AbortSignal): Promise<ToolResult>;
	start(input: ConversationLinkStartInput, caller: LinkCallerContext, signal: AbortSignal): Promise<ToolResult>;
}
