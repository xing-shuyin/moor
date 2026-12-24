import { createHash } from "node:crypto";
import type { AutoQuestionOption } from "@app/protocol";

/**
 * Question governance: every host-generated question option has a typed effect, and questions carry
 * a stable fingerprint so the same conflict is never asked twice in a row.
 */

export type QuestionEffect =
	| "continue"
	| "stop"
	| "restore_frozen"
	| "accept_tamper_amendment"
	| "reset_audit_count"
	| "accept_milestone"
	| "clean_shadow"
	| "accept_weak"
	| "retry_preflight"
	| "waive_preflight"
	| "apply_check_change"
	| "apply_audit_amendment"
	| "note";

/**
 * Single registry for host question kinds → option id → effect.
 * `applyQuestionEffects` in AutoService and the question builders in AutoLoop both rely on this table;
 * tests assert that every generated option has a handler here.
 */
export const QUESTION_EFFECTS: Record<string, Record<string, QuestionEffect>> = {
	tamper: { keep_frozen: "restore_frozen", accept: "accept_tamper_amendment", stop: "stop" },
	closure_violation: { continue: "continue", stop: "stop" },
	stagnant: { continue: "continue", stop: "stop" },
	error: { continue: "continue", stop: "stop" },
	audit_exhausted: { continue: "reset_audit_count", apply_amendment: "apply_audit_amendment", stop: "stop" },
	audit_needs_human: { continue: "continue", apply_amendment: "apply_audit_amendment", accept_milestone: "accept_milestone", stop: "stop" },
	confirm_milestone: { continue: "continue", stop: "stop" },
	mutation_dirty: { clean: "clean_shadow", continue: "continue", stop: "stop" },
	mutation_weak: { accept: "accept_weak", stop: "stop" },
	preflight: { retry: "retry_preflight", waive: "waive_preflight", stop: "stop" },
	final_checks: { continue: "continue", stop: "stop" },
	delivery_blocked: { continue: "continue", stop: "stop" },
	executor: {},
};

/** Option ids that are always allowed on free-form executor questions (they are answered as notes / checkChange). */
export function effectForOption(kind: string, optionId: string, hasCheckChange = false): QuestionEffect | null {
	if (hasCheckChange) return "apply_check_change";
	const table = QUESTION_EFFECTS[kind];
	if (table && Object.prototype.hasOwnProperty.call(table, optionId)) return table[optionId]!;
	if (kind === "executor" || kind === "") return "note";
	return null;
}

/** Stable short hash used for question fingerprints. */
export function stableHash(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

/** Build a stable fingerprint for a host question from its kind + scope (never from volatile fields like afterIdx). */
export function questionFingerprint(meta: Record<string, unknown>): string {
	const kind = typeof meta.kind === "string" ? meta.kind : "";
	const files = Array.isArray(meta.files) ? meta.files.map(String).sort() : [];
	const checkIds = Array.isArray(meta.checkIds) ? meta.checkIds.map(String).sort() : [];
	const milestoneId = typeof meta.milestoneId === "string" ? meta.milestoneId : "";
	const scope = files.length > 0 ? files.join(",") : checkIds.length > 0 ? checkIds.join(",") : milestoneId;
	return stableHash(`${kind}|${scope}`);
}

/** Validate that every option of a host question has a registered effect (throws on drift). */
export function assertOptionsHaveEffects(kind: string, options: readonly AutoQuestionOption[]): void {
	if (!kind || kind === "executor") return;
	for (const option of options) {
		const effect = effectForOption(kind, option.id, Boolean(option.checkChange));
		if (!effect) throw new Error(`Question kind "${kind}" option "${option.id}" has no registered effect`);
	}
}
