import { normalizeAutoModelOverrides } from "@app/protocol";
import type {
	AutoBudget,
	AutoCharter,
	AutoCheck,
	AutoHandover,
	AutoHandoverStatus,
	AutoMilestone,
	AutoSettings,
} from "@app/protocol";
import { screenCheckCommand } from "./check-screen.js";

/** Defaults used when a drafted charter omits `budget` (or a field inside it). */
export const DEFAULT_AUTO_BUDGET: AutoBudget = {
	maxIterationsPerMilestone: 12,
	maxTotalIterations: 100,
	iterationTimeoutMin: 60,
	maxWallClockMin: 1440,
	maxTokens: 20_000_000,
	maxAuditsPerMilestone: 3,
};

/** Budget fields taken from the auto-mode settings (the session-timeout keys are not part of a charter budget). */
export function autoBudgetDefaultsFromSettings(auto: AutoSettings): AutoBudget {
	return {
		maxIterationsPerMilestone: auto.maxIterationsPerMilestone,
		maxTotalIterations: auto.maxTotalIterations,
		iterationTimeoutMin: auto.iterationTimeoutMin,
		maxWallClockMin: auto.maxWallClockMin,
		maxTokens: auto.maxTokens,
		maxAuditsPerMilestone: auto.maxAuditsPerMilestone,
	};
}

/**
 * Per-iteration time limit in ms. Explicit charter values win; charters stored before the field existed
 * fall back to `fallbackMin` (the current auto-mode setting) and finally to the built-in default.
 */
export function iterationTimeoutMsOf(
	charter: { readonly budget?: { readonly iterationTimeoutMin?: number } } | null | undefined,
	fallbackMin?: number,
): number {
	const value = charter?.budget?.iterationTimeoutMin;
	const fallback =
		typeof fallbackMin === "number" && Number.isFinite(fallbackMin) && fallbackMin > 0
			? fallbackMin
			: DEFAULT_AUTO_BUDGET.iterationTimeoutMin!;
	const minutes = typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
	return Math.round(Math.min(240, Math.max(1, minutes)) * 60_000);
}

export const HANDOVER_LIMITS = {
	summary: 600,
	items: 8,
	itemChars: 400,
} as const;

const ID_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*$/;
const HANDOVER_STATUSES: readonly AutoHandoverStatus[] = ["continue", "milestone_ready", "blocked"];

export type CharterValidation = { ok: true; charter: AutoCharter } | { ok: false; errors: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cleanString(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

/** Normalize a workspace-relative path to POSIX form; returns null when absolute or escaping. */
export function normalizeRelativePath(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	let p = raw.trim().replace(/\\/g, "/");
	while (p.startsWith("./")) p = p.slice(2);
	if (!p || p.startsWith("/") || /^[A-Za-z]:\//.test(p) || p.includes("\0")) return null;
	const parts = p.split("/");
	if (parts.some((part) => part === ".." || part === "" || part === ".")) return null;
	return p;
}

/** Normalize a workspace-relative write path (file, dir/ or glob); returns null when absolute or escaping. */
export function normalizeWritePath(raw: unknown): string | null {
	let p = cleanString(raw).replace(/\\/g, "/");
	while (p.startsWith("./")) p = p.slice(2);
	const isDir = p.endsWith("/");
	if (isDir) p = p.replace(/\/+$/, "");
	const normalized = normalizeRelativePath(p);
	if (!normalized) return null;
	return isDir ? `${normalized}/` : normalized;
}

/** Relative paths a check depends on: explicit `checkFiles` plus script/test paths extracted from `cmd`. */
export function checkFilePaths(check: AutoCheck): string[] {
	const out = new Set<string>();
	for (const file of check.checkFiles ?? []) {
		const normalized = normalizeRelativePath(file);
		if (normalized) out.add(normalized);
	}
	if (check.cmd) {
		for (const file of extractCommandFiles(check.cmd)) out.add(file);
	}
	return [...out].sort();
}

/** Frozen-file candidates for a whole charter (deduped, sorted); review-on-change / mutable checks excluded. */
export function frozenCandidates(charter: AutoCharter): string[] {
	const out = new Set<string>();
	for (const check of charter.checks) {
		if ((check.freeze ?? "immutable") !== "immutable") continue;
		for (const file of checkFilePaths(check)) out.add(file);
	}
	return [...out].sort();
}

/**
 * Mechanically extract script / test paths referenced by a check command.
 * Purely syntactic (no filesystem access): test/spec files, `scripts/...` paths and .mjs/.cjs/.sh/.ps1 files.
 */
export function extractCommandFiles(command: string): string[] {
	const out = new Set<string>();
	const tokens = command.split(/[\s;&|()]+/);
	for (const rawToken of tokens) {
		const token = rawToken.replace(/^["']|["']$/g, "").trim();
		if (!token || token.startsWith("-")) continue;
		const isTestFile = /(?:^|\/)[\w.@-]+\.(?:test|spec)\.[cm]?[jt]sx?$/i.test(token);
		const isScriptDir = /(?:^|\/)scripts\/[\w./@-]+$/i.test(token);
		const isScriptFile = /\.(?:mjs|cjs|sh|ps1)$/i.test(token);
		if (!isTestFile && !isScriptDir && !isScriptFile) continue;
		const normalized = normalizeRelativePath(token);
		if (normalized) out.add(normalized);
	}
	return [...out];
}

function validateCheck(raw: unknown, index: number, errors: string[]): AutoCheck | null {
	const label = `checks[${index}]`;
	if (!isRecord(raw)) {
		errors.push(`${label}: 必须是对象`);
		return null;
	}
	const id = cleanString(raw.id);
	const desc = cleanString(raw.desc);
	if (!ID_PATTERN.test(id)) errors.push(`${label}.id: 必须以字母开头，只含字母/数字/下划线/连字符`);
	if (!desc) errors.push(`${label}.desc: 不能为空`);

	const hasCmd = raw.cmd !== undefined && raw.cmd !== null;
	const hasExpect = raw.expect !== undefined && raw.expect !== null;
	const hasMetric = raw.metric !== undefined && raw.metric !== null;
	if ([hasCmd, hasExpect, hasMetric].filter(Boolean).length !== 1) {
		errors.push(`${label} (${id || "?"}): 必须且只能提供 cmd、expect 或 metric 之一`);
		return null;
	}

	const out: AutoCheck = { id, desc };

	if (raw.negative === true) out.negative = true;
	if (raw.negative !== undefined && typeof raw.negative !== "boolean") {
		errors.push(`${label} (${id}).negative: 必须是布尔值`);
	}
	if (raw.kind !== undefined) {
		if (raw.kind !== "acceptance" && raw.kind !== "regression" && raw.kind !== "structural" && raw.kind !== "metric") {
			errors.push(`${label} (${id}).kind: 只能是 acceptance / regression / structural / metric`);
		} else {
			out.kind = raw.kind;
		}
	}
	if (raw.baselinePolicy !== undefined) {
		if (raw.baselinePolicy !== "red-to-green" && raw.baselinePolicy !== "keep-green" && raw.baselinePolicy !== "informational") {
			errors.push(`${label} (${id}).baselinePolicy: 只能是 red-to-green / keep-green / informational`);
		} else {
			out.baselinePolicy = raw.baselinePolicy;
		}
	}
	if (raw.mutationPolicy !== undefined) {
		if (raw.mutationPolicy !== "required" && raw.mutationPolicy !== "optional" && raw.mutationPolicy !== "skip") {
			errors.push(`${label} (${id}).mutationPolicy: 只能是 required / optional / skip`);
		} else {
			out.mutationPolicy = raw.mutationPolicy;
		}
	}
	if (raw.freeze !== undefined) {
		if (raw.freeze !== "immutable" && raw.freeze !== "review-on-change" && raw.freeze !== "mutable") {
			errors.push(`${label} (${id}).freeze: 只能是 immutable / review-on-change / mutable`);
		} else {
			out.freeze = raw.freeze;
		}
	}
	if (out.kind === "metric" && !hasMetric) {
		errors.push(`${label} (${id}).kind: kind 为 metric 时必须提供 metric 定义`);
	}
	if (raw.checkFiles !== undefined) {
		if (!Array.isArray(raw.checkFiles) || raw.checkFiles.some((f) => normalizeRelativePath(f) === null)) {
			errors.push(`${label} (${id}).checkFiles: 必须是工作区相对路径数组`);
		} else {
			out.checkFiles = (raw.checkFiles as string[]).map((f) => normalizeRelativePath(f)!);
		}
	}

	if (hasMetric) {
		if (raw.reporter !== undefined || raw.minTests !== undefined || raw.minAsserts !== undefined || raw.successMarker !== undefined || raw.timeoutMs !== undefined) {
			errors.push(`${label} (${id}): metric 检查不能同时设置 reporter/minTests/minAsserts/successMarker/timeoutMs`);
		}
		if (!isRecord(raw.metric)) {
			errors.push(`${label} (${id}).metric: 必须是对象 {type, path, op, value}`);
			return out;
		}
		const m = raw.metric;
		const type = m.type;
		if (type !== "file-lines" && type !== "glob-lines") {
			errors.push(`${label} (${id}).metric.type: 只能是 file-lines / glob-lines`);
		}
		const path = normalizeRelativePath(m.path);
		if (!path) errors.push(`${label} (${id}).metric.path: 必须是工作区相对路径/glob`);
		const op = m.op;
		if (op !== "le" && op !== "lt" && op !== "ge" && op !== "gt" && op !== "eq") {
			errors.push(`${label} (${id}).metric.op: 只能是 le / lt / ge / gt / eq`);
		}
		const value = m.value;
		if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
			errors.push(`${label} (${id}).metric.value: 必须是非负数字`);
		}
		if ((type === "file-lines" || type === "glob-lines") && path && (op === "le" || op === "lt" || op === "ge" || op === "gt" || op === "eq") && typeof value === "number" && Number.isFinite(value) && value >= 0) {
			out.metric = { type, path, op, value };
		}
		return out;
	}

	if (hasCmd) {
		const cmd = cleanString(raw.cmd);
		if (!cmd) {
			errors.push(`${label} (${id}).cmd: 不能为空`);
			return null;
		}
		out.cmd = cmd;
		if (raw.timeoutMs !== undefined) {
			if (typeof raw.timeoutMs !== "number" || !Number.isFinite(raw.timeoutMs) || raw.timeoutMs < 1000 || raw.timeoutMs > 600_000) {
				errors.push(`${label} (${id}).timeoutMs: 必须在 1000–600000 之间`);
			} else {
				out.timeoutMs = Math.round(raw.timeoutMs);
			}
		}
		if (raw.reporter === "assertions") {
			if (raw.minTests !== undefined || raw.successMarker !== undefined) {
				errors.push(`${label} (${id}): reporter "assertions" 使用 minAsserts/断言输出，不能同时设置 minTests 或 successMarker`);
			}
			const minAsserts = raw.minAsserts === undefined ? 1 : raw.minAsserts;
			if (typeof minAsserts !== "number" || !Number.isInteger(minAsserts) || minAsserts < 1 || minAsserts > 100_000) {
				errors.push(`${label} (${id}).minAsserts: 必须是 1–100000 的整数`);
			} else {
				out.reporter = "assertions";
				out.minAsserts = minAsserts;
			}
			return out;
		}
		const minTests = raw.minTests === undefined ? 1 : raw.minTests;
		if (typeof minTests !== "number" || !Number.isInteger(minTests) || minTests < 0 || minTests > 100_000) {
			errors.push(`${label} (${id}).minTests: 必须是非负整数`);
			return null;
		}
		if (minTests === 0) {
			out.minTests = 0;
			const marker = cleanString(raw.successMarker);
			if (!marker) errors.push(`${label} (${id}): minTests 为 0 时必须提供非空 successMarker`);
			if (raw.negative === true) errors.push(`${label} (${id}): minTests 为 0 的检查不得与 negative 叠用`);
			if (marker) out.successMarker = marker;
		} else {
			out.minTests = minTests;
			if (raw.reporter !== "json") {
				errors.push(`${label} (${id}): minTests ≥ 1 的检查必须声明 reporter: "json"（测试框架 JSON）或 reporter: "assertions"`);
			} else {
				out.reporter = "json";
			}
		}
		return out;
	}

	if (!isRecord(raw.expect)) {
		errors.push(`${label} (${id}).expect: 必须是对象`);
		return null;
	}
	const file = normalizeRelativePath(raw.expect.file);
	if (!file) errors.push(`${label} (${id}).expect.file: 必须是工作区相对路径`);
	const contains = cleanString(raw.expect.contains);
	const notContains = cleanString(raw.expect.notContains);
	const jsonPath = Array.isArray(raw.expect.jsonPath) ? raw.expect.jsonPath : null;
	const hasContains = raw.expect.contains !== undefined;
	const hasNotContains = raw.expect.notContains !== undefined;
	const hasJsonPath = raw.expect.jsonPath !== undefined;
	if ([hasContains, hasNotContains, hasJsonPath].filter(Boolean).length !== 1) {
		errors.push(`${label} (${id}).expect: contains、notContains 与 jsonPath 必须且只能提供一个`);
	}
	if (hasContains && !contains) errors.push(`${label} (${id}).expect.contains: 不能为空`);
	if (hasNotContains && !notContains) errors.push(`${label} (${id}).expect.notContains: 不能为空`);
	if (hasJsonPath) {
		if (!jsonPath || jsonPath.length === 0 || jsonPath.some((seg) => typeof seg !== "string" || !seg.trim())) {
			errors.push(`${label} (${id}).expect.jsonPath: 必须是非空字符串数组`);
		}
	}
	out.expect = {
		file: file ?? "",
		...(hasContains ? { contains } : {}),
		...(hasNotContains ? { notContains } : {}),
		...(hasJsonPath && jsonPath ? { jsonPath: jsonPath as string[] } : {}),
	};
	return out;
}

function validateBudget(raw: unknown, errors: string[], defaults?: Partial<AutoBudget>): AutoBudget {
	const base: AutoBudget = {
		...DEFAULT_AUTO_BUDGET,
		...Object.fromEntries(Object.entries(defaults ?? {}).filter(([, v]) => typeof v === "number" && Number.isFinite(v))),
	};
	if (raw === undefined || raw === null) return { ...base };
	if (!isRecord(raw)) {
		errors.push("budget: 必须是对象");
		return { ...base };
	}
	const merged: AutoBudget = { ...base };
	const intField = (key: keyof AutoBudget, min: number, max: number) => {
		const value = raw[key];
		if (value === undefined) return;
		if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
			errors.push(`budget.${key}: 必须是 ${min}–${max} 的整数`);
			return;
		}
		merged[key] = value;
	};
	intField("maxIterationsPerMilestone", 1, 50);
	intField("maxTotalIterations", 1, 500);
	intField("iterationTimeoutMin", 1, 240);
	intField("maxWallClockMin", 1, 10_080);
	intField("maxTokens", 1_000, 500_000_000);
	intField("maxAuditsPerMilestone", 0, 10);
	return merged;
}

/**
 * Parse + validate an unknown value into a normalized AutoCharter. Pure, zero IO.
 * `budgetDefaults` (from Settings → 自动任务) fill any budget fields the charter leaves out;
 * fields explicitly present in the charter win (so a per-run override is still possible).
 */
export function validateCharter(input: unknown, budgetDefaults?: Partial<AutoBudget>): CharterValidation {
	const errors: string[] = [];
	if (!isRecord(input)) return { ok: false, errors: ["章程必须是 JSON 对象"] };
	if (input.version !== 1) errors.push("version: 必须为 1");

	const goal = cleanString(input.goal);
	if (!goal) errors.push("goal: 不能为空");
	else if (goal.length > 4000) errors.push("goal: 不能超过 4000 字符");

	const constraints: string[] = [];
	if (!Array.isArray(input.constraints)) {
		errors.push("constraints: 必须是字符串数组（没有约束时传 []）");
	} else {
		for (const item of input.constraints) {
			const text = cleanString(item);
			if (!text) errors.push("constraints: 不能包含空字符串");
			else if (text.length > 1000) errors.push("constraints: 单条不能超过 1000 字符");
			else constraints.push(text);
		}
		if (constraints.length > 30) errors.push("constraints: 不能超过 30 条");
	}

	const checks: AutoCheck[] = [];
	if (!Array.isArray(input.checks) || input.checks.length === 0) {
		errors.push("checks: 至少需要一条验收检查");
	} else {
		const seen = new Set<string>();
		input.checks.forEach((raw, index) => {
			const check = validateCheck(raw, index, errors);
			if (!check) return;
			if (seen.has(check.id)) {
				errors.push(`checks[${index}].id: 重复的检查 id "${check.id}"`);
				return;
			}
			seen.add(check.id);
			checks.push(check);
		});
	}
	// A check whose command is banned by the host can never pass; reject it while drafting/editing the
	// charter instead of burning iterations and pausing later with a misleading "no improvement".
	for (const check of checks) {
		if (!check.cmd) continue;
		const screened = screenCheckCommand(check.cmd);
		if (screened.allowed === false) {
			errors.push(`checks.${check.id}.cmd: 被宿主命令筛选拒绝（${screened.reason}），请改用允许的检查命令`);
		}
	}
	const checkIds = new Set(checks.map((c) => c.id));

	const milestones: AutoMilestone[] = [];
	if (!Array.isArray(input.milestones) || input.milestones.length === 0) {
		errors.push("milestones: 至少需要一个阶段");
	} else {
		const seen = new Set<string>();
		input.milestones.forEach((raw, index) => {
			const label = `milestones[${index}]`;
			if (!isRecord(raw)) {
				errors.push(`${label}: 必须是对象`);
				return;
			}
			const id = cleanString(raw.id);
			const title = cleanString(raw.title);
			const brief = cleanString(raw.brief);
			if (!ID_PATTERN.test(id)) errors.push(`${label}.id: 必须以字母开头，只含字母/数字/下划线/连字符`);
			if (seen.has(id)) errors.push(`${label}.id: 重复的阶段 id "${id}"`);
			seen.add(id);
			if (!title) errors.push(`${label}.title: 不能为空`);
			if (!brief) errors.push(`${label}.brief: 不能为空`);
			const review = raw.review === undefined ? "auto" : raw.review;
			if (review !== "auto" && review !== "ask") errors.push(`${label}.review: 只能是 "auto" 或 "ask"`);
			let mode: "readonly" | "write" = "write";
			if (raw.mode !== undefined) {
				if (raw.mode !== "readonly" && raw.mode !== "write") errors.push(`${label}.mode: 只能是 "readonly" 或 "write"`);
				else mode = raw.mode;
			}
			let writePaths: string[] | undefined;
			if (raw.writePaths !== undefined) {
				if (!Array.isArray(raw.writePaths) || raw.writePaths.length > 50) {
					errors.push(`${label}.writePaths: 必须是最多 50 项的工作区相对路径/glob 数组`);
				} else {
					const out: string[] = [];
					for (const item of raw.writePaths) {
						const normalized = normalizeWritePath(item);
						if (!normalized) errors.push(`${label}.writePaths: 非法路径 ${JSON.stringify(item)}（必须是相对路径/glob，禁止 .. 与绝对路径）`);
						else if (!out.includes(normalized)) out.push(normalized);
					}
					if (mode === "readonly" && out.length > 0) errors.push(`${label}.writePaths: mode 为 readonly 时不能声明 writePaths`);
					if (out.length > 0) writePaths = out;
				}
			}
			const refs: string[] = [];
			if (!Array.isArray(raw.checks) || raw.checks.length === 0) {
				errors.push(`${label}.checks: 至少引用一条检查`);
			} else {
				for (const ref of raw.checks) {
					const checkId = cleanString(ref);
					if (!checkIds.has(checkId)) errors.push(`${label}.checks: 引用了不存在的检查 "${checkId}"`);
					else if (refs.includes(checkId)) errors.push(`${label}.checks: 重复引用 "${checkId}"`);
					else refs.push(checkId);
				}
			}
			milestones.push({
				id,
				title,
				brief,
				checks: refs,
				review: review === "ask" ? "ask" : "auto",
				...(mode === "readonly" ? { mode } : {}),
				...(writePaths ? { writePaths } : {}),
				// Preserved verbatim here; normalized + validated by validateAcceptance (pure/acceptance.ts) via validateAutoCharter.
				...(Array.isArray(raw.acceptance) ? { acceptance: raw.acceptance as NonNullable<AutoMilestone["acceptance"]> } : {}),
			});
		});
	}

	if (!Array.isArray(input.done) || input.done.length === 0) {
		errors.push("done: 至少引用一条最终验收检查");
	}
	const done: string[] = [];
	if (Array.isArray(input.done)) {
		for (const ref of input.done) {
			const checkId = cleanString(ref);
			if (!checkIds.has(checkId)) errors.push(`done: 引用了不存在的检查 "${checkId}"`);
			else if (done.includes(checkId)) errors.push(`done: 重复引用 "${checkId}"`);
			else done.push(checkId);
		}
	}

	const budget = validateBudget(input.budget, errors, budgetDefaults);

	let models: AutoCharter["models"];
	if (input.models !== undefined && input.models !== null) {
		if (!isRecord(input.models)) {
			errors.push("models: 必须是对象");
		} else {
			const normalized = normalizeAutoModelOverrides(input.models);
			if (normalized) models = normalized;
			for (const role of ["draft", "executor", "auditor"] as const) {
				const value = input.models[role];
				if (value === undefined || value === null) continue;
				if (typeof value !== "string" || !value.trim()) errors.push(`models.${role}: 必须是非空字符串`);
				else if (value.trim().length > 200) errors.push(`models.${role}: 不能超过 200 字符`);
			}
		}
	}

	if (errors.length > 0) return { ok: false, errors };
	const rawPipeline = input.pipeline;
	return {
		ok: true,
		charter: {
			version: 1,
			goal,
			constraints,
			checks,
			milestones,
			done,
			budget,
			...(models ? { models } : {}),
			// The layer pipeline is validated/normalized by `validateAutoCharter` (pure/layers.ts); here we only keep it
			// from being dropped by plain re-validation paths (e.g. applyCheckChange on an already-validated charter).
			...(rawPipeline !== undefined && rawPipeline !== null ? { pipeline: rawPipeline as AutoCharter["pipeline"] } : {}),
			// Acceptance-tracking fields are normalized + validated by validateAcceptance (via validateAutoCharter);
			// keep them here so a check replacement never silently strips requirements / bundle / freeze inputs.
			...(input.requirements !== undefined && input.requirements !== null
				? { requirements: input.requirements as NonNullable<AutoCharter["requirements"]> }
				: {}),
			...(input.acceptanceFiles !== undefined && input.acceptanceFiles !== null
				? { acceptanceFiles: input.acceptanceFiles as NonNullable<AutoCharter["acceptanceFiles"]> }
				: {}),
			...(input.verificationInputs !== undefined && input.verificationInputs !== null
				? { verificationInputs: input.verificationInputs as string[] }
				: {}),
			...(input.productionRoots !== undefined && input.productionRoots !== null
				? { productionRoots: input.productionRoots as string[] }
				: {}),
		},
	};
}

/** Validate a proposed check replacement against the current charter (used by raise_question checkChange and answer apply). */
export function applyCheckChange(
	charter: AutoCharter,
	check: AutoCheck,
	budgetDefaults?: Partial<AutoBudget>,
): { ok: true; charter: AutoCharter } | { ok: false; errors: string[] } {
	if (!charter.checks.some((item) => item.id === check.id)) {
		return { ok: false, errors: [`checkChange.id: 章程里没有检查 "${check.id}" 可修改`] };
	}
	const candidate: AutoCharter = {
		...charter,
		checks: charter.checks.map((item) => (item.id === check.id ? check : item)),
	};
	return validateCharter(candidate, budgetDefaults);
}

/** Normalize a handover payload produced by the `finish_iteration` tool or edited by a human. */
export function normalizeHandover(raw: unknown, updatedBy: "executor" | "human" = "executor"): AutoHandover | null {
	if (!isRecord(raw)) return null;
	const status = cleanString(raw.status) as AutoHandoverStatus;
	if (!HANDOVER_STATUSES.includes(status)) return null;
	const summary = cleanString(raw.summary);
	if (!summary) return null;
	const list = (value: unknown): string[] => {
		if (!Array.isArray(value)) return [];
		const out: string[] = [];
		for (const item of value) {
			const text = cleanString(item);
			if (text) out.push(text.slice(0, HANDOVER_LIMITS.itemChars));
			if (out.length >= HANDOVER_LIMITS.items) break;
		}
		return out;
	};
	const openQuestions = list(raw.openQuestions);
	return {
		status,
		summary: summary.slice(0, HANDOVER_LIMITS.summary),
		decisions: list(raw.decisions),
		nextSteps: list(raw.nextSteps),
		...(openQuestions.length > 0 ? { openQuestions } : {}),
		updatedBy,
	};
}

/** Find a check by id; throws on caller bugs (charter already validated). */
export function requireCheck(charter: AutoCharter, id: string): AutoCheck {
	const check = charter.checks.find((c) => c.id === id);
	if (!check) throw new Error(`Unknown check id: ${id}`);
	return check;
}

export function requireMilestone(charter: AutoCharter, id: string): AutoMilestone {
	const milestone = charter.milestones.find((m) => m.id === id);
	if (!milestone) throw new Error(`Unknown milestone id: ${id}`);
	return milestone;
}
