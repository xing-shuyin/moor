import type { PromptHistoryEntry } from "@app/protocol";
import { api } from "../../api";
import type { ComposerRef } from "./composer-refs";

export type { PromptHistoryEntry } from "@app/protocol";

export const PROMPT_HISTORY_MAX = 100;

export function cloneComposerRefs(refs: readonly ComposerRef[]): ComposerRef[] {
	return refs.map((ref) => ({
		...ref,
		...(ref.ranges ? { ranges: ref.ranges.map((r) => ({ start: r.start, end: r.end })) } : {}),
	}));
}

function historyQuery(workspaceId?: string): string {
	const id = workspaceId?.trim();
	return id ? `?workspaceId=${encodeURIComponent(id)}` : "";
}

/** Load the workspace's submitted composer history from the server (never browser storage). */
export async function fetchPromptHistory(workspaceId?: string): Promise<PromptHistoryEntry[]> {
	const entries = await api.get<PromptHistoryEntry[]>(`/api/prompt-history${historyQuery(workspaceId)}`);
	return Array.isArray(entries) ? entries : [];
}

/** Append one submitted entry (text + references) on the server and return the updated list. */
export async function recordPromptHistory(
	workspaceId: string | undefined,
	text: string,
	refs: readonly ComposerRef[],
): Promise<PromptHistoryEntry[]> {
	const clean = text.trim();
	if (!clean) return fetchPromptHistory(workspaceId);
	const entries = await api.post<PromptHistoryEntry[]>("/api/prompt-history", {
		...(workspaceId?.trim() ? { workspaceId } : {}),
		text: clean,
		refs: refs.map((ref) => ({
			id: ref.id,
			kind: ref.kind,
			path: ref.path,
			label: ref.label,
			...(ref.ranges ? { ranges: ref.ranges.map((r) => ({ start: r.start, end: r.end })) } : {}),
		})),
	});
	return Array.isArray(entries) ? entries : [];
}

export async function clearPromptHistory(workspaceId?: string): Promise<void> {
	await api.del(`/api/prompt-history${historyQuery(workspaceId)}`);
}
