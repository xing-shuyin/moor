import { describe, expect, it } from "vitest";
import type { ConversationSummary, Workspace } from "@app/protocol";
import { collectRunningConversationTargets, pickRunningSwitchTarget, type RunningConversationTarget } from "./running-conversations";

function workspace(id: string, extra: Partial<Workspace> = {}): Workspace {
	return { id, name: id, kind: "local", path: `D:/${id}`, createdAt: 1, ...extra };
}

function conversation(id: string, workspaceId: string, extra: Partial<ConversationSummary> = {}): ConversationSummary {
	return {
		id,
		title: id,
		workspaceId,
		model: null,
		createdAt: 1,
		updatedAt: 1,
		preview: "",
		messageCount: 0,
		...extra,
	};
}

describe("collectRunningConversationTargets", () => {
	it("orders running ACP chats first, then conversations by sidebar project/group order", () => {
		const targets = collectRunningConversationTargets({
			workspaces: [workspace("w1"), workspace("w2", { archivedAt: 5 })],
			conversations: [
				conversation("c-w2", "w2", { running: true }),
				conversation("c-w1-idle", "w1"),
				conversation("c-w1-run", "w1", { running: true }),
				conversation("c-orphan", "deleted-ws", { running: true }),
			],
			activeConversationId: null,
			activeStreaming: false,
			acpChats: [
				{ id: "acp-idle", title: "Idle", status: "idle" },
				{ id: "acp-run", title: "ACP Run", status: "running" },
				{ id: "acp-queued", title: "", status: "queued" },
			],
		});
		expect(targets).toEqual([
			{ kind: "acpChat", id: "acp-run", title: "ACP Run" },
			{ kind: "acpChat", id: "acp-queued", title: "ACP 对话" },
			{ kind: "conversation", id: "c-w1-run", title: "c-w1-run" },
			{ kind: "conversation", id: "c-orphan", title: "c-orphan" },
		]);
	});

	it("includes the active conversation while it streams and skips archived conversations", () => {
		const targets = collectRunningConversationTargets({
			workspaces: [workspace("w1")],
			conversations: [
				conversation("active", "w1"),
				conversation("archived", "w1", { running: true, archivedAt: 9 }),
			],
			activeConversationId: "active",
			activeStreaming: true,
			acpChats: [],
		});
		expect(targets.map((t) => t.id)).toEqual(["active"]);
	});
});

describe("pickRunningSwitchTarget", () => {
	const targets: RunningConversationTarget[] = [
		{ kind: "acpChat", id: "a", title: "A" },
		{ kind: "conversation", id: "b", title: "B" },
		{ kind: "conversation", id: "c", title: "C" },
	];

	it("cycles forward and backward with wrap-around", () => {
		expect(pickRunningSwitchTarget(targets, { kind: "conversation", id: "b" }, "next")?.id).toBe("c");
		expect(pickRunningSwitchTarget(targets, { kind: "conversation", id: "c" }, "next")?.id).toBe("a");
		expect(pickRunningSwitchTarget(targets, { kind: "acpChat", id: "a" }, "previous")?.id).toBe("c");
		expect(pickRunningSwitchTarget(targets, { kind: "conversation", id: "b" }, "previous")?.id).toBe("a");
	});

	it("enters the first/last running target when the current one is not running", () => {
		expect(pickRunningSwitchTarget(targets, null, "next")?.id).toBe("a");
		expect(pickRunningSwitchTarget(targets, null, "previous")?.id).toBe("c");
		expect(pickRunningSwitchTarget(targets, { kind: "conversation", id: "idle" }, "next")?.id).toBe("a");
		expect(pickRunningSwitchTarget(targets, { kind: "conversation", id: "idle" }, "previous")?.id).toBe("c");
	});

	it("returns null when there is no target or only the current conversation is running", () => {
		expect(pickRunningSwitchTarget([], null, "next")).toBeNull();
		const single: RunningConversationTarget[] = [{ kind: "conversation", id: "only", title: "Only" }];
		expect(pickRunningSwitchTarget(single, { kind: "conversation", id: "only" }, "next")).toBeNull();
		expect(pickRunningSwitchTarget(single, { kind: "conversation", id: "other" }, "next")?.id).toBe("only");
	});
});
