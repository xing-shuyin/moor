import type { ConversationSummary, Workspace } from "@app/protocol";
import { t } from "./i18n";

/**
 * "Running conversation" list used by the next/previous running conversation shortcuts.
 *
 * ACP chats share `ConversationSummary` (`kind === 'acp'`) and live inside their project groups in the
 * sidebar, so ordering mirrors sidebar groups directly. Read-only ACP tasks are excluded.
 */

export type RunningTargetKind = "conversation" | "acpChat";

export interface RunningConversationTarget {
	kind: RunningTargetKind;
	id: string;
	title: string;
}

export type RunningSwitchDirection = "previous" | "next";

export interface RunningTargetsInput {
	workspaces: readonly Workspace[];
	conversations: readonly ConversationSummary[];
	/** The conversation currently selected in the main view (if any). */
	activeConversationId: string | null;
	/** True while the active main conversation is streaming (before server poll catches up). */
	activeStreaming: boolean;
}

export function collectRunningConversationTargets(input: RunningTargetsInput): RunningConversationTarget[] {
	const targets: RunningConversationTarget[] = [];
	const visibleWorkspaces = input.workspaces.filter((workspace) => !workspace.archivedAt);
	const activeConversations = input.conversations.filter((conversation) => !conversation.archivedAt);
	const isRunning = (conversation: ConversationSummary) =>
		Boolean(conversation.running) || (conversation.id === input.activeConversationId && input.activeStreaming);
	const pushConversation = (conversation: ConversationSummary) => {
		targets.push({
			kind: conversation.kind === "acp" ? "acpChat" : "conversation",
			id: conversation.id,
			title: conversation.title || (conversation.kind === "acp" ? t("files.running.acpConversation") : t("files.running.newConversation")),
		});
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
