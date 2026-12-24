import type { AutoCharter, AutoCheck, AutoCheckResult } from "@app/protocol";
import { baselinePolicyOf } from "./check-kind.js";

/**
 * Preflight classification of baseline check results (pure, zero IO).
 *
 * Only expected baseline failures (red-to-green acceptance checks that fail on assertions) may start
 * a run unattended. Environment / protocol / denied / empty-run failures block before any executor
 * iteration burns budget; keep-green structural checks that are red at baseline need an explicit
 * waiver (recorded in auto_events) or a charter edit.
 */

export type PreflightCategory =
	| "env_unavailable"
	| "denied"
	| "protocol_error"
	| "zero_tests"
	| "timeout"
	| "error"
	| "baseline_red"
	| "unexpected_green";

export interface PreflightIssue {
	checkId: string;
	category: PreflightCategory;
	blocking: boolean;
	waived?: boolean;
	summary: string;
	output?: string;
}

export interface PreflightReport {
	ok: boolean;
	issues: PreflightIssue[];
	blocking: PreflightIssue[];
	waived: PreflightIssue[];
	warnings: PreflightIssue[];
}

const ENV_NOT_FOUND_RE =
	/(?:^|[\s:])(?:node|npm|npx|pnpm|yarn|python|python3|pip|git|bash|sh)(?:\.exe|\.cmd)?\s*:\s*(?:command\s+)?not\s+found|command not found|is not recognized as an internal or external command|not recognized as the name of a cmdlet/i;

export function looksLikeEnvUnavailable(result: Pick<AutoCheckResult, "exitCode" | "output" | "summary">): boolean {
	if (result.exitCode === 127) return true;
	const text = `${result.output ?? ""}\n${result.summary ?? ""}`;
	return ENV_NOT_FOUND_RE.test(text);
}

function classifyOne(check: AutoCheck, result: AutoCheckResult, waived: ReadonlySet<string>): PreflightIssue | null {
	const base = { checkId: check.id, summary: result.summary, output: result.output?.slice(0, 1200) };
	const isWaived = waived.has(check.id);
	const issue = (category: PreflightCategory, blocking: boolean): PreflightIssue => ({
		...base,
		category,
		blocking: blocking && !isWaived,
		...(isWaived ? { waived: true } : {}),
	});
	const policy = baselinePolicyOf(check);

	if (result.ok) {
		if (policy === "red-to-green" && check.kind === "acceptance") {
			return issue("unexpected_green", false);
		}
		return null;
	}

	if (result.reason === "denied") return issue("denied", true);
	if (result.reason === "zero_tests") return issue("zero_tests", true);
	if (result.reason === "timeout" || result.reason === "aborted") return issue("timeout", true);
	if (result.reason === "error") return issue("error", true);
	if (result.reason === "reporter_parse_error") return issue("protocol_error", true);
	// checks.ts reports "exit_nonzero" with an unparseable reporter as "（输出里没有可解析的...）".
	if (/(?:没有可解析的测试报告 JSON|没有可解析的 APP_CHECK_RESULT)/.test(result.summary)) {
		return issue("protocol_error", true);
	}
	if (looksLikeEnvUnavailable(result)) return issue("env_unavailable", true);

	// Ordinary assertion failure at baseline: allowed only for red-to-green checks.
	if (policy === "keep-green") return issue("baseline_red", true);
	return null;
}

export function classifyPreflight(
	charter: AutoCharter,
	baseline: readonly AutoCheckResult[],
	waivedCheckIds: readonly string[] = [],
): PreflightReport {
	const waived = new Set(waivedCheckIds);
	const byId = new Map(baseline.map((r) => [r.checkId, r]));
	const issues: PreflightIssue[] = [];
	for (const check of charter.checks) {
		const result = byId.get(check.id);
		if (!result) continue;
		const issue = classifyOne(check, result, waived);
		if (issue) issues.push(issue);
	}
	const blocking = issues.filter((i) => i.blocking);
	const waivedIssues = issues.filter((i) => i.waived);
	const warnings = issues.filter((i) => !i.blocking && !i.waived);
	return { ok: blocking.length === 0, issues, blocking, waived: waivedIssues, warnings };
}

/** Human-readable one-line summary for a preflight issue (used in question cards and prompts). */
export function describePreflightIssue(issue: PreflightIssue): string {
	const label: Record<PreflightCategory, string> = {
		env_unavailable: "检查环境缺少可执行工具（PATH/工具链）",
		denied: "检查命令被宿主安全筛选拒绝",
		protocol_error: "检查输出不符合结构化协议（JSON/断言标记不可解析）",
		zero_tests: "检查跑了 0 个用例/断言",
		timeout: "检查超时或被中止",
		error: "检查定义/执行错误",
		baseline_red: "keep-green 检查在基线就是红的",
		unexpected_green: "red-to-green 验收检查在基线已绿（可能没有区分度）",
	};
	return `${issue.checkId}：${label[issue.category]} — ${issue.summary}`;
}
