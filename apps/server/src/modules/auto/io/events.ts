import { newId } from "../../../infra/ids.js";
import type { ServerEvent } from "@app/protocol";
import { projectDecisions } from "../pure/decisions.js";
import type { AutoEventRow, AutoRunRow, AutoStore } from "../store.js";

/** Append-only auto events (baseline v1: no hash chain/signature; manifest includes an event digest). */

export function appendAutoEvent(
	store: AutoStore,
	input: { runId: string; actor: "host" | "human"; type: string; data?: Record<string, unknown>; at?: number },
): AutoEventRow {
	const row: AutoEventRow = {
		id: newId("aev"),
		runId: input.runId,
		at: input.at ?? Date.now(),
		actor: input.actor,
		type: input.type,
		data: input.data ?? {},
	};
	store.insertEvent(row);
	// Keep the DecisionLedger table in sync for decision-type events (append-only event stays the source of truth).
	const decisions = projectDecisions([{ id: row.id, at: row.at, actor: row.actor, type: row.type, data: row.data }]);
	for (const decision of decisions) {
		try {
			store.upsertDecision({ ...decision, runId: row.runId });
		} catch {}
	}
	return row;
}

/** WS `auto:changed` event with the current run snapshot fields the web client needs for lifecycle alerts/sounds. */
export function autoChangedEvent(runId: string, run: AutoRunRow | null | undefined): ServerEvent {
	if (!run) return { channel: "auto", type: "changed", runId };
	return {
		channel: "auto",
		type: "changed",
		runId,
		status: run.status,
		pauseReason: run.pauseReason,
		error: run.error,
		goal: run.goal,
		applyStatus: run.apply?.status ?? null,
	};
}
