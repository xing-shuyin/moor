import { describe, expect, it } from "vitest";
import type { AutoAcceptanceMatrixEntry, AutoCharter, AutoCheck } from "@app/protocol";
import { DEFAULT_DELIVERY_POLICY } from "@app/protocol";
import { validateAutoCharter, extractLayerOutput } from "./layers.js";
import {
	buildAcceptanceMatrix,
	canAutoApply,
	classifyCheckResult,
	classifyChecks,
	computeAssurance,
	isProductionCodeFile,
	isTestInfraPath,
	lintAcceptance,
	matchesVerificationPattern,
	normalizeVerificationInput,
	type AssuranceInput,
} from "./acceptance.js";
import { assessDeliveryRisk, pathMatchesGlob } from "./delivery-risk.js";
import { buildDeliveryManifest, canonicalJson, verifyDeliveryManifest } from "./manifest.js";
import { parseEvidenceAnchor } from "./evidence.js";

function trackedCharter(overrides: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 1,
		goal: "实现 add",
		constraints: ["不改无关文件"],
		requirements: [{ id: "R1", text: "add(a,b) 返回两数之和" }],
		checks: [
			{ id: "C1", desc: "断言检查", cmd: "node tests/add.mjs", reporter: "assertions", minAsserts: 2 },
			{ id: "C2", desc: "静态断言", expect: { file: "src/add.ts", contains: "return a + b" } },
		],
		milestones: [
			{
				id: "M1",
				title: "实现",
				brief: "实现 add 并通过断言",
				checks: ["C1"],
				review: "auto",
				acceptance: [{ id: "A1", statement: "add 行为正确", requirementRefs: ["R1"], checks: ["C1"] }],
			},
		],
		done: ["C1", "C2"],
		acceptanceFiles: [{ path: "tests/add.mjs", kind: "script", content: 'console.log("APP_CHECK_RESULT {\\"assertions\\":2,\\"passed\\":2}");\n' }],
		verificationInputs: ["tests/fixtures/"],
		...overrides,
	};
}

describe("acceptance validation (baseline v1)", () => {
	it("accepts a tracked charter with acceptance files and defaults productionRoots", () => {
		const out = validateAutoCharter(trackedCharter());
		expect(out.ok).toBe(true);
		if (!out.ok) return;
		expect(out.charter.requirements).toEqual([{ id: "R1", text: "add(a,b) 返回两数之和" }]);
		expect(out.charter.milestones[0]!.acceptance?.[0]?.id).toBe("A1");
		expect(out.charter.acceptanceFiles?.[0]?.path).toBe("tests/add.mjs");
		expect(out.charter.verificationInputs).toEqual(["tests/fixtures/"]);
		expect(out.charter.productionRoots).toEqual(["src/", "apps/", "packages/", "lib/", "scripts/"]);
	});

	it("accepts normalized production roots on re-validation (idempotent confirm)", () => {
		const first = validateAutoCharter(trackedCharter({ productionRoots: ["server/universal"] }));
		expect(first.ok).toBe(true);
		if (!first.ok) return;
		expect(first.charter.productionRoots).toEqual(["server/universal/"]);
		const second = validateAutoCharter(JSON.parse(JSON.stringify(first.charter)) as unknown);
		expect(second.ok).toBe(true);
		if (second.ok) expect(second.charter.productionRoots).toEqual(["server/universal/"]);
		const direct = validateAutoCharter(trackedCharter({ productionRoots: ["server/universal/"] }));
		expect(direct.ok).toBe(true);
		for (const bad of ["/abs/path", "../escape", "src/*", "src/**"]) {
			const out = validateAutoCharter(trackedCharter({ productionRoots: [bad] }));
			expect(out.ok).toBe(false);
			if (!out.ok) expect(out.errors.join("\n")).toMatch(/productionRoots\[0\]/);
		}
	});

	it("accepts legacy charters without requirements/acceptance", () => {
		const legacy = validateAutoCharter({
			version: 1,
			goal: "g",
			constraints: [],
			checks: [{ id: "C1", desc: "d", cmd: "node a.mjs", minTests: 0, successMarker: "OK" }],
			milestones: [{ id: "M1", title: "t", brief: "b", checks: ["C1"] }],
			done: ["C1"],
		});
		expect(legacy.ok).toBe(true);
		if (legacy.ok) expect(legacy.charter.requirements).toBeUndefined();
	});

	it("rejects missing milestones coverage, dangling refs, reviewOnly/checks conflicts and bad paths", () => {
		const cases: Array<[Record<string, unknown>, RegExp]> = [
			[trackedCharter({ requirements: [] }), /requirements/],
			[trackedCharter({ requirements: [{ id: "R1", text: "a" }, { id: "R2", text: "unused" }] }), /需求 "R2" 没有被任何验收项引用/],
			[
				trackedCharter({
					milestones: [{ id: "M1", title: "t", brief: "b", checks: ["C1"], acceptance: [{ id: "A1", statement: "s", requirementRefs: ["R1"], checks: ["C1"], reviewOnly: true }] }],
				}),
				/reviewOnly 为 true 时 checks 必须为空/,
			],
			[
				trackedCharter({
					milestones: [{ id: "M1", title: "t", brief: "b", checks: ["C1"], acceptance: [{ id: "A1", statement: "s", requirementRefs: ["R9"], checks: ["C1"] }] }],
				}),
				/不存在的需求 "R9"/,
			],
			[trackedCharter({ acceptanceFiles: [{ path: "../evil.mjs", kind: "script", content: "x" }] }), /acceptanceFiles\[0\]\.path/],
			[trackedCharter({ verificationInputs: ["/abs/*"] }), /verificationInputs\[0\]/],
			[trackedCharter({ checks: [{ id: "C1", desc: "x", cmd: "node a.mjs", reporter: "assertions", minTests: 1 }] }), /不能同时设置 minTests/],
			[trackedCharter({ checks: [{ id: "C1", desc: "x", cmd: "node a.mjs", reporter: "assertions", minAsserts: 0 }] }), /minAsserts/],
		];
		for (const [charter, pattern] of cases) {
			const out = validateAutoCharter(charter);
			expect(out.ok).toBe(false);
			if (!out.ok) expect(out.errors.join("\n")).toMatch(pattern);
		}
	});

	it("lints weak-only items, reviewOnly ratio and weak checks", () => {
		const out = validateAutoCharter(
			trackedCharter({
				milestones: [
					{
						id: "M1",
						title: "t",
						brief: "b",
						checks: ["C2"],
						acceptance: [
							{ id: "A1", statement: "s", requirementRefs: ["R1"], checks: ["C2"] },
							{ id: "A2", statement: "s2", requirementRefs: ["R1"], reviewOnly: true, checks: [] },
							{ id: "A3", statement: "s3", requirementRefs: ["R1"], reviewOnly: true, checks: [] },
						],
					},
				],
			}),
		);
		expect(out.ok).toBe(true);
		if (!out.ok) return;
		const warnings = lintAcceptance(out.charter);
		expect(warnings.join("\n")).toMatch(/仅由弱检查/);
		expect(warnings.join("\n")).toMatch(/reviewOnly 验收项占比超过一半/);
	});
});

describe("check strength, acceptance matrix and assurance rules", () => {
	const tracked = (() => {
		const out = validateAutoCharter(trackedCharter());
		if (!out.ok) throw new Error(`bad fixture: ${out.errors.join("; ")}`);
		return out.charter;
	})();
	const check = tracked.checks[0] as AutoCheck;
	const result = (ok: boolean, extra: Record<string, unknown> = {}) => ({ checkId: "C1", ok, summary: ok ? "ok" : "fail", output: "", durationMs: 1, ...extra });
	const baselineRed = result(false, { exitCode: 1, totalTests: 2, passedTests: 0, failedTests: 2 });
	const finalGreen = result(true, { exitCode: 0, totalTests: 2, passedTests: 2, failedTests: 0 });

	it("classifies structured checks against baseline; weak checks never become discriminating", () => {
		expect(classifyCheckResult({ check, result: finalGreen, baseline: baselineRed })).toBe("acceptance-discriminating");
		expect(classifyCheckResult({ check, result: finalGreen, baseline: result(true, { totalTests: 2, passedTests: 2 }) })).toBe("regression");
		expect(classifyCheckResult({ check, result: result(true), baseline: baselineRed })).toBe("invalid");
		expect(classifyCheckResult({ check: tracked.checks[1] as AutoCheck, result: { checkId: "C2", ok: true, summary: "ok", output: "", durationMs: 1 }, baseline: { checkId: "C2", ok: false, summary: "no", output: "", durationMs: 1 } })).toBe("weak-static");
	});

	it("builds the acceptance matrix: discriminating pass verifies; weak or failing checks do not", () => {
		const verified = buildAcceptanceMatrix(tracked, [finalGreen, { checkId: "C2", ok: true, summary: "ok", output: "", durationMs: 1, evidenceId: "e2" }], [baselineRed]);
		expect(verified[0]?.status).toBe("verified");
		const weakOnly = buildAcceptanceMatrix(tracked, [finalGreen], [result(true, { totalTests: 2, passedTests: 2 })]);
		expect(weakOnly[0]?.status).toBe("unverified");
		expect(weakOnly[0]?.checks[0]?.classification).toBe("regression");
		const notStructured = buildAcceptanceMatrix(tracked, [result(true)], [baselineRed]);
		expect(notStructured[0]?.checks[0]?.classification).toBe("invalid");
		const classes = classifyChecks(tracked.checks, [finalGreen], [baselineRed]);
		expect(classes.C1).toBe("acceptance-discriminating");
	});

	const baseAssurance = (): AssuranceInput => ({
		cleanRoomOk: true,
		stable: true,
		sandboxMode: "container",
		risk: { level: "low", categories: [], reasons: [] },
		tracked: true,
		matrix: [{ itemId: "A1", statement: "s", requirementRefs: ["R1"], checks: [{ checkId: "C1", classification: "acceptance-discriminating", baselineOk: false, finalOk: true, evidenceId: "e1" }], status: "verified" }],
		doneChecksOk: true,
		regressionChecksOk: true,
		unresolvedReview: false,
		skippedReview: false,
		skippedFinalReview: false,
		acceptedWeak: false,
		acceptedGap: false,
		mutationRequired: false,
		mutationProven: true,
		policy: DEFAULT_DELIVERY_POLICY,
	});

	it("returns verified only when container sandbox + full coverage + no caveats", () => {
		expect(computeAssurance(baseAssurance())).toMatchObject({ status: "verified", assurance: "verified", caveats: [] });
		const local = computeAssurance({ ...baseAssurance(), sandboxMode: "local-restricted" });
		expect(local.status).toBe("verified_with_caveats");
		expect(local.caveats.join("\n")).toMatch(/local-restricted/);
		const untracked = computeAssurance({ ...baseAssurance(), tracked: false, matrix: [] });
		expect(untracked.status).toBe("verified_with_caveats");
		expect(untracked.caveats.join("\n")).toMatch(/旧章程/);
		const skip = computeAssurance({ ...baseAssurance(), skippedReview: true });
		expect(skip.status).toBe("verified_with_caveats");
		const reviewOnly = computeAssurance({ ...baseAssurance(), matrix: [{ ...baseAssurance().matrix[0]!, status: "review_only" as const }] });
		expect(reviewOnly.status).toBe("verified_with_caveats");
		expect(reviewOnly.caveats.join("\n")).toMatch(/reviewOnly/);
		expect(computeAssurance({ ...baseAssurance(), cleanRoomOk: false }).status).toBe("not_verified");
		expect(computeAssurance({ ...baseAssurance(), stable: false }).status).toBe("not_verified");
		expect(computeAssurance({ ...baseAssurance(), environmentBlocked: true }).status).toBe("environment_blocked");
		expect(computeAssurance({ ...baseAssurance(), acceptedWeak: true }).status).toBe("verified_with_caveats");
		expect(computeAssurance({ ...baseAssurance(), mutationRequired: true, mutationProven: false }).status).toBe("not_verified");
		expect(computeAssurance({ ...baseAssurance(), risk: { level: "high", categories: ["deps"], reasons: [] }, skippedReview: true }).status).toBe("not_verified");
	});

	it("gates auto-apply strictly (autoApply off, non-container, caveats, risk threshold)", () => {
		const ok = { assurance: "verified" as const, caveats: [], sandboxMode: "container" as const, risk: { level: "low" as const, categories: [], reasons: [] }, policy: { ...DEFAULT_DELIVERY_POLICY, autoApplyMaxRisk: "low" as const }, autoApplySetting: true };
		expect(canAutoApply(ok)).toEqual({ ok: true });
		expect(canAutoApply({ ...ok, autoApplySetting: false }).ok).toBe(false);
		expect(canAutoApply({ ...ok, sandboxMode: "local-restricted" }).ok).toBe(false);
		expect(canAutoApply({ ...ok, assurance: "verified_with_caveats" }).ok).toBe(false);
		expect(canAutoApply({ ...ok, caveats: ["x"] }).ok).toBe(false);
		expect(canAutoApply({ ...ok, risk: { ...ok.risk, level: "medium" } }).ok).toBe(false);
		expect(canAutoApply({ ...ok, risk: { ...ok.risk, level: "medium" }, policy: { ...ok.policy, autoApplyMaxRisk: "medium" } }).ok).toBe(true);
		expect(canAutoApply({ ...ok, risk: { ...ok.risk, level: "high" }, policy: { ...ok.policy, autoApplyMaxRisk: "medium" } }).ok).toBe(false);
	});
});

describe("closure patterns, delivery risk, manifest and evidence anchors", () => {
	it("classifies test infrastructure / production code / verification input patterns", () => {
		expect(isTestInfraPath("tests/add.test.ts")).toBe(true);
		expect(isTestInfraPath("src/a.test.ts")).toBe(true);
		expect(isTestInfraPath("vitest.config.ts")).toBe(true);
		expect(isTestInfraPath("tests/fixtures/data.json")).toBe(true);
		expect(isTestInfraPath("src/add.ts")).toBe(false);
		expect(isProductionCodeFile("src/add.ts", ["src/"])).toBe(true);
		expect(isProductionCodeFile("other/add.ts", ["src/"])).toBe(false);
		expect(isProductionCodeFile("impl.mjs", ["src/"])).toBe(true);
		expect(isProductionCodeFile("tests/helper.mjs", ["src/"])).toBe(false);
		expect(matchesVerificationPattern("tests/fixtures/a.json", "tests/fixtures/")).toBe(true);
		expect(matchesVerificationPattern("tests/fixtures/deep/a.json", "tests/fixtures/")).toBe(true);
		expect(matchesVerificationPattern("tests/a.test.ts", "tests/**/*.test.ts")).toBe(true);
		expect(matchesVerificationPattern("src/a.test.ts", "tests/**")).toBe(false);
		expect(normalizeVerificationInput("../evil")).toBeNull();
		expect(normalizeVerificationInput("!tests")).toBeNull();
		expect(pathMatchesGlob(".github/workflows/ci.yml", ".github/**")).toBe(true);
		expect(pathMatchesGlob("package-lock.json", "**/package-lock.json")).toBe(true);
	});

	it("grades delivery risk deterministically (docs low, code medium, deps/CI/auth critical, wide changes high)", () => {
		const policy = DEFAULT_DELIVERY_POLICY;
		const risk = (files: Array<{ path: string; status?: "added" | "modified" | "deleted" }>) =>
			assessDeliveryRisk({ artifact: { changedFiles: files.map((f) => ({ path: f.path, status: f.status ?? "modified", sha256: null })) }, policy }).level;
		expect(risk([{ path: "README.md" }, { path: "docs/a.md" }])).toBe("low");
		expect(risk([{ path: "src/a.ts" }])).toBe("medium");
		expect(risk([{ path: "src/a.test.ts" }])).toBe("low");
		expect(risk([{ path: "src/a.test.ts", status: "deleted" }])).toBe("high");
		expect(risk([{ path: "package-lock.json" }])).toBe("critical");
		expect(risk([{ path: "package.json" }])).toBe("critical");
		expect(risk([{ path: ".github/workflows/ci.yml" }])).toBe("critical");
		expect(risk([{ path: "src/auth/login.ts" }])).toBe("critical");
		expect(risk([{ path: "packages/db/migrations/001.sql" }])).toBe("critical");
		expect(risk([{ path: "src/logo.png" }])).not.toBe("low");
		expect(risk(Array.from({ length: 26 }, (_, i) => ({ path: `src/f${i}.ts` })))).toBe("high");
	});

	it("canonical manifest roundtrip verifies and detects tampering", () => {
		const manifest = buildDeliveryManifest({ run: { b: 2, a: 1 }, charter: { goal: "x" }, assurance: { level: "verified" } });
		expect(verifyDeliveryManifest(manifest)).toEqual({ ok: true, errors: [] });
		expect(canonicalJson({ b: 2, a: [1, { d: 4, c: 3 }] })).toBe('{"a":[1,{"c":3,"d":4}],"b":2}');
		const tampered = JSON.parse(JSON.stringify(manifest)) as typeof manifest;
		const run = JSON.parse(tampered.sections.run!) as { a: number };
		run.a = 999;
		tampered.sections.run = JSON.stringify(run);
		expect(verifyDeliveryManifest(tampered).ok).toBe(false);
		const rootTampered = JSON.parse(JSON.stringify(manifest)) as typeof manifest;
		rootTampered.rootSha256 = "0".repeat(64);
		expect(verifyDeliveryManifest(rootTampered).ok).toBe(false);
	});

	it("parses evidence anchors and review output rejects invalid anchors", () => {
		expect(parseEvidenceAnchor("src/a.ts:12")).toMatchObject({ kind: "path_line", file: "src/a.ts", line: 12 });
		expect(parseEvidenceAnchor("check:C1")).toMatchObject({ kind: "check", checkId: "C1" });
		expect(parseEvidenceAnchor("C1")).toMatchObject({ kind: "check", checkId: "C1" });
		expect(parseEvidenceAnchor("commit:abcdef1")).toMatchObject({ kind: "commit", sha: "abcdef1" });
		expect(parseEvidenceAnchor("diff:src/a.ts")).toMatchObject({ kind: "diff", path: "src/a.ts" });
		expect(parseEvidenceAnchor("session:autos_1")).toMatchObject({ kind: "session", sessionId: "autos_1" });
		expect(parseEvidenceAnchor("not an anchor")).toBeNull();
		const bad = extractLayerOutput("review", JSON.stringify({ verdict: "not_met", concerns: [{ item: "x", evidence: "bad anchor" }], outOfScope: [], summary: "s" }));
		expect(bad.ok).toBe(false);
		const good = extractLayerOutput("review", JSON.stringify({ verdict: "not_met", concerns: [{ item: "x", evidence: "src/a.ts:3" }], outOfScope: [], summary: "s" }));
		expect(good.ok).toBe(true);
	});
});

void ({} as AutoCharter);
void ([] as AutoAcceptanceMatrixEntry[]);
