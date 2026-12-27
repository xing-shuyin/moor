import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@app/protocol";
import { canContinueTurn } from "./continue-turn";

const user = (text: string): ChatMessage => ({ role: "user", content: text, timestamp: 1 });
const assistant = (stopReason: string, content: ChatMessage extends never ? never : Array<{ type: "text"; text: string } | { type: "tool_call"; callId: string; name: string; args: Record<string, never> }> = [{ type: "text", text: "ok" }]): ChatMessage =>
	({ role: "assistant", content, stopReason, timestamp: 2 }) as ChatMessage;

describe("canContinueTurn", () => {
	it("is true for aborted or errored assistant tail", () => {
		expect(canContinueTurn([{ message: user("hi") }, { message: assistant("aborted") }], false)).toBe(true);
		expect(canContinueTurn([{ message: user("hi") }, { message: assistant("error") }], false)).toBe(true);
	});

	it("is false after a normal stop or plain user message unless flagged aborted", () => {
		expect(canContinueTurn([{ message: user("hi") }, { message: assistant("stop") }], false)).toBe(false);
		expect(canContinueTurn([{ message: user("hi") }], false)).toBe(false);
		expect(canContinueTurn([{ message: user("hi") }], true)).toBe(true);
	});

	it("detects unanswered tool calls after interruption", () => {
		const a = assistant("tool_use", [
			{ type: "tool_call", callId: "c1", name: "echo", args: {} },
			{ type: "tool_call", callId: "c2", name: "echo", args: {} },
		]);
		expect(canContinueTurn([{ message: user("hi") }, { message: a }], false)).toBe(true);
		const toolResult = { role: "tool_result" as const, callId: "c1", toolName: "echo", content: [{ type: "text" as const, text: "ok" }], isError: false, timestamp: 3 };
		const toolResult2 = { ...toolResult, callId: "c2" };
		expect(canContinueTurn([{ message: user("hi") }, { message: a }, { message: toolResult }, { message: toolResult2 }], false)).toBe(false);
	});
});
