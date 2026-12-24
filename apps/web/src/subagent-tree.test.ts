import { describe, expect, it } from "vitest";
import type { SubagentRun } from "@app/protocol";
import { buildSubagentForest } from "./components/subagent-tree";

function run(id: string, extra: Partial<SubagentRun> = {}): SubagentRun {
	return {
		id,
		parentConversationId: "conv_1",
		parentCallId: `call_${id}`,
		title: id,
		task: "task",
		readOnly: false,
		background: false,
		model: "auto/x",
		depth: 1,
		status: "done",
		startedAt: 1,
		...extra,
	};
}

describe("buildSubagentForest", () => {
	it("nests nested runs under their parent and keeps siblings in start order", () => {
		const runs = [
			run("a", { startedAt: 10 }),
			run("b", { startedAt: 20 }),
			run("a1", { parentSubagentId: "a", depth: 2, startedAt: 12 }),
			run("a1x", { parentSubagentId: "a1", depth: 3, startedAt: 13 }),
			run("a2", { parentSubagentId: "a", depth: 2, startedAt: 11 }),
			run("other-conv", { parentConversationId: "conv_2" }),
		];
		const forest = buildSubagentForest(runs, "conv_1");
		expect(forest.map((n) => n.run.id)).toEqual(["a", "b"]);
		expect(forest[0]!.children.map((n) => n.run.id)).toEqual(["a2", "a1"]);
		expect(forest[0]!.children[1]!.children.map((n) => n.run.id)).toEqual(["a1x"]);
		expect(forest[1]!.children).toEqual([]);
	});

	it("treats runs with a missing parent as roots", () => {
		const forest = buildSubagentForest([run("x", { parentSubagentId: "gone" })], "conv_1");
		expect(forest.map((n) => n.run.id)).toEqual(["x"]);
	});
});
