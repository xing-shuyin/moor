import { describe, expect, it } from "vitest";
import type { AutoCharter } from "@app/protocol";
import { compileAutoPipeline, extractLayerOutput, validateAutoCharter } from "./layers.js";

function baseCharter(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 1,
		goal: "实现 add",
		constraints: ["不做多余重构"],
		checks: [{ id: "C1", desc: "行为检查", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK" }],
		milestones: [{ id: "M1", title: "核心实现", brief: "实现 add 并通过检查", checks: ["C1"] }],
		done: ["C1"],
		...overrides,
	};
}

describe("baseline v1 fixed layer pipeline", () => {
	it("defaults to single model on draft/executor/review/finalReview and host implementations elsewhere", () => {
		const prepared = compileAutoPipeline(undefined);
		expect(prepared.issues).toEqual([]);
		expect(prepared.pipeline).toEqual({
			draft: { kind: "model" },
			executor: { kind: "model" },
			checks: { kind: "host", impl: "checks" },
			review: { kind: "model" },
			finalReview: { kind: "model" },
			mutation: { kind: "host", impl: "mutation" },
			report: { kind: "host", impl: "report" },
		});
	});

	it("accepts model/skip fixed nodes and model shorthand", () => {
		const prepared = compileAutoPipeline({ draft: "gpt-x", review: { kind: "skip" }, finalReview: { kind: "model", focus: "看越界" } });
		expect(prepared.issues).toEqual([]);
		expect(prepared.pipeline.draft).toEqual({ kind: "model", model: "gpt-x" });
		expect(prepared.pipeline.review).toEqual({ kind: "skip" });
		expect(prepared.pipeline.finalReview).toEqual({ kind: "model", focus: "看越界" });
		expect(prepared.defined).toEqual({
			draft: { kind: "model", model: "gpt-x" },
			review: { kind: "skip" },
			finalReview: { kind: "model", focus: "看越界" },
		});
	});

	it("rejects deferred node kinds (panel/adaptive/fallback), wrong slots and unknown fields with paths", () => {
		const cases: Array<[unknown, RegExp]> = [
			[{ review: { kind: "panel", members: [{ kind: "model" }] } }, /pipeline\.review\.kind.*首期固定 pipeline 未启用 panel/],
			[{ review: { kind: "adaptive", bands: { low: { kind: "model" }, medium: { kind: "model" }, high: { kind: "model" } } } }, /未启用 adaptive/],
			[{ review: { kind: "fallback", tries: [{ kind: "model" }] } }, /未启用 fallback/],
			[{ draft: { kind: "host", impl: "checks" } }, /pipeline\.draft.*不支持 host/],
			[{ checks: { kind: "model" } }, /pipeline\.checks.*不能用 model/],
			[{ executor: { kind: "skip" } }, /pipeline\.executor.*不可跳过/],
			[{ draft: { kind: "model", bogus: 1 } }, /pipeline\.draft\.bogus.*未知字段/],
			[{ nope: { kind: "model" } }, /pipeline\.nope.*未知槽位/],
		];
		for (const [pipeline, pattern] of cases) {
			const prepared = compileAutoPipeline(pipeline);
			expect(prepared.issues.length).toBeGreaterThan(0);
			expect(prepared.issues.map((i) => `${i.path}: ${i.message}`).join("\n")).toMatch(pattern);
		}
	});

	it("validateAutoCharter compiles pipeline, normalizes it and keeps old charters working", () => {
		const ok = validateAutoCharter(baseCharter({ pipeline: { review: { kind: "skip" }, draft: "m1" } }));
		expect(ok.ok).toBe(true);
		if (ok.ok) {
			expect(ok.charter.pipeline?.review).toEqual({ kind: "skip" });
			expect(ok.charter.pipeline?.draft).toEqual({ kind: "model", model: "m1" });
			expect(ok.charter.pipeline?.executor).toEqual({ kind: "model" });
		}
		const legacy = validateAutoCharter(baseCharter());
		expect(legacy.ok).toBe(true);
		if (legacy.ok) expect(legacy.charter.pipeline).toBeUndefined();

		const bad = validateAutoCharter(baseCharter({ pipeline: { review: { kind: "panel", members: [{ kind: "model" }] } } }));
		expect(bad.ok).toBe(false);
		if (!bad.ok) expect(bad.errors.join("\n")).toMatch(/pipeline\.review\.kind.*未启用 panel/);
	});
});

describe("review output anchor validation (baseline single reviewer)", () => {
	const charter = (validateAutoCharter(baseCharter()) as { ok: true; charter: AutoCharter }).charter;

	it("accepts anchored evidence and extracts suggestedChecks as advisory only", () => {
		const raw = JSON.stringify({
			verdict: "not_met",
			concerns: [{ item: "边界未处理", evidence: "src/add.ts:12", kind: "bug" }],
			outOfScope: [],
			summary: "缺少边界",
			suggestedChecks: [{ desc: "补一条边界断言", rationale: "当前只测了正数" }],
		});
		const out = extractLayerOutput("review", raw);
		expect(out.ok).toBe(true);
		if (out.ok) {
			const value = out.value as { verdict: string; concerns: Array<{ evidence: string; kind?: string }>; suggestedChecks?: unknown[] };
			expect(value.verdict).toBe("not_met");
			expect(value.concerns[0]).toEqual({ item: "边界未处理", evidence: "src/add.ts:12", kind: "bug" });
			expect(value.suggestedChecks).toEqual([{ desc: "补一条边界断言", rationale: "当前只测了正数" }]);
		}
	});

	it("rejects evidence that is not a valid anchor and reports why", () => {
		const raw = JSON.stringify({
			verdict: "not_met",
			concerns: [{ item: "x", evidence: "this is not an anchor with spaces" }],
			outOfScope: [],
			summary: "s",
		});
		const out = extractLayerOutput("review", raw);
		expect(out.ok).toBe(false);
		if (!out.ok) expect(out.reason).toContain("证据锚点不合格");
	});

	it("extracts a charter draft and preserves the required pipeline snapshot", () => {
		const pipeline = compileAutoPipeline({ review: { kind: "skip" } }).pipeline;
		const out = extractLayerOutput("plan", "```json\n" + JSON.stringify(baseCharter()) + "\n```", { requiredPipeline: pipeline });
		expect(out.ok).toBe(true);
		if (out.ok) expect((out.value as AutoCharter).pipeline).toEqual(pipeline);
		expect(charter.goal).toBe("实现 add");
	});
});
