/**
 * DecisionLedger projection: turns append-only auto_events into typed, prompt-ready human/host
 * decisions so executor/auditor share the same authoritative record (no reliance on handover
 * self-reports or truncated Q&A snippets).
 */

import type { AutoDecisionView } from "@app/protocol";

export interface DecisionEvent {
	id: string;
	at: number;
	actor: string;
	type: string;
	data: Record<string, unknown>;
}

export type DecisionKind = AutoDecisionView["kind"];

export type AutoDecisionRecord = AutoDecisionView;

function strArray(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string" && v.length > 0) : [];
}

export function projectDecisions(events: readonly DecisionEvent[], limit = 12): AutoDecisionRecord[] {
	const out: AutoDecisionRecord[] = [];
	for (const ev of events) {
		const data = ev.data ?? {};
		const actor: "human" | "host" = ev.actor === "host" ? "host" : "human";
		const charterRev = typeof data.charterRev === "number" ? data.charterRev : undefined;
		if (ev.type === "preflight_waived") {
			const checkIds = strArray(data.checkIds);
			out.push({
				id: ev.id,
				at: ev.at,
				actor,
				kind: "waiver",
				type: ev.type,
				summary: `豁免预检阻塞检查：${checkIds.join(", ") || "(none)"}`,
				scope: { checkIds },
			});
		} else if (ev.type === "tamper_accepted") {
			const files = strArray(data.files);
			out.push({
				id: ev.id,
				at: ev.at,
				actor,
				kind: "tamper_accept",
				type: ev.type,
				summary: `接受冻结文件修订${charterRev !== undefined ? `（charterRev ${charterRev}）` : ""}：${files.join(", ")}`,
				scope: { files },
				...(charterRev !== undefined ? { charterRev } : {}),
			});
		} else if (ev.type === "tamper_restored" || ev.type === "tamper_auto_restored") {
			const files = strArray(data.files);
			out.push({
				id: ev.id,
				at: ev.at,
				actor,
				kind: "restore",
				type: ev.type,
				summary: `${actor === "host" ? "宿主自动" : "人工"}还原冻结文件：${files.join(", ")}`,
				scope: { files },
			});
		} else if (ev.type === "charter_edited") {
			out.push({
				id: ev.id,
				at: ev.at,
				actor,
				kind: "charter_amend",
				type: ev.type,
				summary: `编辑章程${charterRev !== undefined ? `（charterRev ${charterRev}）` : ""}`,
				scope: {},
				...(charterRev !== undefined ? { charterRev } : {}),
			});
		} else if (ev.type === "charter_check_changed") {
			const checkId = typeof data.checkId === "string" ? data.checkId : "";
			out.push({
				id: ev.id,
				at: ev.at,
				actor,
				kind: "check_change",
				type: ev.type,
				summary: `修订检查 ${checkId || "?"}${charterRev !== undefined ? `（charterRev ${charterRev}）` : ""}`,
				scope: checkId ? { checkIds: [checkId] } : {},
				...(charterRev !== undefined ? { charterRev } : {}),
			});
		} else if (ev.type === "charter_amended_by_audit") {
			const summary = typeof data.summary === "string" ? data.summary : "";
			out.push({
				id: ev.id,
				at: ev.at,
				actor,
				kind: "charter_amend",
				type: ev.type,
				summary: `采纳审计修订${charterRev !== undefined ? `（charterRev ${charterRev}）` : ""}${summary ? `：${summary}` : ""}`,
				scope: { checkIds: strArray(data.checkIds), files: strArray(data.files) },
				...(charterRev !== undefined ? { charterRev } : {}),
			});
		} else if (ev.type === "milestone_accepted") {
			const milestoneId = typeof data.milestoneId === "string" ? data.milestoneId : "";
			out.push({
				id: ev.id,
				at: ev.at,
				actor,
				kind: "milestone_accept",
				type: ev.type,
				summary: `人工接受阶段 ${milestoneId} 完成`,
				scope: milestoneId ? { milestoneId } : {},
			});
		}
	}
	return out.slice(-limit);
}

export function formatDecisionsForPrompt(records: readonly AutoDecisionRecord[], limit = 8): string[] {
	return records.slice(-limit).map((r) => `- [${r.kind}] ${r.summary}${r.scope.files && r.scope.files.length > 0 && !r.summary.includes(r.scope.files[0]!) ? `（文件：${r.scope.files.join(", ")}）` : ""}`);
}
