import type { ConversationSummary, Workspace } from "@app/protocol";

/**
 * "Running conversation" list used by the next/previous running conversation shortcuts.
 *
 * Targets mirror the sidebar order: independent ACP chats (top ACP section) first, then normal conversations
 * grouped by project in sidebar order, with conversations of removed projects in the trailing "其他" group.
 * Archived projects / conversations are skipped. Subagents and read-only ACP tasks are not top-level
 * conversations and are intentionally excluded.
 */

export type RunningTargetKind = "conversation" | "acpChat";

export interface RunningConversationTarget {
	kind: RunningTargetKind;
	id: string;
	title: string;
}

export type RunningSwitchDirection = "previous" | "next";

export interface RunningAcpChatLike {
	id: string;
	title: string;
	status: string;
}

export interface RunningTargetsInput {
	workspaces: readonly Workspace[];
	conversations: readonly ConversationSummary[];
	/** The normal conversation currently selected (if any). */
	activeConversationId: string | null;
	/** True while the active conversation is streaming (immediate, before the server poll catches up). */
	activeStreaming: boolean;
	acpChats: readonly RunningAcpChatLike[];
}

export function isRunningAcpChat(chat: Pick<RunningAcpChatLike, "status">): boolean {
	return chat.status === "running" || chat.status === "queued";
}

export function collectRunningConversationTargets(input: RunningTargetsInput): RunningConversationTarget[] {
	const targets: RunningConversationTarget[] = [];
	for (const chat of input.acpChats) {
		if (!isRunningAcpChat(chat)) continue;
		targets.push({ kind: "acpChat", id: chat.id, title: chat.title.trim() || "ACP 对话" });
	}

	const visibleWorkspaces = input.workspaces.filter((workspace) => !workspace.archivedAt);
	const activeConversations = input.conversations.filter((conversation) => !conversation.archivedAt);
	const isRunning = (conversation: ConversationSummary) =>
		Boolean(conversation.running) || (conversation.id === input.activeConversationId && input.activeStreaming);
	const pushConversation = (conversation: ConversationSummary) => {
		targets.push({ kind: "conversation", id: conversation.id, title: conversation.title || "新对话" });
	};

	for (const workspace of visibleWorkspaces) {
		for (const conversation of activeConversations) {
			if (conversation.workspaceId === workspace.id && isRunning(conversation)) pushConversation(conversation);
		}
	}
	const knownWorkspaceIds = new Set(input.workspaces.map((workspace) => workspace.id));
	for (const conversation of activeConversations) {
		if (!knownWorkspaceIds.has(conversation.workspaceId) && isRunning(conversation)) pushConversation(conversation);
	}
	return targets;
}

/**
 * Pick the previous/next target around `current`. Returns null when there is nowhere to go (no running targets,
 * or only the current target is running) so the caller can leave the key event untouched.
 */
export function pickRunningSwitchTarget(
	targets: readonly RunningConversationTarget[],
	current: Pick<RunningConversationTarget, "kind" | "id"> | null,
	direction: RunningSwitchDirection,
): RunningConversationTarget | null {
	if (targets.length === 0) return null;
	const index = current ? targets.findIndex((target) => target.kind === current.kind && target.id === current.id) : -1;
	if (index === -1) return direction === "next" ? targets[0]! : targets[targets.length - 1]!;
	if (targets.length === 1) return null;
	const step = direction === "next" ? 1 : -1;
	return targets[(index + step + targets.length) % targets.length]!;
}
