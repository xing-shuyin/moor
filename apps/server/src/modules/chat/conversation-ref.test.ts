import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@app/protocol";
import { conversationMessageText, extractConversationRefIds } from "./runtime.js";

describe("conversation references (@conv:<id>)", () => {
	it("extractConversationRefIds dedupes and preserves order", () => {
		expect(extractConversationRefIds("看 @`conv:c1` 和 @conv:c2 还有 @conv:c1")).toEqual(["c1", "c2"]);
		expect(extractConversationRefIds("没有对话引用 @src/a.ts")).toEqual([]);
	});

	it("conversationMessageText extracts text blocks only", () => {
		const msg = {
			role: "user",
			content: [{ type: "text", text: "第一段" }, { type: "text", text: "第二段" }],
			timestamp: 1,
		} as unknown as ChatMessage;
		expect(conversationMessageText(msg)).toBe("第一段\n第二段");
	});
});
