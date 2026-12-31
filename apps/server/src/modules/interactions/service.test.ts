import { describe, expect, it } from "vitest";
import type { ServerEvent } from "@app/protocol";
import { EventBus } from "../../infra/events.js";
import { HEADLESS_APPROVAL_REASON, HEADLESS_QUESTION_REASON, InteractionService } from "./service.js";

function setup() {
	const bus = new EventBus();
	const events: ServerEvent[] = [];
	bus.subscribe((event) => events.push(event));
	const interactions = new InteractionService(bus);
	const controller = new AbortController();
	return { interactions, events, controller, signal: controller.signal };
}

const question = { id: "q1", question: "选哪个？", options: [{ label: "A" }, { label: "B" }] };

describe("InteractionService", () => {
	it("publishes a pending question, resolves it with answers and emits the resolved view", async () => {
		const { interactions, events, signal } = setup();
		const promise = interactions.ask({ conversationId: "conv_1", callId: "call_1", questions: [question], signal, interactive: true });
		const pending = events[0] as Extract<ServerEvent, { channel: "interaction" }>;
		expect(pending.interaction.status).toBe("pending");
		expect(pending.interaction.kind).toBe("question");
		expect(interactions.pendingFor("conv_1")?.id).toBe(pending.interaction.id);

		const view = interactions.respond(pending.interaction.id, { answers: { q1: "A" } });
		expect(view.status).toBe("answered");
		const outcome = await promise;
		expect(outcome.cancelled).toBe(false);
		expect(outcome.answers).toEqual({ q1: "A" });
		expect(interactions.pendingFor("conv_1")).toBeNull();
		const resolved = events[1] as Extract<ServerEvent, { channel: "interaction" }>;
		expect(resolved.interaction.status).toBe("answered");
		expect(resolved.interaction.answers).toEqual({ q1: "A" });
	});

	it("cancels a pending question when the turn is aborted", async () => {
		const { interactions, events, controller, signal } = setup();
		const promise = interactions.ask({ conversationId: "conv_1", callId: "call_1", questions: [question], signal, interactive: true });
		const id = (events[0] as Extract<ServerEvent, { channel: "interaction" }>).interaction.id;
		controller.abort();
		const outcome = await promise;
		expect(outcome.cancelled).toBe(true);
		expect(interactions.pendingFor("conv_1")).toBeNull();
		expect(() => interactions.respond(id, { answers: { q1: "A" } })).toThrow();
	});

	it("lists every pending interaction oldest first and drops it once resolved", async () => {
		const { interactions, signal } = setup();
		const first = interactions.ask({ conversationId: "conv_1", callId: "c1", questions: [question], signal, interactive: true });
		const second = interactions.requestApproval({
			conversationId: "conv_2",
			callId: "c2",
			approval: { tool: "bash", command: "rm -rf build", reason: "删除目录", args: { command: "rm -rf build" } },
			signal,
			interactive: true,
		});
		const pending = interactions.listPending();
		expect(pending.map((view) => view.conversationId)).toEqual(["conv_1", "conv_2"]);
		expect(pending.map((view) => view.createdAt)).toEqual([...pending.map((view) => view.createdAt)].sort((a, b) => a - b));
		interactions.respond(pending[0]!.id, { answers: { q1: "A" } });
		expect(interactions.listPending().map((view) => view.conversationId)).toEqual(["conv_2"]);
		interactions.cancelAll();
		expect(interactions.listPending()).toEqual([]);
		await expect(first).resolves.toMatchObject({ answers: { q1: "A" } });
		await expect(second).resolves.toMatchObject({ approved: false });
	});

	it("auto-declines questions and approvals in headless (scheduled) runs", async () => {
		const { interactions, signal } = setup();
		const q = await interactions.ask({ conversationId: "c", callId: "x", questions: [question], signal, interactive: false });
		expect(q.cancelled).toBe(true);
		expect(q.reason).toBe(HEADLESS_QUESTION_REASON);
		const a = await interactions.requestApproval({
			conversationId: "c",
			callId: "y",
			approval: { tool: "bash", command: "rm -rf x", reason: "rm", args: { command: "rm -rf x" } },
			signal,
			interactive: false,
		});
		expect(a.approved).toBe(false);
		expect(a.reason).toBe(HEADLESS_APPROVAL_REASON);
	});

	it("handles approval requests: approve, deny and cancel", async () => {
		const { interactions, events, signal } = setup();
		const approval = { tool: "bash", command: "rm -rf build", reason: "删除目录", args: { command: "rm -rf build" } };
		const p1 = interactions.requestApproval({ conversationId: "conv_2", callId: "c1", approval, signal, interactive: true });
		const pending1 = (events[0] as Extract<ServerEvent, { channel: "interaction" }>).interaction;
		expect(pending1.kind).toBe("approval");
		expect(pending1.approval?.command).toBe("rm -rf build");
		expect(interactions.respond(pending1.id, { approve: true }).status).toBe("approved");
		expect((await p1).approved).toBe(true);

		const p2 = interactions.requestApproval({ conversationId: "conv_2", callId: "c2", approval, signal, interactive: true });
		const pending2 = (events[2] as Extract<ServerEvent, { channel: "interaction" }>).interaction;
		expect(interactions.respond(pending2.id, { approve: false }).status).toBe("denied");
		const denied = await p2;
		expect(denied.approved).toBe(false);
		expect(denied.reason).toContain("denied");

		const p3 = interactions.requestApproval({ conversationId: "conv_2", callId: "c3", approval, signal, interactive: true });
		interactions.cancelForConversation("conv_2");
		expect((await p3).approved).toBe(false);
	});
});
