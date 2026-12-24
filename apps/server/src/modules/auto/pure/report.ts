import type {
	AutoAuditResult,
	AutoCharter,
	AutoCheckResult,
	AutoIterationView,
	AutoMilestoneView,
	AutoQuestion,
	AutoReport,
	AutoRunStatus,
} from "@app/protocol";
import { activeWallClockMs, leafTokenTotals, tokenTotals } from "./decide.js";

export interface AutoReportInput {
	goal: string;
	status: AutoRunStatus;
	charterRev: number;
	charter: AutoCharter | null;
	milestones: readonly AutoMilestoneView[];
	iterations: readonly AutoIterationView[];
	questions: readonly AutoQuestion[];
	doneChecks: readonly AutoCheckResult[];
	finalAudit?: AutoAuditResult | null;
	mutationProofs?: readonly { checkId: string; status: string; detail: string }[];
	shadowPath: string;
	branch: string;
	now?: number;
}

function outcomeOf(status: AutoRunStatus): AutoReport["outcome"] {
	if (status === "done") return "done";
	if (status === "failed") return "failed";
	if (status === "cancelled") return "cancelled";
	return "paused";
}

/** Build the delivery report (pure; same input → same output). Shown to the human at the end of a run. */
export function buildReport(input: AutoReportInput): AutoReport {
	const now = input.now ?? Date.now();
	const advisories: string[] = [];
	const nextSteps: string[] = [];
	const outcome = outcomeOf(input.status);

	if (input.finalAudit) {
		if (input.finalAudit.verdict !== "met") advisories.push(`终局审计（${input.finalAudit.verdict}）：${input.finalAudit.summary}`);
		for (const c of input.finalAudit.concerns) advisories.push(`终局审计关注：${c.item}（证据：${c.evidence}）`);
		for (const item of input.finalAudit.outOfScope) advisories.push(`终局审计指出越界/范围外：${item}`);
	}
	for (const proof of input.mutationProofs ?? []) {
		if (proof.status !== "proven" && proof.status !== "skipped") {
			advisories.push(`检查 ${proof.checkId} 的反证未通过（${proof.status}）：${proof.detail}`);
		}
	}
	const defaulted = input.questions.filter((q) => q.status === "defaulted");
	if (defaulted.length > 0) advisories.push(`有 ${defaulted.length} 条问题按可回退默认值继续，未被人工确认。`);
	const openQuestions = input.questions.filter((q) => q.status === "open");
	for (const q of openQuestions) nextSteps.push(`回答问题：${q.question}`);

	const failedDone = input.doneChecks.filter((c) => !c.ok);
	if (outcome === "done") {
		advisories.push("done 只表示宿主执行的机械验收检查全部通过；请审阅 diff 后自行决定是否应用。");
	} else {
		for (const c of failedDone) nextSteps.push(`修复未通过的最终检查 ${c.checkId}：${c.summary}`);
		if (failedDone.length === 0) nextSteps.push("查看阶段状态与问题卡后，可 resume 继续运行。");
	}

	const tokens = tokenTotals(input.iterations);
	// Failure taxonomy summary + leaf-only invocation token totals (parent/child invocation rows share usage).
	const failedIterations = input.iterations.filter((i) => (i.status === "failed" || i.status === "aborted") && i.error);
	if (failedIterations.length > 0) {
		const counts = new Map<string, number>();
		for (const it of failedIterations) {
			const kind = it.errorKind ?? "unknown";
			counts.set(kind, (counts.get(kind) ?? 0) + 1);
		}
		advisories.push(`失败/中止迭代 ${failedIterations.length} 次（${[...counts.entries()].map(([k, n]) => `${k}×${n}`).join("，")}）`);
	}
	const invocationRows = input.iterations.flatMap((i) => i.invocations ?? []);
	const invocationTokens = invocationRows.length > 0 ? leafTokenTotals(invocationRows) : null;
	const shadow = input.shadowPath;
	const branch = input.branch;
	const applyHint = shadow
		? [
				`cd ${JSON.stringify(shadow)}`,
				`git log --oneline baseline..${branch}`,
				`git diff baseline..${branch}`,
				`git diff baseline..${branch} > auto-${branch.replace(/[\\/]/g, "-")}.patch`,
			].join("\n")
		: "";

	return {
		outcome,
		goal: input.goal,
		charterRev: input.charterRev,
		milestones: input.milestones.map((m) => ({
			id: m.id,
			title: m.title,
			status: m.status,
			iterations: m.iterations,
			audits: m.audits,
		})),
		doneChecks: [...input.doneChecks],
		advisories,
		questions: [...input.questions],
		cost: {
			inputTokens: tokens.input,
			outputTokens: tokens.output,
			wallClockMs: activeWallClockMs(input.iterations, now),
			...(invocationTokens ? { invocationTokens: { input: invocationTokens.input, output: invocationTokens.output } } : {}),
		},
		shadowPath: shadow,
		branch,
		applyHint,
		nextSteps,
		...(input.finalAudit ? { finalAudit: input.finalAudit } : {}),
		...(input.mutationProofs && input.mutationProofs.length > 0 ? { mutationProofs: [...input.mutationProofs] } : {}),
		generatedAt: now,
	};
}
