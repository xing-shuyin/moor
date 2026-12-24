import { createHash } from "node:crypto";
import { classifyAutoError } from "./pure/decide.js";
import { fromCharterV3, isCharterV3 } from "./pure/charter-v3.js";
import type {
	AutoApplyInfo,
	AutoAuditResult,
	AutoCheckClass,
	AutoCheckResult,
	AutoCharter,
	AutoDecisionView,
	AutoHandover,
	AutoInvocationView,
	AutoIterationStatus,
	AutoIterationTokens,
	AutoIterationView,
	AutoDeliveryArtifact,
	AutoDeliveryRiskProfile,
	AutoDeliveryStatus,
	AutoDeliverySummary,
	AutoMilestoneStatus,
	AutoReviewAnchor,
	AutoRunPhase,
	AutoVerificationRecord,
	AutoMilestoneView,
	AutoModelOverrides,
	AutoPauseReason,
	AutoPipeline,
	AutoQuestion,
	AutoQuestionAnswer,
	AutoQuestionOption,
	AutoRole,
	AutoRun,
	AutoRunStatus,
	AutoRunDetail,
	ThinkingLevel,
} from "@app/protocol";
import type { AppDatabase } from "../../infra/db/database.js";
import { newId } from "../../infra/ids.js";

/** Row-level types + SQLite persistence for auto runs (plain rows; every view is derived on read). */

export interface AutoRunRow {
	id: string;
	workspaceId: string;
	goal: string;
	docPaths: string[];
	status: AutoRunStatus;
	charterJson: string | null;
	charterRev: number;
	currentMilestone: string | null;
	model: string | null;
	models: AutoModelOverrides | null;
	/** Layer pipeline snapshot resolved at run creation (before the charter exists). */
	pipelineJson: string | null;
	/** Template provenance label when the run was created from a layer template. */
	templateName: string | null;
	/** Baseline v1: current sub-phase while running. */
	phase?: AutoRunPhase | null;
	/** Latest delivery summary JSON. */
	deliveryJson?: string | null;
	thinkingLevel: ThinkingLevel | null;
	shadowPath: string | null;
	branch: string | null;
	pauseReason: AutoPauseReason | null;
	error: string | null;
	baseline: AutoCheckResult[] | null;
	finalChecks: AutoCheckResult[] | null;
	apply?: AutoApplyInfo | null;
	pendingNotes: string[];
	finalAttempts: number;
	createdAt: number;
	updatedAt: number;
	finishedAt: number | null;
}

export interface AutoMilestoneRow {
	runId: string;
	id: string;
	position: number;
	status: AutoMilestoneStatus;
	iterations: number;
	audits: number;
	startCommit: string | null;
	doneCommit: string | null;
}

export interface AutoIterationRow {
	runId: string;
	idx: number;
	role: AutoRole;
	milestoneId: string | null;
	sessionId: string | null;
	status: AutoIterationStatus;
	handover: AutoHandover | null;
	commitSha: string | null;
	checks: AutoCheckResult[] | null;
	audit: AutoAuditResult | null;
	anchors?: AutoReviewAnchor[] | null;
	tokens: AutoIterationTokens | null;
	error: string | null;
	errorKind?: string | null;
	startedAt: number;
	finishedAt: number | null;
}

export interface AutoQuestionRow {
	id: string;
	runId: string;
	milestoneId: string | null;
	iterationIdx: number | null;
	question: string;
	options: AutoQuestionOption[];
	defaultOptionId: string | null;
	blocking: boolean;
	status: AutoQuestion["status"];
	answer: AutoQuestionAnswer | null;
	meta: Record<string, unknown>;
	createdAt: number;
	answeredAt: number | null;
}

export interface AutoSessionRow {
	id: string;
	runId: string;
	iterationIdx: number;
	role: AutoRole;
	model: string | null;
	status: string;
	usage: AutoIterationTokens | null;
	transcriptJson: string | null;
	createdAt: number;
	finishedAt: number | null;
}

export interface AutoInvocationRow {
	runId: string;
	iterationIdx: number;
	path: string;
	parentPath: string | null;
	depth: number;
	slot: string;
	contract: string;
	kind: string;
	label: string | null;
	model: string | null;
	status: AutoInvocationView["status"];
	output: unknown;
	error: string | null;
	tokens: AutoIterationTokens | null;
	sessionId: string | null;
	fallbackReason: string | null;
	meta: Record<string, unknown> | null;
	startedAt: number;
	finishedAt: number | null;
}

function sortInvocationsByPath(a: AutoInvocationView, b: AutoInvocationView): number {
	return a.path.localeCompare(b.path, undefined, { numeric: true });
}

export function buildInvocationTree(rows: readonly AutoInvocationRow[]): AutoInvocationView[] {
	const roots: AutoInvocationView[] = [];
	const byPath = new Map<string, AutoInvocationView>();
	const sorted = [...rows].sort((a, b) => a.depth - b.depth || sortInvocationsByPath(a as unknown as AutoInvocationView, b as unknown as AutoInvocationView) || a.startedAt - b.startedAt);
	for (const row of sorted) {
		const view: AutoInvocationView = {
			path: row.path,
			parentPath: row.parentPath,
			depth: row.depth,
			slot: row.slot,
			contract: row.contract,
			kind: row.kind,
			...(row.label ? { label: row.label } : {}),
			model: row.model,
			status: row.status,
			...(row.output !== null && row.output !== undefined ? { output: row.output } : {}),
			error: row.error,
			tokens: row.tokens,
			sessionId: row.sessionId,
			fallbackReason: row.fallbackReason,
			...(row.meta && Object.keys(row.meta).length > 0 ? { meta: row.meta } : {}),
			startedAt: row.startedAt,
			finishedAt: row.finishedAt,
			children: [],
		};
		byPath.set(row.path, view);
		const parent = row.parentPath ? byPath.get(row.parentPath) : null;
		if (parent) parent.children!.push(view);
		else roots.push(view);
	}
	const sortChildren = (nodes: AutoInvocationView[]): void => {
		nodes.sort(sortInvocationsByPath);
		for (const node of nodes) if (node.children) sortChildren(node.children);
	};
	sortChildren(roots);
	return roots;
}

export interface AutoFrozenRow {
	runId: string;
	path: string;
	sha256: string;
	commitSha: string;
	frozenAt: number;
}

type AutoArtifactChangedFile = AutoDeliveryArtifact["changedFiles"][number];

export interface AutoDeliveryRow {
	deliveryId: string;
	runId: string;
	status: AutoDeliveryStatus;
	assurance: "verified" | "verified_with_caveats" | null;
	risk: AutoDeliveryRiskProfile;
	caveats: string[];
	reasons: string[];
	artifact: AutoDeliveryArtifact;
	manifestJson: string | null;
	manifestSha256: string | null;
	manualApply: { patchPath: string; bundlePath: string; instructions: string } | null;
	createdAt: number;
	verifiedAt: number | null;
}

export interface AutoAcceptanceFileRow {
	runId: string;
	path: string;
	sha256: string;
	content: string;
	kind: "test" | "script" | "config" | "fixture";
	source: string;
	createdAt: number;
}

export interface AutoChecksMetaRow {
	runId: string;
	checkId: string;
	subjectTree: string;
	baselineOk: boolean;
	checkClass: AutoCheckClass;
	envFingerprint: Record<string, unknown>;
	updatedAt: number;
}

export interface AutoVerificationRow extends AutoVerificationRecord {
	finishedAt: number | null;
}

export interface AutoEventRow {
	id: string;
	runId: string;
	at: number;
	actor: "host" | "human";
	type: string;
	data: Record<string, unknown>;
}

export interface AutoCheckCacheRow {
	cacheKey: string;
	runId: string;
	checkId: string;
	result: AutoCheckResult;
	evidenceMeta: Record<string, unknown>;
	createdAt: number;
}

function parseJson<T>(raw: unknown, fallback: T): T {
	if (typeof raw !== "string" || !raw) return fallback;
	try {
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function str(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? value : null;
}

export function toAutoRun(row: AutoRunRow): AutoRun {
	return {
		id: row.id,
		workspaceId: row.workspaceId,
		goal: row.goal,
		docPaths: row.docPaths,
		status: row.status,
		charterRev: row.charterRev,
		currentMilestone: row.currentMilestone,
		model: row.model,
		...(row.models ? { models: row.models } : {}),
		...(row.pipelineJson ? { pipeline: parseJson<AutoPipeline | null>(row.pipelineJson, null) } : {}),
		...(row.templateName ? { templateName: row.templateName } : {}),
		...(row.phase ? { phase: row.phase } : {}),
		...(row.deliveryJson ? { delivery: parseJson<AutoDeliverySummary | null>(row.deliveryJson, null) } : {}),
		...(row.thinkingLevel ? { thinkingLevel: row.thinkingLevel } : {}),
		pauseReason: row.pauseReason,
		...(row.error ? { error: row.error } : {}),
		...(row.baseline ? { baseline: row.baseline } : {}),
		...(row.finalChecks ? { finalChecks: row.finalChecks } : {}),
		...(row.apply ? { apply: row.apply } : {}),
		createdAt: row.createdAt,
		updatedAt: row.updatedAt,
		finishedAt: row.finishedAt,
	};
}

export function toIterationView(row: AutoIterationRow): AutoIterationView {
	return {
		idx: row.idx,
		role: row.role,
		milestoneId: row.milestoneId,
		status: row.status,
		handover: row.handover,
		commitSha: row.commitSha,
		checks: row.checks,
		audit: row.audit,
		tokens: row.tokens,
		error: row.error,
		errorKind: row.errorKind ?? null,
		startedAt: row.startedAt,
		finishedAt: row.finishedAt,
		sessionId: row.sessionId,
		...(row.anchors && row.anchors.length > 0 ? { anchors: row.anchors } : {}),
	};
}

export function toMilestoneView(row: AutoMilestoneRow): AutoMilestoneView {
	return {
		id: row.id,
		title: row.id,
		position: row.position,
		status: row.status,
		iterations: row.iterations,
		audits: row.audits,
		startCommit: row.startCommit,
		doneCommit: row.doneCommit,
	};
}

export function toQuestion(row: AutoQuestionRow): AutoQuestion {
	return {
		id: row.id,
		runId: row.runId,
		milestoneId: row.milestoneId,
		iterationIdx: row.iterationIdx,
		question: row.question,
		options: row.options,
		defaultOptionId: row.defaultOptionId,
		blocking: row.blocking,
		status: row.status,
		answer: row.answer,
		...(Object.keys(row.meta).length > 0 ? { meta: row.meta } : {}),
		createdAt: row.createdAt,
		...(row.answeredAt !== null ? { answeredAt: row.answeredAt } : {}),
	};
}

export interface EvidenceInsert {
	id: string;
	sha256: string;
}

export class AutoStore {
	constructor(private readonly db: AppDatabase) {}

	// ---- runs ----

	insertRun(row: AutoRunRow): void {
		this.db
			.prepare(
				`INSERT INTO auto_runs(id, workspace_id, goal, doc_paths_json, status, charter_json, charter_rev, current_milestone, model, models_json, thinking_level,
				   shadow_path, branch, pause_reason, error, baseline_json, final_checks_json, pending_notes_json, final_attempts, created_at, updated_at, finished_at, apply_json,
				   pipeline_json, template_name, phase, delivery_json)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				row.id,
				row.workspaceId,
				row.goal,
				JSON.stringify(row.docPaths),
				row.status,
				row.charterJson,
				row.charterRev,
				row.currentMilestone,
				row.model,
				row.models ? JSON.stringify(row.models) : null,
				row.thinkingLevel,
				row.shadowPath,
				row.branch,
				row.pauseReason,
				row.error,
				row.baseline ? JSON.stringify(row.baseline) : null,
				row.finalChecks ? JSON.stringify(row.finalChecks) : null,
				JSON.stringify(row.pendingNotes),
				row.finalAttempts,
				row.createdAt,
				row.updatedAt,
				row.finishedAt,
				row.apply ? JSON.stringify(row.apply) : null,
				row.pipelineJson,
				row.templateName,
				row.phase ?? null,
				row.deliveryJson ?? null,
			);
	}

	saveRun(row: AutoRunRow): void {
		this.db
			.prepare(
				`UPDATE auto_runs SET workspace_id = ?, goal = ?, doc_paths_json = ?, status = ?, charter_json = ?, charter_rev = ?, current_milestone = ?,
				   model = ?, models_json = ?, thinking_level = ?, shadow_path = ?, branch = ?, pause_reason = ?, error = ?, baseline_json = ?, final_checks_json = ?, pending_notes_json = ?,
				   final_attempts = ?, apply_json = ?, pipeline_json = ?, template_name = ?, phase = ?, delivery_json = ?, updated_at = ?, finished_at = ? WHERE id = ?`,
			)
			.run(
				row.workspaceId,
				row.goal,
				JSON.stringify(row.docPaths),
				row.status,
				row.charterJson,
				row.charterRev,
				row.currentMilestone,
				row.model,
				row.models ? JSON.stringify(row.models) : null,
				row.thinkingLevel,
				row.shadowPath,
				row.branch,
				row.pauseReason,
				row.error,
				row.baseline ? JSON.stringify(row.baseline) : null,
				row.finalChecks ? JSON.stringify(row.finalChecks) : null,
				JSON.stringify(row.pendingNotes),
				row.finalAttempts,
				row.apply ? JSON.stringify(row.apply) : null,
				row.pipelineJson,
				row.templateName,
				row.phase ?? null,
				row.deliveryJson ?? null,
				row.updatedAt,
				row.finishedAt,
				row.id,
			);
	}

	private readRunRow(raw: Record<string, unknown>): AutoRunRow {
		return {
			id: String(raw.id),
			workspaceId: String(raw.workspace_id),
			goal: String(raw.goal),
			docPaths: parseJson<string[]>(raw.doc_paths_json, []),
			status: String(raw.status) as AutoRunStatus,
			charterJson: str(raw.charter_json),
			charterRev: Number(raw.charter_rev ?? 0),
			currentMilestone: str(raw.current_milestone),
			model: str(raw.model),
			models: parseJson<AutoModelOverrides | null>(raw.models_json, null),
			pipelineJson: str(raw.pipeline_json),
			templateName: str(raw.template_name),
			phase: str(raw.phase) as AutoRunPhase | null,
			deliveryJson: str(raw.delivery_json),
			thinkingLevel: str(raw.thinking_level) as ThinkingLevel | null,
			shadowPath: str(raw.shadow_path),
			branch: str(raw.branch),
			pauseReason: str(raw.pause_reason) as AutoPauseReason | null,
			error: str(raw.error),
			baseline: parseJson<AutoCheckResult[] | null>(raw.baseline_json, null),
			finalChecks: parseJson<AutoCheckResult[] | null>(raw.final_checks_json, null),
			apply: parseJson<AutoApplyInfo | null>(raw.apply_json, null),
			pendingNotes: parseJson<string[]>(raw.pending_notes_json, []),
			finalAttempts: Number(raw.final_attempts ?? 0),
			createdAt: Number(raw.created_at),
			updatedAt: Number(raw.updated_at),
			finishedAt: raw.finished_at === null || raw.finished_at === undefined ? null : Number(raw.finished_at),
		};
	}

	getRun(id: string): AutoRunRow | null {
		const raw = this.db.prepare("SELECT * FROM auto_runs WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return raw ? this.readRunRow(raw) : null;
	}

	listRuns(limit = 100): AutoRunRow[] {
		const rows = this.db.prepare("SELECT * FROM auto_runs ORDER BY created_at DESC LIMIT ?").all(limit) as Array<Record<string, unknown>>;
		return rows.map((r) => this.readRunRow(r));
	}

	listRunsByStatus(statuses: readonly AutoRunStatus[]): AutoRunRow[] {
		if (statuses.length === 0) return [];
		const marks = statuses.map(() => "?").join(",");
		const rows = this.db.prepare(`SELECT * FROM auto_runs WHERE status IN (${marks}) ORDER BY created_at ASC`).all(...statuses) as Array<Record<string, unknown>>;
		return rows.map((r) => this.readRunRow(r));
	}

	deleteRun(id: string): void {
		this.db.prepare("DELETE FROM auto_runs WHERE id = ?").run(id);
	}

	charterOf(run: AutoRunRow): AutoCharter | null {
		const raw = parseJson<unknown>(run.charterJson, null);
		if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
		if (isCharterV3(raw)) {
			try {
				return fromCharterV3(raw);
			} catch {
				return null;
			}
		}
		return raw as AutoCharter;
	}

	// ---- milestones ----

	ensureMilestones(runId: string, charter: AutoCharter, now: number): void {
		const existing = new Set(this.listMilestones(runId).map((m) => m.id));
		charter.milestones.forEach((m, position) => {
			this.db
				.prepare(
					`INSERT OR IGNORE INTO auto_milestones(run_id, milestone_id, position, status, iterations, audits, start_commit, done_commit, created_at, updated_at)
					 VALUES (?, ?, ?, 'pending', 0, 0, NULL, NULL, ?, ?)`,
				)
				.run(runId, m.id, position, now, now);
			if (existing.has(m.id)) {
				this.db.prepare("UPDATE auto_milestones SET position = ?, updated_at = ? WHERE run_id = ? AND milestone_id = ?").run(position, now, runId, m.id);
			}
		});
	}

	private readMilestoneRow(raw: Record<string, unknown>): AutoMilestoneRow {
		return {
			runId: String(raw.run_id),
			id: String(raw.milestone_id),
			position: Number(raw.position ?? 0),
			status: String(raw.status) as AutoMilestoneStatus,
			iterations: Number(raw.iterations ?? 0),
			audits: Number(raw.audits ?? 0),
			startCommit: str(raw.start_commit),
			doneCommit: str(raw.done_commit),
		};
	}

	listMilestones(runId: string): AutoMilestoneRow[] {
		const rows = this.db.prepare("SELECT * FROM auto_milestones WHERE run_id = ? ORDER BY position ASC").all(runId) as Array<Record<string, unknown>>;
		return rows.map((r) => this.readMilestoneRow(r));
	}

	getMilestone(runId: string, id: string): AutoMilestoneRow | null {
		const raw = this.db.prepare("SELECT * FROM auto_milestones WHERE run_id = ? AND milestone_id = ?").get(runId, id) as Record<string, unknown> | undefined;
		return raw ? this.readMilestoneRow(raw) : null;
	}

	saveMilestone(row: AutoMilestoneRow, now: number): void {
		this.db
			.prepare(
				`UPDATE auto_milestones SET position = ?, status = ?, iterations = ?, audits = ?, start_commit = ?, done_commit = ?, updated_at = ?
				 WHERE run_id = ? AND milestone_id = ?`,
			)
			.run(row.position, row.status, row.iterations, row.audits, row.startCommit, row.doneCommit, now, row.runId, row.id);
	}

	// ---- iterations ----

	nextIterationIndex(runId: string): number {
		const row = this.db.prepare("SELECT MAX(idx) AS m FROM auto_iterations WHERE run_id = ?").get(runId) as { m?: number | null } | undefined;
		return row?.m === null || row?.m === undefined ? 0 : Number(row.m) + 1;
	}

	private readIterationRow(raw: Record<string, unknown>): AutoIterationRow {
		return {
			runId: String(raw.run_id),
			idx: Number(raw.idx),
			role: String(raw.role) as AutoRole,
			milestoneId: str(raw.milestone_id),
			sessionId: str(raw.session_id),
			status: String(raw.status) as AutoIterationStatus,
			handover: parseJson<AutoHandover | null>(raw.handover_json, null),
			commitSha: str(raw.commit_sha),
			checks: parseJson<AutoCheckResult[] | null>(raw.checks_json, null),
			audit: parseJson<AutoAuditResult | null>(raw.audit_json, null),
			anchors: parseJson<AutoReviewAnchor[] | null>(raw.anchors_json, null),
			tokens: parseJson<AutoIterationTokens | null>(raw.tokens_json, null),
			error: str(raw.error),
			errorKind: str(raw.error_kind),
			startedAt: Number(raw.started_at),
			finishedAt: raw.finished_at === null || raw.finished_at === undefined ? null : Number(raw.finished_at),
		};
	}

	insertIteration(row: AutoIterationRow): void {
		if (row.error && !row.errorKind) row.errorKind = classifyAutoError(row.error);
		this.db
			.prepare(
				`INSERT INTO auto_iterations(run_id, idx, role, milestone_id, session_id, status, handover_json, commit_sha, checks_json, audit_json, tokens_json,
				   error, error_kind, started_at, finished_at, anchors_json)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				row.runId,
				row.idx,
				row.role,
				row.milestoneId,
				row.sessionId,
				row.status,
				row.handover ? JSON.stringify(row.handover) : null,
				row.commitSha,
				row.checks ? JSON.stringify(row.checks) : null,
				row.audit ? JSON.stringify(row.audit) : null,
				row.tokens ? JSON.stringify(row.tokens) : null,
				row.error,
				row.errorKind ?? null,
				row.startedAt,
				row.finishedAt,
				row.anchors ? JSON.stringify(row.anchors) : null,
			);
	}

	saveIteration(row: AutoIterationRow): void {
		if (row.error) row.errorKind = classifyAutoError(row.error);
		else row.errorKind = null;
		this.db
			.prepare(
				`UPDATE auto_iterations SET role = ?, milestone_id = ?, session_id = ?, status = ?, handover_json = ?, commit_sha = ?, checks_json = ?, audit_json = ?, anchors_json = ?,
				   tokens_json = ?, error = ?, error_kind = ?, started_at = ?, finished_at = ? WHERE run_id = ? AND idx = ?`,
			)
			.run(
				row.role,
				row.milestoneId,
				row.sessionId,
				row.status,
				row.handover ? JSON.stringify(row.handover) : null,
				row.commitSha,
				row.checks ? JSON.stringify(row.checks) : null,
				row.audit ? JSON.stringify(row.audit) : null,
				row.anchors ? JSON.stringify(row.anchors) : null,
				row.tokens ? JSON.stringify(row.tokens) : null,
				row.error,
				row.errorKind ?? null,
				row.startedAt,
				row.finishedAt,
				row.runId,
				row.idx,
			);
	}

	listIterations(runId: string): AutoIterationRow[] {
		const rows = this.db.prepare("SELECT * FROM auto_iterations WHERE run_id = ? ORDER BY idx ASC").all(runId) as Array<Record<string, unknown>>;
		return rows.map((r) => this.readIterationRow(r));
	}

	getIteration(runId: string, idx: number): AutoIterationRow | null {
		const raw = this.db.prepare("SELECT * FROM auto_iterations WHERE run_id = ? AND idx = ?").get(runId, idx) as Record<string, unknown> | undefined;
		return raw ? this.readIterationRow(raw) : null;
	}

	latestHandover(runId: string): AutoHandover | null {
		const row = this.db
			.prepare("SELECT handover_json FROM auto_iterations WHERE run_id = ? AND role = 'executor' AND handover_json IS NOT NULL ORDER BY idx DESC LIMIT 1")
			.get(runId) as { handover_json?: string } | undefined;
		return row ? parseJson<AutoHandover | null>(row.handover_json, null) : null;
	}

	updateLatestHandover(runId: string, handover: AutoHandover): boolean {
		const row = this.db
			.prepare("SELECT idx FROM auto_iterations WHERE run_id = ? AND role = 'executor' AND handover_json IS NOT NULL ORDER BY idx DESC LIMIT 1")
			.get(runId) as { idx?: number } | undefined;
		if (row?.idx === undefined) return false;
		this.db.prepare("UPDATE auto_iterations SET handover_json = ? WHERE run_id = ? AND idx = ?").run(JSON.stringify(handover), runId, Number(row.idx));
		return true;
	}

	// ---- questions ----

	insertQuestion(row: AutoQuestionRow): void {
		this.db
			.prepare(
				`INSERT INTO auto_questions(id, run_id, milestone_id, iteration_idx, question, options_json, default_option_id, blocking, status, answer_json, meta_json, created_at, answered_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				row.id,
				row.runId,
				row.milestoneId,
				row.iterationIdx,
				row.question,
				JSON.stringify(row.options),
				row.defaultOptionId,
				row.blocking ? 1 : 0,
				row.status,
				row.answer ? JSON.stringify(row.answer) : null,
				JSON.stringify(row.meta),
				row.createdAt,
				row.answeredAt,
			);
	}

	private readQuestionRow(raw: Record<string, unknown>): AutoQuestionRow {
		return {
			id: String(raw.id),
			runId: String(raw.run_id),
			milestoneId: str(raw.milestone_id),
			iterationIdx: raw.iteration_idx === null || raw.iteration_idx === undefined ? null : Number(raw.iteration_idx),
			question: String(raw.question),
			options: parseJson<AutoQuestionOption[]>(raw.options_json, []),
			defaultOptionId: str(raw.default_option_id),
			blocking: Number(raw.blocking ?? 1) !== 0,
			status: String(raw.status) as AutoQuestion["status"],
			answer: parseJson<AutoQuestionAnswer | null>(raw.answer_json, null),
			meta: parseJson<Record<string, unknown>>(raw.meta_json, {}),
			createdAt: Number(raw.created_at),
			answeredAt: raw.answered_at === null || raw.answered_at === undefined ? null : Number(raw.answered_at),
		};
	}

	getQuestion(id: string): AutoQuestionRow | null {
		const raw = this.db.prepare("SELECT * FROM auto_questions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return raw ? this.readQuestionRow(raw) : null;
	}

	listQuestions(runId: string): AutoQuestionRow[] {
		const rows = this.db.prepare("SELECT * FROM auto_questions WHERE run_id = ? ORDER BY created_at ASC, rowid ASC").all(runId) as Array<Record<string, unknown>>;
		return rows.map((r) => this.readQuestionRow(r));
	}

	openBlockingQuestions(runId: string): AutoQuestionRow[] {
		return this.listQuestions(runId).filter((q) => q.status === "open" && q.blocking);
	}

	saveQuestion(row: AutoQuestionRow): void {
		this.db
			.prepare("UPDATE auto_questions SET status = ?, answer_json = ?, answered_at = ?, options_json = ?, question = ?, meta_json = ? WHERE id = ?")
			.run(row.status, row.answer ? JSON.stringify(row.answer) : null, row.answeredAt, JSON.stringify(row.options), row.question, JSON.stringify(row.meta), row.id);
	}

	// ---- sessions ----

	saveSession(row: AutoSessionRow): void {
		this.db
			.prepare(
				`INSERT INTO auto_sessions(id, run_id, iteration_idx, role, model, status, usage_json, transcript_json, created_at, finished_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET iteration_idx = excluded.iteration_idx, role = excluded.role, model = excluded.model, status = excluded.status,
				   usage_json = excluded.usage_json, transcript_json = excluded.transcript_json, finished_at = excluded.finished_at`,
			)
			.run(
				row.id,
				row.runId,
				row.iterationIdx,
				row.role,
				row.model,
				row.status,
				row.usage ? JSON.stringify(row.usage) : null,
				row.transcriptJson,
				row.createdAt,
				row.finishedAt,
			);
	}

	getSession(id: string): AutoSessionRow | null {
		const raw = this.db.prepare("SELECT * FROM auto_sessions WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		if (!raw) return null;
		return {
			id: String(raw.id),
			runId: String(raw.run_id),
			iterationIdx: Number(raw.iteration_idx),
			role: String(raw.role) as AutoRole,
			model: str(raw.model),
			status: String(raw.status),
			usage: parseJson<AutoIterationTokens | null>(raw.usage_json, null),
			transcriptJson: str(raw.transcript_json),
			createdAt: Number(raw.created_at),
			finishedAt: raw.finished_at === null || raw.finished_at === undefined ? null : Number(raw.finished_at),
		};
	}

	// ---- evidence ----

	insertEvidence(input: {
		runId: string;
		iterationIdx: number;
		checkId: string;
		kind: string;
		content: string;
		meta: Record<string, unknown>;
		now: number;
	}): EvidenceInsert {
		const id = newId("aevid");
		const sha256 = createHash("sha256").update(input.content).digest("hex");
		this.db
			.prepare(
				"INSERT INTO auto_evidence(id, run_id, iteration_idx, check_id, kind, sha256, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(id, input.runId, input.iterationIdx, input.checkId, input.kind, sha256, input.content, JSON.stringify(input.meta), input.now);
		return { id, sha256 };
	}

	listEvidence(runId: string, kind?: string): Array<{ id: string; checkId: string; kind: string; sha256: string; content: string; meta: Record<string, unknown>; createdAt: number; iterationIdx: number }> {
		const rows = kind
			? (this.db.prepare("SELECT * FROM auto_evidence WHERE run_id = ? AND kind = ? ORDER BY created_at ASC, rowid ASC").all(runId, kind) as Array<Record<string, unknown>>)
			: (this.db.prepare("SELECT * FROM auto_evidence WHERE run_id = ? ORDER BY created_at ASC, rowid ASC").all(runId) as Array<Record<string, unknown>>);
		return rows.map((raw) => ({
			id: String(raw.id),
			checkId: String(raw.check_id),
			kind: String(raw.kind),
			sha256: String(raw.sha256 ?? ""),
			content: String(raw.content ?? ""),
			meta: parseJson<Record<string, unknown>>(raw.meta_json, {}),
			createdAt: Number(raw.created_at),
			iterationIdx: Number(raw.iteration_idx),
		}));
	}

	// ---- frozen files ----

	listFrozen(runId: string): AutoFrozenRow[] {
		const rows = this.db.prepare("SELECT * FROM auto_frozen WHERE run_id = ? ORDER BY path ASC").all(runId) as Array<Record<string, unknown>>;
		return rows.map((raw) => ({
			runId: String(raw.run_id),
			path: String(raw.path),
			sha256: String(raw.sha256),
			commitSha: String(raw.commit_sha),
			frozenAt: Number(raw.frozen_at),
		}));
	}

	upsertFrozen(runId: string, path: string, sha256: string, commitSha: string, now: number): void {
		this.db
			.prepare(
				`INSERT INTO auto_frozen(run_id, path, sha256, commit_sha, frozen_at) VALUES (?, ?, ?, ?, ?)
				 ON CONFLICT(run_id, path) DO UPDATE SET sha256 = excluded.sha256, commit_sha = excluded.commit_sha, frozen_at = excluded.frozen_at`,
			)
			.run(runId, path, sha256, commitSha, now);
	}

	// ---- decisions (DecisionLedger, projected from append-only auto_events) ----

	upsertDecision(row: AutoDecisionView & { runId: string }): void {
		this.db
			.prepare(
				`INSERT INTO auto_decisions(id, run_id, at, actor, kind, type, summary, scope_json, charter_rev)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET at = excluded.at, actor = excluded.actor, kind = excluded.kind, type = excluded.type,
				   summary = excluded.summary, scope_json = excluded.scope_json, charter_rev = excluded.charter_rev`,
			)
			.run(row.id, row.runId, row.at, row.actor, row.kind, row.type, row.summary, JSON.stringify(row.scope ?? {}), row.charterRev ?? null);
	}

	listDecisions(runId: string): AutoDecisionView[] {
		const rows = this.db.prepare("SELECT * FROM auto_decisions WHERE run_id = ? ORDER BY at ASC, id ASC").all(runId) as Array<Record<string, unknown>>;
		return rows.map((raw) => ({
			id: String(raw.id),
			at: Number(raw.at),
			actor: raw.actor === "host" ? "host" : "human",
			kind: String(raw.kind) as AutoDecisionView["kind"],
			type: String(raw.type),
			summary: String(raw.summary),
			scope: parseJson<AutoDecisionView["scope"]>(raw.scope_json, {}),
			...(raw.charter_rev === null || raw.charter_rev === undefined ? {} : { charterRev: Number(raw.charter_rev) }),
		}));
	}

	// ---- layer invocation tree ----

	upsertInvocation(row: AutoInvocationRow): void {
		this.db
			.prepare(
				`INSERT INTO auto_invocations(run_id, iteration_idx, path, parent_path, depth, slot, contract, kind, label, model, status, output_json, error,
				   tokens_json, session_id, fallback_reason, meta_json, started_at, finished_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(run_id, iteration_idx, path) DO UPDATE SET
				   parent_path = excluded.parent_path, depth = excluded.depth, slot = excluded.slot, contract = excluded.contract, kind = excluded.kind,
				   label = excluded.label, model = excluded.model, status = excluded.status, output_json = excluded.output_json, error = excluded.error,
				   tokens_json = excluded.tokens_json, session_id = excluded.session_id, fallback_reason = excluded.fallback_reason, meta_json = excluded.meta_json,
				   started_at = excluded.started_at, finished_at = excluded.finished_at`,
			)
			.run(
				row.runId,
				row.iterationIdx,
				row.path,
				row.parentPath,
				row.depth,
				row.slot,
				row.contract,
				row.kind,
				row.label,
				row.model,
				row.status,
				row.output !== null && row.output !== undefined ? JSON.stringify(row.output) : null,
				row.error,
				row.tokens ? JSON.stringify(row.tokens) : null,
				row.sessionId,
				row.fallbackReason,
				row.meta && Object.keys(row.meta).length > 0 ? JSON.stringify(row.meta) : null,
				row.startedAt,
				row.finishedAt,
			);
	}

	listInvocations(runId: string, iterationIdx?: number): AutoInvocationRow[] {
		const rows = (
			iterationIdx === undefined
				? this.db.prepare("SELECT * FROM auto_invocations WHERE run_id = ? ORDER BY iteration_idx ASC, depth ASC, path ASC").all(runId)
				: this.db.prepare("SELECT * FROM auto_invocations WHERE run_id = ? AND iteration_idx = ? ORDER BY depth ASC, path ASC").all(runId, iterationIdx)
		) as Array<Record<string, unknown>>;
		return rows.map((raw) => ({
			runId: String(raw.run_id),
			iterationIdx: Number(raw.iteration_idx),
			path: String(raw.path),
			parentPath: str(raw.parent_path),
			depth: Number(raw.depth ?? 0),
			slot: String(raw.slot),
			contract: String(raw.contract),
			kind: String(raw.kind),
			label: str(raw.label),
			model: str(raw.model),
			status: String(raw.status) as AutoInvocationView["status"],
			output: parseJson<unknown>(raw.output_json, null),
			error: str(raw.error),
			tokens: parseJson<AutoIterationTokens | null>(raw.tokens_json, null),
			sessionId: str(raw.session_id),
			fallbackReason: str(raw.fallback_reason),
			meta: parseJson<Record<string, unknown> | null>(raw.meta_json, null),
			startedAt: Number(raw.started_at),
			finishedAt: raw.finished_at === null || raw.finished_at === undefined ? null : Number(raw.finished_at),
		}));
	}

	// ---- baseline v1: deliveries, acceptance bundle, check meta, verifications, events, check cache ----

	private readDeliveryRow(raw: Record<string, unknown>): AutoDeliveryRow {
		return {
			deliveryId: String(raw.delivery_id),
			runId: String(raw.run_id),
			status: String(raw.status) as AutoDeliveryStatus,
			assurance: (raw.assurance === "verified" || raw.assurance === "verified_with_caveats" ? raw.assurance : null) as "verified" | "verified_with_caveats" | null,
			risk: parseJson<AutoDeliveryRiskProfile>(raw.risk_json, { level: "high", categories: [], reasons: [] }),
			caveats: parseJson<string[]>(raw.caveats_json, []),
			reasons: parseJson<string[]>(raw.reasons_json, []),
			artifact: {
				deliveryId: String(raw.delivery_id),
				runId: String(raw.run_id),
				baseCommit: String(raw.base_commit),
				baseTree: String(raw.base_tree),
				resultCommit: String(raw.result_commit),
				resultTree: String(raw.result_tree),
				patchSha256: String(raw.patch_sha256),
				changedFiles: parseJson<AutoArtifactChangedFile[]>(raw.changed_files_json, []),
				format: raw.format === "git_bundle" ? "git_bundle" : "file_bundle",
				createdAt: Number(raw.created_at),
			},
			manifestJson: str(raw.manifest_json),
			manifestSha256: str(raw.manifest_sha256),
			manualApply: parseJson<{ patchPath: string; bundlePath: string; instructions: string } | null>(raw.manual_apply_json, null),
			createdAt: Number(raw.created_at),
			verifiedAt: raw.verified_at === null || raw.verified_at === undefined ? null : Number(raw.verified_at),
		};
	}

	insertDelivery(row: AutoDeliveryRow): void {
		this.db
			.prepare(
				`INSERT INTO auto_deliveries(delivery_id, run_id, status, assurance, risk_json, caveats_json, reasons_json, base_commit, base_tree, result_commit, result_tree,
				   patch_sha256, format, changed_files_json, manifest_json, manifest_sha256, manual_apply_json, created_at, verified_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				row.deliveryId,
				row.runId,
				row.status,
				row.assurance,
				JSON.stringify(row.risk),
				JSON.stringify(row.caveats),
				JSON.stringify(row.reasons),
				row.artifact.baseCommit,
				row.artifact.baseTree,
				row.artifact.resultCommit,
				row.artifact.resultTree,
				row.artifact.patchSha256,
				row.artifact.format,
				JSON.stringify(row.artifact.changedFiles),
				row.manifestJson,
				row.manifestSha256,
				row.manualApply ? JSON.stringify(row.manualApply) : null,
				row.createdAt,
				row.verifiedAt,
			);
	}

	saveDelivery(row: AutoDeliveryRow): void {
		this.db
			.prepare(
				`UPDATE auto_deliveries SET status = ?, assurance = ?, risk_json = ?, caveats_json = ?, reasons_json = ?, manifest_json = ?, manifest_sha256 = ?,
				   manual_apply_json = ?, verified_at = ? WHERE delivery_id = ?`,
			)
			.run(
				row.status,
				row.assurance,
				JSON.stringify(row.risk),
				JSON.stringify(row.caveats),
				JSON.stringify(row.reasons),
				row.manifestJson,
				row.manifestSha256,
				row.manualApply ? JSON.stringify(row.manualApply) : null,
				row.verifiedAt,
				row.deliveryId,
			);
	}

	getDelivery(deliveryId: string): AutoDeliveryRow | null {
		const raw = this.db.prepare("SELECT * FROM auto_deliveries WHERE delivery_id = ?").get(deliveryId) as Record<string, unknown> | undefined;
		return raw ? this.readDeliveryRow(raw) : null;
	}

	listDeliveries(runId: string): AutoDeliveryRow[] {
		const rows = this.db.prepare("SELECT * FROM auto_deliveries WHERE run_id = ? ORDER BY created_at DESC, rowid DESC").all(runId) as Array<Record<string, unknown>>;
		return rows.map((r) => this.readDeliveryRow(r));
	}

	getLatestDelivery(runId: string): AutoDeliveryRow | null {
		const raw = this.db.prepare("SELECT * FROM auto_deliveries WHERE run_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(runId) as Record<string, unknown> | undefined;
		return raw ? this.readDeliveryRow(raw) : null;
	}

	supersedeDeliveries(runId: string, keepDeliveryId?: string): void {
		if (keepDeliveryId) {
			this.db.prepare("UPDATE auto_deliveries SET status = 'superseded' WHERE run_id = ? AND delivery_id <> ? AND status <> 'superseded'").run(runId, keepDeliveryId);
		} else {
			this.db.prepare("UPDATE auto_deliveries SET status = 'superseded' WHERE run_id = ? AND status <> 'superseded'").run(runId);
		}
	}

	setRunDelivery(run: AutoRunRow, summary: AutoDeliverySummary | null): void {
		run.deliveryJson = summary ? JSON.stringify(summary) : null;
		run.updatedAt = Date.now();
		this.saveRun(run);
	}

	replaceAcceptanceFiles(runId: string, files: ReadonlyArray<{ path: string; sha256: string; content: string; kind: AutoAcceptanceFileRow["kind"]; source: string }>, now: number): void {
		this.db.prepare("DELETE FROM auto_acceptance_files WHERE run_id = ?").run(runId);
		const insert = this.db.prepare(
			"INSERT INTO auto_acceptance_files(run_id, path, sha256, content, kind, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
		);
		for (const f of files) insert.run(runId, f.path, f.sha256, f.content, f.kind, f.source, now);
	}

	listAcceptanceFiles(runId: string): AutoAcceptanceFileRow[] {
		const rows = this.db.prepare("SELECT * FROM auto_acceptance_files WHERE run_id = ? ORDER BY path ASC").all(runId) as Array<Record<string, unknown>>;
		return rows.map((raw) => ({
			runId: String(raw.run_id),
			path: String(raw.path),
			sha256: String(raw.sha256),
			content: String(raw.content),
			kind: String(raw.kind) as AutoAcceptanceFileRow["kind"],
			source: String(raw.source ?? "bundle"),
			createdAt: Number(raw.created_at),
		}));
	}

	clearFrozen(runId: string): void {
		this.db.prepare("DELETE FROM auto_frozen WHERE run_id = ?").run(runId);
	}

	deleteFrozen(runId: string, path: string): void {
		this.db.prepare("DELETE FROM auto_frozen WHERE run_id = ? AND path = ?").run(runId, path);
	}

	saveChecksMeta(row: AutoChecksMetaRow): void {
		this.db
			.prepare(
				`INSERT INTO auto_checks_meta(run_id, check_id, subject_tree, baseline_ok, check_class, env_fingerprint_json, updated_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(run_id, check_id, subject_tree) DO UPDATE SET baseline_ok = excluded.baseline_ok, check_class = excluded.check_class,
				   env_fingerprint_json = excluded.env_fingerprint_json, updated_at = excluded.updated_at`,
			)
			.run(row.runId, row.checkId, row.subjectTree, row.baselineOk ? 1 : 0, row.checkClass, JSON.stringify(row.envFingerprint), row.updatedAt);
	}

	listChecksMeta(runId: string): AutoChecksMetaRow[] {
		const rows = this.db.prepare("SELECT * FROM auto_checks_meta WHERE run_id = ? ORDER BY check_id ASC, subject_tree ASC").all(runId) as Array<Record<string, unknown>>;
		return rows.map((raw) => ({
			runId: String(raw.run_id),
			checkId: String(raw.check_id),
			subjectTree: String(raw.subject_tree),
			baselineOk: Number(raw.baseline_ok) !== 0,
			checkClass: String(raw.check_class) as AutoCheckClass,
			envFingerprint: parseJson<Record<string, unknown>>(raw.env_fingerprint_json, {}),
			updatedAt: Number(raw.updated_at),
		}));
	}

	insertVerification(row: AutoVerificationRow): void {
		this.db
			.prepare(
				`INSERT INTO auto_verifications(id, run_id, delivery_id, kind, subject_tree, sandbox_mode, env_fingerprint_json, ok, summary_json, started_at, finished_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			)
			.run(
				row.id,
				row.runId,
				row.deliveryId,
				row.kind,
				row.subjectTree,
				row.sandboxMode,
				JSON.stringify(row.envFingerprint),
				row.ok ? 1 : 0,
				JSON.stringify(row.summary),
				row.startedAt,
				row.finishedAt,
			);
	}

	saveVerification(row: AutoVerificationRow): void {
		this.db
			.prepare(
				"UPDATE auto_verifications SET delivery_id = ?, sandbox_mode = ?, env_fingerprint_json = ?, ok = ?, summary_json = ?, finished_at = ? WHERE id = ?",
			)
			.run(row.deliveryId, row.sandboxMode, JSON.stringify(row.envFingerprint), row.ok ? 1 : 0, JSON.stringify(row.summary), row.finishedAt, row.id);
	}

	private readVerificationRow(raw: Record<string, unknown>): AutoVerificationRow {
		return {
			id: String(raw.id),
			runId: String(raw.run_id),
			deliveryId: str(raw.delivery_id),
			kind: String(raw.kind) as AutoVerificationRow["kind"],
			subjectTree: String(raw.subject_tree),
			sandboxMode: raw.sandbox_mode === "container" ? "container" : "local-restricted",
			envFingerprint: parseJson<Record<string, unknown>>(raw.env_fingerprint_json, {}),
			ok: Number(raw.ok) !== 0,
			summary: parseJson<Record<string, unknown>>(raw.summary_json, {}),
			startedAt: Number(raw.started_at),
			finishedAt: raw.finished_at === null || raw.finished_at === undefined ? null : Number(raw.finished_at),
		};
	}

	listVerifications(runId: string): AutoVerificationRow[] {
		const rows = this.db.prepare("SELECT * FROM auto_verifications WHERE run_id = ? ORDER BY started_at ASC, rowid ASC").all(runId) as Array<Record<string, unknown>>;
		return rows.map((r) => this.readVerificationRow(r));
	}

	getVerification(id: string): AutoVerificationRow | null {
		const raw = this.db.prepare("SELECT * FROM auto_verifications WHERE id = ?").get(id) as Record<string, unknown> | undefined;
		return raw ? this.readVerificationRow(raw) : null;
	}

	abortRunningVerifications(now: number): void {
		this.db.prepare("UPDATE auto_verifications SET ok = 0, finished_at = ? WHERE finished_at IS NULL").run(now);
	}

	insertEvent(row: AutoEventRow): void {
		this.db.prepare("INSERT INTO auto_events(id, run_id, at, actor, type, data_json) VALUES (?, ?, ?, ?, ?, ?)").run(row.id, row.runId, row.at, row.actor, row.type, JSON.stringify(row.data));
	}

	listEvents(runId: string): AutoEventRow[] {
		const rows = this.db.prepare("SELECT * FROM auto_events WHERE run_id = ? ORDER BY at ASC, rowid ASC").all(runId) as Array<Record<string, unknown>>;
		return rows.map((raw) => ({
			id: String(raw.id),
			runId: String(raw.run_id),
			at: Number(raw.at),
			actor: raw.actor === "human" ? "human" : "host",
			type: String(raw.type),
			data: parseJson<Record<string, unknown>>(raw.data_json, {}),
		}));
	}

	getCheckCache(cacheKey: string): AutoCheckCacheRow | null {
		const raw = this.db.prepare("SELECT * FROM auto_check_cache WHERE cache_key = ?").get(cacheKey) as Record<string, unknown> | undefined;
		if (!raw) return null;
		return {
			cacheKey: String(raw.cache_key),
			runId: String(raw.run_id),
			checkId: String(raw.check_id),
			result: parseJson<AutoCheckResult>(raw.result_json, { checkId: String(raw.check_id), ok: false, summary: "缓存损坏", output: "", durationMs: 0 }),
			evidenceMeta: parseJson<Record<string, unknown>>(raw.evidence_meta_json, {}),
			createdAt: Number(raw.created_at),
		};
	}

	putCheckCache(row: AutoCheckCacheRow): void {
		this.db
			.prepare(
				`INSERT INTO auto_check_cache(cache_key, run_id, check_id, result_json, evidence_meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(cache_key) DO UPDATE SET result_json = excluded.result_json, evidence_meta_json = excluded.evidence_meta_json, created_at = excluded.created_at`,
			)
			.run(row.cacheKey, row.runId, row.checkId, JSON.stringify(row.result), JSON.stringify(row.evidenceMeta), row.createdAt);
	}

	/** Bundle everything the detail view / report needs. */
	detailData(run: AutoRunRow): AutoRunDetail {
		const charter = this.charterOf(run);
		const milestoneTitle = new Map((charter?.milestones ?? []).map((m) => [m.id, m.title]));
		const milestones = this.listMilestones(run.id).map((m) => ({ ...toMilestoneView(m), title: milestoneTitle.get(m.id) ?? m.id }));
		const invocationsByIteration = new Map<number, AutoInvocationView[]>();
		const sessionIdsByIteration = new Map<number, string[]>();
		const byIteration = new Map<number, AutoInvocationRow[]>();
		for (const row of this.listInvocations(run.id)) {
			const list = byIteration.get(row.iterationIdx) ?? [];
			list.push(row);
			byIteration.set(row.iterationIdx, list);
		}
		for (const [idx, rows] of byIteration) {
			invocationsByIteration.set(idx, buildInvocationTree(rows));
			sessionIdsByIteration.set(idx, [...new Set(rows.map((r) => r.sessionId).filter((id): id is string => Boolean(id)))]);
		}
		const iterations = this.listIterations(run.id).map((row) => {
			const view = toIterationView(row);
			const invocations = invocationsByIteration.get(row.idx);
			const sessionIds = sessionIdsByIteration.get(row.idx);
			if (invocations && invocations.length > 0) view.invocations = invocations;
			if (sessionIds && sessionIds.length > 0) {
				view.sessionIds = sessionIds;
				if (!view.sessionId) view.sessionId = sessionIds[sessionIds.length - 1] ?? null;
			}
			return view;
		});
		return {
			run: toAutoRun(run),
			charter,
			milestones,
			iterations,
			questions: this.listQuestions(run.id).map(toQuestion),
			report: null,
			shadowPath: run.shadowPath,
			branch: run.branch,
		};
	}
}
