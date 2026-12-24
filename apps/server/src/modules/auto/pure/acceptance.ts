import type {
	AutoAcceptanceFile,
	AutoAcceptanceItem,
	AutoAcceptanceMatrixEntry,
	AutoAssuranceLevel,
	AutoCharter,
	AutoCheck,
	AutoCheckClass,
	AutoCheckResult,
	AutoDeliveryPolicy,
	AutoDeliveryRiskProfile,
	AutoDeliveryStatus,
	AutoRequirement,
} from "@app/protocol";

/** Baseline v1 acceptance tracking: requirements, acceptance items, host-owned bundle files, closure rules, check strength, assurance (pure). */

export const DEFAULT_PRODUCTION_ROOTS: readonly string[] = ["src/", "apps/", "packages/", "lib/", "scripts/"];

export const ACCEPTANCE_LIMITS = {
	maxRequirements: 40,
	maxAcceptancePerMilestone: 20,
	maxRequirementChars: 500,
	maxStatementChars: 500,
	maxBundleFiles: 30,
	maxBundleFileBytes: 256 * 1024,
	maxBundleTotalBytes: 2 * 1024 * 1024,
	maxVerificationInputs: 30,
	maxProductionRoots: 20,
} as const;

export const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanText(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/** Normalize + validate a verification input declaration (relative dir/glob; no abs/.. /negation). */
export function normalizeVerificationInput(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	let pattern = raw.trim().replace(/\\/g, "/");
	while (pattern.startsWith("./")) pattern = pattern.slice(2);
	const isDir = pattern.endsWith("/");
	if (isDir) pattern = pattern.slice(0, -1);
	if (!pattern || pattern.length > 300 || pattern.startsWith("/") || /^[A-Za-z]:\//.test(pattern) || pattern.startsWith("!") || pattern.includes("\0")) return null;
	if (pattern.split("/").some((seg) => seg === ".." || seg === "." || seg === "")) return null;
	return isDir ? `${pattern}/` : pattern;
}

/** Glob-like matcher for verificationInputs: exact path, `dir/` prefix, `*` (no slash) and `**` (any). */
import { pathMatchesGlob } from "./delivery-risk.js";

export function matchesVerificationPattern(relPath: string, pattern: string): boolean {
	const path = relPath.replace(/\\/g, "/");
	if (pattern.endsWith("/")) return path.startsWith(pattern);
	if (!pattern.includes("*")) return path === pattern;
	return pathMatchesGlob(path, pattern);
}

const TEST_INFRA_PATTERNS: readonly RegExp[] = [
	/(^|\/)(__tests__|__snapshots__|tests?|fixtures?|helpers?|test-utils?|test_utils?|testing)(\/|$)/i,
	/\.(test|spec)\.[cm]?[jt]sx?$/i,
	/(^|\/)(vitest|jest)\.config\.[cm]?[jt]s$/i,
	/(^|\/)setupTests?\.[cm]?[jt]sx?$/i,
	/(^|\/)(\.snap)$/i,
	/\.snap$/i,
];

export function isTestInfraPath(relPath: string): boolean {
	const path = relPath.replace(/\\/g, "/");
	return TEST_INFRA_PATTERNS.some((pattern) => pattern.test(path));
}

export function normalizeProductionRoot(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	let root = raw.trim().replace(/\\/g, "/");
	while (root.startsWith("./")) root = root.slice(2);
	// A normalized production root always ends with "/"; strip it before validating so re-validating a
	// stored/normalized charter is idempotent (confirm used to reject its own normalized output).
	if (root.endsWith("/")) root = root.replace(/\/+$/, "");
	if (!root || root.length > 200 || root.startsWith("/") || /^[A-Za-z]:\//.test(root) || root.includes("*") || root.includes("\0")) return null;
	if (root.split("/").some((seg) => seg === ".." || seg === "." || seg === "")) return null;
	return `${root}/`;
}

export function isProductionPath(relPath: string, roots: readonly string[]): boolean {
	const path = relPath.replace(/\\/g, "/");
	return roots.some((root) => path.startsWith(root.endsWith("/") ? root : `${root}/`));
}

/** Production code under test: declared roots, plus root-level non-test files (common single-file fixtures / entrypoints). */
export function isProductionCodeFile(relPath: string, roots: readonly string[]): boolean {
	if (isTestInfraPath(relPath)) return false;
	return isProductionPath(relPath, roots) || !relPath.includes("/");
}

function safeRelativeNoGlob(value: unknown): string | null {
	if (typeof value !== "string") return null;
	let p = value.trim().replace(/\\/g, "/");
	while (p.startsWith("./")) p = p.slice(2);
	if (!p || p.length > 400 || p.startsWith("/") || /^[A-Za-z]:\//.test(p) || p.endsWith("/") || p.includes("\0")) return null;
	const parts = p.split("/");
	if (parts.some((seg) => seg === "" || seg === "." || seg === "..")) return null;
	const reserved = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;
	if (parts.some((seg) => reserved.test(seg))) return null;
	return p;
}

export interface AcceptanceValidationResult {
	/** True when the charter declares requirements/acceptance tracking. */
	tracked: boolean;
}

/**
 * Validate and attach `requirements`, milestone `acceptance`, `acceptanceFiles`, `verificationInputs`,
 * `productionRoots` onto a normalized charter (called from validateAutoCharter). Legacy charters with none
 * of these fields are allowed unchanged. Errors use path-qualified messages.
 */
export function validateAcceptance(charter: AutoCharter, rawInput: unknown, errors: string[]): AcceptanceValidationResult {
	const raw = isRecord(rawInput) ? rawInput : {};
	const rawMilestones = Array.isArray(raw.milestones) ? raw.milestones : [];
	const hasRequirements = raw.requirements !== undefined && raw.requirements !== null;
	const hasAcceptance = rawMilestones.some((m) => isRecord(m) && m.acceptance !== undefined && m.acceptance !== null);
	if (!hasRequirements && !hasAcceptance) return { tracked: false };

	// ---- requirements ----
	const requirements: AutoRequirement[] = [];
	const requirementIds = new Set<string>();
	if (!Array.isArray(raw.requirements) || raw.requirements.length === 0) {
		errors.push("requirements: 新追踪章程必须提供非空 requirements 数组");
	} else if (raw.requirements.length > ACCEPTANCE_LIMITS.maxRequirements) {
		errors.push(`requirements: 最多 ${ACCEPTANCE_LIMITS.maxRequirements} 条`);
	} else {
		raw.requirements.forEach((item, index) => {
			const label = `requirements[${index}]`;
			if (!isRecord(item)) {
				errors.push(`${label}: 必须是对象`);
				return;
			}
			const id = cleanText(item.id);
			const text = cleanText(item.text);
			if (!ID_RE.test(id)) errors.push(`${label}.id: 必须以字母开头，只含字母/数字/下划线/连字符（≤32）`);
			else if (requirementIds.has(id)) errors.push(`${label}.id: 重复的需求 id "${id}"`);
			if (!text) errors.push(`${label}.text: 不能为空`);
			else if (text.length > ACCEPTANCE_LIMITS.maxRequirementChars) errors.push(`${label}.text: 不能超过 ${ACCEPTANCE_LIMITS.maxRequirementChars} 字符`);
			const source = item.source;
			if (source !== undefined && source !== "goal" && source !== "brief" && source !== "human") errors.push(`${label}.source: 只能是 goal / brief / human`);
			if (ID_RE.test(id) && !requirementIds.has(id) && text) {
				requirementIds.add(id);
				requirements.push({ id, text, ...(source ? { source: source as AutoRequirement["source"] } : {}) });
			}
		});
	}

	// ---- acceptance items per milestone ----
	const usedItemIds = new Set<string>();
	const referencedRequirements = new Set<string>();
	const rawById = new Map<string, Record<string, unknown>>();
	if (errors.length === 0) {
		for (const m of rawMilestones) if (isRecord(m) && typeof m.id === "string") rawById.set(m.id, m);
		charter.milestones.forEach((milestone, milestoneIndex) => {
			const label = `milestones[${milestoneIndex}].acceptance`;
			const rawMilestone = rawById.get(milestone.id);
			const rawItems = rawMilestone && Array.isArray(rawMilestone.acceptance) ? rawMilestone.acceptance : null;
			if (!rawItems || rawItems.length === 0) {
				errors.push(`${label}: 新追踪章程每个阶段至少需要一条验收项`);
				return;
			}
			if (rawItems.length > ACCEPTANCE_LIMITS.maxAcceptancePerMilestone) {
				errors.push(`${label}: 每阶段最多 ${ACCEPTANCE_LIMITS.maxAcceptancePerMilestone} 条`);
				return;
			}
			const items: AutoAcceptanceItem[] = [];
			rawItems.forEach((rawItem, itemIndex) => {
				const itemLabel = `${label}[${itemIndex}]`;
				if (!isRecord(rawItem)) {
					errors.push(`${itemLabel}: 必须是对象`);
					return;
				}
				const id = cleanText(rawItem.id);
				const statement = cleanText(rawItem.statement);
				if (!ID_RE.test(id)) errors.push(`${itemLabel}.id: 必须以字母开头，只含字母/数字/下划线/连字符（≤32）`);
				else if (usedItemIds.has(id)) errors.push(`${itemLabel}.id: 同一运行内验收项 id 重复 "${id}"`);
				if (!statement) errors.push(`${itemLabel}.statement: 不能为空`);
				else if (statement.length > ACCEPTANCE_LIMITS.maxStatementChars) errors.push(`${itemLabel}.statement: 不能超过 ${ACCEPTANCE_LIMITS.maxStatementChars} 字符`);
				const requirementRefs: string[] = [];
				if (!Array.isArray(rawItem.requirementRefs) || rawItem.requirementRefs.length === 0) {
					errors.push(`${itemLabel}.requirementRefs: 必须是非空需求 id 数组`);
				} else {
					for (const ref of rawItem.requirementRefs) {
						const rid = cleanText(ref);
						if (!requirementIds.has(rid)) errors.push(`${itemLabel}.requirementRefs: 引用了不存在的需求 "${rid}"`);
						else if (requirementRefs.includes(rid)) errors.push(`${itemLabel}.requirementRefs: 重复引用 "${rid}"`);
						else {
							requirementRefs.push(rid);
							referencedRequirements.add(rid);
						}
					}
				}
				const reviewOnly = rawItem.reviewOnly === true;
				if (rawItem.reviewOnly !== undefined && typeof rawItem.reviewOnly !== "boolean") errors.push(`${itemLabel}.reviewOnly: 必须是布尔值`);
				const checks: string[] = [];
				if (rawItem.checks !== undefined && !Array.isArray(rawItem.checks)) errors.push(`${itemLabel}.checks: 必须是检查 id 数组`);
				if (Array.isArray(rawItem.checks)) {
					for (const ref of rawItem.checks) {
						const cid = cleanText(ref);
						if (!charter.checks.some((check) => check.id === cid)) errors.push(`${itemLabel}.checks: 引用了不存在的检查 "${cid}"`);
						else if (checks.includes(cid)) errors.push(`${itemLabel}.checks: 重复引用 "${cid}"`);
						else checks.push(cid);
					}
				}
				if (reviewOnly) {
					if (checks.length > 0 || (Array.isArray(rawItem.checks) && rawItem.checks.length > 0)) errors.push(`${itemLabel}: reviewOnly 为 true 时 checks 必须为空`);
				} else if (checks.length === 0) {
					errors.push(`${itemLabel}.checks: 非 reviewOnly 验收项必须引用至少一条检查`);
				}
				if (ID_RE.test(id) && !usedItemIds.has(id) && statement) {
					usedItemIds.add(id);
					items.push({ id, statement, requirementRefs, checks, ...(reviewOnly ? { reviewOnly: true } : {}) });
				}
			});
			milestone.acceptance = items;
		});
	}
	if (errors.length === 0) {
		charter.requirements = requirements;
		for (const req of requirements) {
			if (!referencedRequirements.has(req.id)) errors.push(`requirements: 需求 "${req.id}" 没有被任何验收项引用（需覆盖全部需求）`);
		}
	}

	// ---- verificationInputs / productionRoots ----
	if (raw.verificationInputs !== undefined && raw.verificationInputs !== null) {
		if (!Array.isArray(raw.verificationInputs)) errors.push("verificationInputs: 必须是字符串数组");
		else if (raw.verificationInputs.length > ACCEPTANCE_LIMITS.maxVerificationInputs) errors.push(`verificationInputs: 最多 ${ACCEPTANCE_LIMITS.maxVerificationInputs} 项`);
		else {
			const out: string[] = [];
			raw.verificationInputs.forEach((item, index) => {
				const normalized = normalizeVerificationInput(item);
				if (!normalized) errors.push(`verificationInputs[${index}]: 必须是工作区相对目录/glob（禁止绝对路径、..、否定模式）`);
				else if (!out.includes(normalized)) out.push(normalized);
			});
			if (out.length > 0) charter.verificationInputs = out;
		}
	}
	if (raw.productionRoots !== undefined && raw.productionRoots !== null) {
		if (!Array.isArray(raw.productionRoots)) errors.push("productionRoots: 必须是字符串数组");
		else if (raw.productionRoots.length > ACCEPTANCE_LIMITS.maxProductionRoots) errors.push(`productionRoots: 最多 ${ACCEPTANCE_LIMITS.maxProductionRoots} 项`);
		else {
			const out: string[] = [];
			raw.productionRoots.forEach((item, index) => {
				const normalized = normalizeProductionRoot(item);
				if (!normalized) errors.push(`productionRoots[${index}]: 必须是工作区相对目录（禁止绝对路径、..、通配符）`);
				else if (!out.includes(normalized)) out.push(normalized);
			});
			charter.productionRoots = out;
		}
	} else {
		charter.productionRoots = [...DEFAULT_PRODUCTION_ROOTS];
	}

	// ---- acceptanceFiles (acceptance bundle) ----
	if (raw.acceptanceFiles !== undefined && raw.acceptanceFiles !== null) {
		const files: AutoAcceptanceFile[] = [];
		if (!Array.isArray(raw.acceptanceFiles)) errors.push("acceptanceFiles: 必须是数组");
		else if (raw.acceptanceFiles.length > ACCEPTANCE_LIMITS.maxBundleFiles) errors.push(`acceptanceFiles: 最多 ${ACCEPTANCE_LIMITS.maxBundleFiles} 个文件`);
		else {
			let totalBytes = 0;
			const seen = new Set<string>();
			raw.acceptanceFiles.forEach((item, index) => {
				const label = `acceptanceFiles[${index}]`;
				if (!isRecord(item)) {
					errors.push(`${label}: 必须是对象`);
					return;
				}
				const path = safeRelativeNoGlob(item.path);
				const kind = item.kind;
				if (!path) errors.push(`${label}.path: 必须是安全的工作区相对文件路径`);
				else if (seen.has(path)) errors.push(`${label}.path: 重复路径 "${path}"`);
				if (kind !== "test" && kind !== "script" && kind !== "config" && kind !== "fixture") errors.push(`${label}.kind: 只能是 test / script / config / fixture`);
				if (typeof item.content !== "string") errors.push(`${label}.content: 必须是字符串`);
				else {
					const bytes = Buffer.byteLength(item.content, "utf8");
					if (bytes > ACCEPTANCE_LIMITS.maxBundleFileBytes) errors.push(`${label}.content: 单文件超过 256KB`);
					totalBytes += bytes;
				}
				if (path && typeof item.content === "string" && typeof kind === "string" && ["test", "script", "config", "fixture"].includes(kind) && !seen.has(path)) {
					seen.add(path);
					files.push({ path, content: item.content, kind: kind as AutoAcceptanceFile["kind"] });
				}
			});
			if (totalBytes > ACCEPTANCE_LIMITS.maxBundleTotalBytes) errors.push("acceptanceFiles: bundle 总大小超过 2MB");
			if (files.length > 0) charter.acceptanceFiles = files;
		}
	}
	if (charter.verificationInputs === undefined) charter.verificationInputs = [];
	return { tracked: true };
}

/** Non-fatal lint warnings shown on confirmation / report. */
export function lintAcceptance(charter: AutoCharter): string[] {
	const warnings: string[] = [];
	const checksById = new Map(charter.checks.map((c) => [c.id, c]));
	let totalItems = 0;
	let reviewOnly = 0;
	const weakItems: string[] = [];
	for (const milestone of charter.milestones) {
		for (const item of milestone.acceptance ?? []) {
			totalItems += 1;
			if (item.reviewOnly) reviewOnly += 1;
			else if (item.checks.every((id) => !isStructuredCheck(checksById.get(id)))) weakItems.push(item.id);
		}
	}
	if (totalItems > 0 && weakItems.length > 0) warnings.push(`以下验收项仅由弱检查（expect/marker）支撑，不能单独支撑 verified：${weakItems.join("、")}`);
	if (totalItems > 0 && reviewOnly * 2 > totalItems) warnings.push(`reviewOnly 验收项占比超过一半（${reviewOnly}/${totalItems}）：这些项没有机械验收证据`);
	const trackedChecks = new Set<string>();
	for (const milestone of charter.milestones) for (const item of milestone.acceptance ?? []) for (const id of item.checks) trackedChecks.add(id);
	const bundlePaths = new Set((charter.acceptanceFiles ?? []).map((f) => f.path));
	for (const check of charter.checks) {
		if (check.cmd && !trackedChecks.has(check.id) && check.id !== undefined) {
			// checks not referenced by acceptance are still allowed (regression/done); only warning as info when weak.
		}
		if (check.expect || (check.minTests === 0 && !check.reporter)) {
			warnings.push(`检查 ${check.id} 属于弱检查（${check.expect ? "expect 静态断言" : "successMarker"}），不具强验收证据力`);
		}
	}
	if (bundlePaths.size > 0) {
		for (const path of bundlePaths) {
			if (!charter.checks.some((c) => (c.checkFiles ?? []).some((f) => path.endsWith(f) || f === path) || (c.cmd ?? "").includes(path))) {
				// no hard requirement that every bundle file is mentioned (fixtures/imported helpers) — no warning
			}
		}
	}
	return warnings;
}

export function isStructuredCheck(check: AutoCheck | undefined): boolean {
	return Boolean(check && check.cmd && !check.expect && (check.reporter === "json" || check.reporter === "assertions"));
}

/** Pure check-strength classification from the definition. */
export function checkStrength(check: AutoCheck): "structured" | "weak-static" {
	if (check.expect) return "weak-static";
	if (check.cmd && (check.reporter === "json" || check.reporter === "assertions")) return "structured";
	return "weak-static";
}

/** Classify current results against baseline results for every check (weak/regression/acceptance-discriminating/invalid). */
export function classifyChecks(checks: readonly AutoCheck[], results: readonly AutoCheckResult[], baselineResults: readonly AutoCheckResult[]): Record<string, AutoCheckClass> {
	const resultById = new Map(results.map((r) => [r.checkId, r]));
	const baselineById = new Map(baselineResults.map((r) => [r.checkId, r]));
	const out: Record<string, AutoCheckClass> = {};
	for (const check of checks) {
		out[check.id] = classifyCheckResult({ check, result: resultById.get(check.id), baseline: baselineById.get(check.id) });
	}
	return out;
}

/** Build the acceptance matrix (requirement coverage, per-check strength/classification, verified vs unverified). */
export function buildAcceptanceMatrix(charter: AutoCharter, results: readonly AutoCheckResult[], baselineResults: readonly AutoCheckResult[]): AutoAcceptanceMatrixEntry[] {
	const checksById = new Map(charter.checks.map((c) => [c.id, c]));
	const resultById = new Map(results.map((r) => [r.checkId, r]));
	const baselineById = new Map(baselineResults.map((r) => [r.checkId, r]));
	const matrix: AutoAcceptanceMatrixEntry[] = [];
	for (const milestone of charter.milestones) {
		for (const item of milestone.acceptance ?? []) {
			const details = item.checks.map((checkId) => {
				const check = checksById.get(checkId);
				const result = resultById.get(checkId) ?? null;
				const baseline = baselineById.get(checkId) ?? null;
				const classification = check ? classifyCheckResult({ check, result, baseline }) : "invalid";
				return {
					checkId,
					classification,
					baselineOk: baseline ? baseline.ok : null,
					finalOk: result ? result.ok : null,
					evidenceId: result?.evidenceId ?? null,
				};
			});
			let status: AutoAcceptanceMatrixEntry["status"];
			if (item.reviewOnly) status = "review_only";
			else {
				const allPassed = details.length > 0 && details.every((d) => d.finalOk === true);
				const hasDiscriminating = details.some((d) => d.classification === "acceptance-discriminating");
				status = allPassed && hasDiscriminating ? "verified" : "unverified";
			}
			matrix.push({ itemId: item.id, statement: item.statement, requirementRefs: item.requirementRefs, checks: details, status });
		}
	}
	return matrix;
}

/**
 * Classify a check result against its baseline result.
 * `structuredValid` is inferred from parsed counts (`totalTests`/`passedTests`) for structured checks.
 */
export function classifyCheckResult(input: {
	check: AutoCheck;
	result: AutoCheckResult | null | undefined;
	baseline: AutoCheckResult | null | undefined;
}): AutoCheckClass {
	const { check, result, baseline } = input;
	const strength = checkStrength(check);
	const structuredOk = (r: AutoCheckResult | null | undefined): boolean => Boolean(r && typeof r.totalTests === "number" && typeof r.passedTests === "number");
	if (strength === "weak-static") return "weak-static";
	if (!result || !structuredOk(result)) return "invalid";
	if (!baseline) return "invalid";
	// A failing baseline does not need parsed counts (e.g. script exits before the missing implementation exists);
	// the final result must be structured-valid and green for acceptance-discriminating evidence.
	if (!baseline.ok) return "acceptance-discriminating";
	if (!structuredOk(baseline)) return "invalid";
	return "regression";
}

export interface AssuranceInput {
	cleanRoomOk: boolean;
	stable: boolean;
	environmentBlocked?: boolean;
	sandboxMode: "local-restricted" | "container";
	risk: AutoDeliveryRiskProfile;
	tracked: boolean;
	matrix: AutoAcceptanceMatrixEntry[];
	doneChecksOk: boolean;
	regressionChecksOk: boolean;
	unresolvedReview: boolean;
	skippedReview: boolean;
	skippedFinalReview: boolean;
	acceptedWeak: boolean;
	acceptedGap: boolean;
	mutationRequired: boolean;
	mutationProven: boolean;
	/** Check ids waived by a human preflight decision (reported as caveats). */
	waivedChecks?: readonly string[];
	/** review-on-change / mutable check inputs that were modified in this delivery (require human review). */
	reviewOnChangeChanged?: readonly string[];
	policy: AutoDeliveryPolicy;
}

export interface AssuranceResult {
	status: Extract<AutoDeliveryStatus, "verified" | "verified_with_caveats" | "not_verified" | "environment_blocked">;
	assurance: AutoAssuranceLevel | null;
	caveats: string[];
	reasons: string[];
}

/** Baseline v1 assurance computation (strict, transparent). */
export function computeAssurance(input: AssuranceInput): AssuranceResult {
	if (input.environmentBlocked) {
		return { status: "environment_blocked", assurance: null, caveats: [], reasons: ["只读依赖/沙箱环境无法准备（environment_blocked）"] };
	}
	const notVerified: string[] = [];
	if (!input.cleanRoomOk) notVerified.push("clean room 验证未通过");
	if (!input.stable) notVerified.push("检查重复运行不一致（flaky-unconfirmed）");
	if (!input.doneChecksOk) notVerified.push("终局 done 检查未全部通过");
	if (!input.regressionChecksOk) notVerified.push("regression 检查未全部通过");
	if (input.unresolvedReview) notVerified.push("存在未解决的审阅意见（not_met / needs_human）");
	if (input.mutationRequired && !input.mutationProven && !input.acceptedWeak) notVerified.push("高风险抽样反证未 proven 且未被人接受");
	if ((input.risk.level === "high" || input.risk.level === "critical") && (input.skippedReview || input.skippedFinalReview)) {
		notVerified.push("high/critical 风险交付不允许跳过审阅/终审");
	}
	if (notVerified.length > 0) return { status: "not_verified", assurance: null, caveats: [], reasons: notVerified };

	const caveats: string[] = [];
	if (input.sandboxMode !== "container") caveats.push("沙箱模式为 local-restricted（非容器强隔离，最高 verified_with_caveats）");
	if (input.skippedReview) caveats.push("已跳过阶段模型审阅（review: skip）");
	if (input.skippedFinalReview) caveats.push("已跳过终局模型审阅（finalReview: skip）");
	if (!input.tracked) caveats.push("旧章程未建立需求-验收追踪（requirements / acceptance 缺失）");
	if (input.acceptedWeak) caveats.push("已人工接受弱判据 / 反证 too_weak");
	if (input.acceptedGap) caveats.push("存在经人工接受的验收缺口");
	if (input.waivedChecks && input.waivedChecks.length > 0) caveats.push(`已人工豁免预检阻塞检查：${[...input.waivedChecks].join(", ")}`);
	if (input.reviewOnChangeChanged && input.reviewOnChangeChanged.length > 0) {
		caveats.push(`已修改 review-on-change 检查输入（需人工复核）：${[...input.reviewOnChangeChanged].join(", ")}`);
	}
	if (input.tracked) {
		for (const entry of input.matrix) {
			if (entry.status === "unverified") caveats.push(`验收项 ${entry.itemId} 未获机械验收覆盖（unverified）`);
			else if (entry.status === "review_only") caveats.push(`验收项 ${entry.itemId} 仅由审阅/人判断（reviewOnly）`);
			else if (entry.status === "human_accepted") caveats.push(`验收项 ${entry.itemId} 由人工接受缺口（human_accepted）`);
		}
	}
	if (input.risk.level === "high" || input.risk.level === "critical") caveats.push(`交付风险等级为 ${input.risk.level}：只能人工审阅应用，禁止自动应用`);
	if (caveats.length > 0) return { status: "verified_with_caveats", assurance: "verified_with_caveats", caveats, reasons: [] };
	if (input.sandboxMode !== "container") {
		return { status: "verified_with_caveats", assurance: "verified_with_caveats", caveats: ["沙箱模式为 local-restricted"], reasons: [] };
	}
	return { status: "verified", assurance: "verified", caveats: [], reasons: [] };
}

/** Auto-apply gate (all conditions must hold; default settings.auto.autoApply=false). */
export function canAutoApply(input: {
	assurance: AutoAssuranceLevel | null;
	caveats: readonly string[];
	sandboxMode: "local-restricted" | "container";
	risk: AutoDeliveryRiskProfile;
	policy: AutoDeliveryPolicy;
	autoApplySetting: boolean;
}): { ok: true } | { ok: false; reason: string } {
	if (!input.autoApplySetting) return { ok: false, reason: "设置 autoApply 未开启（默认关闭）" };
	if (input.assurance !== "verified") return { ok: false, reason: "仅 assurance=verified 允许自动应用" };
	if (input.sandboxMode !== "container") return { ok: false, reason: "自动应用要求 container 沙箱" };
	if (input.policy.requireContainerForAutoApply && input.sandboxMode !== "container") return { ok: false, reason: "交付策略要求容器沙箱" };
	if (input.risk.level !== "low" && !(input.risk.level === "medium" && input.policy.autoApplyMaxRisk === "medium")) {
		return { ok: false, reason: `风险等级 ${input.risk.level} 超过 autoApplyMaxRisk=${input.policy.autoApplyMaxRisk}` };
	}
	if (input.caveats.length > 0) return { ok: false, reason: "存在 caveats，禁止自动应用" };
	return { ok: true };
}
