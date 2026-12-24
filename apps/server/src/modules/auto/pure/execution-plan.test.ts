import { describe, expect, it } from "vitest";
import type { AutoCharter } from "@app/protocol";
import { compileExecutionPlan, evaluatePlanBudget, matchesWritePath, stageWriteViolations } from "./execution-plan.js";
import { validateAutoCharter } from "./layers.js";

function charter(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 1,
		goal: "实现 add",
		constraints: [],
		checks: [
			{ id: "C1", desc: "行为", cmd: "node check.mjs", reporter: "json", minTests: 1 },
			{ id: "C2", desc: "结构", cmd: "npm run typecheck", minTests: 0, successMarker: "OK" },
		],
		milestones: [
			{ id: "M1", title: "盘点", brief: "只读盘点", checks: ["C2"], review: "auto", mode: "readonly" },
			{ id: "M2", title: "实现", brief: "实现 add", checks: ["C1"], review: "auto", writePaths: ["src/", "docs/**"] },
		],
		done: ["C1", "C2"],
		...overrides,
	};
}

describe("compileExecutionPlan", () => {
	it("filters waived checks from milestones, done and clean room; keeps review flags", () => {
		const validated = validateAutoCharter(charter());
		expect(validated.ok).toBe(true);
		if (!validated.ok) return;
		const plan = compileExecutionPlan(validated.charter, ["C2", "unknown-id"]);
		expect(plan.waivedChecks).toEqual(["C2"]);
		expect(plan.milestones[0]!.checks).toEqual([]);
		expect(plan.milestones[0]!.mode).toBe("readonly");
		expect(plan.milestones[1]!.checks).toEqual(["C1"]);
		expect(plan.milestones[1]!.writePaths).toEqual(["src/", "docs/**"]);
		expect(plan.doneChecks).toEqual(["C1"]);
		expect(plan.cleanRoomChecks).toEqual(["C1"]);
		expect(plan.reviewRequired).toBe(true);
		expect(plan.finalReviewRequired).toBe(true);
		// Resolved check IR: C2 waived → absent; C1 is a behavioral done/clean-room check with default policies.
		expect(plan.checks.C2).toBeUndefined();
		expect(plan.checks.C1).toMatchObject({ id: "C1", kind: "acceptance", baselinePolicy: "red-to-green", inDone: true, inCleanRoom: true, stages: ["M2"] });
		expect(plan.budget).toEqual(validated.charter.budget);
		expect(plan.planHash).toMatch(/^[0-9a-f]{16}$/);
		expect(compileExecutionPlan(validated.charter, ["C2"]).planHash).toBe(plan.planHash);
		expect(compileExecutionPlan(validated.charter, []).planHash).not.toBe(plan.planHash);
		// Conditional gates: stage review per milestone, done, mutation (C1 cmd), clean room, final audit.
		expect(plan.gates.map((g) => `${g.kind}:${g.required}`)).toEqual([
			"stage_review:true",
			"stage_review:true",
			"done_checks:true",
			"mutation_proof:true",
			"clean_room:true",
			"final_audit:true",
		]);
	});

	it("evaluates the plan-carried budget (single budget source)", () => {
		const validated = validateAutoCharter(charter());
		expect(validated.ok).toBe(true);
		if (!validated.ok) return;
		const plan = compileExecutionPlan(validated.charter);
		expect(
			evaluatePlanBudget(plan, {
				tokens: { input: 1, output: 1, total: 2 },
				wallClockMs: 1,
				totalExecutorIterations: 0,
				milestoneIterations: 0,
			}).exceeded,
		).toBe(false);
		const over = evaluatePlanBudget(plan, {
			tokens: { input: plan.budget.maxTokens, output: 1, total: plan.budget.maxTokens + 1 },
			wallClockMs: 1,
			totalExecutorIterations: 0,
			milestoneIterations: 0,
		});
		expect(over.exceeded).toBe(true);
		if (over.exceeded) expect(over.kind).toBe("tokens");
	});

	it("reflects pipeline review/finalReview skip in the plan", () => {
		const validated = validateAutoCharter(charter({ pipeline: { review: { kind: "skip" }, finalReview: { kind: "skip" } } }));
		expect(validated.ok).toBe(true);
		if (!validated.ok) return;
		const plan = compileExecutionPlan(validated.charter as AutoCharter);
		expect(plan.reviewRequired).toBe(false);
		expect(plan.finalReviewRequired).toBe(false);
	});
});

describe("stage write scope", () => {
	it("matches file, dir/ and glob patterns", () => {
		expect(matchesWritePath("src/a.ts", "src/")).toBe(true);
		expect(matchesWritePath("docs/guide/a.md", "docs/**")).toBe(true);
		expect(matchesWritePath("server/plugins.ts", "server/plugins.ts")).toBe(true);
		expect(matchesWritePath("server/plugins/a.ts", "server/plugins.ts")).toBe(false);
		expect(matchesWritePath("server/plugins/a.ts", "server/plugins")).toBe(true);
	});

	it("treats every change as a violation in readonly stages", () => {
		expect(stageWriteViolations(["src/a.ts", "docs/b.md"], { mode: "readonly", writePaths: [] })).toEqual(["docs/b.md", "src/a.ts"]);
		expect(stageWriteViolations([], { mode: "readonly", writePaths: [] })).toEqual([]);
	});

	it("flags files outside declared writePaths and allows everything when unrestricted", () => {
		expect(stageWriteViolations(["src/a.ts", "README.md", "docs/x.md"], { mode: "write", writePaths: ["src/", "docs/**"] })).toEqual(["README.md"]);
		expect(stageWriteViolations(["anything.ts"], { mode: "write", writePaths: [] })).toEqual([]);
	});
});

describe("charter mode / writePaths validation", () => {
	it("accepts readonly and writePaths declarations", () => {
		const result = validateAutoCharter(charter());
		expect(result.ok).toBe(true);
		if (result.ok) {
			expect(result.charter.milestones[0]!.mode).toBe("readonly");
			expect(result.charter.milestones[1]!.writePaths).toEqual(["src/", "docs/**"]);
		}
	});

	it("rejects invalid mode, absolute/escaping writePaths and readonly with writePaths", () => {
		const badMode = validateAutoCharter(charter({ milestones: [{ id: "M1", title: "x", brief: "x", checks: ["C1"], review: "auto", mode: "admin" }] }));
		expect(badMode.ok).toBe(false);
		if (!badMode.ok) expect(badMode.errors.join("\n")).toContain("mode");

		const escaping = validateAutoCharter(charter({ milestones: [{ id: "M1", title: "x", brief: "x", checks: ["C1"], review: "auto", writePaths: ["../outside/"] }] }));
		expect(escaping.ok).toBe(false);
		if (!escaping.ok) expect(escaping.errors.join("\n")).toContain("writePaths");

		const both = validateAutoCharter(charter({ milestones: [{ id: "M1", title: "x", brief: "x", checks: ["C1"], review: "auto", mode: "readonly", writePaths: ["src/"] }] }));
		expect(both.ok).toBe(false);
		if (!both.ok) expect(both.errors.join("\n")).toContain("readonly");
	});
});
