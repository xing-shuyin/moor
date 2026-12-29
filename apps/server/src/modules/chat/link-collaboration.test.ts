import { describe, expect, it } from "vitest";
import { shouldAutoContinueInboxItem } from "./runtime.js";

describe("inbox auto-continue policy (paired replies vs incoming letters)", () => {
	const base = { linkAutoContinue: false, linkReplyAutoContinue: true, subagentAutoContinue: false };

	it("wakes the caller for paired replies (link_reply) even when incoming link letters are disabled", () => {
		expect(shouldAutoContinueInboxItem({ kind: "link_reply" }, base)).toBe(true);
		expect(shouldAutoContinueInboxItem({ kind: "link" }, base)).toBe(false);
	});

	it("leaves paired replies quiet only when linkReplyAutoContinue is explicitly disabled", () => {
		expect(shouldAutoContinueInboxItem({ kind: "link_reply" }, { ...base, linkReplyAutoContinue: false })).toBe(false);
	});

	it("still auto-continues subagent and incoming link items according to their own toggles", () => {
		expect(
			shouldAutoContinueInboxItem(
				{ kind: "subagent" },
				{ ...base, subagentAutoContinue: true },
			),
		).toBe(true);
		expect(
			shouldAutoContinueInboxItem({ kind: "link" }, { ...base, linkAutoContinue: true }),
		).toBe(true);
	});
});
