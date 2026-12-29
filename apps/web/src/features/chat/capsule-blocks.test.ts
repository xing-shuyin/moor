import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@app/protocol";
import type { MessageEntryRef } from "../../quiet";
import { buildCapsuleRenderItems, placeLiveCapsules } from "./capsule-blocks";

function entry(id: string, message: ChatMessage, stableKey?: string): MessageEntryRef {
	return { id, message, ...(stableKey ? { stableKey } : {}) };
}

const user = (id: string, text: string) => entry(id, { role: "user", content: text, timestamp: 1 });

const assistantStep = (id: string, callId: string, stableKey?: string) =>
	entry(
		id,
		{
			role: "assistant",
			content: [
				{ type: "thinking", thinking: "thinking" },
				{ type: "tool_call", callId, name: "read", args: {} },
			],
			stopReason: "tool_use",
			timestamp: 2,
		},
		stableKey,
	);

describe("capsule flow key stability", () => {
	it("keeps the same flow and capsule keys when a new assistant step arrives or is persisted", () => {
		const u = user("u1", "hello");
		const step1Live = assistantStep("live-1", "call_1");
		const before = buildCapsuleRenderItems([u, step1Live]);
		expect(before).toHaveLength(2);
		const flowBefore = before[1]!;
		expect(flowBefore.kind).toBe("assistant-flow");
		if (flowBefore.kind !== "assistant-flow") return;

		// Next step arrives while streaming: blocks are appended, existing keys and flow id stay intact.
		const step2Live = assistantStep("live-2", "call_2");
		const during = buildCapsuleRenderItems([u, step1Live, step2Live]);
		const flowDuring = during[1]!;
		expect(flowDuring.kind).toBe("assistant-flow");
		if (flowDuring.kind !== "assistant-flow") return;
		expect(flowDuring.id).toBe(flowBefore.id);
		expect(flowDuring.blocks[0]!.key).toBe(flowBefore.blocks[0]!.key);
		expect(flowDuring.blocks).toHaveLength(1);
		const capsDuring = flowDuring.blocks[0]!;
		if (capsDuring.kind !== "capsules") throw new Error("expected capsules");
		expect(capsDuring.sources).toHaveLength(4); // step1 thinking+call, step2 thinking+call

		// Refresh replaces the live entries with persisted server entries carrying the live stable keys.
		const step1Persisted = assistantStep("ent_1", "call_1", "live-1");
		const step2Persisted = assistantStep("ent_2", "call_2", "live-2");
		const after = buildCapsuleRenderItems([u, step1Persisted, step2Persisted]);
		const flowAfter = after[1]!;
		expect(flowAfter.kind).toBe("assistant-flow");
		if (flowAfter.kind !== "assistant-flow") return;
		expect(flowAfter.id).toBe(flowBefore.id);
		expect(flowAfter.blocks[0]!.key).toBe(flowBefore.blocks[0]!.key);
		const capsAfter = flowAfter.blocks[0]!;
		if (capsAfter.kind !== "capsules") throw new Error("expected capsules");
		expect(capsAfter.sources.map((s) => s.id)).toEqual(capsDuring.sources.map((s) => s.id));
	});
});

describe("placeLiveCapsules", () => {
	const thinking = { startedAt: 1 };
	const tool = { callId: "call_1", name: "bash", state: "running" as const };

	it("keeps the live thinking capsule in the flow once the step text starts streaming", () => {
		// 落盘后 thinking 胶囊和前面的胶囊在同一条流里、正文在流之后，
		// 所以正文流式输出期间不能把它挪到正文下面，否则落盘瞬间会再跳回去。
		const placed = placeLiveCapsules({ thinking, tools: [], hasText: true, flowAvailable: true });
		expect(placed.flow).toEqual({ thinking, tools: [] });
		expect(placed.rowThinking).toBeUndefined();
		expect(placed.rowTools).toBe(false);
	});

	it("keeps live tool capsules inline while the step has no text yet", () => {
		const placed = placeLiveCapsules({ thinking, tools: [tool], hasText: false, flowAvailable: true });
		expect(placed.flow).toEqual({ thinking, tools: [tool] });
		expect(placed.rowTools).toBe(false);
	});

	it("drops tool capsules started after the text into their own row", () => {
		const placed = placeLiveCapsules({ thinking, tools: [tool], hasText: true, flowAvailable: true });
		expect(placed.flow).toEqual({ thinking, tools: [] });
		expect(placed.rowThinking).toBeUndefined();
		expect(placed.rowTools).toBe(true);
	});

	it("falls back to the separate row when there is no capsule flow to follow", () => {
		const placed = placeLiveCapsules({ thinking, tools: [tool], hasText: false, flowAvailable: false });
		expect(placed.flow).toBeUndefined();
		expect(placed.rowThinking).toBe(thinking);
		expect(placed.rowTools).toBe(true);
	});

	it("returns nothing to render when nothing is live", () => {
		const placed = placeLiveCapsules<unknown, typeof tool>({ tools: [], hasText: false, flowAvailable: true });
		expect(placed.flow).toBeUndefined();
		expect(placed.rowThinking).toBeUndefined();
		expect(placed.rowTools).toBe(false);
	});
});
