import type { AutoRiskBand } from "@app/protocol";

/** Deterministic risk profile for adaptive review layers (pure, no model call). */

export interface RiskSignals {
	/** Changed lines (insertions + deletions) in the reviewed scope. */
	diffLines: number;
	filesTouched: number;
	/** Checks still failing in the reviewed scope. */
	checksFailing: number;
	/** Prior not_met audits for this slot in the reviewed scope. */
	priorNotMet: number;
	/** Executor attempts in the current milestone (0 for final review). */
	attempts: number;
	milestoneIndex: number;
	milestoneCount: number;
	/** 0..1 (larger of token / wall-clock budget usage). */
	budgetUsedPct: number;
}

export interface AutoRiskProfile {
	band: AutoRiskBand;
	signals: RiskSignals;
	reasons: string[];
}

export function emptyRiskSignals(): RiskSignals {
	return { diffLines: 0, filesTouched: 0, checksFailing: 0, priorNotMet: 0, attempts: 0, milestoneIndex: 1, milestoneCount: 1, budgetUsedPct: 0 };
}

/** High-severity signals (any one escalates to `high`). */
export function classifyRisk(signals: RiskSignals): AutoRiskProfile {
	const high: string[] = [];
	if (signals.diffLines >= 1000) high.push(`改动行数 ${signals.diffLines} ≥ 1000`);
	if (signals.filesTouched >= 20) high.push(`改动文件数 ${signals.filesTouched} ≥ 20`);
	if (signals.checksFailing >= 2) high.push(`未通过检查数 ${signals.checksFailing} ≥ 2`);
	if (signals.priorNotMet >= 1) high.push(`本阶段此前已被审阅打回 ${signals.priorNotMet} 次`);
	if (signals.attempts >= 5) high.push(`本阶段执行迭代数 ${signals.attempts} ≥ 5`);
	if (signals.budgetUsedPct >= 0.8) high.push(`预算已使用 ${Math.round(signals.budgetUsedPct * 100)}% ≥ 80%`);
	if (high.length > 0) return { band: "high", signals, reasons: high };

	const lowMisses: string[] = [];
	if (signals.diffLines > 200) lowMisses.push(`改动行数 ${signals.diffLines} > 200`);
	if (signals.filesTouched > 5) lowMisses.push(`改动文件数 ${signals.filesTouched} > 5`);
	if (signals.checksFailing > 0) lowMisses.push(`仍有 ${signals.checksFailing} 条检查未通过`);
	if (signals.priorNotMet > 0) lowMisses.push(`此前已被打回 ${signals.priorNotMet} 次`);
	if (signals.attempts > 2) lowMisses.push(`本阶段执行迭代数 ${signals.attempts} > 2`);
	if (signals.budgetUsedPct > 0.5) lowMisses.push(`预算已使用 ${Math.round(signals.budgetUsedPct * 100)}% > 50%`);
	if (lowMisses.length === 0) {
		return {
			band: "low",
			signals,
			reasons: [`小改动（${signals.diffLines} 行 / ${signals.filesTouched} 个文件），检查全绿，迭代 ${signals.attempts} 次`],
		};
	}
	return { band: "medium", signals, reasons: lowMisses };
}
