import { createHash } from "node:crypto";
import type { AutoBudget, AutoCharter, AutoMilestone } from "@app/protocol";
import { baselinePolicyOf, checkKindOf, mutationPolicyOf } from "./check-kind.js";
import { checkBudget, type BudgetExceededKind, type TokenTotals } from "./decide.js";
import { pathMatchesGlob } from "./delivery-risk.js";

/**
 * Compile the declarative charter into the single execution plan the host loop interprets.
 * Gate decisions (which checks are gated, waived, run in clean room, whether review is required)
 * live here instead of being re-derived at every call site in loop.ts.
 */

export type StageMode = "readonly" | "write";

export interface PlannedMilestone {
	id: string;
	title: string;
	/** Milestone check ids after removing human-waived checks. */
	checks: string[];
	mode: StageMode;
	writePaths: string[];
	review: "auto" | "ask";
}

export interface PlannedCheck {
	id: string;
	kind: ReturnType<typeof checkKindOf>;
	baselinePolicy: ReturnType<typeof baselinePolicyOf>;
	mutationPolicy: ReturnType<typeof mutationPolicyOf>;
	freeze: "immutable" | "review-on-change" | "mutable";
	inDone: boolean;
	inCleanRoom: boolean;
	/** Milestone ids whose `checks` reference this check. */
	stages: string[];
	/** Acceptance item ids mapped to this check. */
	acceptanceRefs: string[];
}

export type PlannedGateKind = "stage_review" | "done_checks" | "mutation_proof" | "clean_room" | "final_audit";

export interface PlannedGate {
	id: string;
	kind: PlannedGateKind;
	milestoneId?: string;
	required: boolean;
	reason?: string;
}

export interface AutoExecutionPlan {
	version: 1;
	milestones: PlannedMilestone[];
	/** Final acceptance check ids after removing waived checks. */
	doneChecks: string[];
	/** All charter check ids that remain part of delivery verification (clean room). */
	cleanRoomChecks: string[];
	waivedChecks: string[];
	/** Resolved role/policy/gate map for every non-waived check (the IR consumed by loop/prompts/report). */
	checks: Record<string, PlannedCheck>;
	/** Conditional gate list (which reviews/proofs/gates are required and why). */
	gates: PlannedGate[];
	budget: AutoBudget;
	reviewRequired: boolean;
	finalReviewRequired: boolean;
	/** Stable hash of the compiled plan (for events/manifest/prompt consistency). */
	planHash: string;
}

export function compileExecutionPlan(charter: AutoCharter, waivedCheckIds: readonly string[] = []): AutoExecutionPlan {
	const known = new Set(charter.checks.map((c) => c.id));
	const waived = [...new Set(waivedCheckIds.filter((id) => known.has(id)))];
	const waivedSet = new Set(waived);
	const milestones: PlannedMilestone[] = charter.milestones.map((m: AutoMilestone) => ({
		id: m.id,
		title: m.title,
		checks: m.checks.filter((id) => !waivedSet.has(id)),
		mode: m.mode === "readonly" ? "readonly" : "write",
		writePaths: [...(m.writePaths ?? [])],
		review: m.review === "ask" ? "ask" : "auto",
	}));
	const doneChecks = charter.done.filter((id) => !waivedSet.has(id));
	// Clean room verifies the delivery gates: done checks + checks referenced by tracked acceptance items
	// (not every informational/stage-only check in the charter).
	const gate = new Set(doneChecks);
	const acceptanceByCheck = new Map<string, string[]>();
	for (const m of charter.milestones) {
		for (const item of m.acceptance ?? []) {
			if (item.reviewOnly) continue;
			for (const id of item.checks) {
				if (known.has(id) && !waivedSet.has(id)) gate.add(id);
				const list = acceptanceByCheck.get(id) ?? [];
				if (!list.includes(item.id)) list.push(item.id);
				acceptanceByCheck.set(id, list);
			}
		}
	}
	const cleanRoomChecks = [...gate];
	const cleanSet = new Set(cleanRoomChecks);
	const doneSet = new Set(doneChecks);
	const checks: Record<string, PlannedCheck> = {};
	for (const check of charter.checks) {
		if (waivedSet.has(check.id)) continue;
		checks[check.id] = {
			id: check.id,
			kind: checkKindOf(check),
			baselinePolicy: baselinePolicyOf(check),
			mutationPolicy: mutationPolicyOf(check),
			freeze: check.freeze ?? "immutable",
			inDone: doneSet.has(check.id),
			inCleanRoom: cleanSet.has(check.id),
			stages: charter.milestones.filter((m) => m.checks.includes(check.id)).map((m) => m.id),
			acceptanceRefs: acceptanceByCheck.get(check.id) ?? [],
		};
	}
	const reviewRequired = charter.pipeline?.review?.kind !== "skip";
	const finalReviewRequired = charter.pipeline?.finalReview?.kind !== "skip";
	const gates: PlannedGate[] = [];
	for (const m of milestones) {
		gates.push({
			id: `stage:${m.id}:review`,
			kind: "stage_review",
			milestoneId: m.id,
			required: reviewRequired,
			...(reviewRequired ? {} : { reason: "pipeline.review = skip" }),
		});
	}
	gates.push({ id: "final:done", kind: "done_checks", required: true });
	const mutationCandidates = doneChecks.filter((id) => {
		const c = charter.checks.find((x) => x.id === id);
		return Boolean(c && c.cmd && !c.expect && checks[id] && checks[id]!.mutationPolicy !== "skip");
	});
	gates.push({
		id: "final:mutation",
		kind: "mutation_proof",
		required: mutationCandidates.length > 0,
		...(mutationCandidates.length > 0 ? {} : { reason: "no mutation-applicable done checks" }),
	});
	gates.push({ id: "final:clean_room", kind: "clean_room", required: true });
	gates.push({
		id: "final:audit",
		kind: "final_audit",
		required: finalReviewRequired,
		...(finalReviewRequired ? {} : { reason: "pipeline.finalReview = skip" }),
	});
	const planHash = createHash("sha256")
		.update(
			JSON.stringify({
				milestones,
				doneChecks,
				cleanRoomChecks,
				waivedChecks: waived,
				checks,
				gates,
				budget: charter.budget,
				reviewRequired,
				finalReviewRequired,
			}),
		)
		.digest("hex")
		.slice(0, 16);
	return {
		version: 1,
		milestones,
		doneChecks,
		cleanRoomChecks,
		waivedChecks: waived,
		checks,
		gates,
		budget: charter.budget,
		reviewRequired,
		finalReviewRequired,
		planHash,
	};
}

export interface PlanBudgetUsage {
	tokens: TokenTotals;
	wallClockMs: number;
	totalExecutorIterations: number;
	milestoneIterations: number;
}

/** Evaluate the charter budget carried by the compiled plan (single budget source for the loop). */
export function evaluatePlanBudget(plan: AutoExecutionPlan, usage: PlanBudgetUsage): { exceeded: false } | { exceeded: true; kind: BudgetExceededKind; detail: string } {
	return checkBudget({
		budget: plan.budget,
		tokens: usage.tokens,
		wallClockMs: usage.wallClockMs,
		totalExecutorIterations: usage.totalExecutorIterations,
		milestoneIterations: usage.milestoneIterations,
	});
}

/** Does a workspace-relative file path fall inside a declared write path (file, dir/, or glob)? */
export function matchesWritePath(file: string, pattern: string): boolean {
	const path = file.replace(/\\/g, "/");
	const p = pattern.trim().replace(/\\/g, "/").replace(/^\.\//, "");
	if (!p) return false;
	if (p.endsWith("/")) return path.startsWith(p);
	if (p.includes("*")) return pathMatchesGlob(path, p);
	return path === p || path.startsWith(`${p}/`);
}

/**
 * Host-enforced stage write scope:
 * - `readonly` stage: every changed file is a violation;
 * - `write` stage with non-empty `writePaths`: changes outside the declared paths are violations.
 */
export function stageWriteViolations(files: readonly string[], stage: Pick<PlannedMilestone, "mode" | "writePaths">): string[] {
	const unique = [...new Set(files)].sort();
	if (stage.mode === "readonly") return unique;
	if (stage.writePaths.length === 0) return [];
	return unique.filter((file) => !stage.writePaths.some((pattern) => matchesWritePath(file, pattern)));
}
