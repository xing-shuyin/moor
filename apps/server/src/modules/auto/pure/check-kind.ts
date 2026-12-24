import type {
	AutoCheck,
	AutoCheckBaselinePolicy,
	AutoCheckKind,
	AutoCheckMutationPolicy,
} from "@app/protocol";

/**
 * Pure check-role inference. Keeps the process/gate logic (baseline policy, mutation counter-proof,
 * freeze lint, preflight) independent from shell heuristics scattered across the host loop.
 */

const TEST_RUNNER_RE = /\b(?:vitest|jest|mocha|ava|tap)\b/i;

const STRUCTURAL_CMD_RE = new RegExp(
	[
		"npm\\s+run\\s+(?:typecheck|lint|format(?::check)?|build|check:[\\w-]+)",
		"npx\\s+(?:tsc|prettier|eslint|oxlint)\\b",
		"\\b(?:tsc|prettier|eslint|oxlint|typecheck|lint|format(?::check)?|build|check-protocol|protocol-sync|docs?)\\b",
		"\\b(?:line-ratchet|ratchet|plugin-split-guard|snapshot-extraction)\\b",
	].join("|"),
	"i",
);

/** True when the command is a structural (non-behavioral) gate such as typecheck / lint / format / build / docs. */
export function isStructuralCommand(command: string | undefined | null): boolean {
	const cmd = (command ?? "").trim();
	if (!cmd) return false;
	// A test-runner invocation is behavioral even if a test file happens to contain words like "build".
	if (TEST_RUNNER_RE.test(cmd) && !/\bnpm\s+run\s+(?:typecheck|lint|format|build|check:)/i.test(cmd)) return false;
	return STRUCTURAL_CMD_RE.test(cmd);
}

/** Effective check kind: explicit `kind` wins, then metric/expect/structural-command inference. */
export function checkKindOf(check: AutoCheck): AutoCheckKind {
	if (check.kind) return check.kind;
	if (check.metric) return "metric";
	if (check.expect) return "structural";
	if (isStructuralCommand(check.cmd)) return "structural";
	return "acceptance";
}

/** Baseline semantics: what a failing baseline run means for this check. */
export function baselinePolicyOf(check: AutoCheck): AutoCheckBaselinePolicy {
	if (check.baselinePolicy) return check.baselinePolicy;
	// Metrics are typically improvement targets (e.g. shrink file to <= N lines): failing at baseline is expected.
	if (check.metric) return "red-to-green";
	if (check.expect) return "red-to-green";
	if (checkKindOf(check) === "structural") return "keep-green";
	return "red-to-green";
}

/**
 * Whether the final mutation counter-proof should run for this check.
 * Structural/metric/expect checks and baseline-green regression guards are skipped (deterministic
 * `too_weak` noise, not a human decision). `baselineOk` is the host baseline result for the check.
 */
export function mutationPolicyOf(check: AutoCheck, baselineOk?: boolean | null): AutoCheckMutationPolicy {
	if (check.mutationPolicy) return check.mutationPolicy;
	if (check.metric || check.expect) return "skip";
	if (checkKindOf(check) === "structural") return "skip";
	if (baselineOk === true && Boolean(check.cmd && (check.reporter === "json" || check.reporter === "assertions"))) {
		return "skip"; // baseline-green structured regression guard, not acceptance evidence
	}
	return "optional";
}

/** Whether this check's referenced files are frozen by the host (immutable exam inputs). */
export function checkFreezesInputs(check: AutoCheck): boolean {
	return (check.freeze ?? "immutable") === "immutable";
}

/** Frozen-path candidates contributed by a check; metric checks never freeze their measured target. */
export function checkFreezePaths(check: AutoCheck): string[] {
	if (check.metric) return [];
	return [...(check.checkFiles ?? [])];
}
