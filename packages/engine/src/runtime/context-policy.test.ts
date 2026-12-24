import { describe, expect, it } from "vitest";
import type { CoreMessage, CoreToolResultMessage } from "../transport/types.js";
import { applyContextPolicy, CLEARED_TOOL_RESULT_TEXT } from "./context-policy.js";

function toolResult(id: string, text: string, isError = false): CoreMessage {
	return {
		role: "tool_result",
		callId: id,
		toolName: "read",
		content: [{ type: "text", text }],
		isError,
		timestamp: 1,
	};
}

describe("applyContextPolicy", () => {
	it("microcompacts old non-error tool results and keeps recent + error results", () => {
		const messages: CoreMessage[] = [
			toolResult("1", "first"),
			toolResult("2", "failed", true),
			toolResult("3", "third"),
			toolResult("4", "fourth"),
		];
		const out = applyContextPolicy(messages, { microcompact: true, keepRecentToolResults: 2 });
		expect(out[0]).toMatchObject({ content: [{ type: "text", text: CLEARED_TOOL_RESULT_TEXT }] });
		expect(out[1]).toMatchObject({ content: [{ type: "text", text: "failed" }] });
		expect(out[2]).toMatchObject({ content: [{ type: "text", text: "third" }] });
		expect(out[3]).toMatchObject({ content: [{ type: "text", text: "fourth" }] });
		// Original messages are untouched (transcript stays complete).
		expect(messages[0]).toMatchObject({ content: [{ type: "text", text: "first" }] });
	});

	it("truncates oversized tool results with head/tail marker", () => {
		const big = "a".repeat(1000) + "TAIL";
		const out = applyContextPolicy([toolResult("1", big)], { toolResultMaxChars: 100 });
		const block = (out[0] as CoreToolResultMessage).content[0]!;
		const text = block.type === "text" ? block.text : "";
		expect(text).toContain("tool output truncated");
		expect(text.length).toBeLessThan(big.length);
		expect(text.endsWith("TAIL")).toBe(true);
	});

	it("does nothing when disabled", () => {
		const messages: CoreMessage[] = [toolResult("1", "x".repeat(500))];
		const out = applyContextPolicy(messages, { microcompact: false, toolResultMaxChars: 0 });
		expect(out[0]).toBe(messages[0]);
	});
});
