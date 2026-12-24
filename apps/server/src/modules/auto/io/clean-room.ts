import type { AutoCharter, AutoCheckResult } from "@app/protocol";
import { newId } from "../../../infra/ids.js";
import { describeError } from "../../../infra/errors.js";
import type { AutoDeliveryRow, AutoStore, AutoVerificationRow } from "../store.js";
import type { DependencyEnvironment } from "./deps.js";
import { currentSandboxMode, type AutoSandboxMode } from "./sandbox.js";
import { AcceptanceViolationError, runAuthoritativeChecks } from "./authoritative.js";

/** Baseline v1 clean-room verification: materialize exact resultTree + overlaid bundle/closure + readonly deps, run all checks repeatedly. */

export interface CleanRoomResult {
	ok: boolean;
	environmentBlocked: boolean;
	stable: boolean;
	record: AutoVerificationRow;
	/** Last repeat's results (for acceptance matrix / classification). */
	results: AutoCheckResult[];
	reason?: string;
}

export async function runCleanRoomVerification(input: {
	store: AutoStore;
	dataDir: string;
	runId: string;
	charter: AutoCharter;
	delivery: AutoDeliveryRow;
	shadowRoot: string;
	env: DependencyEnvironment | null;
	environmentBlockedReason?: string | null;
	stabilityRuns: 1 | 2 | 3;
	/** Explicit gate check ids to verify in clean room (default: all non-skipped charter checks). */
	checkIds?: readonly string[];
	/** Check ids explicitly waived by a human preflight decision (not part of the delivery gate). */
	skipCheckIds?: readonly string[];
	/** Default per-check timeout from Settings → 自动任务 (`checkTimeoutSec`). */
	timeoutMs?: number;
	sandboxMode?: AutoSandboxMode;
	now: () => number;
	signal?: AbortSignal;
}): Promise<CleanRoomResult> {
	const mode = input.sandboxMode ?? currentSandboxMode();
	const skip = new Set(input.skipCheckIds ?? []);
	const gateSet = input.checkIds ? new Set(input.checkIds) : null;
	const gateChecks = input.charter.checks.filter((c) => (gateSet ? gateSet.has(c.id) : true) && !skip.has(c.id));
	const subjectTree = input.delivery.artifact.resultTree;
	const startedAt = input.now();
	const verification: AutoVerificationRow = {
		id: newId("aver"),
		runId: input.runId,
		deliveryId: input.delivery.deliveryId,
		kind: "clean_room",
		subjectTree,
		sandboxMode: mode,
		envFingerprint: input.env?.fingerprint ?? {},
		ok: false,
		summary: {},
		startedAt,
		finishedAt: null,
	};
	input.store.insertVerification(verification);

	const finishBlocked = (reason: string): CleanRoomResult => {
		verification.ok = false;
		verification.finishedAt = input.now();
		verification.summary = { scope: "clean_room", deliveryId: input.delivery.deliveryId, environmentBlocked: true, reason };
		input.store.saveVerification(verification);
		return { ok: false, environmentBlocked: true, stable: false, record: verification, results: [], reason };
	};
	if (input.environmentBlockedReason) return finishBlocked(input.environmentBlockedReason);
	if (!input.env) return finishBlocked("只读依赖环境未准备（环境阻塞）");

	const repeats: Array<{ repeat: number; results: AutoCheckResult[]; error?: string }> = [];
	const errors: string[] = [];
	let lastResults: AutoCheckResult[] = [];
	for (let repeat = 0; repeat < input.stabilityRuns; repeat++) {
		if (input.signal?.aborted) {
			errors.push("clean room 验证被中止");
			break;
		}
		try {
			const out = await runAuthoritativeChecks({
				store: input.store,
				dataDir: input.dataDir,
				runId: input.runId,
				iterationIdx: -1,
				evidenceIterationIdx: -1,
				charter: input.charter,
				checks: gateChecks,
				source: { kind: "git_tree", gitRoot: input.shadowRoot, treeish: subjectTree },
				subjectTree,
				cacheScope: `clean-${input.delivery.deliveryId}-r${repeat}`,
				env: input.env,
				sandboxMode: mode,
				timeoutMs: input.timeoutMs ?? 180_000,
				...(input.signal ? { signal: input.signal } : {}),
				enforceAcceptance: true,
			});
			repeats.push({ repeat, results: out.results });
			lastResults = out.results;
		} catch (error) {
			const message = error instanceof AcceptanceViolationError ? error.message : describeError(error);
			errors.push(`第 ${repeat + 1} 次 clean room 运行失败：${message}`);
			repeats.push({ repeat, results: [], error: message });
		}
	}

	const checkIds = gateChecks.map((c) => c.id);
	const flaky: string[] = [];
	const failed: string[] = [];
	if (errors.length === 0 && repeats.length === input.stabilityRuns) {
		for (const checkId of checkIds) {
			const statuses = repeats.map((r) => {
				const result = r.results.find((x) => x.checkId === checkId);
				return result ? result.ok : null;
			});
			if (statuses.some((s) => s === null)) {
				failed.push(checkId);
				continue;
			}
			if (new Set(statuses).size > 1) flaky.push(checkId);
			if (statuses.some((s) => s === false)) failed.push(checkId);
		}
	}
	const stable = errors.length === 0 && repeats.length === input.stabilityRuns && flaky.length === 0;
	const ok = stable && failed.length === 0;
	const reason = errors.length > 0 ? errors.join("；") : flaky.length > 0 ? `重复运行不一致（flaky）：${flaky.join(", ")}` : failed.length > 0 ? `检查未通过：${failed.join(", ")}` : undefined;

	verification.ok = ok;
	verification.finishedAt = input.now();
	verification.summary = {
		scope: "clean_room",
		deliveryId: input.delivery.deliveryId,
		environmentBlocked: false,
		stabilityRuns: input.stabilityRuns,
		repeats: repeats.map((r) => ({
			repeat: r.repeat,
			...(r.error ? { error: r.error } : {}),
			checks: r.results.map((x) => ({ checkId: x.checkId, ok: x.ok, summary: x.summary, evidenceId: x.evidenceId ?? null, basis: x.basis ?? "fresh" })),
		})),
		failed,
		flaky,
		errors,
		reason: reason ?? null,
	};
	input.store.saveVerification(verification);
	return { ok, environmentBlocked: false, stable, record: verification, results: lastResults, ...(reason ? { reason } : {}) };
}
