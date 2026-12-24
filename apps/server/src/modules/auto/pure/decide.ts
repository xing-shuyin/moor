import type {
	AutoAuditConcern,
	AutoAuditResult,
	AutoBudget,
	AutoCheckResult,
	AutoIterationStatus,
} from "@app/protocol";

/** Pure decision helpers for the auto loop (budgets, progress signals, audit verdict validation). */

export function passedCount(results: readonly AutoCheckResult[] | null | undefined): number {
	if (!results) return 0;
	let n = 0;
	for (const r of results) if (r.ok) n++;
	return n;
}

/** Identity of the current failing set: two snapshots with the same key made "no change". */
export function checkStateKey(results: readonly AutoCheckResult[] | null | undefined): string {
	if (!results) return "(none)";
	return results
		.map((r) => (r.ok ? `${r.checkId}:ok` : `${r.checkId}:fail:${r.signature ?? r.reason ?? "?"}`))
		.sort()
		.join("|");
}

/**
 * Number of consecutive trailing iterations that did not improve over the previous snapshot.
 * "Improved" = more passing checks, or a different failing-state key (new errors count as progress).
 * `sequence` is chronological; null snapshots (aborted iteration without results) are skipped.
 */
export function noImproveStreak(sequence: readonly (readonly AutoCheckResult[] | null | undefined)[]): number {
	let streak = 0;
	let previous: readonly AutoCheckResult[] | null = null;
	for (let i = sequence.length - 1; i >= 0; i--) {
		const current = sequence[i] ?? null;
		if (!current) continue;
		if (!previous) {
			previous = current;
			continue;
		}
		const improved = passedCount(current) > passedCount(previous) || checkStateKey(current) !== checkStateKey(previous);
		if (improved) break;
		streak++;
		previous = current;
	}
	return streak;
}

export interface InvocationTokenRow {
	path: string;
	parentPath?: string | null;
	tokens?: { input: number; output: number } | null;
}

/**
 * Token totals for a layer invocation tree, counting ONLY leaf/attempt rows (a parent slot row and its
 * child try-row carry the same usage; summing the whole tree would double count).
 */
export function leafTokenTotals(rows: readonly InvocationTokenRow[]): TokenTotals {
	const parentPaths = new Set(rows.map((r) => r.parentPath).filter((p): p is string => typeof p === "string" && p.length > 0));
	let input = 0;
	let output = 0;
	for (const row of rows) {
		if (parentPaths.has(row.path)) continue;
		input += row.tokens?.input ?? 0;
		output += row.tokens?.output ?? 0;
	}
	return { input, output, total: input + output };
}

export type AutoErrorKind = "env" | "tamper" | "timeout" | "model" | "protocol" | "scope" | "budget" | "git" | "unknown";

/** Coarse error taxonomy for iteration/step failures (used by events, diagnostics and prompts). */
export function classifyAutoError(message: string): AutoErrorKind {
	const text = message ?? "";
	if (/(?:command not found|exit 127|not recognized as an internal|ENOENT|\bPATH\b)/i.test(text)) return "env";
	if (/(?:tamper|冻结|closure_violation|验收工件)/i.test(text)) return "tamper";
	if (/(?:超时|timed out|timeout|超过时间上限)/i.test(text)) return "timeout";
	if (/(?:token 预算|预算已用尽|budget)/i.test(text)) return "budget";
	if (/(?:写入范围违规|只读阶段|writePaths)/i.test(text)) return "scope";
	if (/(?:没有可解析|JSON|reporter|APP_CHECK_RESULT|schema|校验失败)/i.test(text)) return "protocol";
	if (/(?:模型会话失败|模型网关|gateway|502|503)/i.test(text)) return "model";
	if (/(?:git |shadow_|index\.lock|bundle)/i.test(text)) return "git";
	return "unknown";
}

/** Count consecutive failed/aborted iterations at the tail of the status list. */
export function consecutiveFailures(statuses: readonly AutoIterationStatus[]): number {
	let n = 0;
	for (let i = statuses.length - 1; i >= 0; i--) {
		const s = statuses[i]!;
		if (s === "failed" || s === "aborted") n++;
		else break;
	}
	return n;
}

export interface TokenTotals {
	input: number;
	output: number;
	total: number;
}

export function tokenTotals(iterations: readonly { tokens?: { input: number; output: number } | null }[]): TokenTotals {
	let input = 0;
	let output = 0;
	for (const it of iterations) {
		input += it.tokens?.input ?? 0;
		output += it.tokens?.output ?? 0;
	}
	return { input, output, total: input + output };
}

/** Sum of finished iteration durations (wall-clock time spent actually working, excluding human waiting). */
export function activeWallClockMs(
	iterations: readonly { startedAt: number; finishedAt?: number | null; status: AutoIterationStatus }[],
	now = Date.now(),
): number {
	let total = 0;
	for (const it of iterations) {
		const end = it.finishedAt ?? (it.status === "running" ? now : it.startedAt);
		total += Math.max(0, end - it.startedAt);
	}
	return total;
}

export type BudgetExceededKind = "tokens" | "wall" | "total_iterations" | "milestone_iterations";

export interface BudgetCheckInput {
	budget: AutoBudget;
	tokens: TokenTotals;
	wallClockMs: number;
	/** Executor iterations started so far across the whole run. */
	totalExecutorIterations: number;
	/** Executor (and audit) iterations started so far in the current milestone. */
	milestoneIterations: number;
}

export function checkBudget(input: BudgetCheckInput): { exceeded: false } | { exceeded: true; kind: BudgetExceededKind; detail: string } {
	const { budget, tokens, wallClockMs } = input;
	if (input.totalExecutorIterations >= budget.maxTotalIterations) {
		return { exceeded: true, kind: "total_iterations", detail: `总迭代数已达上限 ${budget.maxTotalIterations}` };
	}
	if (input.milestoneIterations >= budget.maxIterationsPerMilestone) {
		return { exceeded: true, kind: "milestone_iterations", detail: `当前阶段迭代数已达上限 ${budget.maxIterationsPerMilestone}` };
	}
	if (tokens.total >= budget.maxTokens) {
		return { exceeded: true, kind: "tokens", detail: `token 用量已达上限 ${budget.maxTokens}` };
	}
	if (wallClockMs >= budget.maxWallClockMin * 60_000) {
		return { exceeded: true, kind: "wall", detail: `运行时长已达上限 ${budget.maxWallClockMin} 分钟` };
	}
	return { exceeded: false };
}

const AUDIT_VERDICTS = ["met", "not_met", "needs_human"] as const;

/** Strictly parse an auditor reply. Invalid shape (missing verdict/summary, evidence-less concerns) → null. */
export function parseAuditResult(raw: unknown): AutoAuditResult | null {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
	const obj = raw as Record<string, unknown>;
	const verdict = typeof obj.verdict === "string" ? (obj.verdict as AutoAuditResult["verdict"]) : null;
	if (!verdict || !(AUDIT_VERDICTS as readonly string[]).includes(verdict)) return null;
	if (typeof obj.summary !== "string" || !obj.summary.trim()) return null;
	const concerns: AutoAuditConcern[] = [];
	if (obj.concerns !== undefined) {
		if (!Array.isArray(obj.concerns)) return null;
		for (const item of obj.concerns) {
			if (typeof item !== "object" || item === null) return null;
			const c = item as Record<string, unknown>;
			const text = typeof c.item === "string" ? c.item.trim() : "";
			const evidence = typeof c.evidence === "string" ? c.evidence.trim() : "";
			if (!text || !evidence) return null;
			const acceptanceId = typeof c.acceptanceId === "string" && c.acceptanceId.trim() ? c.acceptanceId.trim() : undefined;
			concerns.push({ item: text, evidence, ...(acceptanceId ? { acceptanceId } : {}) });
		}
	}
	if (verdict !== "met" && concerns.length === 0) return null;
	const outOfScope: string[] = [];
	if (obj.outOfScope !== undefined) {
		if (!Array.isArray(obj.outOfScope)) return null;
		for (const item of obj.outOfScope) {
			if (typeof item !== "string" || !item.trim()) return null;
			outOfScope.push(item.trim());
		}
	}
	return { verdict, concerns, outOfScope, summary: obj.summary.trim() };
}
