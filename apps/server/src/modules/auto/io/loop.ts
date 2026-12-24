import { rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { AcpComponent } from "@app/acp";
import type { ModelRef } from "@app/engine";
import { normalizeAutoSettings } from "@app/protocol";
import type {
	AutoAuditResult,
	AutoCheckClass,
	AutoSettings,
	AutoCharter,
	AutoCheck,
	AutoCheckResult,
	AutoHandover,
	AutoIterationTokens,
	AutoPipeline,
	AutoReviewAnchor,
	ThinkingLevel,
} from "@app/protocol";
import type { AppDatabase } from "../../../infra/db/database.js";
import type { EventBus } from "../../../infra/events.js";
import { newId } from "../../../infra/ids.js";
import { describeError } from "../../../infra/errors.js";
import type { MagpieService } from "../../magpie/index.js";
import type { SettingsService } from "../../settings/index.js";
import type { WorkspaceRecord, WorkspaceService } from "../../workspaces/index.js";
import {
	autoBudgetDefaultsFromSettings,
	checkFilePaths,
	frozenCandidates,
	iterationTimeoutMsOf,
	normalizeHandover,
	requireCheck,
	validateCharter,
} from "../pure/charter.js";
import { classifyPreflight, describePreflightIssue } from "../pure/preflight.js";
import { assertOptionsHaveEffects, questionFingerprint, stableHash } from "../pure/questions.js";
import { mutationPolicyOf } from "../pure/check-kind.js";
import { compileExecutionPlan, evaluatePlanBudget, stageWriteViolations, type PlannedMilestone } from "../pure/execution-plan.js";
import { formatDecisionsForPrompt, projectDecisions } from "../pure/decisions.js";
import {
	activeWallClockMs,
	classifyAutoError,
	consecutiveFailures,
	leafTokenTotals,
	noImproveStreak,
	tokenTotals,
} from "../pure/decide.js";
import { resolveAutoModel } from "../pure/models.js";
import { buildExecutorPrompt, formatCheckStateLines } from "../pure/prompts.js";
import {
	applyCheckChangeValidated,
	compileAutoPipeline,
	slotNodeFromPipeline,
	validateAutoCharter,
	type PlanLayerInput,
	type ReviewLayerInput,
} from "../pure/layers.js";
import { classifyRisk, emptyRiskSignals, type AutoRiskProfile } from "../pure/risk.js";
import { LayerAbortError, LayerNodeError } from "../core/operators.js";
import {
	buildAcceptanceMatrix,
	canAutoApply,
	checkStrength,
	classifyChecks,
	computeAssurance,
	isStructuredCheck,
	type AssuranceInput,
} from "../pure/acceptance.js";
import { AutoLayerRuntime } from "./layer-runtime.js";
import type { AutoIterationRow, AutoMilestoneRow, AutoQuestionRow, AutoRunRow, AutoStore } from "../store.js";
import type { AutoQuestionDraft, AutoToolHandlers } from "../tools-plugin.js";
import { runChecks, type CheckEvidenceInput } from "./checks.js";
import { proveCheck } from "./mutation.js";
import { AcceptanceViolationError, runAuthoritativeChecks } from "./authoritative.js";
import { restoreFrozenFilesFromHost } from "./acceptance.js";
import { appendAutoEvent, autoChangedEvent } from "./events.js";
import { prepareDependencyEnvironment, type DependencyEnvironment } from "./deps.js";
import { currentSandboxMode } from "./sandbox.js";
import { resolveReviewAnchors } from "./evidence.js";
import { runCleanRoomVerification } from "./clean-room.js";
import {
	buildAndStoreDeliveryManifest,
	computeMatrixAndClassifications,
	createDeliveryArtifact,
	latestCheckResults,
	toDeliverySummary,
} from "./delivery.js";
import { git } from "./shadow.js";
import {
	commitShadow,
	createShadowWorkspace,
	gitDiff,
	gitDiffFiles,
	gitDiffLineStats,
	gitDiffStat,
	gitHead,
	gitLog,
	gitRestoreFiles,
	gitStatusPorcelain,
	hashFile,
	isShadowClean,
	sanitizeWindowsShadowWorktree,
	tagShadow,
} from "./shadow.js";
import type { AutoSessionDriver, AutoSessionResult } from "./sessions.js";

/**
 * Host-driven auto loop: draft charter → confirm → iterate (executor session + commit + authoritative
 * checks) → milestone audit (read-only auditor session) → final gates (done checks + mutation proof +
 * advisory final audit) → done/failed. Every pause is resumable; nothing but the shadow workspace is touched.
 */

const MAX_DIFF_CHARS = 60_000;
const STAGNANT_STREAK = 3;
const FAILURE_STREAK = 3;
/** Automatic closure iterations allowed for failing final acceptance checks before pausing for a human decision. */
const MAX_FINAL_ATTEMPTS = 2;

/** Steered shortly before a role session's hard timeout so it can wrap up cleanly instead of being cut off. */
const EXECUTOR_TIMEOUT_WARNING =
	"⏰ 本轮已接近单轮时间上限。请立即收尾：不要再开始新的探索或大改动；把当前改动收在一个能工作的状态并确认没有半截重构，然后调用 finish_iteration 写交接单（未完成事项写进 nextSteps，status 用 continue 或 milestone_ready），结束本轮。宿主会提交你的改动并开始下一轮继续。";
const DRAFT_TIMEOUT_WARNING = "⏰ 本轮已接近时间上限。请立即停止继续读文件，直接输出当前的章程 JSON 并结束本轮。";
const AUDITOR_TIMEOUT_WARNING = "⏰ 本轮已接近时间上限。请立即输出最终的审计 JSON 判定（verdict / concerns / outOfScope / summary）并结束本轮。";

export interface AutoRunnerDeps {
	/** Called once after a driving loop stops (done / paused / needs_input / failed / cancelled); used for optional auto-apply on done. */
	onRunStopped?: (runId: string) => void | Promise<void>;
	db: AppDatabase;
	store: AutoStore;
	dataDir: string;
	settings: SettingsService;
	workspaces: WorkspaceService;
	magpie: MagpieService;
	events: EventBus;
	/** Optional ACP component used to validate / route `acp:<agent>` per-role model specs. */
	acp?: AcpComponent;
	sessions: AutoSessionDriver;
	now?: () => number;
	timeouts?: Partial<{ draftMs: number; auditMs: number; checkMs: number }>;
}

interface RunControl {
	cancelRequested: boolean;
	pauseRequested: boolean;
	abort: AbortController;
}

type StepOutcome = "continue" | "stop";

function errorMessage(error: unknown): string {
	return describeError(error);
}

function answerText(row: AutoQuestionRow): string {
	const answer = row.answer;
	if (!answer) return "";
	const option = answer.optionId ? row.options.find((o) => o.id === answer.optionId) : undefined;
	const label = option ? option.label : answer.optionId ?? "";
	if (answer.text && label) return `${label}：${answer.text}`;
	return label || answer.text || "";
}

function clipText(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

export class AutoRunner {
	private readonly timeoutOverrides: Partial<{ draftMs: number; auditMs: number; checkMs: number }>;
	private readonly controls = new Map<string, RunControl>();
	private readonly driving = new Map<string, Promise<void>>();
	private readonly layers: AutoLayerRuntime;
	private shuttingDown = false;

	constructor(private readonly deps: AutoRunnerDeps) {
		this.timeoutOverrides = { ...(deps.timeouts ?? {}) };
		this.layers = new AutoLayerRuntime({ store: deps.store, sessions: deps.sessions });
	}

	/** Current auto-mode defaults from Settings (tolerant of test/fake settings services without `.get()`). */
	private async autoSettings(): Promise<AutoSettings> {
		try {
			const stored = await (this.deps.settings as Partial<SettingsService> | undefined)?.get?.();
			return normalizeAutoSettings(stored?.auto);
		} catch {
			return normalizeAutoSettings(undefined);
		}
	}

	private timeoutsFor(auto: AutoSettings): { draftMs: number; auditMs: number; checkMs: number } {
		return {
			draftMs: this.timeoutOverrides.draftMs ?? auto.draftTimeoutMin * 60_000,
			auditMs: this.timeoutOverrides.auditMs ?? auto.auditTimeoutMin * 60_000,
			checkMs: this.timeoutOverrides.checkMs ?? auto.checkTimeoutSec * 1000,
		};
	}

	private now(): number {
		return this.deps.now ? this.deps.now() : Date.now();
	}

	private publish(runId: string): void {
		this.deps.events.publish(autoChangedEvent(runId, this.deps.store.getRun(runId)));
	}

	isDriving(runId: string): boolean {
		return this.driving.has(runId);
	}

	/** Start (or join) the drive loop for a run. Resolves when the run reaches a stable state. */
	start(runId: string): Promise<void> {
		return this.drive(runId);
	}

	// ---- external controls ----

	async pause(runId: string): Promise<void> {
		const control = this.controls.get(runId);
		if (control) {
			control.pauseRequested = true;
			this.deps.sessions.abort(runId);
			await this.driving.get(runId)?.catch(() => {});
			return;
		}
		const run = this.deps.store.getRun(runId);
		if (run && run.status === "running") {
			Object.assign(run, { status: "paused", pauseReason: "user", updatedAt: this.now() });
			this.deps.store.saveRun(run);
			this.publish(runId);
		}
	}

	async cancel(runId: string): Promise<void> {
		const control = this.controls.get(runId);
		if (control) {
			control.cancelRequested = true;
			this.deps.sessions.abort(runId);
			await this.driving.get(runId)?.catch(() => {});
			return;
		}
		const run = this.deps.store.getRun(runId);
		if (run && ["drafting", "awaiting_confirm", "running", "needs_input", "paused"].includes(run.status)) {
			Object.assign(run, { status: "cancelled", pauseReason: null, updatedAt: this.now(), finishedAt: this.now() });
			this.deps.store.saveRun(run);
			this.publish(runId);
		}
	}

	/** Deliver a human note: steer a live executor session, or queue it for the next iteration prompt. */
	steer(runId: string, text: string): "steer" | "queued" {
		const run = this.deps.store.getRun(runId);
		if (!run) throw new Error("run not found");
		if (this.controls.has(runId) && this.deps.sessions.steer(runId, text)) return "steer";
		run.pendingNotes = [...run.pendingNotes, text].slice(-10);
		run.updatedAt = this.now();
		this.deps.store.saveRun(run);
		return "queued";
	}

	/** Server shutdown: abort active sessions but keep runs in `running` so startup recovery resumes them. */
	shutdown(): void {
		this.shuttingDown = true;
		for (const runId of this.controls.keys()) this.deps.sessions.abort(runId);
	}

	// ---- drive loop ----

	private drive(runId: string): Promise<void> {
		const existing = this.driving.get(runId);
		if (existing) return existing;
		const promise = this.driveLoop(runId)
			.catch((error) => this.handleDriveError(runId, error))
			.finally(async () => {
				if (this.driving.get(runId) === promise) this.driving.delete(runId);
				this.controls.delete(runId);
				if (this.deps.onRunStopped) {
					try {
						// Await so auto-confirm / auto-apply decisions complete before the drive promise resolves
						// (and before a caller or shutdown assumes the run reached a stable state).
						await this.deps.onRunStopped(runId);
					} catch {}
				}
			});
		this.driving.set(runId, promise);
		return promise;
	}

	private handleDriveError(runId: string, error: unknown): void {
		const run = this.deps.store.getRun(runId);
		if (!run) return;
		if (run.status === "running" || run.status === "drafting") {
			Object.assign(run, {
				status: "failed",
				error: `内部错误：${errorMessage(error)}`,
				pauseReason: null,
				updatedAt: this.now(),
				finishedAt: this.now(),
			});
			this.deps.store.saveRun(run);
			this.publish(runId);
		}
	}

	private async driveLoop(runId: string): Promise<void> {
		const initial = this.deps.store.getRun(runId);
		if (!initial) return;
		const control: RunControl = { cancelRequested: false, pauseRequested: false, abort: new AbortController() };
		this.controls.set(runId, control);
		// A previous internal error (or crash) can leave an iteration row `running`; close it out before
		// starting the next one so resumed runs have a clean history and the next prompt carries the error.
		await this.reconcileStaleIterations(runId);
		while (true) {
			const run = this.deps.store.getRun(runId);
			if (!run) return;
			if (control.cancelRequested) {
				await this.finishCancelled(run);
				return;
			}
			if (run.status === "drafting") {
				const outcome = await this.runDraft(run, control);
				if (outcome === "stop") return;
				continue;
			}
			if (run.status !== "running") return;
			if (control.pauseRequested) {
				await this.finishUserPaused(run);
				return;
			}
			if (!run.shadowPath) {
				if (!this.deps.store.charterOf(run)) {
					// A failed drafting run (no charter) was resumed: go back to drafting instead of calling prepare and
					// reporting a misleading "内部错误：章程缺失".
					Object.assign(run, { status: "drafting", error: null, pauseReason: null, updatedAt: this.now() });
					this.deps.store.saveRun(run);
					this.publish(runId);
					continue;
				}
				await this.prepare(run);
				continue;
			}
			if (run.phase === "prepare") {
				const charter = this.deps.store.charterOf(run);
				if (!charter) {
					this.failRun(run, "章程或影子工作区缺失");
					return;
				}
				const gate = await this.runBaselineAndPreflight(run, charter);
				if (gate === "stop") return;
				continue;
			}
			let outcome: StepOutcome;
			try {
				outcome = await this.step(run, control);
			} catch (error) {
				const fresh = this.deps.store.getRun(runId);
				if (!fresh) return;
				if (control.cancelRequested) {
					await this.finishCancelled(fresh);
					return;
				}
				if (control.pauseRequested) {
					await this.finishUserPaused(fresh);
					return;
				}
				// Errors raised by the host loop itself do not kill the run: record them on the timeline, repair what
				// the host can repair deterministically, and let the next executor iteration diagnose and fix them.
				const next = await this.handleStepError(fresh, error, control);
				if (next === "continue") continue;
				return;
			}
			const fresh = this.deps.store.getRun(runId);
			if (!fresh) return;
			if (control.cancelRequested) {
				await this.finishCancelled(fresh);
				return;
			}
			if (control.pauseRequested) {
				await this.finishUserPaused(fresh);
				return;
			}
			if (outcome === "stop") return;
		}
	}

	// ---- run state helpers ----

	/** Close iterations left `running` by an internal error/crash, saving their leftover changes as a wip commit. */
	private async reconcileStaleIterations(runId: string): Promise<void> {
		const { store } = this.deps;
		const stale = store.listIterations(runId).filter((it) => it.status === "running");
		if (stale.length === 0) return;
		const now = this.now();
		for (const it of stale) {
			it.status = "aborted";
			it.error = it.error ?? "上次运行中断（未正常结束）";
			it.finishedAt = it.finishedAt ?? now;
			store.saveIteration(it);
		}
		const run = store.getRun(runId);
		const last = stale[stale.length - 1]!;
		if (run?.shadowPath && !last.commitSha) {
			try {
				if (!(await isShadowClean(run.shadowPath))) {
					const res = await commitShadow(run.shadowPath, `wip: recovered after interrupted iter ${last.idx}`);
					if (res.committed) {
						last.commitSha = res.sha;
						store.saveIteration(last);
					}
				}
			} catch {
				// Leave the workspace as-is; the next iteration will surface any remaining problem.
			}
		}
		this.publish(runId);
	}

	/**
	 * A host-loop error (commit failure, shadow/git problem, session-driver crash, …) is turned into context for
	 * the conversation instead of failing the run: the in-flight iteration (or a fresh `system` row when the
	 * error happened between iterations) records it, the host repairs what it can, and the next executor
	 * iteration is told to diagnose/fix it first. After FAILURE_STREAK consecutive failures we pause and ask.
	 */
	private async handleStepError(run: AutoRunRow, error: unknown, control: RunControl): Promise<StepOutcome> {
		const raw = errorMessage(error);
		const errorText = clipText(`内部错误：${raw}`, 2000);
		if (control.cancelRequested && !this.shuttingDown) {
			await this.finishCancelled(run);
			return "stop";
		}
		if (this.shuttingDown) {
			// Leave the run `running` so startup recovery resumes it; just close out the in-flight iteration.
			await this.closeInterruptedIterations(run.id, errorText);
			return "stop";
		}
		if (control.pauseRequested) {
			await this.finishUserPaused(run);
			return "stop";
		}
		if (run.shadowPath) await this.repairShadowAfterError(run.shadowPath);
		appendAutoEvent(this.deps.store, { runId: run.id, actor: "host", type: "step_error_classified", data: { errorKind: classifyAutoError(raw), message: raw.slice(0, 500) }, at: this.now() });
		const closed = await this.closeInterruptedIterations(run.id, errorText);
		const fresh = this.deps.store.getRun(run.id);
		if (!fresh) return "stop";
		if (this.recentFailureStreak(run.id) >= FAILURE_STREAK) {
			this.askErrorPause(fresh, fresh.currentMilestone ?? null, closed.idx, closed.idx ?? 0, errorText);
			return "stop";
		}
		Object.assign(fresh, { status: "running", pauseReason: null, error: null, updatedAt: this.now() });
		this.deps.store.saveRun(fresh);
		this.publish(run.id);
		return "continue";
	}

	/** Deterministic host repairs attempted before handing an error to the executor (no model calls). */
	private async repairShadowAfterError(root: string): Promise<void> {
		try {
			await sanitizeWindowsShadowWorktree(root);
		} catch {}
		try {
			const lockPath = join(root, ".git", "index.lock");
			const st = await stat(lockPath).catch(() => null);
			if (st?.isFile()) await rm(lockPath, { force: true });
		} catch {}
	}

	/**
	 * Close iterations still marked `running` (they were interrupted by the error) and preserve leftover changes
	 * as a wip commit. When no iteration was in flight, insert a `system` row so the timeline, the next prompt
	 * (`lastError`) and the consecutive-failure breaker all see what happened.
	 */
	private async closeInterruptedIterations(runId: string, errorText: string): Promise<{ idx: number | null; wipSha: string | null }> {
		const { store } = this.deps;
		const now = this.now();
		const stale = store.listIterations(runId).filter((it) => it.status === "running");
		let lastIdx: number | null = null;
		for (const it of stale) {
			it.status = "failed";
			it.error = it.error ?? errorText;
			it.finishedAt = it.finishedAt ?? now;
			store.saveIteration(it);
			lastIdx = it.idx;
		}
		if (stale.length === 0) {
			const run = store.getRun(runId);
			const idx = store.nextIterationIndex(runId);
			const row: AutoIterationRow = {
				runId,
				idx,
				role: "system",
				milestoneId: run?.currentMilestone ?? null,
				sessionId: null,
				status: "failed",
				handover: null,
				commitSha: null,
				checks: null,
				audit: null,
				tokens: null,
				error: errorText,
				startedAt: now,
				finishedAt: now,
			};
			store.insertIteration(row);
			lastIdx = idx;
		}
		let wipSha: string | null = null;
		const run = store.getRun(runId);
		const root = run?.shadowPath;
		if (root) {
			try {
				if (!(await isShadowClean(root))) {
					const res = await commitShadow(root, "wip: changes preserved after error");
					if (res.committed) {
						wipSha = res.sha;
						if (lastIdx !== null) {
							const row = store.getIteration(runId, lastIdx);
							if (row && !row.commitSha) {
								row.commitSha = res.sha;
								store.saveIteration(row);
							}
						}
					}
				}
			} catch {
				// Leave the workspace as-is; the next iteration will surface any remaining problem.
			}
		}
		this.publish(runId);
		return { idx: lastIdx, wipSha };
	}

	/** Trailing consecutive failed/aborted iterations inside the current failure window (reset by "继续重试"). */
	private recentFailureStreak(runId: string): number {
		const cutoff = this.progressCutoff(runId);
		const tail = this.deps.store
			.listIterations(runId)
			.filter((it) => it.idx > cutoff)
			.map((it) => it.status);
		return consecutiveFailures(tail);
	}

	/** Pause with a blocking question after FAILURE_STREAK consecutive errors; answering continue opens a fresh window. */
	private askErrorPause(
		run: AutoRunRow,
		milestoneId: string | null,
		iterationIdx: number | null,
		afterIdx: number,
		detail: string,
	): void {
		this.askAndPause(
			run,
			milestoneId,
			iterationIdx,
			{
				question: `自动任务连续 ${FAILURE_STREAK} 次运行出错，已暂停以免继续消耗预算。\n${clipText(detail, 900)}\n\n点「继续重试」后，下一轮执行会先看到这条报错并尝试诊断修复；如果反复出现同类错误，建议先点开「查看会话」确认原因。`,
				options: [
					{ id: "continue", label: "继续重试（带上报错进入下一轮）", reversible: true },
					{ id: "stop", label: "停止运行", reversible: false },
				],
				blocking: true,
			},
			{ kind: "error", afterIdx },
			"error",
			clipText(detail, 2000),
		);
	}

	private async finishCancelled(run: AutoRunRow): Promise<void> {
		await this.commitWipIfDirty(run, "wip: cancelled");
		const now = this.now();
		Object.assign(run, { status: "cancelled", pauseReason: null, updatedAt: now, finishedAt: now });
		this.deps.store.saveRun(run);
		this.publish(run.id);
	}

	private async finishUserPaused(run: AutoRunRow): Promise<void> {
		await this.commitWipIfDirty(run, "wip: paused by user");
		Object.assign(run, { status: "paused", pauseReason: "user", updatedAt: this.now() });
		this.deps.store.saveRun(run);
		this.publish(run.id);
	}

	private failRun(run: AutoRunRow, error: string): void {
		const now = this.now();
		Object.assign(run, { status: "failed", error, pauseReason: null, updatedAt: now, finishedAt: now });
		this.deps.store.saveRun(run);
		this.publish(run.id);
	}

	private pauseForBudget(run: AutoRunRow, detail: string): void {
		Object.assign(run, { status: "paused", pauseReason: "budget", error: detail, updatedAt: this.now() });
		this.deps.store.saveRun(run);
		this.publish(run.id);
	}

	private pauseForInput(run: AutoRunRow, reason: AutoRunRow["pauseReason"]): void {
		Object.assign(run, { status: "needs_input", pauseReason: reason, updatedAt: this.now() });
		this.deps.store.saveRun(run);
		this.publish(run.id);
	}

	private async commitWipIfDirty(run: AutoRunRow, message: string): Promise<string | null> {
		const root = run.shadowPath;
		if (!root) return null;
		try {
			if (await isShadowClean(root)) return await gitHead(root);
			const res = await commitShadow(root, message);
			return res.sha;
		} catch {
			return null;
		}
	}

	private async wipCommit(root: string, message: string): Promise<string | null> {
		try {
			if (await isShadowClean(root)) return await gitHead(root);
			return (await commitShadow(root, message)).sha;
		} catch {
			return null;
		}
	}

	private createQuestion(
		runId: string,
		milestoneId: string | null,
		iterationIdx: number | null,
		draft: AutoQuestionDraft,
		meta: Record<string, unknown>,
	): AutoQuestionRow {
		const now = this.now();
		const kind = typeof meta.kind === "string" ? meta.kind : "";
		const blocking = draft.blocking;
		const defaultOption = draft.defaultOptionId ? draft.options.find((o) => o.id === draft.defaultOptionId) : undefined;
		// Every host-generated option must map to a registered effect (prevents option/effect drift).
		assertOptionsHaveEffects(kind, draft.options);
		const fingerprint =
			typeof meta.fingerprint === "string" && meta.fingerprint
				? meta.fingerprint
				: kind
					? questionFingerprint(meta)
					: stableHash(`executor|${draft.question.replace(/\s+/g, " ").trim()}`);
		// Never create a duplicate open question with the same fingerprint (e.g. executor raise_question +
		// host tamper detection in the same iteration, or a retried deterministic pause).
		const existing = this.deps.store
			.listQuestions(runId)
			.find((q) => q.status === "open" && typeof q.meta?.fingerprint === "string" && q.meta.fingerprint === fingerprint);
		if (existing) return existing;
		const row: AutoQuestionRow = {
			id: newId("aq"),
			runId,
			milestoneId,
			iterationIdx,
			question: draft.question,
			options: draft.options,
			defaultOptionId: draft.defaultOptionId ?? null,
			blocking,
			status: blocking ? "open" : "defaulted",
			answer: blocking ? null : { optionId: defaultOption?.id ?? draft.defaultOptionId, answeredBy: "default" },
			meta: { ...meta, fingerprint },
			createdAt: now,
			answeredAt: blocking ? null : now,
		};
		this.deps.store.insertQuestion(row);
		this.publish(runId);
		return row;
	}

	private askAndPause(
		run: AutoRunRow,
		milestoneId: string | null,
		iterationIdx: number | null,
		draft: AutoQuestionDraft,
		meta: Record<string, unknown>,
		reason: AutoRunRow["pauseReason"],
		errorText?: string,
	): AutoQuestionRow {
		const question = this.createQuestion(run.id, milestoneId, iterationIdx, draft, meta);
		Object.assign(run, {
			status: "needs_input",
			pauseReason: reason,
			error: errorText ?? null,
			updatedAt: this.now(),
		});
		this.deps.store.saveRun(run);
		this.publish(run.id);
		return question;
	}

	private progressCutoff(runId: string): number {
		let cutoff = -1;
		for (const q of this.deps.store.listQuestions(runId)) {
			if ((q.meta.kind === "stagnant" || q.meta.kind === "error") && q.status === "answered" && typeof q.meta.afterIdx === "number") {
				cutoff = Math.max(cutoff, q.meta.afterIdx);
			}
		}
		return cutoff;
	}

	// ---- model / session helpers ----

	/** Resolve the layer pipeline for a run: validated charter.pipeline wins, then the creation-time snapshot, then defaults. */
	private runPipeline(run: AutoRunRow, charter?: AutoCharter | null): AutoPipeline {
		const tryCompile = (raw: unknown): AutoPipeline | null => {
			if (raw === undefined || raw === null) return null;
			const prepared = compileAutoPipeline(raw);
			return prepared.issues.length === 0 ? prepared.pipeline : null;
		};
		const fromCharter = tryCompile(charter?.pipeline);
		if (fromCharter) return fromCharter;
		if (run.pipelineJson) {
			try {
				const fromRun = tryCompile(JSON.parse(run.pipelineJson));
				if (fromRun) return fromRun;
			} catch {}
		}
		return compileAutoPipeline(undefined).pipeline;
	}

	/**
	 * Resolve a model target. `explicit` (per-node `model` in the pipeline) takes the highest priority and falls
	 * back to the first available model when it is unknown; otherwise the role chain applies
	 * (run.models → charter.models → settings.models → run.model → first available).
	 */
	private async resolveModel(run: AutoRunRow, charter: AutoCharter | null, role: "draft" | "executor" | "auditor", explicit?: string): Promise<ModelRef> {
		const settings = await this.autoSettings();
		const acp = this.deps.acp;
		const wanted = explicit?.trim();
		return resolveAutoModel({
			role,
			runModel: wanted ? wanted : run.model,
			runModels: wanted ? null : (run.models ?? null),
			charter: wanted ? null : charter,
			settings: wanted ? null : settings,
			loadMagpieModels: async () => {
				let ready: Awaited<ReturnType<MagpieService["ensureReady"]>>;
				try {
					ready = await this.deps.magpie.ensureReady();
				} catch (error) {
					throw new Error(`模型网关不可用：${errorMessage(error)}`);
				}
				return ready.models ?? [];
			},
			...(acp
				? {
						loadAcpAgents: async () => (await acp.listProfiles()).map((profile) => ({ id: profile.id })),
					}
				: {}),
		});
	}

	private shadowWorkspaceRecord(ws: WorkspaceRecord, root: string): WorkspaceRecord {
		return { ...ws, name: `${ws.name} (auto shadow)`, path: root };
	}

	/** Persist the session row BEFORE the turn starts, so the UI can watch a live session (merged with the live snapshot). */
	private startSession(runId: string, iterationIdx: number, role: "draft" | "executor" | "auditor", sessionId: string, model: string, startedAt: number): void {
		this.deps.store.saveSession({
			id: sessionId,
			runId,
			iterationIdx,
			role,
			model,
			status: "running",
			usage: null,
			transcriptJson: null,
			createdAt: startedAt,
			finishedAt: null,
		});
	}

	private saveSession(runId: string, iterationIdx: number, role: "draft" | "executor" | "auditor", sessionId: string, model: string, result: AutoSessionResult, startedAt: number): void {
		const now = this.now();
		this.deps.store.saveSession({
			id: sessionId,
			runId,
			iterationIdx,
			role,
			model,
			status: result.ok ? "done" : result.timedOut ? "timeout" : result.aborted ? "aborted" : "failed",
			usage: result.usage,
			transcriptJson: JSON.stringify(result.messages ?? []),
			createdAt: startedAt,
			finishedAt: now,
		});
	}

	private async prepareEnv(workspaceRoot: string): Promise<{ env: DependencyEnvironment | null; reason: string | null }> {
		const prepared = await prepareDependencyEnvironment({ dataDir: this.deps.dataDir, workspaceRoot });
		return prepared.ok ? { env: prepared.env, reason: null } : { env: null, reason: prepared.reason };
	}

	private async detectViolationInput(run: AutoRunRow, charter: AutoCharter, subjectRoot: string) {
		const { inspectAcceptanceTree } = await import("./acceptance.js");
		return await inspectAcceptanceTree({ store: this.deps.store, dataDir: this.deps.dataDir, runId: run.id, charter, subjectRoot });
	}

	/** Authoritative checks on an exact git tree of the shadow repo (bundle/closure overlay + sandbox + cache). */
	private async runAuthoritativeTreeChecks(args: {
		run: AutoRunRow;
		charter: AutoCharter;
		checks: readonly AutoCheck[];
		iterationIdx: number;
		evidenceIterationIdx?: number;
		cacheScope: string;
		treeish?: string;
		subjectTree?: string;
		enforceAcceptance: boolean;
		signal?: AbortSignal;
		env?: DependencyEnvironment | null;
	}): Promise<{ results: AutoCheckResult[]; subjectTree: string }> {
		const root = args.run.shadowPath!;
		const ws = await this.deps.workspaces.getRecord(args.run.workspaceId);
		let tree = args.subjectTree;
		if (!tree) {
			const resolved = await git(root, ["rev-parse", "--verify", `${args.treeish ?? "HEAD"}^{tree}`]).catch(() => ({ ok: false, stdout: "" }));
			tree = resolved.ok ? resolved.stdout.trim() : `${args.treeish ?? "HEAD"}-tree`;
		}
		let env = args.env;
		if (env === undefined) env = (await this.prepareEnv(ws.path)).env;
		const auto = await this.autoSettings();
		const out = await runAuthoritativeChecks({
			store: this.deps.store,
			dataDir: this.deps.dataDir,
			runId: args.run.id,
			iterationIdx: args.iterationIdx,
			...(args.evidenceIterationIdx !== undefined ? { evidenceIterationIdx: args.evidenceIterationIdx } : {}),
			charter: args.charter,
			checks: args.checks,
			source: { kind: "git_tree", gitRoot: root, treeish: args.treeish ?? "HEAD" },
			subjectTree: tree,
			cacheScope: args.cacheScope,
			env,
			sandboxMode: currentSandboxMode(),
			timeoutMs: this.timeoutOverrides.checkMs ?? auto.checkTimeoutSec * 1000,
			...(args.signal ? { signal: args.signal } : {}),
			enforceAcceptance: args.enforceAcceptance,
		});
		return { results: out.results, subjectTree: tree };
	}

	/** Ask the human when the host detects tamper / closure violation during post-iteration checks. */
	private async pauseForAcceptanceViolation(
		run: AutoRunRow,
		charter: AutoCharter,
		current: { def: AutoCharter["milestones"][number]; row: AutoMilestoneRow } | null,
		idx: number,
		error: AcceptanceViolationError,
	): Promise<StepOutcome> {
		const milestoneId = current?.def.id ?? null;
		if (error.kind === "tamper") {
			const files = error.tamper.map((t) => t.path).sort();
			const root = run.shadowPath!;
			// First occurrence: deterministically restore host-owned files, commit the restore and let the next
			// executor iteration continue with an explicit note — no human question for a self-healing conflict.
			const prior = this.deps.store
				.listEvents(run.id)
				.filter((ev) => (ev.type === "tamper_auto_restored" || ev.type === "tamper_restored" || ev.type === "tamper_accepted") && Array.isArray(ev.data.files))
				.filter((ev) => files.some((f) => (ev.data.files as unknown[]).includes(f)));
			if (prior.length === 0) {
				const restored = await restoreFrozenFilesFromHost({
					store: this.deps.store,
					dataDir: this.deps.dataDir,
					runId: run.id,
					root,
					paths: files,
				});
				if (restored.missing.length === 0) {
					try {
						await commitShadow(root, `auto-restore trusted files (${files.join(", ")})`);
					} catch {}
					appendAutoEvent(this.deps.store, { runId: run.id, actor: "host", type: "tamper_auto_restored", data: { files }, at: this.now() });
					run.pendingNotes = [
						...run.pendingNotes,
						`宿主已自动还原被修改的冻结/验收文件：${files.join(", ")}。这些路径不可直接修改；如确需修改请调用 raise_question 请求人工修订章程或解冻。`,
					].slice(-10);
					this.deps.store.saveRun(run);
					this.publish(run.id);
					return "continue";
				}
			}
			this.askAndPause(
				run,
				milestoneId,
				idx,
				{
					question: `冻结的验收工件/冻结闭包文件被修改：${files.join(", ")}。宿主检查会在临时副本用宿主快照还原这些文件，并检测影子中的修改。`,
					options: [
						{ id: "keep_frozen", label: "还原为宿主冻结版本并继续", reversible: true, description: "把被改的验收工件/闭包文件恢复为确认时快照的内容；执行者的其它改动保留" },
						{ id: "accept", label: "接受修改并刷新快照", reversible: false, description: "认可新版本并更新宿主 bundle/冻结快照（会写入事件日志）" },
						{ id: "stop", label: "停止运行", reversible: false },
					],
					blocking: true,
				},
				{ kind: "tamper", files },
				"check_tampered",
				`验收工件/冻结闭包被修改：${files.join(", ")}`,
			);
			return "stop";
		}
		const files = error.violations.map((v) => v.file);
		const detail = error.violations
			.slice(0, 6)
			.map((v) => `- ${v.file}${v.importer ? `（被 ${v.importer} 引用）` : ""}：${v.reason}`)
			.join("\n");
		this.askAndPause(
			run,
			milestoneId,
			idx,
			{
				question: `检测到依赖闭包违规（closure_violation）：测试基础设施引用了不在验收 bundle/冻结闭包/生产代码根内的文件，或冻结 verificationInputs 下出现新文件。\n${detail}\n\n请移除/移出这些文件，或编辑章程把路径加入 verificationInputs（会重新确认并冻结）。`,
				options: [
					{ id: "continue", label: "继续迭代（我会修复这些文件）", reversible: true },
					{ id: "stop", label: "停止运行", reversible: false },
				],
				blocking: true,
			},
			{ kind: "closure_violation", files },
			"needs_input",
			`依赖闭包违规：${files.slice(0, 6).join(", ")}`,
		);
		void charter;
		return "stop";
	}

	private async runChecksOn(
		runId: string,
		root: string,
		checks: readonly AutoCheck[],
		iterationIdx: number,
		signal?: AbortSignal,
	): Promise<AutoCheckResult[]> {
		const evidence = (input: CheckEvidenceInput): string => {
			return this.deps.store.insertEvidence({
				runId,
				iterationIdx,
				checkId: input.checkId,
				kind: input.kind,
				content: input.content,
				meta: input.meta,
				now: this.now(),
			}).id;
		};
		const timeouts = this.timeoutsFor(await this.autoSettings());
		return runChecks({
			checks,
			root,
			...(signal ? { signal } : {}),
			defaultTimeoutMs: timeouts.checkMs,
			evidence,
		});
	}

	// ---- drafting ----

	private async runDraft(run: AutoRunRow, control: RunControl): Promise<StepOutcome> {
		const { store } = this.deps;
		const previous = store.listIterations(run.id).filter((i) => i.role === "draft");
		// A human「继续/重试」on a failed drafting run grants a fresh pair of draft attempts (the old iterations stay in history).
		const lastResumeAt = store
			.listEvents(run.id)
			.filter((e) => e.type === "run_resumed")
			.at(-1)?.at;
		const attemptsSinceResume = lastResumeAt === undefined ? previous.length : previous.filter((i) => i.startedAt >= lastResumeAt).length;
		if (attemptsSinceResume >= 2) {
			const lastError = previous.at(-1)?.error?.trim();
			this.failRun(run, `章程起草连续两次不合格，请调整目标或参考文档后重试${lastError ? `；最近一次失败原因：${clipText(lastError, 1200)}` : ""}`);
			return "stop";
		}
		const lastDraft = previous.at(-1);
		const lastDraftError = lastDraft?.error ?? "";
		const previousErrors = lastDraftError.startsWith("章程校验失败：")
			? lastDraftError.slice("章程校验失败：".length).split("；").filter(Boolean)
			: lastDraftError
				? [clipText(lastDraftError, 500)]
				: [];
		const now = this.now();
		const idx = store.nextIterationIndex(run.id);
		const row: AutoIterationRow = {
			runId: run.id,
			idx,
			role: "draft",
			milestoneId: null,
			sessionId: null,
			status: "running",
			handover: null,
			commitSha: null,
			checks: null,
			audit: null,
			tokens: null,
			error: null,
			startedAt: now,
			finishedAt: null,
		};
		store.insertIteration(row);
		this.publish(run.id);
		const usage: AutoIterationTokens = { input: 0, output: 0 };
		try {
			const ws = await this.deps.workspaces.getRecord(run.workspaceId);
			if (ws.kind !== "local") throw new Error("自动模式 v1 只支持本地工作区");
			const auto = await this.autoSettings();
			const timeouts = this.timeoutsFor(auto);
			const budgetDefaults = autoBudgetDefaultsFromSettings(auto);
			const pipeline = this.runPipeline(run, null);
			const node = slotNodeFromPipeline(pipeline, "draft");
			const input: PlanLayerInput = {
				goal: run.goal,
				docPaths: run.docPaths,
				attempt: attemptsSinceResume + 1,
				previousErrors,
				budgetDefaults,
				checkTimeoutSec: auto.checkTimeoutSec,
				requiredPipeline: pipeline,
			};
			let capturedCharter: AutoCharter | null = null;
			const result = await this.layers.runSlot({
				runId: run.id,
				iterationIdx: idx,
				slotId: "draft",
				contract: "plan",
				node,
				input,
				usage,
				signal: control.abort.signal,
				root: ws.path,
				workspace: ws,
				role: "draft",
				timeoutMs: timeouts.draftMs,
				timeoutWarning: "",
				risk: classifyRisk({ ...emptyRiskSignals(), budgetUsedPct: tokenTotals(previous).total / Math.max(1, auto.maxTokens) }),
				tokenBudget: { limit: auto.maxTokens, alreadyUsed: tokenTotals(previous).total },
				resolveModel: (explicit) => this.resolveModel(run, null, "draft", explicit),
				extractContext: { budgetDefaults, requiredPipeline: pipeline },
				getCapturedOutput: () => (capturedCharter ? capturedCharter : undefined),
				handlers: {
					submitCharter: async (raw) => {
						const validation = validateAutoCharter(raw, budgetDefaults);
						if (!validation.ok) {
							return `章程校验失败（rejected，请修正后重新调用 submit_charter）：${validation.errors.slice(0, 10).join("；")}`;
						}
						const charter = validation.charter;
						charter.pipeline = pipeline;
						capturedCharter = charter;
						return "章程已通过校验并记录（accepted）。请结束本轮，不要重复输出。";
					},
				},
				onSessionStart: ({ sessionId, role, model, startedAt }) => {
					row.sessionId = sessionId;
					store.saveIteration(row);
					this.startSession(run.id, idx, role, sessionId, model, startedAt);
				},
				onSessionEnd: ({ sessionId, role, model, result: sessionResult, startedAt }) =>
					this.saveSession(run.id, idx, role, sessionId, model, sessionResult, startedAt),
				now: () => this.now(),
			});
			row.tokens = { ...usage };
			row.sessionId = result.sessionIds.at(-1) ?? row.sessionId;
			row.finishedAt = this.now();
			const charter = result.skipped ? null : ((capturedCharter ?? result.value) as AutoCharter | undefined);
			if (!charter) {
				row.status = "failed";
				row.error = "章程起草没有产出结果";
				store.saveIteration(row);
				this.publish(run.id);
				return "continue";
			}
			row.status = "done";
			store.saveIteration(row);
			Object.assign(run, {
				charterJson: JSON.stringify(charter),
				charterRev: Math.max(1, run.charterRev),
				pipelineJson: JSON.stringify(pipeline),
				status: "awaiting_confirm",
				error: null,
				pauseReason: null,
				updatedAt: this.now(),
			});
			store.saveRun(run);
			this.publish(run.id);
			return "stop";
		} catch (error) {
			row.tokens = { ...usage };
			row.finishedAt = this.now();
			if (error instanceof LayerAbortError) {
				if (control.cancelRequested && !this.shuttingDown) {
					row.status = "aborted";
					row.error = "已取消";
					store.saveIteration(row);
					await this.finishCancelled(run);
					return "stop";
				}
				if (this.shuttingDown) {
					row.status = "aborted";
					row.error = "服务关闭中断";
					store.saveIteration(row);
					this.publish(run.id);
					return "stop";
				}
				if (control.pauseRequested) {
					row.status = "aborted";
					row.error = "用户暂停";
					store.saveIteration(row);
					await this.finishUserPaused(run);
					return "stop";
				}
				if (error.kind === "budget") {
					row.status = "failed";
					row.error = error.message;
					store.saveIteration(row);
					this.publish(run.id);
					this.pauseForBudget(run, error.message);
					return "stop";
				}
				row.status = "aborted";
				row.error = error.message;
				store.saveIteration(row);
				this.publish(run.id);
				return "stop";
			}
			row.status = "failed";
			row.error = clipText(errorMessage(error), 2000);
			store.saveIteration(row);
			this.publish(run.id);
			if (error instanceof LayerNodeError) return "continue";
			this.failRun(run, `章程起草失败：${errorMessage(error)}`);
			return "stop";
		}
	}

	// ---- prepare (shadow + baseline preflight; acceptance bundle/frozen closure was snapshotted at confirm) ----

	/** Revert files changed outside the stage write scope back to the pre-iteration commit (host self-heal). */
	private async revertOutOfScopeChanges(root: string, ref: string, files: readonly string[]): Promise<void> {
		const existed: string[] = [];
		const added: string[] = [];
		for (const file of files) {
			const probe = await git(root, ["cat-file", "-e", `${ref}:${file}`]);
			if (probe.ok) existed.push(file);
			else added.push(file);
		}
		if (existed.length > 0) await gitRestoreFiles(root, ref, existed);
		for (const file of added) {
			await rm(join(root, ...file.split("/")), { force: true }).catch(() => {});
		}
		if (added.length > 0) await git(root, ["rm", "--cached", "--ignore-unmatch", "-q", "--", ...added]).catch(() => {});
		try {
			await commitShadow(root, `host: revert out-of-scope changes (${files.slice(0, 6).join(", ")})`);
		} catch {}
	}

	private async prepare(run: AutoRunRow): Promise<void> {
		const { store } = this.deps;
		const charter = store.charterOf(run);
		if (!charter) throw new Error("章程缺失");
		const ws = await this.deps.workspaces.getRecord(run.workspaceId);
		if (ws.kind !== "local") throw new Error("自动模式 v1 只支持本地工作区");
		const now = this.now();
		const info = await createShadowWorkspace({ dataDir: this.deps.dataDir, runId: run.id, sourceRoot: ws.path });
		Object.assign(run, { shadowPath: info.root, branch: info.branch, phase: "prepare", updatedAt: now });
		store.saveRun(run);
		this.publish(run.id);
	}

	/** Project append-only events into prompt-ready typed human/host decisions. */
	private decisionLines(runId: string): string[] {
		return formatDecisionsForPrompt(projectDecisions(this.deps.store.listEvents(runId)));
	}

	/**
	 * Validate an auditor's structured amendment proposal against the current charter. Only complete,
	 * consistency-clean check replacements and new constraints survive; returns null when nothing valid.
	 */
	private buildAuditAmendment(
		charter: AutoCharter,
		verdict: AutoAuditResult,
	): { checkChanges: AutoCheck[]; constraintsAdd: string[]; summary: string } | null {
		const checkChanges: AutoCheck[] = [];
		let working = charter;
		for (const raw of verdict.suggestedCheckChanges ?? []) {
			const applied = applyCheckChangeValidated(working, raw);
			if (!applied.ok) continue;
			const normalized = applied.charter.checks.find((c) => c.id === raw.id);
			if (!normalized) continue;
			checkChanges.push(normalized);
			working = applied.charter;
		}
		const existing = new Set(working.constraints.map((c) => c.trim()));
		const constraintsAdd = [...new Set((verdict.constraintsAdd ?? []).map((c) => c.trim()).filter((c) => c && !existing.has(c)))].slice(
			0,
			Math.max(0, 30 - working.constraints.length),
		);
		if (checkChanges.length === 0 && constraintsAdd.length === 0) return null;
		const parts: string[] = [];
		if (checkChanges.length > 0) parts.push(`修订检查 ${checkChanges.map((c) => c.id).join(", ")}`);
		if (constraintsAdd.length > 0) parts.push(`补充约束 ${constraintsAdd.length} 条`);
		return { checkChanges, constraintsAdd, summary: parts.join("；") };
	}

	/** Check ids waived by a previous human preflight decision (auto_events preflight_waived). */
	private waivedPreflightCheckIds(runId: string): string[] {
		const out = new Set<string>();
		for (const ev of this.deps.store.listEvents(runId)) {
			if (ev.type !== "preflight_waived") continue;
			const ids = Array.isArray(ev.data.checkIds) ? ev.data.checkIds : [];
			for (const id of ids) if (typeof id === "string") out.add(id);
		}
		return [...out];
	}

	/**
	 * Run baseline checks and classify them BEFORE any executor iteration:
	 * env/protocol/denied/zero-test/keep-green-red failures pause with one summary question card;
	 * expected red-to-green baseline failures proceed. Re-run after the human fixes the environment
	 * (phase stays "prepare" until preflight passes).
	 */
	private async runBaselineAndPreflight(run: AutoRunRow, charter: AutoCharter): Promise<StepOutcome> {
		const { store } = this.deps;
		const root = run.shadowPath!;
		const now = this.now();
		const treeRes = await git(root, ["rev-parse", "--verify", "baseline^{tree}"]);
		const baseTree = treeRes.ok ? treeRes.stdout.trim() : "baseline-tree";
		const envResult = await this.prepareEnv((await this.deps.workspaces.getRecord(run.workspaceId)).path);
		const baselineOut = await this.runAuthoritativeTreeChecks({
			run,
			charter,
			checks: charter.checks,
			iterationIdx: -1,
			evidenceIterationIdx: -1,
			cacheScope: "baseline",
			subjectTree: baseTree,
			treeish: "baseline",
			enforceAcceptance: true,
			env: envResult.env,
		});
		const baseline = baselineOut.results;
		for (const result of baseline) {
			const check = charter.checks.find((c) => c.id === result.checkId);
			let cls: AutoCheckClass = "invalid";
			const strength = check ? checkStrength(check) : "weak-static";
			if (strength === "weak-static") cls = "weak-static";
			else if (check && isStructuredCheck(check) && typeof result.totalTests === "number") cls = result.ok ? "regression" : "acceptance-discriminating";
			store.saveChecksMeta({
				runId: run.id,
				checkId: result.checkId,
				subjectTree: baseTree,
				baselineOk: result.ok,
				checkClass: cls,
				envFingerprint: envResult.env?.fingerprint ?? {},
				updatedAt: now,
			});
		}
		const waivedIds = this.waivedPreflightCheckIds(run.id);
		const report = classifyPreflight(charter, baseline, waivedIds);
		const plan = compileExecutionPlan(charter, waivedIds);
		Object.assign(run, { baseline, updatedAt: now });
		if (!report.ok) {
			Object.assign(run, { phase: "prepare" });
			const lines = report.blocking.slice(0, 8).map(describePreflightIssue);
			this.askAndPause(
				run,
				null,
				null,
				{
					question: `运行前预检未通过（${report.blocking.length} 项阻塞）：\n${lines.join("\n")}\n\n请先修复环境/检查定义，然后选「重新预检」；若确认是已知基线问题且可以带病运行，可选「忽略并继续」（写入事件与报告 caveat）。`,
					options: [
						{ id: "retry", label: "已修复，重新预检", reversible: true, description: "重新运行基线检查并按结果分类；通过后才进入执行迭代" },
						{ id: "waive", label: "忽略并继续（记入报告）", reversible: true, description: "将当前阻塞项记为已豁免（写入事件日志与交付 caveat）" },
						{ id: "stop", label: "停止运行", reversible: false },
					],
					blocking: true,
				},
				{
					kind: "preflight",
					checkIds: report.blocking.map((i) => i.checkId),
					issues: report.blocking.map((i) => ({ checkId: i.checkId, category: i.category, summary: i.summary })),
				},
				"preflight",
				`预检未通过：${report.blocking.map((i) => i.checkId).join(", ")}`,
			);
			return "stop";
		}
		Object.assign(run, { phase: "iterate", updatedAt: now });
		store.saveRun(run);
		appendAutoEvent(store, {
			runId: run.id,
			actor: "host",
			type: "preflight_passed",
			data: {
				checks: baseline.length,
				planHash: plan.planHash,
				waived: report.waived.map((i) => i.checkId),
				warnings: report.warnings.map((i) => `${i.checkId}:${i.category}`),
			},
			at: now,
		});
		this.publish(run.id);
		return "continue";
	}

	// ---- one scheduling step ----

	private async step(run: AutoRunRow, control: RunControl): Promise<StepOutcome> {
		const { store } = this.deps;
		const now = this.now();
		const charter = store.charterOf(run);
		const root = run.shadowPath;
		if (!charter || !root) {
			this.failRun(run, "章程或影子工作区缺失");
			return "stop";
		}
		store.ensureMilestones(run.id, charter, now);
		if (store.openBlockingQuestions(run.id).length > 0) {
			this.pauseForInput(run, "needs_input");
			return "stop";
		}
		const milestoneRows = charter.milestones.map((def) => ({ def, row: store.getMilestone(run.id, def.id)! }));
		const current = milestoneRows.find((m) => m.row.status !== "done");
		if (!current) return await this.finalize(run, charter, control);

		const iterations = store.listIterations(run.id);
		if (current.row.status === "pending") {
			current.row.status = "active";
			current.row.startCommit = await gitHead(root);
			store.saveMilestone(current.row, now);
		}
		if (run.currentMilestone !== current.def.id) {
			Object.assign(run, { currentMilestone: current.def.id, updatedAt: now });
			store.saveRun(run);
			this.publish(run.id);
		}

		// Circuit breakers: consecutive failed/aborted iterations (within the current failure window), then budgets.
		if (iterations.length > 0 && this.recentFailureStreak(run.id) >= FAILURE_STREAK) {
			const last = iterations.at(-1)!;
			const detail = last.error
				? `连续 ${FAILURE_STREAK} 次迭代失败或被中断。\n最近一次报错：${last.error}`
				: `连续 ${FAILURE_STREAK} 次迭代失败或被中断（没有记录到具体错误信息）。`;
			this.askErrorPause(run, current.def.id, last.idx, last.idx, detail);
			return "stop";
		}
		const plan = compileExecutionPlan(charter, this.waivedPreflightCheckIds(run.id));
		const budget = evaluatePlanBudget(plan, {
			tokens: tokenTotals(iterations),
			wallClockMs: activeWallClockMs(iterations, now),
			totalExecutorIterations: iterations.filter((i) => i.role === "executor" && i.milestoneId !== null).length,
			milestoneIterations: current.row.iterations,
		});
		if (budget.exceeded) {
			this.pauseForBudget(run, budget.detail);
			return "stop";
		}

		const last = iterations.at(-1);
		const planned = plan.milestones.find((m) => m.id === current.def.id)!;
		const needsAudit = Boolean(
			last &&
				last.role === "executor" &&
				last.milestoneId === current.def.id &&
				last.status === "done" &&
				(planned.checks.length === 0 || (last.checks && last.checks.length > 0 && last.checks.every((c) => c.ok))),
		);
		if (needsAudit) return await this.runAuditStep(run, charter, current, control);
		if (last && last.role === "auditor" && last.milestoneId === current.def.id && last.audit?.verdict === "met") {
			return await this.completeMilestone(run, current);
		}
		return await this.runExecutorStep(run, charter, current, control);
	}

	// ---- executor iteration ----

	private async runExecutorStep(
		run: AutoRunRow,
		charter: AutoCharter,
		current: { def: AutoCharter["milestones"][number]; row: AutoMilestoneRow },
		control: RunControl,
	): Promise<StepOutcome> {
		const { store } = this.deps;
		const root = run.shadowPath!;
		const now = this.now();
		const auto = await this.autoSettings();
		const iterationTimeoutMs = iterationTimeoutMsOf(charter, auto.iterationTimeoutMin);
		const iterationTimeoutMin = Math.round(iterationTimeoutMs / 60_000);
		const iterations = store.listIterations(run.id);
		const execIters = iterations.filter((i) => i.role === "executor" && i.milestoneId === current.def.id);
		const last = iterations.at(-1);

		// No-progress circuit breaker (computed from check snapshots since the last answered reset).
		const cutoff = this.progressCutoff(run.id);
		const sequence: (AutoCheckResult[] | null)[] = [];
		if (cutoff < 0 && run.baseline) sequence.push(run.baseline.filter((r) => current.def.checks.includes(r.checkId)));
		for (const it of execIters) {
			if (it.idx > cutoff && it.checks) sequence.push(it.checks);
		}
		if (noImproveStreak(sequence) >= STAGNANT_STREAK) {
			const failedResults = (execIters.at(-1)?.checks ?? []).filter((r) => !r.ok);
			const latestFailed = failedResults
				.map((r) => `${r.checkId}（${r.summary}）`)
				.slice(0, 4);
			const failedHint = latestFailed.length > 0 ? `\n最近未通过：${latestFailed.join("；")}` : "";
			// Attribute the stagnation: if failures are environment/protocol/denied/keep-green-baseline class
			// (not something the executor can fix by editing code), surface a preflight-style decision card
			// instead of a generic "continue/stop" stagnant question.
			const attribution = classifyPreflight(charter, failedResults, this.waivedPreflightCheckIds(run.id));
			if (attribution.blocking.length > 0) {
				const lines = attribution.blocking.slice(0, 6).map(describePreflightIssue);
				this.askAndPause(
					run,
					current.def.id,
					last?.idx ?? null,
					{
						question: `阶段「${current.def.title}」连续 ${STAGNANT_STREAK} 次迭代无改善，且失败属于环境/协议/配置或 keep-green 基线类问题（执行者改代码无法解决）：\n${lines.join("\n")}\n\n请修复环境/检查后重新预检（继续当前阶段），或忽略该检查继续（记入报告 caveat）。`,
						options: [
							{ id: "retry", label: "已修复，继续当前阶段", reversible: true, description: "继续迭代并重新运行当前阶段检查" },
							{ id: "waive", label: "忽略该检查并继续（记入报告）", reversible: true, description: "把阻塞检查记为已豁免，不再参与阶段门/交付门" },
							{ id: "stop", label: "停止运行", reversible: false },
						],
						blocking: true,
					},
					{
						kind: "preflight",
						checkIds: attribution.blocking.map((i) => i.checkId),
						issues: attribution.blocking.map((i) => ({ checkId: i.checkId, category: i.category, summary: i.summary })),
					},
					"preflight",
					`阶段检查不可达：${attribution.blocking.map((i) => i.checkId).join(", ")}`,
				);
				return "stop";
			}
			this.askAndPause(
				run,
				current.def.id,
				last?.idx ?? null,
				{
					question: `阶段「${current.def.title}」的验收检查连续 ${STAGNANT_STREAK} 次迭代没有改善（通过数不增、失败状态不变）。请查看时间线后决定是否继续；若检查本身不可达（如基线已存在的问题或命令被拒），可先编辑章程调整检查。${failedHint}`,
					options: [
						{ id: "continue", label: "继续迭代（我已查看）", reversible: true },
						{ id: "stop", label: "停止运行", reversible: false },
					],
					blocking: true,
				},
				{ kind: "stagnant", afterIdx: last?.idx ?? -1 },
				"stagnant",
				`验收检查连续 ${STAGNANT_STREAK} 次迭代没有改善${failedHint}`,
			);
			return "stop";
		}

		const plan = compileExecutionPlan(charter, this.waivedPreflightCheckIds(run.id));
		const planned = plan.milestones.find((m) => m.id === current.def.id)!;
		const checks = planned.checks.map((id) => requireCheck(charter, id));
		const latestChecks = execIters.at(-1)?.checks ?? null;
		const previousHandover = store.latestHandover(run.id);
		// Keep the latest non-met audit feedback visible to every subsequent executor iteration of this milestone
		// (not only the single iteration immediately after the auditor): otherwise a `continue` turn loses the
		// reviewer's concerns and the planner/executor/auditor effectively stop talking to each other.
		const lastMilestoneAudit = [...iterations]
			.reverse()
			.find((i) => i.role === "auditor" && i.milestoneId === current.def.id && i.audit);
		const auditFeedback =
			lastMilestoneAudit?.audit && lastMilestoneAudit.audit.verdict !== "met"
				? {
						summary:
							lastMilestoneAudit.audit.verdict === "needs_human"
								? `${lastMilestoneAudit.audit.summary}（人工已选择继续迭代，请把以下意见当作返工要求处理）`
								: lastMilestoneAudit.audit.summary,
						concerns: lastMilestoneAudit.audit.concerns,
					}
				: null;
		const notes = [...run.pendingNotes];
		const answeredQuestions = store
			.listQuestions(run.id)
			.filter((q) => q.status !== "open" && q.answeredAt !== null)
			.slice(-6)
			.map((q) => ({ question: q.question, answer: answerText(q), byHuman: q.status === "answered" }));
		const recentCommits = await gitLog(root, "baseline", 6).catch(() => []);
		const lastError = last && (last.status === "failed" || last.status === "aborted") && last.error ? last.error : null;
		const frozenPaths = [
			...new Set([
				...store.listAcceptanceFiles(run.id).map((f) => f.path),
				...store.listFrozen(run.id).map((f) => f.path),
			]),
		].sort();
		const prompt = buildExecutorPrompt({
			charter,
			milestone: current.def,
			milestonePosition: current.row.position + 1,
			milestoneCount: charter.milestones.length,
			checks,
			latestChecks,
			baseline: run.baseline,
			handover: previousHandover,
			auditFeedback,
			decisions: this.decisionLines(run.id),
			humanNotes: notes,
			answeredQuestions,
			recentCommits,
			lastError,
			frozenPaths,
			iterationInMilestone: current.row.iterations + 1,
			maxIterationsInMilestone: charter.budget.maxIterationsPerMilestone,
			iterationTimeoutMin,
		});

		const idx = store.nextIterationIndex(run.id);
		const sessionId = newId("autos");
		const row: AutoIterationRow = {
			runId: run.id,
			idx,
			role: "executor",
			milestoneId: current.def.id,
			sessionId,
			status: "running",
			handover: null,
			commitSha: null,
			checks: null,
			audit: null,
			tokens: null,
			error: null,
			startedAt: now,
			finishedAt: null,
		};
		store.insertIteration(row);
		current.row.iterations += 1;
		store.saveMilestone(current.row, now);
		Object.assign(run, { pendingNotes: [], currentMilestone: current.def.id, updatedAt: now });
		store.saveRun(run);
		this.publish(run.id);

		const pipeline = this.runPipeline(run, charter);
		const executorNode = slotNodeFromPipeline(pipeline, "executor");
		const executorModelOpt = executorNode.kind === "model" ? executorNode.model : undefined;
		const executorThinking = (executorNode.kind === "model" ? executorNode.thinkingLevel : undefined) ?? run.thinkingLevel;
		const modelRef = await this.resolveModel(run, charter, "executor", executorModelOpt);
		const ws = await this.deps.workspaces.getRecord(run.workspaceId);
		const shadowWorkspace = this.shadowWorkspaceRecord(ws, root);
		this.startSession(run.id, idx, "executor", sessionId, modelRef.id, now);
		let captured: AutoHandover | null = null;
		const handlers: AutoToolHandlers = {
			finish: async (h) => {
				captured = h;
				row.handover = h;
				store.saveIteration(row);
				this.publish(run.id);
				return `Handover recorded (status: ${h.status}). The host will commit your work and run the current milestone's checks after this turn ends.`;
			},
			ask: async (draft) => {
				for (const option of draft.options) {
					if (!option.checkChange) continue;
					const applied = applyCheckChangeValidated(charter, option.checkChange);
					if (!applied.ok) {
						return `Question not recorded: option "${option.id}" 的 checkChange 无效：${applied.errors.slice(0, 4).join("；")}。请修正后重新调用 raise_question。`;
					}
				}
				this.createQuestion(run.id, current.def.id, idx, draft, {});
				const done = draft.defaultOptionId ? draft.options.find((o) => o.id === draft.defaultOptionId) : undefined;
				return draft.blocking
					? "Question recorded (blocking). The run will pause for the human after this iteration; end the iteration with status `blocked` if you cannot proceed."
					: `Question recorded. Continuing with the reversible default option "${done?.label ?? draft.defaultOptionId}"; the human can still change it later.`;
			},
			runChecks: async () => {
				const wsForChecks = await this.deps.workspaces.getRecord(run.workspaceId);
				const envForChecks = (await this.prepareEnv(wsForChecks.path)).env;
				const autoForChecks = await this.autoSettings();
				try {
					const out = await runAuthoritativeChecks({
						store: this.deps.store,
						dataDir: this.deps.dataDir,
						runId: run.id,
						iterationIdx: idx,
						charter,
						checks,
						source: { kind: "dir", root },
						subjectTree: `live:${idx}:${Date.now()}`,
						cacheScope: `live-${idx}-${Date.now()}`,
						env: envForChecks,
						sandboxMode: currentSandboxMode(),
						timeoutMs: this.timeoutOverrides.checkMs ?? autoForChecks.checkTimeoutSec * 1000,
						signal: control.abort.signal,
						enforceAcceptance: true,
					});
					return formatCheckStateLines(checks, out.results, run.baseline).join("\n");
				} catch (error) {
					if (error instanceof AcceptanceViolationError) return `宿主检查未运行：${error.message}（需要移除违规文件或由人编辑章程/verificationInputs）`;
					throw error;
				}
			},
		};

		const preIterHead = await gitHead(root);
		const result = await this.deps.sessions.run({
			sessionId,
			runId: run.id,
			role: "executor",
			model: modelRef,
			...(executorThinking ? { thinkingLevel: executorThinking as ThinkingLevel } : {}),
			root,
			workspace: shadowWorkspace,
			prompt,
			handlers,
			timeoutMs: iterationTimeoutMs,
			timeoutWarning: EXECUTOR_TIMEOUT_WARNING,
			signal: control.abort.signal,
		});
		row.tokens = result.usage;
		this.saveSession(run.id, idx, "executor", sessionId, modelRef.id, result, now);

		if (control.cancelRequested && !this.shuttingDown) {
			row.status = "aborted";
			row.error = "已取消";
			row.commitSha = await this.wipCommit(root, `wip: iter ${idx} cancelled`);
			row.finishedAt = this.now();
			store.saveIteration(row);
			await this.finishCancelled(run);
			return "stop";
		}
		if (this.shuttingDown) {
			row.status = "aborted";
			row.error = "服务关闭中断";
			row.commitSha = await this.wipCommit(root, `wip: iter ${idx} interrupted by shutdown`);
			row.finishedAt = this.now();
			store.saveIteration(row);
			this.publish(run.id);
			return "stop";
		}
		if (control.pauseRequested) {
			row.status = "aborted";
			row.error = "用户暂停";
			row.commitSha = await this.wipCommit(root, `wip: iter ${idx} paused by user`);
			row.finishedAt = this.now();
			store.saveIteration(row);
			await this.finishUserPaused(run);
			return "stop";
		}
		if (!result.ok) {
			row.status = result.timedOut ? "aborted" : "failed";
			row.error = result.timedOut
				? `单轮超过时间上限（${iterationTimeoutMin} 分钟）被中止；未完成改动已保存为 wip 提交，下一轮继续`
				: result.error ?? (result.aborted ? "本轮被中止" : "本轮失败");
			row.commitSha = await this.wipCommit(root, `wip: iter ${idx} interrupted`);
			row.finishedAt = this.now();
			store.saveIteration(row);
			this.publish(run.id);
			return "continue";
		}

		const handover =
			captured ??
			normalizeHandover(
				{
					status: "continue",
					summary: clipText(result.finalText, 500) || "（本轮没有调用 finish_iteration，也没有文字总结）",
					decisions: [],
					nextSteps: [],
				},
				"executor",
			)!;
		row.handover = handover;
		const commit = await commitShadow(root, `iter ${idx} [${current.def.id}]: ${clipText(handover.summary, 60)}`);
		row.commitSha = commit.sha;

		// Host-enforced stage write scope (mode:"readonly" / writePaths): revert out-of-scope changes and let the
		// next iteration continue with the error, instead of relying on the auditor to notice after the fact.
		const changedThisIter = await gitDiffFiles(root, preIterHead).catch(() => []);
		const scopeViolations = stageWriteViolations(changedThisIter, planned);
		if (scopeViolations.length > 0) {
			await this.revertOutOfScopeChanges(root, preIterHead, scopeViolations);
			const why = planned.mode === "readonly" ? `只读阶段 ${current.def.id} 禁止修改文件` : `阶段 ${current.def.id} 的 writePaths 之外不允许修改`;
			row.status = "failed";
			row.error = clipText(`写入范围违规：${why}：${scopeViolations.slice(0, 12).join(", ")}${scopeViolations.length > 12 ? ` 等 ${scopeViolations.length} 个` : ""}；宿主已还原这些文件`, 2000);
			row.finishedAt = this.now();
			store.saveIteration(row);
			this.publish(run.id);
			return "continue";
		}

		let results: AutoCheckResult[];
		try {
			const out = await this.runAuthoritativeTreeChecks({
				run,
				charter,
				checks,
				iterationIdx: idx,
				cacheScope: `iter-${idx}`,
				treeish: "HEAD",
				enforceAcceptance: true,
				signal: control.abort.signal,
			});
			const classes = classifyChecks(charter.checks, out.results, run.baseline ?? []);
			results = out.results.map((r) => ({ ...r, ...(classes[r.checkId] ? { checkClass: classes[r.checkId]! } : {}) }));
		} catch (error) {
			if (error instanceof AcceptanceViolationError) {
				row.status = "failed";
				row.error = clipText(error.message, 2000);
				row.finishedAt = this.now();
				store.saveIteration(row);
				this.publish(run.id);
				return await this.pauseForAcceptanceViolation(run, charter, current, idx, error);
			}
			throw error;
		}
		row.checks = results;
		row.status = "done";
		row.finishedAt = this.now();
		store.saveIteration(row);
		this.publish(run.id);
		return "continue";
	}

	// ---- milestone audit ----

	private async runAuditStep(
		run: AutoRunRow,
		charter: AutoCharter,
		current: { def: AutoCharter["milestones"][number]; row: AutoMilestoneRow },
		control: RunControl,
	): Promise<StepOutcome> {
		const { store } = this.deps;
		const root = run.shadowPath!;
		const now = this.now();
		const iterations = store.listIterations(run.id);
		const lastExec = [...iterations].reverse().find((i) => i.role === "executor" && i.milestoneId === current.def.id);
		if (!lastExec) {
			this.failRun(run, "审计阶段缺少可审计的执行迭代");
			return "stop";
		}
		const execAttempts = iterations.filter((i) => i.role === "executor" && i.milestoneId === current.def.id).length;
		const plan = compileExecutionPlan(charter, this.waivedPreflightCheckIds(run.id));
		const planned = plan.milestones.find((m) => m.id === current.def.id)!;
		const waived = new Set(plan.waivedChecks);
		const checks = planned.checks.map((id) => requireCheck(charter, id));
		const idx = store.nextIterationIndex(run.id);
		const row: AutoIterationRow = {
			runId: run.id,
			idx,
			role: "auditor",
			milestoneId: current.def.id,
			sessionId: null,
			status: "running",
			handover: null,
			commitSha: null,
			checks: null,
			audit: null,
			tokens: null,
			error: null,
			startedAt: now,
			finishedAt: null,
		};
		store.insertIteration(row);
		current.row.iterations += 1;
		store.saveMilestone(current.row, now);
		this.publish(run.id);
		const usage: AutoIterationTokens = { input: 0, output: 0 };
		let lastResolvedAnchors: AutoReviewAnchor[] = [];

		try {
			const auditTimeoutMs = this.timeoutsFor(await this.autoSettings()).auditMs;
			const ws = await this.deps.workspaces.getRecord(run.workspaceId);
			const shadowWorkspace = this.shadowWorkspaceRecord(ws, root);
			const from = current.row.startCommit ?? "baseline";
			const [diffStat, fullDiff, lineStats] = await Promise.all([
				gitDiffStat(root, from),
				gitDiff(root, from),
				gitDiffLineStats(root, from),
			]);
			const diffTruncated = fullDiff.length > MAX_DIFF_CHARS;
			const diff = diffTruncated ? fullDiff.slice(0, MAX_DIFF_CHARS) : fullDiff;
			const answeredQuestions = store
				.listQuestions(run.id)
				.filter((q) => q.status !== "open" && q.answeredAt !== null)
				.slice(-8)
				.map((q) => ({ question: q.question, answer: answerText(q), byHuman: q.status === "answered" }));
			const input: ReviewLayerInput = {
				charter,
				milestone: current.def,
				milestonePosition: current.row.position + 1,
				milestoneCount: charter.milestones.length,
				checks,
				checkResults: (lastExec.checks ?? []).filter((r) => !waived.has(r.checkId)),
				handover: lastExec.handover,
				decisions: this.decisionLines(run.id),
				answeredQuestions,
				humanNotes: [...run.pendingNotes],
				diffStat,
				diff,
				diffTruncated,
			};
			const pipeline = this.runPipeline(run, charter);
			const node = slotNodeFromPipeline(pipeline, "review");
			const usageTotals = tokenTotals(iterations);
			const wallMs = activeWallClockMs(iterations, now);
			const risk: AutoRiskProfile = classifyRisk({
				diffLines: lineStats.diffLines,
				filesTouched: lineStats.filesTouched,
				checksFailing: (lastExec.checks ?? []).filter((r) => !r.ok).length,
				priorNotMet: current.row.audits,
				attempts: execAttempts,
				milestoneIndex: current.row.position + 1,
				milestoneCount: charter.milestones.length,
				budgetUsedPct: Math.max(
					usageTotals.total / Math.max(1, charter.budget.maxTokens),
					wallMs / Math.max(1, charter.budget.maxWallClockMin * 60_000),
				),
			});
			let finalVerdict: AutoAuditResult;
			try {
				const result = await this.layers.runSlot({
					runId: run.id,
					iterationIdx: idx,
					slotId: "review",
					contract: "review",
					node,
					input,
					usage,
					signal: control.abort.signal,
					root,
					workspace: shadowWorkspace,
					role: "auditor",
					timeoutMs: auditTimeoutMs,
					timeoutWarning: "",
					risk,
					tokenBudget: { limit: charter.budget.maxTokens, alreadyUsed: usageTotals.total },
					resolveModel: (explicit) => this.resolveModel(run, charter, "auditor", explicit),
					extractContext: {},
					handlers: {
						runChecks: async () => {
							try {
								const out = await this.runAuthoritativeTreeChecks({
									run,
									charter,
									checks,
									iterationIdx: idx,
									cacheScope: `review-${idx}-${Date.now()}`,
									treeish: "HEAD",
									enforceAcceptance: true,
									signal: control.abort.signal,
								});
								return formatCheckStateLines(checks, out.results, run.baseline).join("\n");
							} catch (error) {
								if (error instanceof AcceptanceViolationError) return `宿主检查未运行：${error.message}`;
								throw error;
							}
						},
					},
					validateExtracted: async (value) => {
						const verdict = value as AutoAuditResult;
						const diffFiles = await gitDiffFiles(root, from).catch(() => []);
						const resolved = await resolveReviewAnchors(verdict, {
							root,
							charter,
							diffFiles,
							hasSession: (sid) => Boolean(store.getSession(sid)),
						});
						if (resolved.failures.length > 0) {
							return { ok: false, reason: `证据锚点无法解析：${resolved.failures.slice(0, 6).join("；")}（请改用真实存在的 文件:行 / check:<id> / commit:<sha> / diff:<path> / session:<id>）` };
						}
						// Tracked charters: not_met concerns must map to a registered acceptance item / check / constraint;
						// the auditor cannot invent new prose criteria mid-stage.
						const acceptanceIds = new Set((current.def.acceptance ?? []).map((a) => a.id));
						if (verdict.verdict === "not_met" && acceptanceIds.size > 0) {
							const checkIds = new Set(checks.map((c) => c.id));
							const bad = verdict.concerns.filter((c) => {
								const aid = c.acceptanceId?.trim();
								if (aid) return !acceptanceIds.has(aid);
								const ev = c.evidence.trim();
								if (checkIds.has(ev) || /^check:/.test(ev)) return false;
								if (/约束|constraint/i.test(c.item)) return false;
								return true;
							});
							if (bad.length > 0) {
								return {
									ok: false,
									reason: `not_met 的 concern 必须映射到本阶段验收项（acceptanceId ∈ ${[...acceptanceIds].join("/")}）或已登记检查/约束；请补充 acceptanceId 或改判 needs_human：${bad.map((b) => b.item).join("；").slice(0, 300)}`,
								};
							}
						}
						lastResolvedAnchors = resolved.anchors;
						return { ok: true };
					},
					onSessionStart: ({ sessionId, role, model, startedAt }) => {
						row.sessionId = sessionId;
						store.saveIteration(row);
						this.startSession(run.id, idx, role, sessionId, model, startedAt);
					},
					onSessionEnd: ({ sessionId, role, model, result: sessionResult, startedAt }) =>
						this.saveSession(run.id, idx, role, sessionId, model, sessionResult, startedAt),
					now: () => this.now(),
				});
				row.sessionId = result.sessionIds.at(-1) ?? row.sessionId;
				finalVerdict = result.skipped
					? { verdict: "met", concerns: [], outOfScope: [], summary: "已跳过模型审阅（层编排配置为 skip）", skipped: true }
					: (result.value as AutoAuditResult);
			} catch (error) {
				if (!(error instanceof LayerNodeError)) throw error;
				row.sessionId = error.info.sessionId ?? row.sessionId;
				finalVerdict = {
					verdict: "needs_human",
					concerns: [
						{
							item: `审计未产出有效判定：${clipText(error.message, 400)}`,
							evidence: `session:${error.info.sessionId ?? "unknown"}`,
						},
					],
					outOfScope: [],
					summary: "审计未产出有效判定，交给人工裁决",
				};
			}
			row.tokens = { ...usage };
			row.anchors = lastResolvedAnchors;
			const finishedAt = this.now();
			Object.assign(row, { audit: finalVerdict, status: "done", finishedAt });
			store.saveIteration(row);
			this.publish(run.id);

			if (finalVerdict.verdict === "met") return await this.completeMilestone(run, current);
			if (finalVerdict.verdict === "not_met") {
				current.row.audits += 1;
				store.saveMilestone(current.row, finishedAt);
				if (current.row.audits >= charter.budget.maxAuditsPerMilestone) {
					const lastChecksById = new Map((lastExec.checks ?? []).map((r) => [r.checkId, r]));
					const unmetAcceptance = (current.def.acceptance ?? [])
						.filter((a) => !a.reviewOnly && a.checks.some((id) => lastChecksById.get(id)?.ok !== true))
						.map((a) => `${a.id}（${a.checks.join(", ")}）`);
					const concernLines = finalVerdict.concerns.slice(0, 4).map((c) => `- ${c.acceptanceId ? `[${c.acceptanceId}] ` : ""}${c.item}（证据：${c.evidence}）`);
					const extra = [
						unmetAcceptance.length > 0 ? `未满足验收项：${unmetAcceptance.join("、")}` : "",
						concernLines.length > 0 ? `审计意见：\n${concernLines.join("\n")}` : "",
					]
						.filter(Boolean)
						.join("\n");
					const amendment = this.buildAuditAmendment(charter, finalVerdict);
					this.askAndPause(
						run,
						current.def.id,
						idx,
						{
							question: `阶段「${current.def.title}」已累计 ${current.row.audits} 次审计未通过（上限 ${charter.budget.maxAuditsPerMilestone}）。最近一次意见：${finalVerdict.summary}${extra ? `\n${extra}` : ""}${amendment ? `\n\n审计提出章程修订建议：${amendment.summary}（可一键采纳）` : ""}\n\n选择「继续迭代」会把最近审计意见继续带给下一轮执行者并重置本阶段计数；如审计指出的是章程/判据问题，可采纳修订或先编辑章程再继续。`,
							options: [
								{ id: "continue", label: "继续迭代（携带审计意见并重置计数）", reversible: true },
								...(amendment
									? [
											{
												id: "apply_amendment",
												label: `采纳审计修订并继续（${amendment.summary}）`,
												description: "按审计建议更新章程检查/约束（charterRev+1），重置本阶段审计计数后继续迭代",
												reversible: true,
											},
										]
									: []),
								{ id: "stop", label: "停止运行", reversible: false },
							],
							blocking: true,
						},
						{
							kind: "audit_exhausted",
							milestoneId: current.def.id,
							unmetAcceptance,
							concerns: finalVerdict.concerns.slice(0, 8),
							...(amendment ? { amendment } : {}),
						},
						"audit_exhausted",
						finalVerdict.summary,
					);
					return "stop";
				}
				return "continue";
			}
			const needsHumanAmendment = this.buildAuditAmendment(charter, finalVerdict);
			this.askAndPause(
				run,
				current.def.id,
				idx,
				{
					question: `阶段「${current.def.title}」审计需要人工裁决：${finalVerdict.summary}\n${finalVerdict.concerns.map((c) => `- ${c.acceptanceId ? `[${c.acceptanceId}] ` : ""}${c.item}（证据：${c.evidence}）`).join("\n")}${needsHumanAmendment ? `\n\n审计提出章程修订建议：${needsHumanAmendment.summary}（可一键采纳）` : ""}`,
					options: [
						{ id: "continue", label: "继续迭代（把审计意见交给执行者）", reversible: true },
						...(needsHumanAmendment
							? [
									{
										id: "apply_amendment",
										label: `采纳审计修订并继续（${needsHumanAmendment.summary}）`,
										description: "按审计建议更新章程检查/约束（charterRev+1）后继续迭代",
										reversible: true,
									},
								]
							: []),
						{ id: "accept_milestone", label: "接受并标记该阶段完成", reversible: false },
						{ id: "stop", label: "停止运行", reversible: false },
					],
					blocking: true,
				},
				{
					kind: "audit_needs_human",
					milestoneId: current.def.id,
					...(needsHumanAmendment ? { amendment: needsHumanAmendment } : {}),
				},
				"audit_needs_human",
				finalVerdict.summary,
			);
			return "stop";
		} catch (error) {
			row.tokens = { ...usage };
			row.finishedAt = this.now();
			if (error instanceof LayerAbortError) {
				if (error.kind === "budget") {
					row.status = "failed";
					row.error = error.message;
					store.saveIteration(row);
					this.publish(run.id);
					this.pauseForBudget(run, error.message);
					return "stop";
				}
				row.status = "aborted";
				if (control.cancelRequested && !this.shuttingDown) {
					row.error = "已取消";
					store.saveIteration(row);
					await this.finishCancelled(run);
					return "stop";
				}
				if (this.shuttingDown) {
					row.error = "服务关闭中断";
					store.saveIteration(row);
					this.publish(run.id);
					return "stop";
				}
				if (control.pauseRequested) {
					row.error = "用户暂停";
					store.saveIteration(row);
					await this.finishUserPaused(run);
					return "stop";
				}
				row.error = error.message;
				store.saveIteration(row);
				this.publish(run.id);
				return "stop";
			}
			if (row.status === "running") {
				row.status = "failed";
				row.error = errorMessage(error).slice(0, 2000);
				store.saveIteration(row);
				this.publish(run.id);
			}
			throw error;
		}
	}

	private async completeMilestone(
		run: AutoRunRow,
		current: { def: AutoCharter["milestones"][number]; row: AutoMilestoneRow },
	): Promise<StepOutcome> {
		const { store } = this.deps;
		const root = run.shadowPath!;
		const now = this.now();
		const charter = store.charterOf(run)!;
		const head = await gitHead(root);
		for (const checkId of current.def.checks) {
			const check = requireCheck(charter, checkId);
			if ((check.freeze ?? "immutable") !== "immutable") continue;
			for (const path of checkFilePaths(check)) {
				const hash = await hashFile(root, path);
				if (hash) store.upsertFrozen(run.id, path, hash, head, now);
			}
		}
		current.row.status = "done";
		current.row.doneCommit = head;
		store.saveMilestone(current.row, now);
		try {
			await tagShadow(root, `milestone-${current.def.id}`);
		} catch {}
		this.publish(run.id);
		const hasRemaining = charter.milestones.some((m) => {
			const row = store.getMilestone(run.id, m.id);
			return row !== null && row.status !== "done";
		});
		if ((current.def.review ?? "auto") === "ask" && hasRemaining) {
			// `review: "ask"` needs an explicit human decision: surface a real blocking question card instead of a
			// bare `needs_input` state with nothing to answer (the UI would show "等待你回答问题" with no card).
			const defs = charter.milestones;
			const next = defs[defs.findIndex((m) => m.id === current.def.id) + 1];
			const lastIter = store.listIterations(run.id).at(-1);
			Object.assign(run, { currentMilestone: current.def.id });
			this.askAndPause(
				run,
				current.def.id,
				lastIter?.idx ?? null,
				{
					question: `阶段 ${current.def.id}「${current.def.title}」已完成（审计 met，验收检查文件已冻结）。是否继续下一阶段${next ? ` ${next.id}「${next.title}」` : ""}？`,
					options: [
						{
							id: "continue",
							label: "确认并继续下一阶段",
							description: "按章程进入下一阶段；本阶段已冻结的验收检查不会被改动",
							reversible: false,
						},
						{ id: "stop", label: "停止运行", description: "停止后续阶段；已完成的阶段保持完成", reversible: false },
					],
					blocking: true,
				},
				{ kind: "confirm_milestone", milestoneId: current.def.id },
				"confirm_milestone",
			);
			return "stop";
		}
		return "continue";
	}

	// ---- final gates ----

	private async finalize(run: AutoRunRow, charter: AutoCharter, control: RunControl): Promise<StepOutcome> {
		const { store } = this.deps;
		const root = run.shadowPath!;
		run.phase = "final_gates";
		store.saveRun(run);
		const plan = compileExecutionPlan(charter, this.waivedPreflightCheckIds(run.id));
		const waived = new Set(plan.waivedChecks);
		const doneChecksSpec = plan.doneChecks.map((id) => requireCheck(charter, id));
		const policy = (await this.autoSettings()).deliveryPolicy;
		const stabilityRuns = policy.stabilityRuns;
		const envResult = await this.prepareEnv((await this.deps.workspaces.getRecord(run.workspaceId)).path);
		let doneResults: AutoCheckResult[] = [];
		const repeatResults: AutoCheckResult[][] = [];
		const flaky: string[] = [];
		try {
			for (let repeat = 0; repeat < stabilityRuns; repeat++) {
				const out = await this.runAuthoritativeTreeChecks({
					run,
					charter,
					checks: doneChecksSpec,
					iterationIdx: -1,
					cacheScope: `final-r${repeat}`,
					treeish: "HEAD",
					enforceAcceptance: true,
					signal: control.abort.signal,
					env: envResult.env,
				});
				repeatResults.push(out.results);
				doneResults = out.results;
			}
		} catch (error) {
			if (error instanceof AcceptanceViolationError) {
				const last = store.listIterations(run.id).at(-1);
				return await this.pauseForAcceptanceViolation(run, charter, null, last?.idx ?? -1, error);
			}
			throw error;
		}
		if (control.cancelRequested || control.pauseRequested || this.shuttingDown) return "stop";
		for (const check of doneChecksSpec) {
			const statuses = repeatResults.map((results) => results.find((r) => r.checkId === check.id)?.ok ?? null);
			if (statuses.some((s) => s === null)) continue;
			if (new Set(statuses).size > 1) flaky.push(check.id);
		}
		const aggregated: AutoCheckResult[] = doneResults.map((result) => {
			const allOk = repeatResults.every((results) => results.find((r) => r.checkId === result.checkId)?.ok === true);
			return { ...result, ok: allOk && !flaky.includes(result.checkId) };
		});
		doneResults = aggregated;
		Object.assign(run, { finalChecks: doneResults, updatedAt: this.now() });
		store.saveRun(run);

		if (doneResults.some((r) => !r.ok)) {
			const failedResults = doneResults.filter((r) => !r.ok);
			const floored = failedResults.some((r) => flaky.includes(r.checkId));
			const failedText = failedResults.map((r) => `${r.checkId}（${flaky.includes(r.checkId) ? "重复运行不一致（flaky-unconfirmed）" : r.summary}）`).join("；");
			if (run.finalAttempts < MAX_FINAL_ATTEMPTS && !floored) {
				const outcome = await this.runClosureIteration(run, charter, doneChecksSpec, doneResults, control);
				return outcome === "continue" ? "continue" : "stop";
			}
			const detail = failedResults
				.map((r) => `[${r.checkId}] ${r.summary}${r.output ? `\n${clipText(r.output, 1200)}` : ""}`)
				.join("\n\n");
			const last = store.listIterations(run.id).at(-1);
			this.askAndPause(
				run,
				null,
				last?.idx ?? null,
				{
					question: `${floored ? "最终验收检查重复运行不一致（flaky-unconfirmed）" : `最终验收检查在 ${MAX_FINAL_ATTEMPTS} 轮收口迭代后仍未全部通过`}：${failedText}。\n\n${clipText(detail, 1200)}\n\n可以继续让执行者再试（重置自动收口次数），或停止运行。`,
					options: [
						{ id: "continue", label: "继续收口迭代（重置自动收口次数）", reversible: true },
						{ id: "stop", label: "停止运行", reversible: false },
					],
					blocking: true,
				},
				{ kind: "final_checks", afterIdx: last?.idx ?? -1, flaky },
				"final_checks",
				`最终验收检查未全部通过：${failedText}`,
			);
			return "stop";
		}

		const proofs = await this.runMutationProofs(run, charter, doneChecksSpec, control);
		if (proofs === "stop") return "stop";

		const auditOutcome = await this.runFinalAudit(run, charter, doneResults, control);
		if (auditOutcome === "stop") return "stop";

		return await this.buildAndVerifyDelivery(run, charter, control);
	}

	/** Build the immutable artifact, run clean-room verification + assurance, persist manifest; no real workspace writes. */
	private async buildAndVerifyDelivery(run: AutoRunRow, charter: AutoCharter, control: RunControl): Promise<StepOutcome> {
		const { store } = this.deps;
		const root = run.shadowPath!;
		const auto = await this.autoSettings();
		const policy = auto.deliveryPolicy;
		const plan = compileExecutionPlan(charter, this.waivedPreflightCheckIds(run.id));
		const waived = new Set(plan.waivedChecks);
		const ws = await this.deps.workspaces.getRecord(run.workspaceId);
		const now = this.now();
		run.phase = "artifact";
		store.saveRun(run);
		this.publish(run.id);
		const deliveryId = newId("dlv");
		const built = await createDeliveryArtifact({
			store,
			dataDir: this.deps.dataDir,
			runId: run.id,
			run,
			charter,
			shadowRoot: root,
			workspaceRoot: ws.path,
			policy,
			deliveryId,
			now,
		});
		if (!built.ok) {
			const last = store.listIterations(run.id).at(-1);
			appendAutoEvent(store, { runId: run.id, actor: "host", type: "delivery_artifact_failed", data: { error: built.error }, at: now });
			this.askAndPause(
				run,
				null,
				last?.idx ?? null,
				{
					question: `无法生成不可变交付工件：${built.error}。可以继续迭代修复（例如清理影子脏改动）或停止运行。`,
					options: [
						{ id: "continue", label: "继续迭代", reversible: true },
						{ id: "stop", label: "停止运行", reversible: false },
					],
					blocking: true,
				},
				{ kind: "delivery_blocked", stage: "artifact" },
				"delivery_blocked",
				`交付工件生成失败：${built.error}`,
			);
			return "stop";
		}
		let delivery = built.delivery;
		run.phase = "clean_room";
		run.deliveryJson = JSON.stringify(toDeliverySummary(delivery));
		run.updatedAt = this.now();
		store.saveRun(run);
		appendAutoEvent(store, { runId: run.id, actor: "host", type: "artifact_built", data: { deliveryId, resultTree: delivery.artifact.resultTree, risk: delivery.risk.level }, at: this.now() });
		this.publish(run.id);

		const envResult = await this.prepareEnv(ws.path);
		const clean = await runCleanRoomVerification({
			store,
			dataDir: this.deps.dataDir,
			runId: run.id,
			charter,
			delivery,
			shadowRoot: root,
			env: envResult.env,
			environmentBlockedReason: envResult.reason,
			stabilityRuns: policy.stabilityRuns,
			checkIds: plan.cleanRoomChecks,
			skipCheckIds: [...waived],
			timeoutMs: this.timeoutOverrides.checkMs ?? Math.max(10, auto.checkTimeoutSec) * 1000,
			sandboxMode: currentSandboxMode(),
			now: () => this.now(),
			signal: control.abort.signal,
		});
		if (control.cancelRequested || control.pauseRequested || this.shuttingDown) return "stop";

		const verifiedAt = this.now();
		if (!clean.ok) {
			delivery = {
				...delivery,
				status: clean.environmentBlocked ? "environment_blocked" : "not_verified",
				assurance: null,
				caveats: [],
				reasons: [clean.reason ?? (clean.environmentBlocked ? "只读依赖/沙箱环境无法准备" : "clean room 验证未通过")],
				verifiedAt: null,
			};
			store.saveDelivery(delivery);
			run.finalChecks = clean.results.length > 0 ? clean.results : run.finalChecks;
			run.deliveryJson = JSON.stringify(toDeliverySummary(delivery));
			run.updatedAt = this.now();
			store.saveRun(run);
			appendAutoEvent(store, {
				runId: run.id,
				actor: "host",
				type: clean.environmentBlocked ? "delivery_environment_blocked" : "delivery_not_verified",
				data: { deliveryId, reason: clean.reason ?? null, verificationId: clean.record.id },
				at: verifiedAt,
			});
			this.publish(run.id);
			const last = store.listIterations(run.id).at(-1);
			this.askAndPause(
				run,
				null,
				last?.idx ?? null,
				{
					question: `${clean.environmentBlocked ? "环境阻塞（environment_blocked）" : "clean room 验证未通过（not_verified）"}：${clean.reason ?? "未知原因"}。\n可以继续迭代修复/重新验证，或停止运行。真实工作区尚未被写入。`,
					options: [
						{ id: "continue", label: "继续迭代/重新验证", reversible: true },
						{ id: "stop", label: "停止运行", reversible: false },
					],
					blocking: true,
				},
				{ kind: "delivery_blocked", deliveryId, stage: "clean_room" },
				"delivery_blocked",
				`${clean.environmentBlocked ? "environment_blocked" : "not_verified"}：${clean.reason ?? ""}`,
			);
			return "stop";
		}

		const finalResults = clean.results;
		run.finalChecks = finalResults;
		store.saveRun(run);
		const baseline = run.baseline ?? [];
		const classification = classifyChecks(charter.checks, finalResults, baseline);
		const matrix = buildAcceptanceMatrix(charter, finalResults, baseline);
		const resultById = new Map(finalResults.map((r) => [r.checkId, r]));
		const doneChecksOk = plan.doneChecks.every((id) => resultById.get(id)?.ok === true);
		const cleanRoomSet = new Set(plan.cleanRoomChecks);
		const regressionChecksOk = charter.checks.every((c) => !cleanRoomSet.has(c.id) || classification[c.id] !== "regression" || resultById.get(c.id)?.ok === true);
		const iterations = store.listIterations(run.id);
		const audits = iterations.filter((i) => i.role === "auditor" && i.audit);
		const latestMilestoneAudit = new Map<string, AutoIterationRow>();
		for (const it of audits) if (it.milestoneId !== null) latestMilestoneAudit.set(it.milestoneId, it);
		const finalAuditIter = audits.filter((i) => i.milestoneId === null).at(-1);
		const skippedReview = [...latestMilestoneAudit.values()].some((i) => i.audit?.skipped === true);
		const skippedFinalReview = !finalAuditIter || finalAuditIter.audit?.skipped === true;
		const unresolvedReview =
			[...latestMilestoneAudit.values()].some((i) => i.audit && i.audit.verdict !== "met" && i.audit.skipped !== true) ||
			Boolean(finalAuditIter?.audit && finalAuditIter.audit.verdict !== "met" && finalAuditIter.audit.skipped !== true);
		const acceptedWeak = store.listEvidence(run.id, "mutation_accept").length > 0;
		const acceptedGap = store.listEvents(run.id).some((e) => e.type === "acceptance_gap_accepted");
		const doneCmdIds = plan.doneChecks.filter((id) => {
			const check = charter.checks.find((c) => c.id === id);
			return Boolean(check && check.cmd);
		});
		const provenIds = new Set<string>();
		for (const ev of store.listEvidence(run.id, "mutation")) {
			const meta = ev.meta as { checkId?: string; status?: string };
			if (meta.checkId && meta.status === "proven") provenIds.add(meta.checkId);
		}
		for (const ev of store.listEvidence(run.id, "mutation_accept")) provenIds.add(ev.checkId);
		const mutationRequired = policy.mutationProofMode === "always" || (policy.mutationProofMode === "risk" && (delivery.risk.level === "high" || delivery.risk.level === "critical"));
		const mutationProven = doneCmdIds.length === 0 ? true : doneCmdIds.every((id) => provenIds.has(id));
		const tracked = Boolean(charter.requirements && charter.milestones.some((m) => (m.acceptance?.length ?? 0) > 0));
		const reviewOnChangePaths = new Set<string>();
		for (const check of charter.checks) {
			if ((check.freeze ?? "immutable") === "immutable") continue;
			for (const path of checkFilePaths(check)) reviewOnChangePaths.add(path);
		}
		const changedReviewOnChange = (delivery.artifact.changedFiles ?? []).map((f) => f.path).filter((p) => reviewOnChangePaths.has(p));
		const assuranceInput: AssuranceInput = {
			cleanRoomOk: clean.ok,
			stable: clean.stable,
			sandboxMode: clean.record.sandboxMode,
			risk: delivery.risk,
			tracked,
			matrix,
			doneChecksOk,
			regressionChecksOk,
			unresolvedReview,
			skippedReview,
			skippedFinalReview,
			acceptedWeak,
			acceptedGap,
			mutationRequired,
			mutationProven,
			waivedChecks: [...waived],
			reviewOnChangeChanged: changedReviewOnChange,
			policy,
		};
		const assurance = computeAssurance(assuranceInput);
		delivery = {
			...delivery,
			status: assurance.status,
			assurance: assurance.assurance,
			caveats: assurance.caveats,
			reasons: assurance.reasons,
			verifiedAt: assurance.assurance ? verifiedAt : null,
		};
		store.saveDelivery(delivery);
		if (assurance.status === "verified" || assurance.status === "verified_with_caveats") {
			delivery = await buildAndStoreDeliveryManifest({
				store,
				dataDir: this.deps.dataDir,
				run,
				charter,
				delivery,
				verification: clean.record,
				now: verifiedAt,
			});
			Object.assign(run, {
				status: "done",
				phase: null,
				pauseReason: null,
				error: null,
				finalChecks: finalResults,
				deliveryJson: JSON.stringify(toDeliverySummary(delivery)),
				updatedAt: verifiedAt,
				finishedAt: verifiedAt,
			});
			store.saveRun(run);
			appendAutoEvent(store, {
				runId: run.id,
				actor: "host",
				type: "delivery_verified",
				data: { deliveryId, status: delivery.status, assurance: delivery.assurance, risk: delivery.risk.level, caveats: delivery.caveats, manifestSha256: delivery.manifestSha256 },
				at: verifiedAt,
			});
			this.publish(run.id);
			return "stop";
		}
		run.finalChecks = finalResults;
		run.deliveryJson = JSON.stringify(toDeliverySummary(delivery));
		run.updatedAt = verifiedAt;
		store.saveRun(run);
		appendAutoEvent(store, { runId: run.id, actor: "host", type: "delivery_not_verified", data: { deliveryId, reasons: assurance.reasons, verificationId: clean.record.id }, at: verifiedAt });
		this.publish(run.id);
		const last = store.listIterations(run.id).at(-1);
		this.askAndPause(
			run,
			null,
			last?.idx ?? null,
			{
				question: `clean room 已运行，但交付未达到 verified：${assurance.reasons.join("；") || "存在未满足条件"}。\n可以继续迭代/重新验证，或停止运行。真实工作区尚未被写入。`,
				options: [
					{ id: "continue", label: "继续迭代/重新验证", reversible: true },
					{ id: "stop", label: "停止运行", reversible: false },
				],
				blocking: true,
			},
			{ kind: "delivery_blocked", deliveryId, stage: "assurance" },
			"delivery_blocked",
			`交付未达到 verified：${assurance.reasons.join("；")}`,
		);
		return "stop";
	}

	private async runClosureIteration(
		run: AutoRunRow,
		charter: AutoCharter,
		doneChecksSpec: AutoCheck[],
		doneResults: AutoCheckResult[],
		control: RunControl,
	): Promise<StepOutcome> {
		const { store } = this.deps;
		const root = run.shadowPath!;
		const now = this.now();
		const idx = store.nextIterationIndex(run.id);
		const sessionId = newId("autos");
		const row: AutoIterationRow = {
			runId: run.id,
			idx,
			role: "executor",
			milestoneId: null,
			sessionId,
			status: "running",
			handover: null,
			commitSha: null,
			checks: null,
			audit: null,
			tokens: null,
			error: null,
			startedAt: now,
			finishedAt: null,
		};
		store.insertIteration(row);
		const notes = [...run.pendingNotes];
		Object.assign(run, { finalAttempts: run.finalAttempts + 1, pendingNotes: [], updatedAt: now });
		store.saveRun(run);
		this.publish(run.id);

		let captured: AutoHandover | null = null;
		const handlers: AutoToolHandlers = {
			finish: async (h) => {
				captured = h;
				row.handover = h;
				store.saveIteration(row);
				this.publish(run.id);
				return "Handover recorded. The host will commit your work and re-run the final acceptance checks.";
			},
			ask: async (draft) => {
				for (const option of draft.options) {
					if (!option.checkChange) continue;
					const applied = applyCheckChangeValidated(charter, option.checkChange);
					if (!applied.ok) {
						return `Question not recorded: option "${option.id}" 的 checkChange 无效：${applied.errors.slice(0, 4).join("；")}。请修正后重新调用 raise_question。`;
					}
				}
				this.createQuestion(run.id, null, idx, draft, {});
				return draft.blocking
					? "Question recorded (blocking). The run will pause for the human after this iteration."
					: `Question recorded. Continuing with default option "${draft.defaultOptionId}".`;
			},
			runChecks: async () => {
				const results = await this.runChecksOn(run.id, root, doneChecksSpec, idx, control.abort.signal);
				return formatCheckStateLines(doneChecksSpec, results, run.baseline).join("\n");
			},
		};
		try {
			const auto = await this.autoSettings();
			const iterationTimeoutMs = iterationTimeoutMsOf(charter, auto.iterationTimeoutMin);
			const iterationTimeoutMin = Math.round(iterationTimeoutMs / 60_000);
			const pipeline = this.runPipeline(run, charter);
			const closureNode = slotNodeFromPipeline(pipeline, "executor");
			const closureThinking = (closureNode.kind === "model" ? closureNode.thinkingLevel : undefined) ?? run.thinkingLevel;
			const modelRef = await this.resolveModel(run, charter, "executor", closureNode.kind === "model" ? closureNode.model : undefined);
			const ws = await this.deps.workspaces.getRecord(run.workspaceId);
			const prompt = buildExecutorPrompt({
				charter,
				milestone: null,
				milestonePosition: 0,
				milestoneCount: charter.milestones.length,
				checks: doneChecksSpec,
				latestChecks: doneResults,
				baseline: run.baseline,
				handover: store.latestHandover(run.id),
				decisions: this.decisionLines(run.id),
				humanNotes: notes,
				recentCommits: await gitLog(root, "baseline", 6).catch(() => []),
				lastError: null,
				frozenPaths: [
					...new Set([
						...store.listAcceptanceFiles(run.id).map((f) => f.path),
						...store.listFrozen(run.id).map((f) => f.path),
					]),
				].sort(),
				iterationInMilestone: 1,
				maxIterationsInMilestone: 1,
				iterationTimeoutMin,
				finalClosure: true,
			});
			this.startSession(run.id, idx, "executor", sessionId, modelRef.id, now);
			const result = await this.deps.sessions.run({
				sessionId,
				runId: run.id,
				role: "executor",
				model: modelRef,
				...(closureThinking ? { thinkingLevel: closureThinking as ThinkingLevel } : {}),
				root,
				workspace: this.shadowWorkspaceRecord(ws, root),
				prompt,
				handlers,
				timeoutMs: iterationTimeoutMs,
				timeoutWarning: EXECUTOR_TIMEOUT_WARNING,
				signal: control.abort.signal,
			});
			row.tokens = result.usage;
			this.saveSession(run.id, idx, "executor", sessionId, modelRef.id, result, now);
			if (control.cancelRequested && !this.shuttingDown) {
				row.status = "aborted";
				row.error = "已取消";
				row.commitSha = await this.wipCommit(root, `wip: iter ${idx} cancelled`);
				row.finishedAt = this.now();
				store.saveIteration(row);
				await this.finishCancelled(run);
				return "stop";
			}
			if (this.shuttingDown) {
				row.status = "aborted";
				row.error = "服务关闭中断";
				row.commitSha = await this.wipCommit(root, `wip: iter ${idx} interrupted by shutdown`);
				row.finishedAt = this.now();
				store.saveIteration(row);
				this.publish(run.id);
				return "stop";
			}
			if (control.pauseRequested) {
				row.status = "aborted";
				row.error = "用户暂停";
				row.commitSha = await this.wipCommit(root, `wip: iter ${idx} paused by user`);
				row.finishedAt = this.now();
				store.saveIteration(row);
				await this.finishUserPaused(run);
				return "stop";
			}
			if (!result.ok) {
				row.status = result.timedOut ? "aborted" : "failed";
				row.error = result.timedOut
					? `收口迭代超过单轮时间上限（${iterationTimeoutMin} 分钟）被中止；未完成改动已保存为 wip 提交`
					: result.error ?? "收口迭代失败";
				row.commitSha = await this.wipCommit(root, `wip: iter ${idx} interrupted`);
				row.finishedAt = this.now();
				store.saveIteration(row);
				this.publish(run.id);
				return "continue";
			}
			const handover =
				captured ??
				normalizeHandover({ status: "continue", summary: clipText(result.finalText, 500) || "收口迭代结束", decisions: [], nextSteps: [] }, "executor")!;
			row.handover = handover;
			row.commitSha = (await commitShadow(root, `iter ${idx} [final]: ${clipText(handover.summary, 60)}`)).sha;
			const checks = await this.runChecksOn(run.id, root, doneChecksSpec, idx, control.abort.signal);
			row.checks = checks;
			row.status = "done";
			row.finishedAt = this.now();
			store.saveIteration(row);
			this.publish(run.id);
			return "continue";
		} catch (error) {
			if (row.status === "running") {
				row.status = "failed";
				row.error = clipText(`内部错误：${errorMessage(error)}`, 2000);
				row.commitSha = (await this.wipCommit(root, `wip: closure iter ${idx} interrupted`)) ?? row.commitSha;
				row.finishedAt = this.now();
				store.saveIteration(row);
				this.publish(run.id);
			}
			return "continue";
		}
	}

	private async runMutationProofs(
		run: AutoRunRow,
		charter: AutoCharter,
		doneChecksSpec: AutoCheck[],
		control: RunControl,
	): Promise<"continue" | "stop"> {
		const { store } = this.deps;
		const root = run.shadowPath!;
		const baselineById = new Map((run.baseline ?? []).map((r) => [r.checkId, r]));
		const plan = compileExecutionPlan(charter, this.waivedPreflightCheckIds(run.id));
		// Mutation policy is resolved in the compiled execution plan + runtime baseline: structural/metric/expect
		// checks and baseline-green regression guards are skipped deterministically (no human question).
		const cmdChecks = doneChecksSpec.filter(
			(c) =>
				Boolean(c.cmd) &&
				!c.expect &&
				plan.checks[c.id]?.mutationPolicy !== "skip" &&
				mutationPolicyOf(c, baselineById.get(c.id)?.ok) !== "skip",
		);
		if (cmdChecks.length === 0) return "continue";
		const accepted = new Set(store.listEvidence(run.id, "mutation_accept").map((e) => e.checkId));
		const prior = new Map<string, string>();
		for (const e of store.listEvidence(run.id, "mutation")) {
			const meta = e.meta as { checkId?: string; status?: string };
			if (meta.checkId && meta.status) prior.set(meta.checkId, meta.status);
		}
		const changed = await gitDiffFiles(root, "baseline");
		const implFiles = changed.filter(
			(f) => !/\.(test|spec)\.[cm]?[jt]sx?$/i.test(f) && /\.(ts|tsx|js|jsx|mjs|cjs)$/i.test(f),
		);
		const frozenSet = new Set(store.listFrozen(run.id).map((f) => f.path));
		const lastIdx = Math.max(-1, ...store.listIterations(run.id).map((i) => i.idx));
		const weak: string[] = [];
		for (const check of cmdChecks) {
			if (control.cancelRequested || control.pauseRequested || this.shuttingDown) return "stop";
			if (accepted.has(check.id)) continue;
			if (prior.get(check.id) === "proven") continue;
			const runOne = async (): Promise<AutoCheckResult> => {
				const results = await this.runChecksOn(run.id, root, [check], lastIdx, undefined);
				return (
					results[0] ?? {
						checkId: check.id,
						ok: false,
						summary: "检查未运行",
						output: "",
						durationMs: 0,
						reason: "error" as const,
					}
				);
			};
			const proveOnce = () =>
				proveCheck({
					root,
					check,
					candidateFiles: implFiles,
					frozenFiles: frozenSet,
					baselineRef: "baseline",
					runCheck: runOne,
					maxMutations: 2,
				});
			let proof = await proveOnce();
			if (proof.status === "dirty") {
				// Self-heal inside the shadow only: reset tracked changes and retry once. If it is still dirty,
				// record the caveat and continue (never loop the same question to the human).
				await git(root, ["reset", "--hard", "HEAD"]).catch(() => {});
				proof = await proveOnce();
			}
			store.insertEvidence({
				runId: run.id,
				iterationIdx: lastIdx,
				checkId: check.id,
				kind: "mutation",
				content: JSON.stringify(proof),
				meta: { checkId: check.id, status: proof.status, detail: proof.detail },
				now: this.now(),
			});
			this.publish(run.id);
			if (proof.status === "dirty") {
				appendAutoEvent(store, { runId: run.id, actor: "host", type: "mutation_dirty_skipped", data: { checkId: check.id, detail: proof.detail }, at: this.now() });
				continue;
			}
			if (proof.status === "too_weak") weak.push(check.id);
		}
		if (control.cancelRequested || control.pauseRequested || this.shuttingDown) return "stop";
		if (weak.length > 0) {
			this.askAndPause(
				run,
				null,
				lastIdx >= 0 ? lastIdx : null,
				{
					question: `最终验收检查的反证未通过：${weak.join(", ")}。撤销本阶段实现后这些检查仍然通过，说明它们可能没有测到实现。建议修改章程中的检查后恢复运行，或接受为待复核的弱判据。`,
					options: [
						{ id: "accept", label: "接受并在报告中标记为待复核的弱判据", reversible: true },
						{ id: "stop", label: "停止运行", reversible: false },
					],
					blocking: true,
				},
				{ kind: "mutation_weak", checkIds: weak },
				"mutation_weak",
				`检查反证未通过：${weak.join(", ")}`,
			);
			return "stop";
		}
		return "continue";
	}

	private async runFinalAudit(
		run: AutoRunRow,
		charter: AutoCharter,
		doneResults: AutoCheckResult[],
		control: RunControl,
	): Promise<"continue" | "stop"> {
		const { store } = this.deps;
		const root = run.shadowPath!;
		const now = this.now();
		const plan = compileExecutionPlan(charter, this.waivedPreflightCheckIds(run.id));
		const waived = new Set(plan.waivedChecks);
		const iterations = store.listIterations(run.id);
		const idx = store.nextIterationIndex(run.id);
		const row: AutoIterationRow = {
			runId: run.id,
			idx,
			role: "auditor",
			milestoneId: null,
			sessionId: null,
			status: "running",
			handover: null,
			commitSha: null,
			checks: null,
			audit: null,
			tokens: null,
			error: null,
			startedAt: now,
			finishedAt: null,
		};
		store.insertIteration(row);
		this.publish(run.id);
		const usage: AutoIterationTokens = { input: 0, output: 0 };
		let finalResolvedAnchors: AutoReviewAnchor[] = [];
		try {
			const auditTimeoutMs = this.timeoutsFor(await this.autoSettings()).auditMs;
			const ws = await this.deps.workspaces.getRecord(run.workspaceId);
			const shadowWorkspace = this.shadowWorkspaceRecord(ws, root);
			const [diffStat, fullDiff, lineStats] = await Promise.all([
				gitDiffStat(root, "baseline"),
				gitDiff(root, "baseline"),
				gitDiffLineStats(root, "baseline"),
			]);
			const diffTruncated = fullDiff.length > MAX_DIFF_CHARS;
			const diff = diffTruncated ? fullDiff.slice(0, MAX_DIFF_CHARS) : fullDiff;
			const handovers = iterations
				.filter((i) => i.role === "executor" && i.handover)
				.map((i) => ({ milestoneId: i.milestoneId ?? "final", summary: i.handover!.summary }))
				.slice(-12);
			const answeredQuestions = store
				.listQuestions(run.id)
				.filter((q) => q.status !== "open" && q.answeredAt !== null)
				.slice(-12)
				.map((q) => ({ question: q.question, answer: answerText(q), byHuman: q.status === "answered" }));
			const input: ReviewLayerInput = {
				charter,
				milestone: null,
				milestonePosition: 0,
				milestoneCount: charter.milestones.length,
				checks: plan.doneChecks.map((id) => requireCheck(charter, id)),
				checkResults: doneResults,
				doneResults,
				decisions: this.decisionLines(run.id),
				answeredQuestions,
				humanNotes: [...run.pendingNotes],
				diffStat,
				diff,
				diffTruncated,
				finalAudit: true,
				allHandovers: handovers,
			};
			const pipeline = this.runPipeline(run, charter);
			const node = slotNodeFromPipeline(pipeline, "finalReview");
			const usageTotals = tokenTotals(iterations);
			const wallMs = activeWallClockMs(iterations, now);
			const risk: AutoRiskProfile = classifyRisk({
				diffLines: lineStats.diffLines,
				filesTouched: lineStats.filesTouched,
				checksFailing: doneResults.filter((r) => !r.ok).length,
				priorNotMet: iterations.filter((i) => i.role === "auditor" && i.milestoneId !== null && i.audit?.verdict === "not_met").length,
				attempts: iterations.filter((i) => i.role === "executor").length,
				milestoneIndex: charter.milestones.length,
				milestoneCount: charter.milestones.length,
				budgetUsedPct: Math.max(
					usageTotals.total / Math.max(1, charter.budget.maxTokens),
					wallMs / Math.max(1, charter.budget.maxWallClockMin * 60_000),
				),
			});
			try {
				const result = await this.layers.runSlot({
					runId: run.id,
					iterationIdx: idx,
					slotId: "finalReview",
					contract: "review",
					node,
					input,
					usage,
					signal: control.abort.signal,
					root,
					workspace: shadowWorkspace,
					role: "auditor",
					timeoutMs: auditTimeoutMs,
					timeoutWarning: "",
					risk,
					tokenBudget: { limit: charter.budget.maxTokens, alreadyUsed: usageTotals.total },
					resolveModel: (explicit) => this.resolveModel(run, charter, "auditor", explicit),
					extractContext: {},
					validateExtracted: async (value) => {
						const verdict = value as AutoAuditResult;
						const diffFiles = await gitDiffFiles(root, "baseline").catch(() => []);
						const resolved = await resolveReviewAnchors(verdict, {
							root,
							charter,
							diffFiles,
							hasSession: (sid) => Boolean(store.getSession(sid)),
						});
						if (resolved.failures.length > 0) {
							return { ok: false, reason: `证据锚点无法解析：${resolved.failures.slice(0, 6).join("；")}（请改用真实存在的 文件:行 / check:<id> / commit:<sha> / diff:<path> / session:<id>）` };
						}
						finalResolvedAnchors = resolved.anchors;
						return { ok: true };
					},
					handlers: {},
					onSessionStart: ({ sessionId, role, model, startedAt }) => {
						row.sessionId = sessionId;
						store.saveIteration(row);
						this.startSession(run.id, idx, role, sessionId, model, startedAt);
					},
					onSessionEnd: ({ sessionId, role, model, result: sessionResult, startedAt }) =>
						this.saveSession(run.id, idx, role, sessionId, model, sessionResult, startedAt),
					now: () => this.now(),
				});
				row.tokens = { ...usage };
				row.sessionId = result.sessionIds.at(-1) ?? row.sessionId;
				row.anchors = finalResolvedAnchors;
				row.audit = result.skipped
					? { verdict: "met", concerns: [], outOfScope: [], summary: "已跳过终局审阅（层编排配置为 skip）", skipped: true }
					: (result.value as AutoAuditResult);
				row.status = "done";
				row.finishedAt = this.now();
				store.saveIteration(row);
				this.publish(run.id);
			} catch (error) {
				row.tokens = { ...usage };
				row.finishedAt = this.now();
				if (error instanceof LayerAbortError) {
					if (error.kind === "budget") {
						row.status = "failed";
						row.error = error.message;
						store.saveIteration(row);
						this.publish(run.id);
						this.pauseForBudget(run, error.message);
						return "stop";
					}
					row.status = "aborted";
					row.error = control.cancelRequested
						? "已取消"
						: control.pauseRequested
							? "用户暂停"
							: this.shuttingDown
								? "服务关闭中断"
								: error.message;
					store.saveIteration(row);
					this.publish(run.id);
					return "stop";
				}
				if (error instanceof LayerNodeError) {
					row.sessionId = error.info.sessionId ?? row.sessionId;
					row.status = "failed";
					row.error = clipText(`终局审计失败：${errorMessage(error)}`, 2000);
					store.saveIteration(row);
					this.publish(run.id);
					return "continue";
				}
				throw error;
			}
		} catch (error) {
			row.tokens = { ...usage };
			row.status = "failed";
			row.error = errorMessage(error).slice(0, 2000);
			row.finishedAt = this.now();
			store.saveIteration(row);
			this.publish(run.id);
			return "continue";
		}
		return "continue";
	}
}

/** Re-exported for tests / service: validate a stored charter JSON string. */
export function parseStoredCharter(json: string | null): AutoCharter | null {
	if (!json) return null;
	try {
		const result = validateCharter(JSON.parse(json));
		return result.ok ? result.charter : null;
	} catch {
		return null;
	}
}

/** Unused import guard: keep the helper exported for services that need to know active shadow dirtiness. */
export async function shadowDirty(root: string): Promise<boolean> {
	try {
		return (await gitStatusPorcelain(root)).trim() !== "";
	} catch {
		return false;
	}
}
