import { describe, expect, it } from "vitest";
import { DEFAULT_AUTO_SETTINGS, deriveAutoNextGoal, normalizeAutoSettings, type AutoCheck, type AutoCheckResult, type AutoCharter } from "@app/protocol";
import {
	DEFAULT_AUTO_BUDGET,
	extractCommandFiles,
	frozenCandidates,
	iterationTimeoutMsOf,
	normalizeHandover,
	normalizeRelativePath,
	validateCharter,
} from "./charter.js";
import {
	activeWallClockMs,
	checkBudget,
	checkStateKey,
	consecutiveFailures,
	noImproveStreak,
	parseAuditResult,
	passedCount,
	tokenTotals,
} from "./decide.js";
import { extractJsonObject } from "./parse.js";
import { buildAuditPrompt, buildDraftPrompt, buildExecutorPrompt, buildGoalSuggestPrompt, DRAFT_CONTRACT, GOAL_SUGGEST_CONTRACT } from "./prompts.js";
import { buildReport } from "./report.js";

function baseCharter(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 1,
		goal: "实现 add",
		constraints: ["不做多余重构"],
		checks: [
			{ id: "C1", desc: "行为检查", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK" },
			{ id: "C2", desc: "报告检查", cmd: "npx vitest run --reporter=json", reporter: "json", minTests: 3 },
		],
		milestones: [
			{ id: "M1", title: "核心实现", brief: "实现 add 并通过检查", checks: ["C1"] },
			{ id: "M2", title: "补充报告", brief: "输出报告", checks: ["C1", "C2"], review: "ask" },
		],
		done: ["C1", "C2"],
		...overrides,
	};
}

const goodCheck: AutoCheck = { id: "C1", desc: "ok", cmd: "node check.mjs", minTests: 0, successMarker: "OK" };
const failResult = (checkId: string, signature: string): AutoCheckResult => ({
	checkId,
	ok: false,
	summary: "fail",
	output: "",
	durationMs: 1,
	signature,
});
const okResult = (checkId: string): AutoCheckResult => ({ checkId, ok: true, summary: "ok", output: "", durationMs: 1 });

describe("charter validation", () => {
	it("accepts a complete charter, applies defaults and normalizes paths", () => {
		const result = validateCharter(baseCharter());
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.charter.budget).toEqual(DEFAULT_AUTO_BUDGET);
		expect(result.charter.budget.iterationTimeoutMin).toBe(60);
		expect(result.charter.milestones[0]!.review).toBe("auto");
		expect(result.charter.milestones[1]!.review).toBe("ask");
		expect(result.charter.checks[0]!.minTests).toBe(0);
	});

	it("rejects check commands the host would deny (draft / confirm / edit share this validation)", () => {
		const denied = validateCharter(
			baseCharter({
				checks: [
					{ id: "C1", desc: "install", cmd: "npm install left-pad", minTests: 0, successMarker: "OK" },
					{ id: "C2", desc: "disk", cmd: "format D:", minTests: 0, successMarker: "OK" },
				],
				milestones: [{ id: "M1", title: "a", brief: "b", checks: ["C1"] }],
				done: ["C1"],
			}),
		);
		expect(denied.ok).toBe(false);
		if (!denied.ok) {
			const text = denied.errors.join("\n");
			expect(text).toContain("checks.C1.cmd");
			expect(text).toContain("安装/更新依赖");
			expect(text).toContain("checks.C2.cmd");
			expect(text).toContain("危险的系统操作");
		}
		const allowed = validateCharter(
			baseCharter({
				checks: [
					{ id: "C1", desc: "prettier", cmd: "npm run format:check", minTests: 0, successMarker: "All matched files use Prettier code style!" },
					{ id: "C2", desc: "typecheck", cmd: "npm run typecheck && echo OK", minTests: 0, successMarker: "OK" },
				],
				milestones: [{ id: "M1", title: "a", brief: "b", checks: ["C1", "C2"] }],
				done: ["C1", "C2"],
			}),
		);
		expect(allowed.ok).toBe(true);
	});

	it("rejects missing checks, bad command criteria, bad expect criteria, unknown references and cycles of ids", () => {
		expect(validateCharter({}).ok).toBe(false);
		const noChecks = validateCharter(baseCharter({ checks: [] }));
		expect(noChecks.ok).toBe(false);
		if (!noChecks.ok) expect(noChecks.errors.join("\n")).toContain("checks");

		const cmdWithoutReporter = validateCharter(
			baseCharter({ checks: [{ id: "C1", desc: "x", cmd: "npx vitest run", minTests: 1 }], milestones: [{ id: "M1", title: "a", brief: "b", checks: ["C1"] }], done: ["C1"] }),
		);
		expect(cmdWithoutReporter.ok).toBe(false);
		if (!cmdWithoutReporter.ok) expect(cmdWithoutReporter.errors.join("\n")).toContain("reporter");

		const zeroWithoutMarker = validateCharter(
			baseCharter({ checks: [{ id: "C1", desc: "x", cmd: "node x.mjs", minTests: 0 }], milestones: [{ id: "M1", title: "a", brief: "b", checks: ["C1"] }], done: ["C1"] }),
		);
		expect(zeroWithoutMarker.ok).toBe(false);
		if (!zeroWithoutMarker.ok) expect(zeroWithoutMarker.errors.join("\n")).toContain("successMarker");

		const zeroNegative = validateCharter(
			baseCharter({ checks: [{ id: "C1", desc: "x", cmd: "node x.mjs", minTests: 0, successMarker: "OK", negative: true }], milestones: [{ id: "M1", title: "a", brief: "b", checks: ["C1"] }], done: ["C1"] }),
		);
		expect(zeroNegative.ok).toBe(false);

		const bothForms = validateCharter(
			baseCharter({ checks: [{ id: "C1", desc: "x", cmd: "node x.mjs", minTests: 0, successMarker: "OK", expect: { file: "a.txt", contains: "x" } }], milestones: [{ id: "M1", title: "a", brief: "b", checks: ["C1"] }], done: ["C1"] }),
		);
		expect(bothForms.ok).toBe(false);

		const badExpect = validateCharter(
			baseCharter({ checks: [{ id: "C1", desc: "x", expect: { file: "a.txt", contains: "x", jsonPath: ["a"] } }], milestones: [{ id: "M1", title: "a", brief: "b", checks: ["C1"] }], done: ["C1"] }),
		);
		expect(badExpect.ok).toBe(false);

		const notContains = validateCharter(
			baseCharter({ checks: [{ id: "C1", desc: "stale removed", expect: { file: "a.txt", notContains: "OLD" } }], milestones: [{ id: "M1", title: "a", brief: "b", checks: ["C1"] }], done: ["C1"] }),
		);
		expect(notContains.ok).toBe(true);
		if (notContains.ok) expect(notContains.charter.checks[0]!.expect).toEqual({ file: "a.txt", notContains: "OLD" });
		const twoExpectModes = validateCharter(
			baseCharter({ checks: [{ id: "C1", desc: "x", expect: { file: "a.txt", contains: "x", notContains: "y" } }], milestones: [{ id: "M1", title: "a", brief: "b", checks: ["C1"] }], done: ["C1"] }),
		);
		expect(twoExpectModes.ok).toBe(false);
		const emptyNotContains = validateCharter(
			baseCharter({ checks: [{ id: "C1", desc: "x", expect: { file: "a.txt", notContains: "  " } }], milestones: [{ id: "M1", title: "a", brief: "b", checks: ["C1"] }], done: ["C1"] }),
		);
		expect(emptyNotContains.ok).toBe(false);

		const unknownRef = validateCharter(baseCharter({ done: ["C1", "NOPE"] }));
		expect(unknownRef.ok).toBe(false);
		if (!unknownRef.ok) expect(unknownRef.errors.join("\n")).toContain("NOPE");

		const duplicateMilestone = validateCharter(
			baseCharter({ milestones: [{ id: "M1", title: "a", brief: "b", checks: ["C1"] }, { id: "M1", title: "c", brief: "d", checks: ["C1"] }] }),
		);
		expect(duplicateMilestone.ok).toBe(false);

		const badBudget = validateCharter(baseCharter({ budget: { maxTokens: 10 } }));
		expect(badBudget.ok).toBe(false);
		const badIterationTimeout = validateCharter(baseCharter({ budget: { iterationTimeoutMin: 0 } }));
		expect(badIterationTimeout.ok).toBe(false);
		const customTimeout = validateCharter(baseCharter({ budget: { iterationTimeoutMin: 90 } }));
		expect(customTimeout.ok).toBe(true);
		if (customTimeout.ok) expect(customTimeout.charter.budget.iterationTimeoutMin).toBe(90);
	});

	it("uses settings-provided budget defaults for omitted fields and lets explicit charter fields win", () => {
		const provided = validateCharter(baseCharter(), {
			maxIterationsPerMilestone: 5,
			maxTokens: 7_777_777,
			iterationTimeoutMin: 30,
			maxAuditsPerMilestone: 4,
		});
		expect(provided.ok).toBe(true);
		if (!provided.ok) return;
		expect(provided.charter.budget).toEqual({
			...DEFAULT_AUTO_BUDGET,
			maxIterationsPerMilestone: 5,
			maxTokens: 7_777_777,
			iterationTimeoutMin: 30,
			maxAuditsPerMilestone: 4,
		});
		const explicit = validateCharter(baseCharter({ budget: { maxIterationsPerMilestone: 2, maxTotalIterations: 9, iterationTimeoutMin: 12, maxWallClockMin: 60, maxTokens: 200000, maxAuditsPerMilestone: 1 } }), {
			maxIterationsPerMilestone: 5,
			maxTokens: 7_777_777,
			iterationTimeoutMin: 30,
		});
		expect(explicit.ok).toBe(true);
		if (explicit.ok) {
			expect(explicit.charter.budget.maxIterationsPerMilestone).toBe(2);
			expect(explicit.charter.budget.iterationTimeoutMin).toBe(12);
			expect(explicit.charter.budget.maxTokens).toBe(200000);
		}
	});

	it("normalizes auto-mode settings with clamps and falls back to defaults for bad input", () => {
		expect(DEFAULT_AUTO_SETTINGS).toMatchObject({
			maxIterationsPerMilestone: 12,
			maxTotalIterations: 100,
			iterationTimeoutMin: 60,
			maxWallClockMin: 1440,
			maxTokens: 20_000_000,
			maxAuditsPerMilestone: 3,
			draftTimeoutMin: 30,
			auditTimeoutMin: 20,
			checkTimeoutSec: 300,
		});
		expect(normalizeAutoSettings(undefined)).toEqual(DEFAULT_AUTO_SETTINGS);
		expect(normalizeAutoSettings({ iterationTimeoutMin: 9999, maxTokens: 10, maxAuditsPerMilestone: -5, checkTimeoutSec: "x" })).toEqual({
			...DEFAULT_AUTO_SETTINGS,
			iterationTimeoutMin: 240,
			maxTokens: 1000,
			maxAuditsPerMilestone: 0,
		});
		expect(normalizeAutoSettings({ maxTotalIterations: 120.4 }).maxTotalIterations).toBe(120);
		expect(normalizeAutoSettings(undefined).autoApply).toBe(false);
		expect(normalizeAutoSettings({ autoApply: true }).autoApply).toBe(true);
		expect(normalizeAutoSettings({ autoApply: "yes" }).autoApply).toBe(false);
		expect(normalizeAutoSettings(undefined).autoNextTask).toBe(false);
		expect(normalizeAutoSettings({ autoNextTask: true }).autoNextTask).toBe(true);
		expect(normalizeAutoSettings({ autoNextTask: 1 }).autoNextTask).toBe(false);
		expect(normalizeAutoSettings(undefined).autoPush).toBe(false);
		expect(normalizeAutoSettings({ autoPush: true }).autoPush).toBe(true);
		expect(normalizeAutoSettings({ cleanupAfterApply: true }).cleanupAfterApply).toBe(true);
		expect(normalizeAutoSettings({ cleanupAfterApply: "yes" }).cleanupAfterApply).toBe(false);
		expect(normalizeAutoSettings(undefined).autoConfirmCharter).toBe(false);
		expect(normalizeAutoSettings({ autoConfirmCharter: true }).autoConfirmCharter).toBe(true);
	});

	it("derives a follow-up goal from the closing next steps", () => {
		expect(deriveAutoNextGoal("做 A", [])).toBe("");
		expect(deriveAutoNextGoal("做 A", ["  ", ""])).toBe("");
		expect(deriveAutoNextGoal("做 A", ["  拆 B；顺便写文档  "])).toBe("接续「做 A」的后续工作：拆 B；顺便写文档");
		expect(deriveAutoNextGoal("长".repeat(120), ["下一步"])).toContain("…");
	});

	it("resolves the per-iteration timeout with a default for charters stored before the field existed", () => {
		expect(iterationTimeoutMsOf({ budget: { iterationTimeoutMin: 90 } })).toBe(90 * 60_000);
		expect(iterationTimeoutMsOf({ budget: { iterationTimeoutMin: 90 } }, 20)).toBe(90 * 60_000);
		expect(iterationTimeoutMsOf({ budget: {} }, 30)).toBe(30 * 60_000);
		expect(iterationTimeoutMsOf({ budget: {} })).toBe(DEFAULT_AUTO_BUDGET.iterationTimeoutMin! * 60_000);
		expect(iterationTimeoutMsOf(null)).toBe(60 * 60_000);
		expect(iterationTimeoutMsOf({ budget: { iterationTimeoutMin: Number.NaN } })).toBe(60 * 60_000);
		expect(iterationTimeoutMsOf({ budget: { iterationTimeoutMin: 999 } })).toBe(240 * 60_000);
	});

	it("normalizes relative paths and extracts script/test paths from commands", () => {
		expect(normalizeRelativePath("./src\\a.ts")).toBe("src/a.ts");
		expect(normalizeRelativePath("../escape.ts")).toBeNull();
		expect(normalizeRelativePath("/abs/path.ts")).toBeNull();
		expect(normalizeRelativePath("C:/abs/path.ts")).toBeNull();
		expect(
			extractCommandFiles("npm run typecheck && npx vitest run --reporter=json apps/server/src/x.test.ts scripts/smoke.mjs && node tools/gen.cjs"),
		).toEqual(["apps/server/src/x.test.ts", "tools/gen.cjs", "scripts/smoke.mjs"].sort());
		const result = validateCharter(
			baseCharter({
				checks: [
					{ id: "C1", desc: "x", cmd: "node scripts/smoke.mjs", minTests: 0, successMarker: "OK", checkFiles: ["tests/a.test.ts"] },
				],
				milestones: [{ id: "M1", title: "a", brief: "b", checks: ["C1"] }],
				done: ["C1"],
			}),
		);
		expect(result.ok).toBe(true);
		if (result.ok) expect(frozenCandidates(result.charter)).toEqual(["scripts/smoke.mjs", "tests/a.test.ts"]);
	});

	it("normalizes handovers with bounded fields and rejects malformed ones", () => {
		const handover = normalizeHandover({
			status: "milestone_ready",
			summary: " did things ",
			decisions: ["a", "", "b"],
			nextSteps: Array.from({ length: 12 }, (_, i) => `step ${i}`),
			openQuestions: ["maybe?"],
		});
		expect(handover).not.toBeNull();
		expect(handover!.summary).toBe("did things");
		expect(handover!.decisions).toEqual(["a", "b"]);
		expect(handover!.nextSteps).toHaveLength(8);
		expect(handover!.openQuestions).toEqual(["maybe?"]);
		expect(normalizeHandover({ status: "nope", summary: "x" })).toBeNull();
		expect(normalizeHandover({ status: "continue", summary: "  " })).toBeNull();
		expect(normalizeHandover("x")).toBeNull();
		expect(normalizeHandover({ status: "continue", summary: "x" }, "human")!.updatedBy).toBe("human");
	});
});

describe("decision helpers", () => {
	it("counts passed checks and builds stable state keys", () => {
		const results = [okResult("A"), failResult("B", "sig1")];
		expect(passedCount(results)).toBe(1);
		expect(checkStateKey(results)).toBe(checkStateKey([failResult("B", "sig1"), okResult("A")]));
		expect(checkStateKey(results)).not.toBe(checkStateKey([okResult("A"), failResult("B", "sig2")]));
	});

	it("detects consecutive no-improvement iterations (new errors count as progress)", () => {
		const baseline = [failResult("A", "s0"), failResult("B", "b0")];
		expect(noImproveStreak([baseline])).toBe(0);
		expect(noImproveStreak([baseline, baseline])).toBe(1);
		expect(noImproveStreak([baseline, baseline, baseline, baseline])).toBe(3);
		// Passing one more check = progress → streak resets.
		const improved = [okResult("A"), failResult("B", "b0")];
		expect(noImproveStreak([baseline, baseline, baseline, improved])).toBe(0);
		// Different failing signature = new error class → progress.
		const changed = [failResult("A", "s0"), failResult("B", "b1")];
		expect(noImproveStreak([baseline, baseline, changed])).toBe(0);
		// Null snapshots (aborted iterations) are skipped.
		expect(noImproveStreak([baseline, baseline, null, baseline, null, baseline])).toBe(3);
	});

	it("counts trailing failures and computes token/wall-clock totals", () => {
		expect(consecutiveFailures(["done", "failed", "aborted", "failed"])).toBe(3);
		expect(consecutiveFailures(["done", "failed", "done"])).toBe(0);
		const iterations = [
			{ status: "done" as const, startedAt: 0, finishedAt: 100, tokens: { input: 10, output: 5 } },
			{ status: "aborted" as const, startedAt: 200, finishedAt: 250, tokens: null },
		];
		expect(tokenTotals(iterations)).toEqual({ input: 10, output: 5, total: 15 });
		expect(activeWallClockMs(iterations, 1000)).toBe(150);
	});

	it("checks budgets across tokens, wall clock, total iterations and milestone iterations", () => {
		const budget = { maxIterationsPerMilestone: 2, maxTotalIterations: 5, iterationTimeoutMin: 45, maxWallClockMin: 1, maxTokens: 1000, maxAuditsPerMilestone: 2 };
		const base = { budget, tokens: { input: 0, output: 0, total: 0 }, wallClockMs: 0, totalExecutorIterations: 0, milestoneIterations: 0 };
		expect(checkBudget(base).exceeded).toBe(false);
		expect(checkBudget({ ...base, tokens: { input: 600, output: 400, total: 1000 } })).toMatchObject({ exceeded: true, kind: "tokens" });
		expect(checkBudget({ ...base, wallClockMs: 60_000 })).toMatchObject({ exceeded: true, kind: "wall" });
		expect(checkBudget({ ...base, totalExecutorIterations: 5 })).toMatchObject({ exceeded: true, kind: "total_iterations" });
		expect(checkBudget({ ...base, milestoneIterations: 2 })).toMatchObject({ exceeded: true, kind: "milestone_iterations" });
	});

	it("parses audit verdicts strictly", () => {
		expect(parseAuditResult({ verdict: "met", concerns: [], outOfScope: [], summary: "ok" })).not.toBeNull();
		expect(parseAuditResult({ verdict: "met", summary: "ok" })).not.toBeNull();
		expect(parseAuditResult({ verdict: "not_met", concerns: [{ item: "x", evidence: "a.ts:1" }], outOfScope: [], summary: "s" })).not.toBeNull();
		// evidence-less concerns are invalid; not_met needs at least one concern.
		expect(parseAuditResult({ verdict: "not_met", concerns: [{ item: "x", evidence: "" }], summary: "s" })).toBeNull();
		expect(parseAuditResult({ verdict: "not_met", concerns: [], summary: "s" })).toBeNull();
		expect(parseAuditResult({ verdict: "maybe", summary: "s" })).toBeNull();
		expect(parseAuditResult({ verdict: "met", summary: "" })).toBeNull();
		expect(parseAuditResult(null)).toBeNull();
	});
});

describe("extractJsonObject", () => {
	it("prefers fenced json blocks and survives braces inside strings and surrounding prose", () => {
		expect(extractJsonObject('Here you go:\n```json\n{"a":1,"b":"x } y"}\n```\nthanks')).toEqual({ a: 1, b: "x } y" });
		expect(extractJsonObject('prefix {"verdict":"met","summary":"has { brace"} suffix')).toEqual({ verdict: "met", summary: "has { brace" });
		expect(extractJsonObject('{"broken": ')).toBeNull();
		expect(extractJsonObject("no json here")).toBeNull();
	});
});

describe("prompt builders", () => {
	const charter = (validateCharter(baseCharter()) as { ok: true; charter: AutoCharter }).charter;

	it("goal-suggestion contract and prompt explain the long-cycle autonomous run and budget", () => {
		expect(GOAL_SUGGEST_CONTRACT).toContain("目标建议");
		expect(GOAL_SUGGEST_CONTRACT).toContain("长周期");
		expect(GOAL_SUGGEST_CONTRACT).toContain("多轮");
		expect(GOAL_SUGGEST_CONTRACT).toContain("无人值守");
		expect(GOAL_SUGGEST_CONTRACT).toContain("预算");
		expect(GOAL_SUGGEST_CONTRACT).toContain("范围适中");
		const withHint = buildGoalSuggestPrompt({ hint: "想做个导出功能", docPaths: ["docs/a.md", "design/b.md"], budgetDefaults: { maxTotalIterations: 12, maxTokens: 500_000 } });
		expect(withHint).toContain("想做个导出功能");
		expect(withHint).toContain("docs/a.md");
		expect(withHint).toContain("design/b.md");
		expect(withHint).toContain('"goal"');
		expect(withHint).toContain("长周期");
		expect(withHint).toContain("默认预算");
		expect(withHint).toContain("总迭代 ≤12");
		expect(withHint).toContain("tokens ≤500000");
		expect(withHint).toContain("每阶段迭代 ≤12");
		const noHint = buildGoalSuggestPrompt({ hint: "  ", docPaths: [] });
		expect(noHint).toContain("用户暂时没有想法");
		expect(noHint).toContain("未选择参考文档");
		expect(noHint).toContain("总迭代 ≤100");
	});

	it("draft contract and prompt explain the long-cycle autonomous run, budget and check timeout", () => {
		expect(DRAFT_CONTRACT).toContain("长周期");
		expect(DRAFT_CONTRACT).toContain("全新的执行会话");
		expect(DRAFT_CONTRACT).toContain("每阶段迭代上限");
		expect(DRAFT_CONTRACT).toContain("自包含");
		const prompt = buildDraftPrompt({
			goal: "G",
			docPaths: ["docs/a.md"],
			attempt: 2,
			previousErrors: ["checks: 缺少"],
			budgetDefaults: { maxIterationsPerMilestone: 5, maxTotalIterations: 12 },
			checkTimeoutSec: 90,
		});
		expect(prompt).toContain("G");
		expect(prompt).toContain("docs/a.md");
		expect(prompt).toContain("checks: 缺少");
		expect(prompt).toContain("reporter");
		expect(prompt).toContain("长周期");
		expect(prompt).toContain("无人值守");
		expect(prompt).toContain("全新的执行会话");
		expect(prompt).toContain("运行方式与默认预算");
		expect(prompt).toContain("每阶段迭代 ≤5");
		expect(prompt).toContain("总迭代 ≤12");
		expect(prompt).toContain("单条检查默认超时 90 秒");
		expect(prompt).toContain("自包含");
		const defaultPrompt = buildDraftPrompt({ goal: "G", docPaths: [], attempt: 1 });
		expect(defaultPrompt).toContain("每阶段迭代 ≤12");
		expect(defaultPrompt).toContain("总迭代 ≤100");
		expect(defaultPrompt).toContain("单轮超时 60 分钟");
		expect(defaultPrompt).toContain("单条检查默认超时 300 秒");
	});

	it("executor prompt assembles charter state, check evidence, handover, feedback and notes deterministically", () => {
		const input = {
			charter,
			milestone: charter.milestones[0]!,
			milestonePosition: 1,
			milestoneCount: 2,
			checks: [charter.checks[0]!],
			latestChecks: [failResult("C1", "s")],
			baseline: [failResult("C1", "s")],
			handover: { status: "continue" as const, summary: "did x", decisions: ["d1"], nextSteps: ["n1"] },
			auditFeedback: { summary: "缺东西", concerns: [{ item: "没测边界", evidence: "check.mjs:3" }] },
			humanNotes: ["请先做最小值"],
			answeredQuestions: [{ question: "用哪个库？", answer: "不用库", byHuman: true }],
			recentCommits: [{ sha: "abcdef1234567890", subject: "iter 1" }],
			lastError: "上一轮超时",
			iterationInMilestone: 2,
			maxIterationsInMilestone: 8,
		};
		const first = buildExecutorPrompt(input);
		expect(first).toBe(buildExecutorPrompt(input));
		expect(first).toContain("核心实现");
		expect(first).toContain("C1 行为检查");
		expect(first).toContain("上一轮交接单");
		expect(first).toContain("没测边界");
		expect(first).toContain("请先做最小值");
		expect(first).toContain("不用库");
		expect(first).toContain("上一轮超时");
		expect(first).toContain("finish_iteration");
		const withTimeout = buildExecutorPrompt({ ...input, iterationTimeoutMin: 30 });
		expect(withTimeout).toContain("本轮时间上限约 30 分钟");
	});

	it("audit prompt includes milestone brief, evidence and diff but the final audit prompt is different", () => {
		const audit = buildAuditPrompt({
			charter,
			milestone: charter.milestones[0]!,
			milestonePosition: 1,
			milestoneCount: 2,
			checks: [charter.checks[0]!],
			checkResults: [okResult("C1")],
			handover: { status: "milestone_ready", summary: "done", decisions: [], nextSteps: [] },
			diffStat: "1 file changed",
			diff: "+return a + b;",
			previousInvalid: "bad json",
		});
		expect(audit).toContain("核心实现");
		expect(audit).toContain("+return a + b;");
		expect(audit).toContain("bad json");
		const finalAudit = buildAuditPrompt({
			charter,
			milestone: null,
			milestonePosition: 0,
			milestoneCount: 2,
			checks: charter.checks,
			checkResults: [okResult("C1"), okResult("C2")],
			doneResults: [okResult("C1"), okResult("C2")],
			answeredQuestions: [{ question: "允许改公开接口吗？", answer: "允许，只此一处", byHuman: true }],
			humanNotes: ["请保留旧字段兼容"],
			diffStat: "2 files changed",
			diff: "+diff",
			finalAudit: true,
			allHandovers: [{ milestoneId: "M1", summary: "done" }],
		});
		expect(finalAudit).toContain("终局审计");
		expect(finalAudit).toContain("advisory");
		expect(finalAudit).toContain("允许改公开接口吗");
		expect(finalAudit).toContain("请保留旧字段兼容");
	});
});

describe("report builder", () => {
	it("builds a pure report with cost, advisories, next steps and apply hints", () => {
		const charter = (validateCharter(baseCharter()) as { ok: true; charter: AutoCharter }).charter;
		const input = {
			goal: "实现 add",
			status: "done" as const,
			charterRev: 1,
			charter,
			milestones: [{ id: "M1", title: "核心实现", position: 0, status: "done" as const, iterations: 2, audits: 1, startCommit: "a", doneCommit: "b" }],
			iterations: [
				{ idx: 0, role: "executor" as const, milestoneId: "M1", status: "done" as const, tokens: { input: 100, output: 50 }, startedAt: 0, finishedAt: 1000 },
			],
			questions: [],
			doneChecks: [okResult("C1"), okResult("C2")],
			finalAudit: { verdict: "met" as const, concerns: [], outOfScope: [], summary: "ok" },
			mutationProofs: [{ checkId: "C1", status: "proven", detail: "ok" }, { checkId: "C2", status: "accepted", detail: "人工接受" }],
			shadowPath: "/data/auto-runs/a/work",
			branch: "auto/a",
			now: 2000,
		};
		const report = buildReport(input);
		expect(report).toEqual(buildReport(input));
		expect(report.outcome).toBe("done");
		expect(report.cost).toEqual({ inputTokens: 100, outputTokens: 50, wallClockMs: 1000 });
		expect(report.applyHint).toContain("git diff baseline..auto/a");
		expect(report.advisories.some((a) => a.includes("C2"))).toBe(true);
		expect(report.advisories.some((a) => a.includes("机械验收"))).toBe(true);
		expect(report.doneChecks).toHaveLength(2);
	});

	it("lists failing done checks and open questions as next steps for non-done outcomes", () => {
		const report = buildReport({
			goal: "g",
			status: "paused",
			charterRev: 1,
			charter: null,
			milestones: [],
			iterations: [],
			questions: [
				{ id: "q1", runId: "r", question: "要不要改接口？", options: [], blocking: true, status: "open", createdAt: 0 },
			],
			doneChecks: [failResult("C1", "s")],
			shadowPath: "",
			branch: "",
		});
		expect(report.outcome).toBe("paused");
		expect(report.nextSteps.some((s) => s.includes("C1"))).toBe(true);
		expect(report.nextSteps.some((s) => s.includes("要不要改接口"))).toBe(true);
	});
});

void goodCheck;
