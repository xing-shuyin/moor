import type { AssistantMessage, ChatEventPayload } from "@app/protocol";
import type { AgentSession } from "@app/engine";

export type EngineEvent = Parameters<Parameters<AgentSession["subscribe"]>[0]>[0];

/** Auxiliary text blocks injected for the model (`<vision-bridge>`, `<file .../>`, ...) are not human prose. */
const AUX_USER_TEXT_RE = /^\s*<(?:vision-bridge|file\s|image\s|attachment\s)/;

export function userMessageText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter(
			(b): b is { type: "text"; text: string } =>
				Boolean(b) && b.type === "text" && typeof b.text === "string" && !AUX_USER_TEXT_RE.test(b.text),
		)
		.map((b) => b.text)
		.join("\n");
}

export function textOf(message: { content: readonly { type: string; text?: string }[] }): string {
	return message.content
		.filter((b) => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text!)
		.join("\n");
}

export function mapTurnEvent(event: EngineEvent): ChatEventPayload | null {
	switch (event.type) {
		case "turn_start":
			return { type: "turn_start", step: event.step };
		case "text_delta":
			return { type: "text_delta", delta: event.delta };
		case "thinking_delta":
			return { type: "thinking_delta", delta: event.delta };
		case "tool_call_delta":
			return { type: "tool_call_delta", callId: event.callId, name: event.name, delta: event.delta };
		case "tool_exec_start":
			return { type: "tool_exec_start", callId: event.callId, name: event.name, args: event.args };
		case "tool_exec_end":
			return {
				type: "tool_exec_end",
				callId: event.callId,
				name: event.name,
				content: event.result.content as unknown as Extract<ChatEventPayload, { type: "tool_exec_end" }>["content"],
				isError: Boolean(event.result.isError),
			};
		case "assistant_message":
			return { type: "assistant_message", message: event.message as unknown as AssistantMessage };
		case "model_retry":
			return {
				type: "model_retry",
				attempt: event.attempt,
				maxRetries: event.maxRetries,
				delayMs: event.delayMs,
				errorMessage: event.errorMessage,
			};
		case "turn_end":
			return {
				type: "turn_end",
				aborted: event.aborted,
				steps: event.steps,
				...(event.finalMessage?.stopReason === "error" && event.finalMessage.errorMessage
					? { error: event.finalMessage.errorMessage }
					: {}),
			};
		default:
			return null;
	}
}
