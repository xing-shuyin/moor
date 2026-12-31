import { describe, expect, it } from "vitest";
import type { ServerEvent } from "@app/protocol";
import { SERVER_EVENT_SCOPE, shouldDeliver } from "./delivery.js";

const chatEvent = { channel: "chat", conversationId: "conv-1", type: "turn_end", aborted: false, steps: 1 } as unknown as ServerEvent;
const interactionEvent = { channel: "interaction", conversationId: "conv-1", interaction: {} } as unknown as ServerEvent;
const linksEvent = { channel: "links", conversationId: "conv-1", type: "changed" } as unknown as ServerEvent;
const globalEvents = [
	{ channel: "magpie", type: "status_changed" },
	{ channel: "schedules", type: "changed" },
	{ channel: "auto", type: "changed", runId: "run-1" },
] as unknown as ServerEvent[];

describe("WebSocket event delivery scopes", () => {
	it("delivers conversation-scoped channels only to subscribers of that conversation", () => {
		const subscribed = new Set(["conv-1"]);
		const other = new Set(["conv-2"]);
		for (const event of [chatEvent, linksEvent]) {
			expect(shouldDeliver(event, subscribed)).toBe(true);
			expect(shouldDeliver(event, other)).toBe(false);
			expect(shouldDeliver(event, new Set())).toBe(false);
		}
	});

	it("broadcasts pending interactions so clients watching other conversations still hear them", () => {
		// Global question popup mode + "answered on another device" notices need every client to see them;
		// each client filters by conversation itself.
		expect(shouldDeliver(interactionEvent, new Set(["conv-2"]))).toBe(true);
		expect(shouldDeliver(interactionEvent, new Set())).toBe(true);
		expect(SERVER_EVENT_SCOPE.interaction).toBe("broadcast");
	});

	it("routes subagent events by parentConversationId", () => {
		const event = { channel: "subagent", parentConversationId: "parent-1", subagent: {} } as unknown as ServerEvent;
		expect(shouldDeliver(event, new Set(["parent-1"]))).toBe(true);
		expect(shouldDeliver(event, new Set(["child-1"]))).toBe(false);
		expect(shouldDeliver(event, new Set(["conv-1"]))).toBe(false);
	});

	it("broadcasts global channels to every client", () => {
		for (const event of globalEvents) {
			expect(shouldDeliver(event, new Set())).toBe(true);
			expect(shouldDeliver(event, new Set(["anything"]))).toBe(true);
		}
	});

	it("classifies every current channel", () => {
		expect(Object.keys(SERVER_EVENT_SCOPE).sort()).toEqual([
			"auto",
			"chat",
			"conversations",
			"interaction",
			"links",
			"magpie",
			"plugin",
			"schedules",
			"subagent",
			"update",
		]);
	});
});
