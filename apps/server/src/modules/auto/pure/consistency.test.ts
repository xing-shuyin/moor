import { describe, expect, it } from "vitest";
import type { AutoCharter, AutoCheckResult } from "@app/protocol";
import { deriveAutoNextGoal, sanitizeAutoNextSteps, stripAutoChainWrapper } from "@app/protocol";
import { validateAutoCharter, applyCheckChangeValidated } from "./layers.js";
import { lintCharterConsistency, reviewOnChangePaths, textRequiresEditingFrozen } from "./consistency.js";
import { baselinePolicyOf, checkKindOf, mutationPolicyOf } from "./check-kind.js";
import { classifyPreflight, describePreflightIssue } from "./preflight.js";
import { compileExecutionPlan } from "./execution-plan.js";
import { assertOptionsHaveEffects, effectForOption, questionFingerprint } from "./questions.js";
import { formatDecisionsForPrompt, projectDecisions } from "./decisions.js";
import { classifyAutoError, leafTokenTotals } from "./decide.js";
import { buildReport } from "./report.js";
import { fromCharterV3, toCharterV3 } from "./charter-v3.js";
import { screenCheckCommand } from "./check-screen.js";

function baseCharter(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 1,
		goal: "实现 add 函数",
		constraints: ["不做与目标无关的改动"],
		checks: [{ id: "C1", desc: "add(2,3) 等于 5", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK", checkFiles: ["check.mjs"] }],
		milestones: [{ id: "M1", title: "实现 add", brief: "让 check.mjs 通过", checks: ["C1"], review: "auto" }],
		done: ["C1"],
		...overrides,
	};
}

function trackedCharter(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return baseCharter({
		requirements: [{ id: "R1", text: "add 返回两数之和" }],
		acceptanceFiles: [{ path: "tests/add.test.mjs", kind: "test", content: "console.log('APP_CHECK_RESULT {\"assertions\":1,\"passed\":1}');\n" }],
		verificationInputs: ["tests/fixtures/"],
		milestones: [
			{
				id: "M1",
				title: "实现 add",
				brief: "让 check.mjs 通过",
				checks: ["C1"],
				review: "auto",
				acceptance: [{ id: "A1", statement: "add(2,3) 等于 5", requirementRefs: ["R1"], checks: ["C1"] }],
			},
		],
		...overrides,
	});
}

describe("charter consistency compiler", () => {
	it("passes a clean legacy charter and a clean tracked charter", () => {
		const legacy = validateAutoCharter(baseCharter());
		expect(legacy.ok).toBe(true);
		const tracked = validateAutoCharter(trackedCharter());
		expect(tracked.ok).toBe(true);
		if (tracked.ok) {
			expect(tracked.charter.requirements).toHaveLength(1);
			expect(tracked.charter.acceptanceFiles).toHaveLength(1);
			expect(tracked.charter.verificationInputs).toEqual(["tests/fixtures/"]);
			expect(tracked.charter.milestones[0]!.acceptance).toHaveLength(1);
		}
	});

	it("rejects a brief/acceptance that asks to edit a frozen check input", () => {
		const charter = baseCharter({
			milestones: [
				{
					id: "M1",
					title: "收紧棘轮",
					brief: "修改 check.mjs 的常量使其等于实测值",
					checks: ["C1"],
					review: "auto",
				},
			],
		});
		const result = validateAutoCharter(charter);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors.join("\n")).toContain("check.mjs");
			expect(result.errors.join("\n")).toContain("一致性冲突");
		}
	});

	it("allows editing a repo test when the check declares freeze:review-on-change, and prefers metric checks", () => {
		const charter = baseCharter({
			checks: [{ id: "C1", desc: "仓库自带守卫", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK", checkFiles: ["check.mjs"], freeze: "review-on-change" }],
			milestones: [{ id: "M1", title: "更新守卫", brief: "修改 check.mjs 的常量到实测值", checks: ["C1"], review: "auto" }],
		});
		expect(validateAutoCharter(charter).ok).toBe(true);

		const metric = validateAutoCharter(
			baseCharter({
				checks: [{ id: "C1", desc: "入口不超过 15 行", kind: "metric", metric: { type: "file-lines", path: "server/plugins.ts", op: "le", value: 15 } }],
				milestones: [{ id: "M1", title: "拆分入口", brief: "把 server/plugins.ts 拆小到 15 行以内", checks: ["C1"], review: "auto" }],
				done: ["C1"],
			}),
		);
		expect(metric.ok).toBe(true);
	});

	it("computes review-on-change paths excluding immutable/bundle/verificationInputs coverage", () => {
		const validated = validateAutoCharter(
			baseCharter({
				checks: [
					{ id: "C1", desc: "守卫", cmd: "node guard.test.mjs", reporter: "json", minTests: 1, checkFiles: ["guard.test.mjs"], freeze: "review-on-change" },
					{ id: "C2", desc: "不可改", cmd: "node frozen.test.mjs", reporter: "json", minTests: 1, checkFiles: ["frozen.test.mjs"] },
					{ id: "C3", desc: "可改", cmd: "node mutable.test.mjs", reporter: "json", minTests: 1, checkFiles: ["mutable.test.mjs"], freeze: "mutable" },
				],
				milestones: [{ id: "M1", title: "x", brief: "实现", checks: ["C1"], review: "auto" }],
				done: ["C1"],
				acceptanceFiles: [{ path: "mutable.test.mjs", kind: "test", content: "// bundle wins" }],
				verificationInputs: [],
			}),
		);
		expect(validated.ok).toBe(true);
		if (!validated.ok) return;
		// C1 review-on-change stays editable; C3 is overridden by the host-owned bundle; C2 is immutable.
		expect(reviewOnChangePaths(validated.charter)).toEqual(["guard.test.mjs"]);
	});

	it("rejects a host-owned acceptance artifact that asserts a frozen constant equals a measured value (ratchet exam)", () => {
		const ratchetTest = [
			"import { readFileSync } from 'node:fs';",
			"const guard = readFileSync('plugin-split.test.ts', 'utf8');",
			"const guardConst = (name) => Number(guard.match(new RegExp(name + ' = (\\\\d+)'))[1]);",
			"const lineCount = (f) => readFileSync(f, 'utf8').split('\\n').length;",
			"it('ratchet equals measured', () => { expect(guardConst('ENTRY_MAX')).toBe(lineCount('plugins.ts')); });",
		].join("\n");
		const charter = baseCharter({
			checks: [
				{ id: "C1", desc: "现有守卫", cmd: "node check.mjs", minTests: 0, successMarker: "CHECK_OK", checkFiles: ["plugin-split.test.ts"] },
				{ id: "C2", desc: "宿主验收", cmd: "node tests/ratchet.test.mjs", reporter: "assertions", minAsserts: 1 },
			],
			milestones: [{ id: "M1", title: "拆入口", brief: "把入口拆小", checks: ["C1", "C2"], review: "auto" }],
			done: ["C1", "C2"],
			acceptanceFiles: [{ path: "tests/ratchet.test.mjs", kind: "test", content: ratchetTest }],
		});
		const result = validateAutoCharter(charter);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.errors.join("\n")).toContain("棘轮");
			expect(result.errors.join("\n")).toContain("metric");
		}
	});

	it("rejects mutationPolicy:required on structural checks and warns on red-to-green structural defaults", () => {
		const charter = baseCharter({
			checks: [{ id: "C1", desc: "类型检查", cmd: "npm run typecheck", minTests: 0, successMarker: "OK", mutationPolicy: "required" }],
			milestones: [{ id: "M1", title: "实现", brief: "让类型检查通过", checks: ["C1"], review: "auto" }],
			done: ["C1"],
		});
		const result = validateAutoCharter(charter);
		expect(result.ok).toBe(false);
		if (!result.ok) expect(result.errors.join("\n")).toContain("mutationPolicy");

		const warn = lintCharterConsistency(
			validateAutoCharter(baseCharter()).ok
				? (validateAutoCharter(baseCharter()) as { ok: true; charter: AutoCharter }).charter
				: ({} as AutoCharter),
		);
		expect(warn.errors).toEqual([]);
	});
});

describe("check kind / baseline / mutation policy", () => {
	const mk = (patch: Record<string, unknown>) => ({ id: "C1", desc: "x", ...patch }) as never;

	it("infers structural commands, metric and expect checks", () => {
		expect(checkKindOf(mk({ cmd: "npm run typecheck" }))).toBe("structural");
		expect(checkKindOf(mk({ cmd: "npx prettier --check ." }))).toBe("structural");
		expect(checkKindOf(mk({ cmd: "npm run build" }))).toBe("structural");
		expect(checkKindOf(mk({ cmd: "npx vitest run server/build.test.ts", reporter: "json", minTests: 1 }))).toBe("acceptance");
		expect(checkKindOf(mk({ metric: { type: "file-lines", path: "a.ts", op: "le", value: 1 } }))).toBe("metric");
		expect(checkKindOf(mk({ expect: { file: "a.txt", contains: "x" } }))).toBe("structural");
	});

	it("applies baseline and mutation defaults by kind", () => {
		const structural = mk({ cmd: "npm run typecheck" });
		expect(baselinePolicyOf(structural)).toBe("keep-green");
		expect(mutationPolicyOf(structural)).toBe("skip");

		const acceptance = mk({ cmd: "node check.mjs", reporter: "json", minTests: 1 });
		expect(baselinePolicyOf(acceptance)).toBe("red-to-green");
		expect(mutationPolicyOf(acceptance, false)).toBe("optional");
		// baseline-green structured guard is a regression check, not acceptance evidence
		expect(mutationPolicyOf(acceptance, true)).toBe("skip");

		// weak marker regression check still gets a mutation proof (may surface too_weak)
		const weak = mk({ cmd: "node always.mjs", minTests: 0, successMarker: "OK" });
		expect(mutationPolicyOf(weak, true)).toBe("optional");

		const metric = mk({ metric: { type: "file-lines", path: "a.ts", op: "le", value: 1 } });
		expect(baselinePolicyOf(metric)).toBe("red-to-green");
		expect(baselinePolicyOf(mk({ metric: { type: "file-lines", path: "a.ts", op: "le", value: 1 }, baselinePolicy: "keep-green" }))).toBe("keep-green");
		expect(mutationPolicyOf(metric)).toBe("skip");
	});
});

describe("preflight classification", () => {
	const charter = validateAutoCharter(
		baseCharter({
			checks: [
				{ id: "C1", desc: "行为", cmd: "node check.mjs", reporter: "json", minTests: 1 },
				{ id: "C2", desc: "结构", cmd: "npm run typecheck", minTests: 0, successMarker: "OK" },
			],
			milestones: [{ id: "M1", title: "x", brief: "实现", checks: ["C1"], review: "auto" }],
			done: ["C1", "C2"],
		}),
	);
	const ch = (charter as { ok: true; charter: AutoCharter }).charter;
	const res = (checkId: string, patch: Partial<AutoCheckResult>): AutoCheckResult => ({
		checkId,
		ok: false,
		summary: "fail",
		output: "",
		durationMs: 1,
		...patch,
	});

	it("allows expected red-to-green baseline failures", () => {
		const report = classifyPreflight(ch, [res("C1", { reason: "assertions_failed", summary: "0/3 通过" }), res("C2", { ok: true, summary: "ok" })]);
		expect(report.ok).toBe(true);
		expect(report.blocking).toEqual([]);
	});

	it("blocks env, denied, protocol, zero-test and keep-green red failures", () => {
		const env = classifyPreflight(ch, [
			res("C1", { exitCode: 127, reason: "exit_nonzero", summary: "exit 127", output: "/usr/bin/bash: line 1: node: command not found" }),
			res("C2", { ok: true }),
		]);
		expect(env.ok).toBe(false);
		expect(env.blocking[0]!.category).toBe("env_unavailable");
		expect(describePreflightIssue(env.blocking[0]!)).toContain("PATH");

		const denied = classifyPreflight(ch, [res("C1", { reason: "denied", summary: "已拒绝" }), res("C2", { ok: true })]);
		expect(denied.blocking[0]!.category).toBe("denied");

		const zero = classifyPreflight(ch, [res("C1", { reason: "zero_tests", summary: "0 个用例" }), res("C2", { ok: true })]);
		expect(zero.blocking[0]!.category).toBe("zero_tests");

		const proto = classifyPreflight(ch, [res("C1", { reason: "exit_nonzero", summary: "未通过 · exit 0（输出里没有可解析的测试报告 JSON）" }), res("C2", { ok: true })]);
		expect(proto.blocking[0]!.category).toBe("protocol_error");

		const structuralRed = classifyPreflight(ch, [res("C1", { reason: "assertions_failed", summary: "0/3" }), res("C2", { exitCode: 1, reason: "exit_nonzero", summary: "type error" })]);
		expect(structuralRed.ok).toBe(false);
		expect(structuralRed.blocking[0]!.checkId).toBe("C2");
		expect(structuralRed.blocking[0]!.category).toBe("baseline_red");
	});

	it("honors explicit waivers for blocking checks", () => {
		const report = classifyPreflight(
			ch,
			[res("C1", { exitCode: 127, summary: "exit 127" }), res("C2", { exitCode: 1, reason: "exit_nonzero", summary: "type error" })],
			["C1", "C2"],
		);
		expect(report.ok).toBe(true);
		expect(report.waived.map((i) => i.checkId)).toEqual(["C1", "C2"]);
	});
});

describe("applyCheckChangeValidated preserves acceptance fields", () => {
	it("keeps requirements / acceptance / bundle / verificationInputs after replacing a check", () => {
		const tracked = trackedCharter({
			checks: [
				{ id: "C1", desc: "add(2,3) 等于 5", cmd: "node check.mjs", reporter: "assertions", minAsserts: 1, checkFiles: ["check.mjs"] },
				{ id: "C2", desc: "宿主验收", cmd: "node tests/add.test.mjs", reporter: "assertions", minAsserts: 1 },
			],
			milestones: [
				{
					id: "M1",
					title: "实现 add",
					brief: "让检查通过",
					checks: ["C1", "C2"],
					review: "auto",
					acceptance: [{ id: "A1", statement: "add(2,3) 等于 5", requirementRefs: ["R1"], checks: ["C1"] }],
				},
			],
			done: ["C1", "C2"],
		});
		const validated = validateAutoCharter(tracked);
		expect(validated.ok).toBe(true);
		if (!validated.ok) return;
		const updated = { ...validated.charter.checks[0]!, desc: "更新后的行为检查" };
		const applied = applyCheckChangeValidated(validated.charter, updated);
		expect(applied.ok).toBe(true);
		if (!applied.ok) return;
		expect(applied.charter.checks[0]!.desc).toBe("更新后的行为检查");
		expect(applied.charter.requirements).toEqual(validated.charter.requirements);
		expect(applied.charter.acceptanceFiles).toEqual(validated.charter.acceptanceFiles);
		expect(applied.charter.verificationInputs).toEqual(["tests/fixtures/"]);
		expect(applied.charter.milestones[0]!.acceptance).toEqual(validated.charter.milestones[0]!.acceptance);
	});

	it("rejects a check replacement that introduces a consistency conflict", () => {
		const validated = validateAutoCharter(trackedCharter());
		expect(validated.ok).toBe(true);
		if (!validated.ok) return;
		const bad = { ...validated.charter.checks[0]!, cmd: "npx vitest run --changed", reporter: "json" as const, minTests: 1, successMarker: undefined };
		const applied = applyCheckChangeValidated(validated.charter, bad);
		expect(applied.ok).toBe(false);
		if (!applied.ok) expect(applied.errors.join("\n")).toContain("--changed");
	});
});

describe("charter v3 split + frozen-ratchet incident replay", () => {
	it("splits a charter into contract / plan / verification and round-trips losslessly", () => {
		const validated = validateAutoCharter(trackedCharter());
		expect(validated.ok).toBe(true);
		if (!validated.ok) return;
		const v3 = toCharterV3(validated.charter);
		expect(v3.version).toBe(3);
		expect(v3.contract.goal).toBe("实现 add 函数");
		expect(v3.plan.milestones[0]!.acceptance).toHaveLength(1);
		expect(v3.verification.requirements).toHaveLength(1);
		expect(v3.verification.checks.map((c) => c.id)).toEqual(["C1"]);
		expect(v3.verification.acceptanceFiles).toHaveLength(1);
		const back = fromCharterV3(v3);
		expect(back.goal).toBe(validated.charter.goal);
		expect(back.requirements).toEqual(validated.charter.requirements);
		expect(back.acceptanceFiles).toEqual(validated.charter.acceptanceFiles);
		expect(back.milestones[0]!.acceptance).toEqual(validated.charter.milestones[0]!.acceptance);
		expect(validateAutoCharter(back).ok).toBe(true);
		// v3 is accepted directly as a first-class input format (draft/confirm/edit/checkChange).
		const direct = validateAutoCharter(v3);
		expect(direct.ok).toBe(true);
		if (direct.ok) {
			expect(direct.charter.goal).toBe(validated.charter.goal);
			expect(direct.charter.milestones[0]!.acceptance).toEqual(validated.charter.milestones[0]!.acceptance);
		}
	});

	it("blocks the historical frozen-ratchet charter at validation and accepts the metric-based repair", () => {
		const ratchetTest = [
			"import { readFileSync } from 'node:fs';",
			"const guard = readFileSync('plugin-split.test.ts', 'utf8');",
			"const lineCount = (f) => readFileSync(f, 'utf8').split('\\n').length;",
			"it('ratchet equals measured', () => { expect(guard.includes('ENTRY_MAX')).toBe(true); expect(lineCount('plugins.ts')).toBeLessThanOrEqual(40); });",
		].join("\n");
		const historical = baseCharter({
			goal: "拆分 server/plugins.ts 并收紧 plugin-split.test.ts 的 ENTRY_MAX 到实测值",
			checks: [{ id: "C7", desc: "现有拆分守卫", cmd: "npx vitest run server/plugins/plugin-split.test.ts", reporter: "json", minTests: 1 }],
			milestones: [{ id: "M1", title: "拆分", brief: "修改 plugin-split.test.ts 的 ENTRY_MAX 到实测值", checks: ["C7"], review: "auto" }],
			done: ["C7"],
			acceptanceFiles: [{ path: "tests/ratchet.test.mjs", kind: "test", content: ratchetTest }],
		});
		const blocked = validateAutoCharter(historical);
		expect(blocked.ok).toBe(false);
		if (!blocked.ok) {
			const text = blocked.errors.join("\n");
			expect(text).toContain("plugin-split.test.ts");
			expect(text).toContain("棘轮");
			expect(text).toContain("metric");
		}

		const repaired = baseCharter({
			goal: "把 server/plugins.ts 入口精简到 15 行以内",
			constraints: ["行为不变"],
			checks: [{ id: "C1", desc: "入口不超过 15 行", kind: "metric", metric: { type: "file-lines", path: "server/plugins.ts", op: "le", value: 15 } }],
			milestones: [
				{
					id: "M1",
					title: "拆入口",
					brief: "把 server/plugins.ts 入口精简到 15 行以内，行为不变",
					checks: ["C1"],
					review: "auto",
					writePaths: ["server/plugins.ts", "server/plugins/"],
				},
			],
			done: ["C1"],
		});
		const ok = validateAutoCharter(repaired);
		expect(ok.ok).toBe(true);
		if (ok.ok) {
			const v3 = toCharterV3(ok.charter);
			expect(v3.verification.checks[0]!.metric?.type).toBe("file-lines");
			const plan = compileExecutionPlan(ok.charter);
			expect(plan.checks.C1).toMatchObject({ kind: "metric", baselinePolicy: "red-to-green", mutationPolicy: "skip", inDone: true, inCleanRoom: true });
			const preflight = classifyPreflight(ok.charter, [{ checkId: "C1", ok: false, summary: "= 29 行（要求 le 15）", output: "", durationMs: 1, reason: "assert_mismatch" }]);
			expect(preflight.ok).toBe(true);
		}
	});
});

describe("DecisionLedger projection", () => {
	it("projects human/host decisions into typed prompt lines", () => {
		const records = projectDecisions([
			{ id: "e1", at: 1, actor: "human", type: "preflight_waived", data: { checkIds: ["C3"] } },
			{ id: "e2", at: 2, actor: "human", type: "tamper_accepted", data: { files: ["check.mjs"], charterRev: 2 } },
			{ id: "e3", at: 3, actor: "host", type: "tamper_auto_restored", data: { files: ["check.mjs"] } },
			{ id: "e4", at: 4, actor: "human", type: "charter_check_changed", data: { checkId: "C1", charterRev: 3 } },
			{ id: "e5", at: 5, actor: "human", type: "charter_amended_by_audit", data: { charterRev: 4, checkIds: ["C1"], summary: "修订检查 C1" } },
			{ id: "e6", at: 6, actor: "human", type: "milestone_accepted", data: { milestoneId: "M1" } },
			{ id: "e7", at: 7, actor: "host", type: "preflight_passed", data: {} },
		]);
		expect(records.map((r) => r.kind)).toEqual(["waiver", "tamper_accept", "restore", "check_change", "charter_amend", "milestone_accept"]);
		expect(records[0]!.summary).toContain("C3");
		expect(records[1]!.summary).toContain("charterRev 2");
		expect(records[2]!.actor).toBe("host");
		const lines = formatDecisionsForPrompt(records);
		expect(lines.join("\n")).toContain("[waiver]");
		expect(lines.join("\n")).toContain("charterRev 3");
		expect(lines.join("\n")).toContain("M1");
	});
});

describe("question governance", () => {
	it("has a registered effect for every host option and dedupes fingerprints", () => {
		expect(() => assertOptionsHaveEffects("tamper", [{ id: "keep_frozen", label: "x", reversible: true }, { id: "accept", label: "y", reversible: true }, { id: "stop", label: "z", reversible: false }])).not.toThrow();
		expect(() => assertOptionsHaveEffects("tamper", [{ id: "unknown", label: "x", reversible: true }])).toThrow(/no registered effect/);
		expect(effectForOption("mutation_dirty", "clean")).toBe("clean_shadow");
		expect(effectForOption("preflight", "waive")).toBe("waive_preflight");
		expect(effectForOption("", "anything")).toBe("note");
		expect(questionFingerprint({ kind: "tamper", files: ["b.ts", "a.ts"] })).toBe(questionFingerprint({ kind: "tamper", files: ["a.ts", "b.ts"] }));
		expect(questionFingerprint({ kind: "tamper", files: ["a.ts"] })).not.toBe(questionFingerprint({ kind: "tamper", files: ["b.ts"] }));
	});
});

describe("next-goal sanitization", () => {
	it("detects follow-up steps that would edit frozen paths (and ignores negated mentions)", () => {
		expect(textRequiresEditingFrozen("把 check.mjs 的常量收紧到实测值", ["check.mjs"])).toEqual(["check.mjs"]);
		expect(textRequiresEditingFrozen("不要修改 check.mjs，只改实现", ["check.mjs"])).toEqual([]);
		expect(textRequiresEditingFrozen("拆下一个模块", ["check.mjs"])).toEqual([]);
	});

	it("drops no-op steps, strips nested wrappers and never returns empty-shell goals", () => {
		expect(sanitizeAutoNextSteps(["无：当前阶段验收全部达成", "后续若再拆模块，先降其它模块行数", "无需继续", "无", "下一步"])).toEqual([
			"后续若再拆模块，先降其它模块行数",
			"下一步",
		]);
		expect(deriveAutoNextGoal("做 A", ["无：当前阶段验收全部达成"])).toBe("");
		expect(stripAutoChainWrapper("接续「接续「继续 Phase 2 拆分」的后续工作：无：当前阶段验收全部达成」的后续工作：拆下一个模块")).toBe("继续 Phase 2 拆分");
		const goal = deriveAutoNextGoal("接续「旧目标」的后续工作：拆模块", ["拆下一个模块"]);
		expect(goal).toBe("接续「旧目标」的后续工作：拆下一个模块");
		expect(goal).not.toContain("接续「接续「");
	});
});

describe("observability helpers", () => {
	it("counts invocation tokens only on leaf/attempt rows", () => {
		const totals = leafTokenTotals([
			{ path: "review", parentPath: null, tokens: { input: 100, output: 20 } },
			{ path: "review/try-1", parentPath: "review", tokens: { input: 40, output: 10 } },
			{ path: "review/try-2", parentPath: "review", tokens: { input: 60, output: 10 } },
			{ path: "draft", parentPath: null, tokens: null },
			{ path: "draft/try-1", parentPath: "draft", tokens: { input: 5, output: 5 } },
		]);
		expect(totals).toEqual({ input: 105, output: 25, total: 130 });
	});

	it("report summarizes error kinds and leaf-only invocation token totals", () => {
		const inv = (path: string, parentPath: string | null, input: number, output: number) => ({
			path,
			parentPath,
			depth: parentPath ? 1 : 0,
			slot: "review",
			contract: "review",
			kind: "model",
			status: "done" as const,
			tokens: { input, output },
			startedAt: 0,
		});
		const report = buildReport({
			goal: "x",
			status: "done",
			charterRev: 1,
			charter: null,
			milestones: [],
			iterations: [
				{
					idx: 1,
					role: "executor",
					milestoneId: "M1",
					status: "failed",
					error: "单轮超过时间上限（60 分钟）被中止",
					errorKind: "timeout",
					startedAt: 0,
					finishedAt: 100,
					tokens: { input: 10, output: 5 },
					invocations: [inv("review", null, 100, 20), inv("review/try-1", "review", 40, 10), inv("review/try-2", "review", 60, 10)],
				},
			],
			questions: [],
			doneChecks: [],
			shadowPath: "",
			branch: "",
		});
		expect(report.advisories.some((a) => a.includes("timeout×1"))).toBe(true);
		expect(report.cost.invocationTokens).toEqual({ input: 100, output: 20 });
	});

	it("classifies errors into stable coarse kinds", () => {
		expect(classifyAutoError("内部错误：/usr/bin/bash: node: command not found")).toBe("env");
		expect(classifyAutoError("验收工件/冻结闭包被修改：check.mjs")).toBe("tamper");
		expect(classifyAutoError("单轮超过时间上限（60 分钟）被中止")).toBe("timeout");
		expect(classifyAutoError("token 预算已用尽（上限 40000000）")).toBe("budget");
		expect(classifyAutoError("写入范围违规：只读阶段 M1 禁止修改文件：impl.mjs")).toBe("scope");
		expect(classifyAutoError("输出不是合法 JSON 对象")).toBe("protocol");
		expect(classifyAutoError("模型会话失败：gateway 502")).toBe("model");
		expect(classifyAutoError("git bundle 失败")).toBe("git");
		expect(classifyAutoError("something else")).toBe("unknown");
	});
});

describe("check screen --changed rule", () => {
	it("rejects bare --changed but allows --changed=<baseline>", () => {
		expect(screenCheckCommand("npx vitest run --changed --reporter=json").allowed).toBe(false);
		expect(screenCheckCommand("npx vitest run --changed=abc123 --reporter=json").allowed).toBe(true);
		expect(screenCheckCommand("npx vitest run --reporter=json").allowed).toBe(true);
	});
});
