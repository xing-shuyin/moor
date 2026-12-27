import type { ChatMessage } from "@app/protocol";

/**
 * Whether the conversation looks like it can resume an interrupted/failed turn
 * from its current transcript without sending a new user prompt.
 */
export function canContinueTurn<T extends { readonly message: ChatMessage }>(
	entries: readonly T[],
	lastTurnAborted: boolean,
): boolean {
	if (lastTurnAborted) return true;
	const answered = new Set<string>();
	for (let i = entries.length - 1; i >= 0; i--) {
		const message = entries[i]?.message;
		if (!message) continue;
		if (message.role === "tool_result") {
			answered.add(message.callId);
			continue;
		}
		if (message.role === "assistant") {
			if (message.stopReason === "aborted" || message.stopReason === "error") return true;
			const calls = message.content.filter((block) => block.type === "tool_call");
			if (calls.length === 0) return false;
			return calls.some((block) => block.type === "tool_call" && !answered.has(block.callId));
		}
		// Last non-tool message is user or system: only continue when explicitly flagged aborted.
		return false;
	}
	return false;
}
