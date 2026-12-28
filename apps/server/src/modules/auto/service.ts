import { existsSync } from "node:fs";
import type { AcpComponent } from "@app/acp";
import { deriveAutoNextGoal, normalizeAutoModelOverrides, normalizeAutoSettings } from "@app/protocol";
import type {
	AnswerAutoQuestionInput,
	AutoApplyInfo,
	AutoApplyPushInfo,
	AutoBudget,
	AutoCharter,
	AutoCheck,
	AutoDeliveryRecord,
	AutoSettings,
	AutoGoalSuggestion,
	AutoQuestion,
	AutoOutcomeInput,
	ChatMessage,
	ContentBlock,
	MessageEntry,
	AutoRun,
	AutoRunDetail,
	AutoSessionDetail,
	AutoSessionMessage,
	ConfirmAutoRunInput,
	CreateAutoRunInput,
	SuggestAutoGoalInput,
	ThinkingLevel,
} from "@app/protocol";
import type { CoreContentBlock, CoreMessage, ModelRef } from "@app/engine";
import type { AppDatabase } from "../../infra/db/database.js";
import { badRequest, describeError, HttpError, notFound } from "../../infra/errors.js";
import type { EventBus } from "../../infra/events.js";
import { newId } from "../../infra/ids.js";
import type { MagpieService } from "../magpie/index.js";
import type { SettingsService } from "../settings/index.js";
import type { WorkspaceService } from "../workspaces/index.js";
import { applyShadowToWorkspace, pushAppliedWorkspace, undoAppliedWorkspace } from "./io/apply.js";
import { AutoRunner, type AutoRunnerDeps } from "./io/loop.js";
import { messagesToView, AutoSessions, type AutoSessionDriver, type AutoSessionResult } from "./io/sessions.js";
import {
	commitShadow,
	discardShadowWorkspace,
	git,
	gitHead,
	gitRestoreFiles,
	hashFile,
	isShadowClean,
	shadowWorkDir,
	tagShadow,
} from "./io/shadow.js";
import { rm } from "node:fs/promises";
import { buildReport } from "./pure/report.js";
import { extractJsonObject } from "./pure/parse.js";
import { cleanModelSpec, resolveAutoModel } from "./pure/models.js";
import { buildGoalSuggestPrompt, GOAL_SUGGEST_CONTRACT } from "./pure/prompts.js";
import { activeWallClockMs, tokenTotals } from "./pure/decide.js";
import {
	autoBudgetDefaultsFromSettings,
	frozenCandidates,
	normalizeHandover,
	normalizeRelativePath,
	requireCheck,
} from "./pure/charter.js";
import { applyCheckChangeValidated, compileAutoPipeline, validateAutoCharter } from "./pure/layers.js";
import { sanitizeAutoNextSteps, stripAutoChainWrapper } from "@app/protocol";
import { reviewOnChangePaths, textRequiresEditingFrozen } from "./pure/consistency.js";
import { effectForOption } from "./pure/questions.js";
import { projectDecisions } from "./pure/decisions.js";
import { toCharterV3 } from "./pure/charter-v3.js";
import { buildAcceptanceMatrix, canAutoApply, classifyChecks, lintAcceptance } from "./pure/acceptance.js";
import { appendAutoEvent, autoChangedEvent } from "./io/events.js";
import {
	acceptTamperedFilesFromShadow,
	acceptanceBlobPath,
	restoreFrozenFilesFromHost,
	snapshotAcceptance,
} from "./io/acceptance.js";
import { latestCheckResults, toDeliveryRecord, toDeliverySummary } from "./io/delivery.js";
import {
	applyVerifiedDelivery,
	clearApplyJournal,
	readApplyJournal,
	recoverApplyJournal,
	undoVerifiedDelivery,
} from "./io/delivery-apply.js";
import { writeFile, readFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AutoStore, toAutoRun, type AutoQuestionRow, type AutoRunRow } from "./store.js";

export interface AutoServiceDeps {
	dataDir: string;
	db: AppDatabase;
	settings: SettingsService;
	workspaces: WorkspaceService;
	magpie: MagpieService;
	events: EventBus;
	/** Optional ACP component enabling `acp:<agent>` per-role models (draft / executor / auditor). */
	acp?: AcpComponent;
	/** Test seam: scripted session driver instead of real model sessions. */
	sessions?: AutoSessionDriver;
	timeouts?: AutoRunnerDeps["timeouts"];
	now?: () => number;
}

const ACTIVE_OR_PAUSED = ["drafting", "awaiting_confirm", "running", "needs_input", "paused"];

/** Engine CoreContentBlock → protocol ContentBlock (same shapes; plain copies so stored JSON never leaks references). */
function toContentBlocks(blocks: readonly CoreContentBlock[]): ContentBlock[] {
	const out: ContentBlock[] = [];
	for (const block of blocks) {
		if (block.type === "text") out.push({ type: "text", text: block.text });
		else if (block.type === "thinking") out.push({ type: "thinking", thinking: block.thinking, ...(block.durationMs !== undefined ? { durationMs: block.durationMs } : {}) });
		else if (block.type === "tool_call") out.push({ type: "tool_call", callId: block.callId, name: block.name, args: block.args ?? {} });
		else if (block.type === "image") out.push({ type: "image", data: block.data, mimeType: block.mimeType });
	}
	return out;
}

function toChatMessage(message: CoreMessage): ChatMessage {
	if (message.role === "user") {
		return {
			role: "user",
			content: typeof message.content === "string" ? message.content : toContentBlocks(message.content),
			timestamp: message.timestamp,
		};
	}
	if (message.role === "assistant") {
		const usage = message.usage
			? {
					input: message.usage.input,
					output: message.usage.output,
					cacheRead: message.usage.cacheRead,
					cacheWrite: message.usage.cacheWrite,
					totalTokens: message.usage.totalTokens,
					...(message.usage.costTotal !== undefined ? { costTotal: message.usage.costTotal } : {}),
				}
			: undefined;
		return {
			role: "assistant",
			content: toContentBlocks(message.content),
			stopReason: message.stopReason,
			...(message.errorMessage ? { errorMessage: message.errorMessage } : {}),
			...(usage ? { usage } : {}),
			...(message.timing ? { timing: { ttftMs: message.timing.ttftMs, durationMs: message.timing.durationMs } } : {}),
			timestamp: message.timestamp,
		};
	}
	return {
		role: "tool_result",
		callId: message.callId,
		toolName: message.toolName,
		content: toContentBlocks(message.content),
		isError: message.isError,
		timestamp: message.timestamp,
	};
}

/** CoreMessage[] → MessageEntry[] so the auto session viewer can reuse the normal chat message components. */
function toSessionEntries(sessionId: string, messages: readonly CoreMessage[]): MessageEntry[] {
	return messages.map((message, index) => ({
		id: `${sessionId}:${index}`,
		seq: index,
		message: toChatMessage(message),
	}));
}

/**
 * Auto mode facade: owns the store + runner, exposes the user-facing operations (create/confirm/
 * answer/steer/pause/resume/cancel/discard) and startup recovery. Routes stay thin.
 */
export class AutoService {
	readonly store: AutoStore;
	readonly runner: AutoRunner;
	private readonly sessions: AutoSessionDriver;
	/** Runs whose shadow is currently being applied to / reverted in the real workspace (prevents concurrent applies). */
	private readonly applying = new Set<string>();

	constructor(private readonly deps: AutoServiceDeps) {
		this.store = new AutoStore(deps.db);
		this.sessions =
			deps.sessions ??
			new AutoSessions({
				magpie: deps.magpie,
				settings: deps.settings,
				...(deps.acp ? { acp: deps.acp } : {}),
			});
		this.runner = new AutoRunner({
			db: deps.db,
			store: this.store,
			dataDir: deps.dataDir,
			settings: deps.settings,
			workspaces: deps.workspaces,
			magpie: deps.magpie,
			events: deps.events,
			...(deps.acp ? { acp: deps.acp } : {}),
			sessions: this.sessions,
			...(deps.timeouts ? { timeouts: deps.timeouts } : {}),
			...(deps.now ? { now: deps.now } : {}),
			onRunStopped: (runId) => this.handleRunStopped(runId),
		});
	}

	private publish(runId: string): void {
		this.deps.events.publish(autoChangedEvent(runId, this.store.getRun(runId)));
	}

	private now(): number {
		return this.deps.now ? this.deps.now() : Date.now();
	}

	/** Current auto-mode defaults from Settings (tolerant of test/fake settings services without `.get()`). */
	private async settingsAuto(): Promise<AutoSettings> {
		try {
			const stored = await (this.deps.settings as Partial<SettingsService> | undefined)?.get?.();
			return normalizeAutoSettings(stored?.auto);
		} catch {
			return normalizeAutoSettings(undefined);
		}
	}

	requireRun(id: string): AutoRunRow {
		const run = this.store.getRun(id);
		if (!run) throw notFound("Auto run");
		return run;
	}

	/** Recover interrupted runs on startup: mark in-flight iterations aborted, commit shadow leftovers, resume driving. */
	async init(): Promise<void> {
		const now = this.now();
		// Sessions that were still marked running belong to a previous process; nothing is live at startup.
		this.deps.db.prepare("UPDATE auto_sessions SET status = 'aborted', finished_at = ? WHERE status = 'running'").run(now);
		this.store.abortRunningVerifications(now);
		// Recover any interrupted git apply journal before resuming auto runs.
		for (const run of this.store.listRuns(500)) {
			// Backfill the DecisionLedger table from historical events (idempotent upsert).
			for (const decision of projectDecisions(this.store.listEvents(run.id), 500)) {
				try {
					this.store.upsertDecision({ ...decision, runId: run.id });
				} catch {}
			}
			// Reconcile freeze policy for runs created before freeze:"review-on-change" was honored by the snapshot
			// layer: such inputs must not stay frozen (and an obsolete open tamper card is auto-resolved).
			const runCharter = this.store.charterOf(run);
			if (runCharter) {
				const reviewPaths = new Set(reviewOnChangePaths(runCharter));
				if (reviewPaths.size > 0) {
					const reconciled = this.store
						.listFrozen(run.id)
						.filter((f) => reviewPaths.has(f.path))
						.map((f) => f.path);
					if (reconciled.length > 0) {
						for (const path of reconciled) this.store.deleteFrozen(run.id, path);
						appendAutoEvent(this.store, { runId: run.id, actor: "host", type: "frozen_policy_reconciled", data: { paths: reconciled }, at: now });
						for (const q of this.store.listQuestions(run.id)) {
							if (q.status !== "open" || q.meta.kind !== "tamper" || !Array.isArray(q.meta.files)) continue;
							const files = (q.meta.files as unknown[]).filter((f): f is string => typeof f === "string");
							if (files.length === 0 || !files.every((f) => reconciled.includes(f))) continue;
							q.status = "answered";
							q.answer = { optionId: "keep_frozen", text: "宿主自动修复：review-on-change 检查输入不再冻结", answeredBy: "default" };
							q.answeredAt = now;
							this.store.saveQuestion(q);
							appendAutoEvent(this.store, { runId: run.id, actor: "host", type: "tamper_question_auto_resolved", data: { questionId: q.id, files }, at: now });
						}
						if (run.status === "needs_input" && run.pauseReason === "check_tampered" && this.store.openBlockingQuestions(run.id).length === 0) {
							Object.assign(run, { status: "running", pauseReason: null, error: null, updatedAt: now });
							this.store.saveRun(run);
						}
						this.publish(run.id);
					}
				}
			}
			const journal = await readApplyJournal(this.deps.dataDir, run.id);
			if (!journal) continue;
			try {
				const ws = await this.deps.workspaces.getRecord(run.workspaceId);
				const recovered = await recoverApplyJournal({ dataDir: this.deps.dataDir, runId: run.id, workspaceRoot: ws.path, now });
				if (recovered.apply) {
					run.apply = { ...(run.apply ?? {}), ...recovered.apply } as AutoApplyInfo;
					this.store.saveRun(run);
				}
				appendAutoEvent(this.store, {
					runId: run.id,
					actor: "host",
					type: recovered.outcome === "completed" ? "applied" : recovered.outcome === "failed" ? "apply_failed" : "apply_rolled_back",
					data: { recovered: true, outcome: recovered.outcome, detail: recovered.detail ?? null },
					at: now,
				});
				this.publish(run.id);
			} catch {}
		}
		for (const run of this.store.listRunsByStatus(["drafting", "running"])) {
			for (const iteration of this.store.listIterations(run.id)) {
				if (iteration.status !== "running") continue;
				iteration.status = "aborted";
				iteration.error = iteration.error ?? "服务重启中断";
				iteration.finishedAt = now;
				this.store.saveIteration(iteration);
			}
			if (run.shadowPath && existsSync(run.shadowPath)) {
				try {
					if (!(await isShadowClean(run.shadowPath))) {
						await commitShadow(run.shadowPath, "wip: interrupted by server restart");
					}
				} catch {}
			}
			this.publish(run.id);
			void this.runner.start(run.id).catch(() => {});
		}
		// Recent runs left in awaiting_confirm by a crash/shutdown during drafting: honor autoConfirmCharter on startup.
		// (Only recent runs; old parked confirmations stay for explicit human action.)
		const autoSettings = await this.settingsAuto();
		if (autoSettings.autoConfirmCharter) {
			for (const run of this.store.listRunsByStatus(["awaiting_confirm"])) {
				if (now - run.updatedAt > 60 * 60_000) continue;
				try {
					await this.confirm(run.id);
				} catch (error) {
					const message = `自动确认章程失败：${describeError(error)}`;
					Object.assign(run, { error: message, updatedAt: now });
					this.store.saveRun(run);
					appendAutoEvent(this.store, { runId: run.id, actor: "host", type: "auto_confirm_failed", data: { error: message }, at: now });
					this.publish(run.id);
				}
			}
		}
		// Legacy/abnormal `confirm_milestone` pauses may have no question row (the state alone carried the pause);
		// backfill a blocking question card so the UI has something concrete to answer.
		for (const run of this.store.listRunsByStatus(["needs_input"])) {
			if (run.pauseReason !== "confirm_milestone") continue;
			if (this.store.openBlockingQuestions(run.id).length > 0) continue;
			const charter = this.store.charterOf(run);
			const current = charter?.milestones.find((m) => m.id === run.currentMilestone);
			const next = charter && current ? charter.milestones[charter.milestones.indexOf(current) + 1] : undefined;
			const lastIter = this.store.listIterations(run.id).at(-1);
			const row: AutoQuestionRow = {
				id: newId("aq"),
				runId: run.id,
				milestoneId: run.currentMilestone,
				iterationIdx: lastIter?.idx ?? null,
				question: current
					? `阶段 ${current.id}「${current.title}」已完成（审计 met，验收检查文件已冻结）。是否继续下一阶段${next ? ` ${next.id}「${next.title}」` : ""}？`
					: "当前阶段已完成，是否继续下一阶段？",
				options: [
					{
						id: "continue",
						label: "确认并继续下一阶段",
						description: "按章程进入下一阶段；本阶段已冻结的验收检查不会被改动",
						reversible: false,
					},
					{ id: "stop", label: "停止运行", description: "停止后续阶段；已完成的阶段保持完成", reversible: false },
				],
				defaultOptionId: null,
				blocking: true,
				status: "open",
				answer: null,
				meta: { kind: "confirm_milestone", milestoneId: run.currentMilestone },
				createdAt: now,
				answeredAt: null,
			};
			this.store.insertQuestion(row);
			this.publish(run.id);
		}
	}

	shutdown(): void {
		this.runner.shutdown();
	}

	/** Router for AutoRunner's `onRunStopped`: auto-confirm a drafted charter, or auto-apply a finished run. */
	private async handleRunStopped(runId: string): Promise<void> {
		const run = this.store.getRun(runId);
		if (!run) return;
		if (run.status === "awaiting_confirm") {
			const auto = await this.settingsAuto();
			if (!auto.autoConfirmCharter) return;
			if (this.runner.isDriving(runId) || this.applying.has(runId)) return;
			try {
				// Same validation + start path as the human「确认章程并开始」button.
				await this.confirm(runId);
			} catch (error) {
				// Invalid charter/config errors leave the run awaiting confirmation for the human — but make the
				// reason visible instead of silently looking like the setting did nothing.
				const fresh = this.store.getRun(runId);
				if (fresh && fresh.status === "awaiting_confirm") {
					const message = `自动确认章程失败：${describeError(error)}`;
					Object.assign(fresh, { error: message, updatedAt: this.now() });
					this.store.saveRun(fresh);
					appendAutoEvent(this.store, { runId, actor: "host", type: "auto_confirm_failed", data: { error: message }, at: this.now() });
					this.publish(runId);
				}
			}
			return;
		}
		await this.autoApplyIfEnabled(runId);
	}

	/**
	 * Called after every drive loop stops. When Settings → 自动任务 →「完成后自动应用」is on and the run reached
	 * `done` with all final checks passing and a `met` (or absent) final audit, apply the delivery automatically.
	 * Failures are recorded on run.apply (`failed` / `rolled_back`) instead of throwing so the report explains them.
	 */
	private async autoApplyIfEnabled(runId: string): Promise<void> {
		const run = this.store.getRun(runId);
		if (!run || run.status !== "done") return;
		if (run.apply?.status === "applied") return;
		const auto = await this.settingsAuto();
		if (!auto.autoApply) return; // default off
		const delivery = this.store.getLatestDelivery(runId);
		if (!delivery) return;
		const verification = this.store.listVerifications(runId).filter((v) => v.deliveryId === delivery.deliveryId && v.kind === "clean_room").at(-1);
		const sandboxMode = verification?.sandboxMode ?? "local-restricted";
		const gate = canAutoApply({
			assurance: delivery.assurance,
			caveats: delivery.caveats,
			sandboxMode,
			risk: delivery.risk,
			policy: auto.deliveryPolicy,
			autoApplySetting: auto.autoApply,
		});
		if (!gate.ok) return;
		if (delivery.artifact.format !== "git_bundle") return; // non-git: manual apply only
		if (this.runner.isDriving(runId) || this.applying.has(runId)) return;
		try {
			await this.applyRun(runId);
		} catch (error) {
			const fresh = this.store.getRun(runId);
			if (fresh && fresh.apply?.status !== "applied") {
				fresh.apply = {
					status: "failed",
					strategy: "git_branch",
					at: this.now(),
					message: describeError(error),
				};
				this.store.saveRun(fresh);
				this.publish(runId);
			}
		}
	}

	/** "应用到工作区": apply only a verified delivery artifact (git transactional apply; non-git manual guidance). */
	async applyRun(id: string): Promise<AutoRunDetail> {
		const run = this.requireRun(id);
		if (run.status !== "done") throw new HttpError(409, "只有全部完成（done）且已生成验证交付的任务才能应用", "invalid_state");
		if (this.runner.isDriving(id) || this.applying.has(id)) throw new HttpError(409, "任务仍在处理中，请稍后再试", "run_busy");
		if (run.apply?.status === "applied") throw new HttpError(409, "任务已经应用到工作区", "already_applied");
		const delivery = this.store.getLatestDelivery(id);
		if (!delivery) throw new HttpError(409, "尚未生成交付工件/未做 clean room 验证（not_verified）", "not_verified");
		if (delivery.status !== "verified" && delivery.status !== "verified_with_caveats") {
			throw new HttpError(409, `交付状态为 ${delivery.status}，不能应用到工作区${delivery.reasons.length > 0 ? `：${delivery.reasons.join("；")}` : ""}`, delivery.status === "environment_blocked" ? "environment_blocked" : "not_verified");
		}
		if (delivery.artifact.format !== "git_bundle") {
			throw new HttpError(409, delivery.manualApply?.instructions ?? "非 git 工作区首期仅提供人工应用指引（见交付包 patch.diff / file_bundle）", "manual_apply_required");
		}
		const charter = this.store.charterOf(run);
		if (!charter) throw badRequest("当前任务没有章程记录，无法应用到工作区（请重新起草/重试任务）");
		const ws = await this.deps.workspaces.getRecord(run.workspaceId);
		if (ws.kind !== "local") throw badRequest("自动模式 v1 只支持本地工作区");
		this.applying.add(id);
		try {
			const auto = await this.settingsAuto();
			const checks = charter.done.map((checkId) => requireCheck(charter, checkId));
			let result: Awaited<ReturnType<typeof applyVerifiedDelivery>>;
			try {
				result = await applyVerifiedDelivery({
					runId: run.id,
					goal: run.goal,
					dataDir: this.deps.dataDir,
					workspaceRoot: ws.path,
					delivery,
					checks,
					checkTimeoutMs: Math.max(10, auto.checkTimeoutSec) * 1000,
					now: this.now(),
					store: this.store,
				});
			} catch (error) {
				await this.recordApplyFailure(id, describeError(error), error instanceof HttpError ? error.code : undefined);
				throw error;
			}
			if (!result.ok) {
				await this.recordApplyFailure(id, result.message, result.code);
				throw new HttpError(409, result.message, result.code);
			}
			let info: AutoApplyInfo = result.apply;
			const fresh = this.requireRun(id);
			if (info.status === "applied") {
				appendAutoEvent(this.store, { runId: id, actor: "human", type: "apply_requested", data: { deliveryId: delivery.deliveryId }, at: this.now() });
				const saved = await this.runPostApply(fresh, info, ws.path);
				await clearApplyJournal(this.deps.dataDir, id).catch(() => {});
				info = saved;
				appendAutoEvent(this.store, { runId: id, actor: "host", type: "applied", data: { deliveryId: delivery.deliveryId, branch: info.branch ?? null, commit: info.commit ?? null }, at: this.now() });
			} else {
				await clearApplyJournal(this.deps.dataDir, id).catch(() => {});
				appendAutoEvent(this.store, { runId: id, actor: "host", type: "apply_rolled_back", data: { deliveryId: delivery.deliveryId, message: info.message ?? null }, at: this.now() });
			}
			Object.assign(fresh, { apply: info, updatedAt: this.now() });
			this.store.saveRun(fresh);
			this.publish(id);
			return this.getDetail(id);
		} finally {
			this.applying.delete(id);
		}
	}

	/** Persist the last manual apply refusal so the detail UI still explains why clicking「应用到工作区」failed. */
	private async recordApplyFailure(runId: string, message: string, code?: string): Promise<void> {
		const fresh = this.store.getRun(runId);
		if (!fresh || fresh.apply?.status === "applied") return;
		const text = code && !message.toLowerCase().includes(code.toLowerCase()) ? `${message}（${code}）` : message;
		fresh.apply = { status: "failed", strategy: "git_branch", at: this.now(), message: text };
		fresh.updatedAt = this.now();
		this.store.saveRun(fresh);
		this.publish(runId);
	}

	private async runPostApply(run: AutoRunRow, info: AutoApplyInfo, workspaceRoot: string): Promise<AutoApplyInfo> {
		let out = info;
		const auto = await this.settingsAuto();
		if (auto.autoPush && out.strategy === "git_branch") {
			out = { ...out, push: await this.performPush(run, out, workspaceRoot) };
		}
		if (auto.cleanupAfterApply) {
			try {
				// Only remove the shadow worktree; host-owned delivery artifacts/manifest/acceptance blobs stay available.
				await rm(shadowWorkDir(this.deps.dataDir, run.id), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
				out = { ...out, cleanedAt: this.now() };
			} catch {
				// Cleanup is best-effort; the report's shadow path simply remains valid.
			}
		}
		return await this.maybeChainNextRun(run, out);
	}

	private async performPush(run: AutoRunRow, info: AutoApplyInfo, workspaceRoot: string): Promise<AutoApplyPushInfo> {
		if (info.strategy !== "git_branch" || !info.branch || !info.commit) {
			return { at: this.now(), status: "failed", message: "只有 git 分支方式的应用可以推送" };
		}
		const flatGoal = run.goal.replace(/\s+/g, " ").trim();
		const prTitle = `auto: ${flatGoal.slice(0, 60)}${flatGoal.length > 60 ? "…" : ""} (${run.id})`;
		const finalAudit =
			[...this.store.listIterations(run.id)]
				.reverse()
				.find((i) => i.role === "auditor" && i.milestoneId === null && i.audit)?.audit ?? null;
		const checks = run.finalChecks ?? [];
		const bodyLines = [
			"## 自动任务交付",
			"",
			`- 任务：\`${run.id}\``,
			`- 目标：${flatGoal}`,
			`- 分支：\`${info.branch}\`（提交 \`${info.commit.slice(0, 8)}\`）`,
			`- 最终验收：${checks.filter((c) => c.ok).length}/${checks.length} 通过${finalAudit ? `；终局审计：${finalAudit.verdict}` : ""}`,
			"",
			"由 app 自动任务生成。",
		];
		return pushAppliedWorkspace({
			workspaceRoot,
			branch: info.branch,
			commit: info.commit,
			createPr: true,
			prTitle,
			prBody: bodyLines.join("\n"),
			now: this.now(),
		});
	}

	/** "推送并开 PR": push the applied auto branch to origin and try `gh pr create` (explicit action). */
	async pushRun(id: string): Promise<AutoRunDetail> {
		const run = this.requireRun(id);
		if (this.runner.isDriving(id) || this.applying.has(id)) throw new HttpError(409, "任务仍在处理中，请稍后再试", "run_busy");
		if (!run.apply || run.apply.status !== "applied" || run.apply.strategy !== "git_branch") {
			throw new HttpError(409, "只有已通过 git 分支应用到工作区的任务才能推送", "invalid_state");
		}
		const ws = await this.deps.workspaces.getRecord(run.workspaceId);
		if (ws.kind !== "local") throw badRequest("自动模式 v1 只支持本地工作区");
		this.applying.add(id);
		try {
			const push = await this.performPush(run, run.apply, ws.path);
			const info: AutoApplyInfo = { ...run.apply, push };
			Object.assign(run, { apply: info, updatedAt: this.now() });
			this.store.saveRun(run);
			this.publish(id);
			if (push.status === "failed") throw new HttpError(422, push.message ?? "推送失败", "push_failed");
			return this.getDetail(id);
		} finally {
			this.applying.delete(id);
		}
	}

	private nextStepsOf(runId: string): string[] {
		return (this.store.latestHandover(runId)?.nextSteps ?? []).map((s) => s.trim()).filter(Boolean);
	}

	private async maybeChainNextRun(run: AutoRunRow, info: AutoApplyInfo): Promise<AutoApplyInfo> {
		if (info.status !== "applied" || info.nextRunId) return info;
		const auto = await this.settingsAuto();
		if (!auto.autoNextTask) return info;
		const steps = sanitizeAutoNextSteps(this.nextStepsOf(run.id));
		const goal = deriveAutoNextGoal(run.goal, steps);
		if (!goal) return info;
		// Do not auto-chain a follow-up that would immediately collide with the host freeze rules
		// (e.g. "lower the ratchet constant" while the ratchet test is frozen).
		const frozenPaths = [
			...new Set([
				...this.store.listAcceptanceFiles(run.id).map((f) => f.path),
				...this.store.listFrozen(run.id).map((f) => f.path),
			]),
		];
		const hasFrozenTest = frozenPaths.some((p) => /\.(test|spec)\.[cm]?[jt]sx?$/i.test(p));
		const conflicts: Array<{ step: string; paths?: string[]; reason: string }> = [];
		for (const step of steps) {
			const paths = textRequiresEditingFrozen(step, frozenPaths);
			if (paths.length > 0) conflicts.push({ step, paths, reason: "step edits a frozen path" });
			else if (hasFrozenTest && /(?:棘轮|ratchet|常量上限|收紧常量|调低.*常量|行数上限)/i.test(step)) {
				conflicts.push({ step, reason: "step edits a ratchet constant that lives in a frozen test" });
			}
		}
		if (conflicts.length > 0) {
			appendAutoEvent(this.store, {
				runId: run.id,
				actor: "host",
				type: "auto_next_task_skipped",
				data: { reason: "follow-up conflicts with frozen verification inputs", conflicts },
				at: this.now(),
			});
			this.publish(run.id);
			return info;
		}
		try {
			const rootGoal = stripAutoChainWrapper(run.goal);
			const next = await this.createRun({
				workspaceId: run.workspaceId,
				goal,
				...(run.docPaths.length > 0 ? { docPaths: run.docPaths } : {}),
				model: run.model,
				...(run.models ? { models: run.models } : {}),
				thinkingLevel: run.thinkingLevel,
			});
			appendAutoEvent(this.store, {
				runId: run.id,
				actor: "host",
				type: "auto_next_task_created",
				data: { nextRunId: next.id, rootGoal: rootGoal.slice(0, 200) },
				at: this.now(),
			});
			return { ...info, nextRunId: next.id };
		} catch {
			// Chaining is best-effort: never turn a successful apply into a failure.
			return info;
		}
	}

	/** "撤销应用": reverse a successful apply (switch back + delete the auto branch, or restore the backup files). */
	async undoApply(id: string): Promise<AutoRunDetail> {
		const run = this.requireRun(id);
		if (this.runner.isDriving(id) || this.applying.has(id)) throw new HttpError(409, "任务仍在处理中，请稍后再试", "run_busy");
		if (!run.apply || run.apply.status !== "applied") throw new HttpError(409, "当前没有可撤销的应用", "invalid_state");
		const ws = await this.deps.workspaces.getRecord(run.workspaceId);
		if (ws.kind !== "local") throw badRequest("自动模式 v1 只支持本地工作区");
		this.applying.add(id);
		try {
			let info: AutoApplyInfo;
			if (run.apply.deliveryId) {
				const res = await undoVerifiedDelivery({
					runId: id,
					dataDir: this.deps.dataDir,
					workspaceRoot: ws.path,
					apply: run.apply,
					now: this.now(),
				});
				if (!res.ok) throw new HttpError(409, res.message, res.code);
				info = res.apply;
			} else {
				info = await undoAppliedWorkspace({
					dataDir: this.deps.dataDir,
					workspaceRoot: ws.path,
					apply: run.apply,
					now: this.now(),
				});
			}
			const fresh = this.requireRun(id);
			Object.assign(fresh, { apply: info, updatedAt: this.now() });
			this.store.saveRun(fresh);
			appendAutoEvent(this.store, { runId: id, actor: "human", type: "undo", data: { deliveryId: run.apply.deliveryId ?? null }, at: this.now() });
			this.publish(id);
			return this.getDetail(id);
		} finally {
			this.applying.delete(id);
		}
	}

	// ---- queries ----

	listRuns(workspaceId?: string): AutoRun[] {
		return this.store
			.listRuns(200)
			.filter((r) => !workspaceId || r.workspaceId === workspaceId)
			.map(toAutoRun);
	}

	getDetail(id: string): AutoRunDetail {
		const run = this.requireRun(id);
		const detail = this.store.detailData(run);
		// The delivery report only makes sense once the run has stopped (needs input / paused / terminal);
		// while it is actively running there is no outcome to report yet.
		if (detail.charter && ["needs_input", "paused", "done", "failed", "cancelled"].includes(run.status)) {
			const iterations = this.store.listIterations(id);
			const finalAudit = [...iterations].reverse().find((i) => i.role === "auditor" && i.milestoneId === null && i.audit)?.audit ?? null;
			const proofMap = new Map<string, { checkId: string; status: string; detail: string }>();
			for (const evidence of this.store.listEvidence(id, "mutation")) {
				const meta = evidence.meta as { checkId?: string; status?: string; detail?: string };
				if (meta.checkId) {
					proofMap.set(meta.checkId, {
						checkId: meta.checkId,
						status: String(meta.status ?? "unknown"),
						detail: String(meta.detail ?? ""),
					});
				}
			}
			for (const evidence of this.store.listEvidence(id, "mutation_accept")) {
				const existing = proofMap.get(evidence.checkId);
				proofMap.set(evidence.checkId, {
					checkId: evidence.checkId,
					status: "accepted",
					detail: existing?.detail ?? "人工已接受为待复核的弱判据",
				});
			}
			detail.report = buildReport({
				goal: run.goal,
				status: run.status,
				charterRev: run.charterRev,
				charter: detail.charter,
				milestones: detail.milestones,
				iterations: detail.iterations,
				questions: detail.questions,
				doneChecks: run.finalChecks ?? [],
				finalAudit,
				mutationProofs: [...proofMap.values()],
				shadowPath: run.shadowPath ?? "",
				branch: run.branch ?? "",
				now: this.now(),
			});
			const delivery = this.store.getLatestDelivery(id);
			detail.report.delivery = delivery ? toDeliveryRecord(delivery) : null;
			detail.report.assurance = delivery?.assurance ?? null;
			detail.report.caveats = delivery?.caveats ?? [];
			if (detail.charter) {
				const finalResults = latestCheckResults(this.store, run);
				const matrix = buildAcceptanceMatrix(detail.charter, finalResults, run.baseline ?? []);
				detail.report.acceptanceMatrix = matrix;
				const residual: Array<{ kind: string; text: string; evidence?: string }> = [];
				if (!delivery) residual.push({ kind: "delivery", text: "尚未生成交付工件与 clean room 验证记录（done ≠ verified）" });
				if (delivery) {
					for (const caveat of delivery.caveats) residual.push({ kind: "caveat", text: caveat });
					for (const reason of delivery.reasons) residual.push({ kind: "delivery_reason", text: reason });
					if (delivery.risk.level === "high" || delivery.risk.level === "critical") {
						residual.push({ kind: "risk", text: `交付风险等级 ${delivery.risk.level}：${delivery.risk.reasons.slice(0, 4).join("；")}` });
					}
				}
				for (const entry of matrix) {
					if (entry.status !== "verified") residual.push({ kind: "acceptance", text: `验收项 ${entry.itemId}（${entry.statement}）状态：${entry.status}` });
				}
				detail.report.residualRisks = residual;
			}
		}
		const persistedDecisions = this.store.listDecisions(id);
		detail.decisions = persistedDecisions.length > 0 ? persistedDecisions : projectDecisions(this.store.listEvents(id));
		detail.charterV3 = detail.charter ? toCharterV3(detail.charter) : null;
		return detail;
	}

	/** Latest delivery record for API (`GET /delivery`). */
	getDelivery(id: string): AutoDeliveryRecord | null {
		this.requireRun(id);
		const delivery = this.store.getLatestDelivery(id);
		return delivery ? toDeliveryRecord(delivery) : null;
	}

	/** Parse the persisted manifest JSON for the latest delivery (`GET /manifest`). */
	getManifest(id: string): Record<string, unknown> {
		this.requireRun(id);
		const delivery = this.store.getLatestDelivery(id);
		if (!delivery?.manifestJson) throw notFound("Delivery manifest");
		try {
			return JSON.parse(delivery.manifestJson) as Record<string, unknown>;
		} catch {
			throw notFound("Delivery manifest");
		}
	}

	/** Append a human outcome note to auto_events (`POST /outcomes`; Phase 1 records events only, no auto-calibration). */
	async recordOutcome(id: string, input: AutoOutcomeInput): Promise<{ ok: true; eventId: string }> {
		this.requireRun(id);
		const event = appendAutoEvent(this.store, {
			runId: id,
			actor: "human",
			type: input.type,
			data: { text: input.text, ...(input.evidence ? { evidence: input.evidence } : {}) },
			at: this.now(),
		});
		this.publish(id);
		return { ok: true, eventId: event.id };
	}

	getSession(runId: string, sessionId: string): AutoSessionDetail {
		const run = this.requireRun(runId);
		const row = this.store.getSession(sessionId);
		if (row && row.runId !== runId) throw notFound("Auto session");
		// A still-running session has no stored transcript yet: merge the live snapshot from the driver.
		const live = row?.status === "running" ? (this.sessions.liveSnapshot?.(sessionId) ?? null) : null;
		if (!row && !live) {
			// Legacy / interrupted iterations may reference a session that was never persisted: show a notice instead of a 404.
			const iteration = this.store.listIterations(runId).find((i) => i.sessionId === sessionId);
			if (!iteration) throw notFound("Auto session");
			const noticeTimestamp = iteration.startedAt;
			return {
				id: sessionId,
				runId,
				iterationIdx: iteration.idx,
				role: iteration.role,
				model: run.model,
				status: iteration.status,
				usage: iteration.tokens,
				messages: [{ role: "assistant", text: "这个会话没有保存记录（可能被服务重启中断，或来自旧版本）。" }],
				entries: [
					{
						id: `${sessionId}:0`,
						seq: 0,
						message: {
							role: "assistant",
							content: [{ type: "text", text: "这个会话没有保存记录（可能被服务重启中断，或来自旧版本）。" }],
							stopReason: "stop",
							timestamp: noticeTimestamp,
						},
					},
				],
				createdAt: noticeTimestamp,
				finishedAt: iteration.finishedAt,
			};
		}
		let rawMessages: CoreMessage[] = [];
		if (live) {
			rawMessages = live.messages;
		} else if (row?.transcriptJson) {
			try {
				rawMessages = JSON.parse(row.transcriptJson) as CoreMessage[];
			} catch {
				rawMessages = [];
			}
		}
		const messages = messagesToView(rawMessages);
		const entries = toSessionEntries(sessionId, rawMessages);
		return {
			id: sessionId,
			runId,
			iterationIdx: row?.iterationIdx ?? 0,
			role: row?.role ?? "draft",
			model: row?.model ?? run.model,
			status: live ? "running" : (row?.status ?? "running"),
			...(live ? { running: true } : {}),
			usage: live?.usage ?? row?.usage ?? null,
			messages,
			entries,
			createdAt: row?.createdAt ?? Date.now(),
			finishedAt: row?.finishedAt ?? null,
		};
	}

	// ---- goal suggestion (AI drafts a goal from a rough idea + selected reference docs) ----

	/**
	 * One-shot read-only session that reads the selected reference docs (and explores the workspace when no
	 * hint is given) and proposes a concrete goal statement. Nothing is persisted — the human decides whether
	 * to accept/edit the suggestion before creating the run.
	 */
	private recoverGoalSuggestion(result: AutoSessionResult): AutoGoalSuggestion | null {
		const texts: string[] = [];
		if (result.finalText.trim()) texts.push(result.finalText);
		for (let i = result.messages.length - 1; i >= 0; i--) {
			const message = result.messages[i]!;
			if (message.role !== "assistant") continue;
			const content = message.content as unknown;
			let text = "";
			if (typeof content === "string") text = content;
			else if (Array.isArray(content)) {
				text = content
					.map((block) =>
						block && typeof block === "object" && (block as { type?: string }).type === "text"
							? String((block as { text?: unknown }).text ?? "")
							: "",
					)
					.filter(Boolean)
					.join("\n");
			}
			if (text.trim()) texts.push(text);
		}
		for (const text of texts) {
			const parsed = extractJsonObject(text);
			const goal = typeof parsed?.goal === "string" ? parsed.goal.trim() : "";
			if (!goal) continue;
			const rationale = typeof parsed?.rationale === "string" ? parsed.rationale.trim() : "";
			return {
				goal: goal.slice(0, 4000),
				...(rationale ? { rationale: rationale.slice(0, 1200) } : {}),
			};
		}
		return null;
	}

	async suggestGoal(input: SuggestAutoGoalInput): Promise<AutoGoalSuggestion> {
		const ws = await this.deps.workspaces.getRecord(input.workspaceId);
		if (ws.kind !== "local") throw badRequest("自动模式 v1 只支持本地工作区（不支持 SSH 项目）");
		const docPaths = (input.docPaths ?? [])
			.map((p) => normalizeRelativePath(p))
			.filter((p): p is string => p !== null)
			.slice(0, 20);
		const hint = (input.hint ?? "").trim().slice(0, 4000);
		const settings = await this.settingsAuto();
		const budgetDefaults = autoBudgetDefaultsFromSettings(settings);
		const wanted = cleanModelSpec(input.model);
		const wantedModels = normalizeAutoModelOverrides(input.models);
		let modelRef: ModelRef;
		try {
			modelRef = await resolveAutoModel({
				role: "draft",
				runModel: wanted,
				runModels: wantedModels,
				settings,
				loadMagpieModels: async () => {
					let ready: Awaited<ReturnType<MagpieService["ensureReady"]>>;
					try {
						ready = await this.deps.magpie.ensureReady();
					} catch (error) {
						throw new Error(`模型网关不可用：${describeError(error)}`);
					}
					return ready.models ?? [];
				},
				...(this.deps.acp
					? {
							loadAcpAgents: async () => (await this.deps.acp!.listProfiles()).map((profile) => ({ id: profile.id })),
						}
					: {}),
			});
		} catch (error) {
			const message = describeError(error);
			if (message.startsWith("模型网关不可用")) throw new HttpError(503, message, "magpie_unavailable");
			if (message.startsWith("ACP Agent")) throw new HttpError(400, message, "acp_agent_unavailable");
			throw new HttpError(503, message, "model_unavailable");
		}
		const sessionId = newId("autos");
		const startedAt = this.now();
		const timeoutMin = Math.max(1, settings.draftTimeoutMin);
		const result = await this.sessions.run({
			sessionId,
			runId: `suggest:${sessionId}`,
			role: "draft",
			contract: GOAL_SUGGEST_CONTRACT,
			model: modelRef,
			root: ws.path,
			workspace: ws,
			prompt: buildGoalSuggestPrompt({ hint, docPaths, budgetDefaults }),
			handlers: {},
			timeoutMs: timeoutMin * 60_000,
		});
		if (!result.ok) {
			// The model may already have written its final JSON before the timeout fired; keep it instead of
			// discarding the suggestion just because a trailing step did not finish.
			const salvaged = result.timedOut ? this.recoverGoalSuggestion(result) : null;
			if (salvaged) return salvaged;
			throw new HttpError(
				502,
				result.timedOut ? `生成目标超时（超过 ${timeoutMin} 分钟），请减少参考文档或换更快的模型后重试` : `生成目标失败：${result.error ?? "模型没有返回结果"}`,
				"goal_suggestion_failed",
			);
		}
		const parsed = extractJsonObject(result.finalText);
		const rawGoal = typeof parsed?.goal === "string" ? parsed.goal.trim() : result.finalText.trim();
		if (!rawGoal) throw new HttpError(502, "AI 没有返回可用的目标，请补充一点想法或选择参考文档后重试", "goal_suggestion_empty");
		const rationale = typeof parsed?.rationale === "string" ? parsed.rationale.trim() : "";
		return {
			goal: rawGoal.slice(0, 4000),
			...(rationale ? { rationale: rationale.slice(0, 1200) } : {}),
		};
	}

	// ---- lifecycle ----

	async createRun(input: CreateAutoRunInput): Promise<AutoRun> {
		const ws = await this.deps.workspaces.getRecord(input.workspaceId);
		if (ws.kind !== "local") throw badRequest("自动模式 v1 只支持本地工作区（不支持 SSH 项目）");
		const now = this.now();
		const id = newId("auto");
		// Baseline v1: fixed single-model pipeline; only a per-run override of the fixed model/host/skip slots is accepted.
		const preparedPipeline = compileAutoPipeline(input.pipeline);
		if (preparedPipeline.issues.length > 0) {
			throw badRequest(`层编排配置不合格：${preparedPipeline.issues.slice(0, 8).map((i) => `${i.path}: ${i.message}`).join("；")}`);
		}
		const row: AutoRunRow = {
			id,
			workspaceId: input.workspaceId,
			goal: input.goal.trim(),
			docPaths: (input.docPaths ?? []).map((p) => p.trim()).filter(Boolean),
			status: "drafting",
			charterJson: null,
			charterRev: 0,
			currentMilestone: null,
			model: cleanModelSpec(input.model),
			models: normalizeAutoModelOverrides(input.models),
			pipelineJson: JSON.stringify(preparedPipeline.pipeline),
			templateName: "builtin:fixed",
			thinkingLevel: (input.thinkingLevel as ThinkingLevel | null | undefined) ?? null,
			shadowPath: null,
			branch: null,
			pauseReason: null,
			error: null,
			baseline: null,
			finalChecks: null,
			pendingNotes: [],
			finalAttempts: 0,
			createdAt: now,
			updatedAt: now,
			finishedAt: null,
		};
		this.store.insertRun(row);
		this.publish(id);
		void this.runner.start(id).catch(() => {});
		return toAutoRun(row);
	}

	async confirm(id: string, input: ConfirmAutoRunInput = {}): Promise<AutoRunDetail> {
		const run = this.requireRun(id);
		if (run.status !== "awaiting_confirm") {
			throw new HttpError(409, "只有等待确认章程的运行才能确认开始", "invalid_state");
		}
		const raw = input.charter !== undefined ? input.charter : this.store.charterOf(run);
		const validation = validateAutoCharter(raw, autoBudgetDefaultsFromSettings(await this.settingsAuto()));
		if (!validation.ok) throw badRequest(`章程不合格：${validation.errors.slice(0, 8).join("；")}`);
		const charter = validation.charter;
		const ws = await this.deps.workspaces.getRecord(run.workspaceId);
		if (ws.kind !== "local") throw badRequest("自动模式 v1 只支持本地工作区");
		const now = this.now();
		const snapshot = await snapshotAcceptance({ store: this.store, dataDir: this.deps.dataDir, runId: id, charter, workspaceRoot: ws.path, now });
		if (!snapshot.ok) throw badRequest(`验收 bundle/冻结闭包不合格：${snapshot.errors.slice(0, 8).join("；")}`);
		this.store.supersedeDeliveries(id);
		Object.assign(run, {
			charterJson: JSON.stringify(charter),
			charterRev: Math.max(1, run.charterRev || 1),
			status: "running",
			phase: "prepare",
			deliveryJson: null,
			pauseReason: null,
			error: null,
			updatedAt: now,
		});
		this.store.ensureMilestones(id, charter, now);
		this.store.saveRun(run);
		appendAutoEvent(this.store, {
			runId: id,
			actor: "human",
			type: "charter_confirmed",
			data: { charterRev: run.charterRev, bundleFiles: snapshot.bundleFiles, closureFiles: snapshot.closureFiles, lint: lintAcceptance(charter).slice(0, 10) },
			at: now,
		});
		this.publish(id);
		void this.runner.start(id).catch(() => {});
		return this.getDetail(id);
	}

	async updateCharter(id: string, charterRaw: unknown): Promise<AutoRunDetail> {
		const run = this.requireRun(id);
		if (this.runner.isDriving(id)) throw new HttpError(409, "运行中不能修改章程，请先暂停", "run_driving");
		if (!["awaiting_confirm", "running", "needs_input", "paused"].includes(run.status)) {
			throw new HttpError(409, "当前状态不能修改章程", "invalid_state");
		}
		const validation = validateAutoCharter(charterRaw, autoBudgetDefaultsFromSettings(await this.settingsAuto()));
		if (!validation.ok) throw badRequest(`章程不合格：${validation.errors.slice(0, 8).join("；")}`);
		const charter = validation.charter;
		const ws = await this.deps.workspaces.getRecord(run.workspaceId);
		if (ws.kind !== "local") throw badRequest("自动模式 v1 只支持本地工作区");
		const now = this.now();
		const snapshot = await snapshotAcceptance({ store: this.store, dataDir: this.deps.dataDir, runId: id, charter, workspaceRoot: ws.path, now });
		if (!snapshot.ok) throw badRequest(`验收 bundle/冻结闭包不合格：${snapshot.errors.slice(0, 8).join("；")}`);
		this.store.supersedeDeliveries(id);
		this.store.ensureMilestones(id, charter, now);
		Object.assign(run, {
			charterJson: JSON.stringify(charter),
			charterRev: run.charterRev + 1,
			deliveryJson: null,
			updatedAt: now,
		});
		this.store.saveRun(run);
		appendAutoEvent(this.store, {
			runId: id,
			actor: "human",
			type: "charter_edited",
			data: { charterRev: run.charterRev, bundleFiles: snapshot.bundleFiles, closureFiles: snapshot.closureFiles },
			at: now,
		});
		this.publish(id);
		return this.getDetail(id);
	}

	async updateHandover(id: string, handoverRaw: unknown): Promise<AutoRunDetail> {
		const run = this.requireRun(id);
		const handover = normalizeHandover(handoverRaw, "human");
		if (!handover) throw badRequest("交接单格式不正确：需要 status（continue/milestone_ready/blocked）与非空 summary，数组字段最多 8 条");
		if (!this.store.updateLatestHandover(id, handover)) throw badRequest("还没有可编辑的交接单");
		Object.assign(run, { updatedAt: this.now() });
		this.store.saveRun(run);
		this.publish(id);
		return this.getDetail(id);
	}

	async answerQuestion(id: string, questionId: string, input: AnswerAutoQuestionInput): Promise<AutoRunDetail> {
		const run = this.requireRun(id);
		const question = this.store.getQuestion(questionId);
		if (!question || question.runId !== id) throw notFound("Question");
		if (question.status === "open" || question.status === "defaulted") {
			const optionId = input.optionId?.trim() || undefined;
			const text = input.text?.trim() || undefined;
			if (optionId && !question.options.some((o) => o.id === optionId)) throw badRequest(`未知选项：${optionId}`);
			if (!optionId && !text) throw badRequest("请选择一个选项或填写回答");
			const selected = optionId ? question.options.find((o) => o.id === optionId) : undefined;
			let charterChanged = false;
			if (selected?.checkChange) {
				const charter = this.store.charterOf(run);
				if (!charter) throw badRequest("当前任务没有章程记录，无法应用检查修改（请先重新起草章程）");
				const applied = applyCheckChangeValidated(charter, selected.checkChange, autoBudgetDefaultsFromSettings(await this.settingsAuto()));
				if (!applied.ok) {
					throw badRequest(`章程修改无效：${applied.errors.slice(0, 6).join("；")}`);
				}
				Object.assign(run, {
					charterJson: JSON.stringify(applied.charter),
					charterRev: run.charterRev + 1,
					updatedAt: this.now(),
				});
				if (run.baseline) {
					const filtered = run.baseline.filter((r) => r.checkId !== selected.checkChange!.id);
					run.baseline = filtered.length > 0 ? filtered : null;
				}
				// The replacement check may reference new checkFiles/verification inputs; refresh the host-owned
				// acceptance snapshot/closure just like charter edit/confirm does, or they would stay unfrozen.
				const ws = await this.deps.workspaces.getRecord(run.workspaceId);
				if (ws.kind !== "local") throw badRequest("自动模式 v1 只支持本地工作区");
				const snapshot = await snapshotAcceptance({
					store: this.store,
					dataDir: this.deps.dataDir,
					runId: id,
					charter: applied.charter,
					workspaceRoot: ws.path,
					now: this.now(),
				});
				if (!snapshot.ok) throw badRequest(`验收 bundle/冻结闭包不合格：${snapshot.errors.slice(0, 8).join("；")}`);
				charterChanged = true;
				appendAutoEvent(this.store, {
					runId: id,
					actor: "human",
					type: "charter_check_changed",
					data: { checkId: selected.checkChange.id, charterRev: run.charterRev },
					at: this.now(),
				});
			}
			question.status = "answered";
			question.answer = { ...(optionId ? { optionId } : {}), ...(text ? { text } : {}), answeredBy: "human" };
			question.answeredAt = this.now();
			this.store.saveQuestion(question);
			await this.applyQuestionEffects(run, question);
			if (charterChanged) this.store.saveRun(run);
		}
		const fresh = this.requireRun(id);
		this.publish(id);
		if (fresh.status === "needs_input" && this.store.openBlockingQuestions(id).length === 0) {
			Object.assign(fresh, { status: "running", pauseReason: null, error: null, updatedAt: this.now() });
			this.store.saveRun(fresh);
			this.publish(id);
			void this.runner.start(id).catch(() => {});
		}
		return this.getDetail(id);
	}

	private async applyQuestionEffects(run: AutoRunRow, question: AutoQuestionRow): Promise<void> {
		const kind = typeof question.meta.kind === "string" ? question.meta.kind : "";
		const optionId = question.answer?.optionId ?? "";
		const root = run.shadowPath;
		const now = this.now();
		const selected = question.options.find((o) => o.id === optionId);
		const effect = effectForOption(kind, optionId, Boolean(selected?.checkChange));
		if (!effect || effect === "note" || effect === "continue" || effect === "retry_preflight" || effect === "apply_check_change") {
			// checkChange is applied atomically in answerQuestion before effects; continue/retry need no state change.
			if (kind === "final_checks" && optionId === "continue") {
				run.finalAttempts = 0;
				this.store.saveRun(run);
			}
			return;
		}
		if (effect === "stop") {
			await this.runner.cancel(run.id);
			return;
		}
		if (effect === "restore_frozen" && root) {
			const files = Array.isArray(question.meta.files) ? question.meta.files.filter((f): f is string => typeof f === "string") : [];
			await restoreFrozenFilesFromHost({ store: this.store, dataDir: this.deps.dataDir, runId: run.id, root, paths: files });
			try {
				await commitShadow(root, `restore trusted acceptance files (${files.join(", ")})`);
			} catch {}
			appendAutoEvent(this.store, { runId: run.id, actor: "human", type: "tamper_restored", data: { files }, at: now });
			return;
		}
		if (effect === "accept_tamper_amendment" && root) {
			const files = Array.isArray(question.meta.files) ? question.meta.files.filter((f): f is string => typeof f === "string") : [];
			const head = await gitHead(root).catch(() => null);
			const res = await acceptTamperedFilesFromShadow({
				store: this.store,
				dataDir: this.deps.dataDir,
				runId: run.id,
				root,
				paths: files,
				commitSha: head,
				now,
			});
			// One human decision = one atomic amendment: new charter revision + refreshed snapshot (the closure/bundle
			// hashes are derived from the updated rows, so no follow-up "refresh snapshot" question is needed).
			run.charterRev = run.charterRev + 1;
			run.updatedAt = now;
			this.store.saveRun(run);
			appendAutoEvent(this.store, {
				runId: run.id,
				actor: "human",
				type: "tamper_accepted",
				data: { files, accepted: res.accepted, missing: res.missing, charterRev: run.charterRev, amendment: true },
				at: now,
			});
			return;
		}
		if (effect === "accept_milestone" && root) {
			const milestoneId = typeof question.meta.milestoneId === "string" ? question.meta.milestoneId : question.milestoneId;
			if (milestoneId) {
				const row = this.store.getMilestone(run.id, milestoneId);
				if (row && row.status !== "done") {
					const head = await gitHead(root).catch(() => null);
					row.status = "done";
					row.doneCommit = head;
					this.store.saveMilestone(row, now);
					try {
						await tagShadow(root, `milestone-${milestoneId}`);
					} catch {}
					appendAutoEvent(this.store, {
						runId: run.id,
						actor: "human",
						type: "milestone_accepted",
						data: { milestoneId, charterRev: run.charterRev },
						at: now,
					});
				}
			}
			return;
		}
		if (effect === "apply_audit_amendment") {
			const amendment = question.meta.amendment as { checkChanges?: AutoCheck[]; constraintsAdd?: string[]; summary?: string } | undefined;
			const charter = this.store.charterOf(run);
			const ws = run.workspaceId ? await this.deps.workspaces.getRecord(run.workspaceId).catch(() => null) : null;
			if (amendment && charter && ws && ws.kind === "local") {
				const budgetDefaults = autoBudgetDefaultsFromSettings(await this.settingsAuto());
				let working = charter;
				const appliedChecks: string[] = [];
				for (const change of amendment.checkChanges ?? []) {
					const applied = applyCheckChangeValidated(working, change, budgetDefaults);
					if (applied.ok) {
						working = applied.charter;
						appliedChecks.push(change.id);
					}
				}
				const extraConstraints = (amendment.constraintsAdd ?? []).map((c) => c.trim()).filter(Boolean);
				const existing = new Set(working.constraints.map((c) => c.trim()));
				const added = extraConstraints.filter((c) => !existing.has(c)).slice(0, Math.max(0, 30 - working.constraints.length));
				working = { ...working, constraints: [...working.constraints, ...added] };
				// Re-run full validation + acceptance normalization before committing the amendment.
				const validated = validateAutoCharter(working, budgetDefaults);
				if (validated.ok) {
					const snapshot = await snapshotAcceptance({
						store: this.store,
						dataDir: this.deps.dataDir,
						runId: run.id,
						charter: validated.charter,
						workspaceRoot: ws.path,
						now,
					});
					if (snapshot.ok) {
						this.store.supersedeDeliveries(run.id);
						this.store.ensureMilestones(run.id, validated.charter, now);
						Object.assign(run, {
							charterJson: JSON.stringify(validated.charter),
							charterRev: run.charterRev + 1,
							deliveryJson: null,
							updatedAt: now,
						});
						this.store.saveRun(run);
						appendAutoEvent(this.store, {
							runId: run.id,
							actor: "human",
							type: "charter_amended_by_audit",
							data: { charterRev: run.charterRev, checkIds: appliedChecks, constraintsAdd: added, summary: amendment.summary ?? "" },
							at: now,
						});
					} else {
						appendAutoEvent(this.store, {
							runId: run.id,
							actor: "host",
							type: "charter_amendment_failed",
							data: { errors: snapshot.errors.slice(0, 8), summary: amendment.summary ?? "" },
							at: now,
						});
					}
				}
			}
			// Reset the stage audit counter so the next audit has a fresh budget after the amendment.
			const milestoneId = typeof question.meta.milestoneId === "string" ? question.meta.milestoneId : question.milestoneId;
			const row = milestoneId ? this.store.getMilestone(run.id, milestoneId) : null;
			if (row) {
				row.audits = 0;
				this.store.saveMilestone(row, now);
			}
			return;
		}
		if (effect === "reset_audit_count") {
			const milestoneId = question.milestoneId;
			const row = milestoneId ? this.store.getMilestone(run.id, milestoneId) : null;
			if (row) {
				row.audits = 0;
				this.store.saveMilestone(row, now);
			}
			return;
		}
		if (effect === "clean_shadow" && root) {
			const res = await git(root, ["reset", "--hard", "HEAD"]);
			appendAutoEvent(this.store, {
				runId: run.id,
				actor: "human",
				type: res.ok ? "mutation_dirty_cleaned" : "mutation_dirty_clean_failed",
				data: res.ok ? {} : { stderr: (res.stderr || "").slice(0, 500) },
				at: now,
			});
			return;
		}
		if (effect === "accept_weak") {
			const checkIds = Array.isArray(question.meta.checkIds)
				? question.meta.checkIds.filter((c): c is string => typeof c === "string")
				: [];
			for (const checkId of checkIds) {
				this.store.insertEvidence({
					runId: run.id,
					iterationIdx: question.iterationIdx ?? -1,
					checkId,
					kind: "mutation_accept",
					content: JSON.stringify({ checkId, acceptedBy: "human" }),
					meta: { checkId, answer: question.answer ?? null },
					now,
				});
			}
			return;
		}
		if (effect === "waive_preflight") {
			const fromIssues = Array.isArray(question.meta.issues)
				? (question.meta.issues as Array<{ checkId?: unknown }>).map((i) => (typeof i?.checkId === "string" ? i.checkId : "")).filter(Boolean)
				: [];
			const fromMeta = Array.isArray(question.meta.checkIds) ? question.meta.checkIds.filter((c): c is string => typeof c === "string") : [];
			const checkIds = [...new Set([...fromIssues, ...fromMeta])];
			appendAutoEvent(this.store, {
				runId: run.id,
				actor: "human",
				type: "preflight_waived",
				data: { checkIds, issues: question.meta.issues ?? [] },
				at: now,
			});
		}
	}

	async steer(id: string, text: string): Promise<{ delivery: "steer" | "queued" }> {
		const run = this.requireRun(id);
		if (!["running", "needs_input", "paused", "awaiting_confirm"].includes(run.status)) {
			throw new HttpError(409, "当前状态不能发送留言", "invalid_state");
		}
		const delivery = this.runner.steer(id, text);
		this.publish(id);
		return { delivery };
	}

	async pause(id: string): Promise<AutoRunDetail> {
		const run = this.requireRun(id);
		if (this.runner.isDriving(id)) {
			await this.runner.pause(id);
		} else if (run.status === "running") {
			Object.assign(run, { status: "paused", pauseReason: "user", updatedAt: this.now() });
			this.store.saveRun(run);
			this.publish(id);
		} else if (run.status !== "paused" && run.status !== "needs_input") {
			throw new HttpError(409, "当前状态不能暂停", "invalid_state");
		}
		return this.getDetail(id);
	}

	async resume(id: string): Promise<AutoRunDetail> {
		const run = this.requireRun(id);
		// A run paused on its budget would immediately pause again on resume: raise the exhausted limits first.
		if (run.status === "paused" && run.pauseReason === "budget" && !this.runner.isDriving(id)) {
			return this.boostAndResume(id);
		}
		// A failed run (e.g. an internal error) can be resumed as well: stale running iterations are closed out
		// by the runner before it starts the next iteration.
		if (run.status !== "paused" && run.status !== "needs_input" && run.status !== "failed") {
			throw new HttpError(409, "当前状态不需要继续", "invalid_state");
		}
		if (this.store.openBlockingQuestions(id).length > 0) {
			throw new HttpError(409, "还有未回答的问题，请先回答问题卡", "open_questions");
		}
		if (run.status === "failed" && !this.store.charterOf(run)) {
			// Fresh drafting attempts for an explicit human retry of a failed drafting run.
			appendAutoEvent(this.store, { runId: id, actor: "human", type: "run_resumed", data: { from: "failed" }, at: this.now() });
		}
		Object.assign(run, { status: "running", pauseReason: null, error: null, finishedAt: null, updatedAt: this.now() });
		this.store.saveRun(run);
		this.publish(id);
		void this.runner.start(id).catch(() => {});
		return this.getDetail(id);
	}

	/**
	 * "突破上限并继续": raise every budget limit the run has currently reached (tokens / wall clock /
	 * total iterations / current milestone iterations) with headroom beyond current usage, bump charterRev,
	 * and resume driving. Only valid for a run paused on budget.
	 */
	async boostAndResume(id: string): Promise<AutoRunDetail> {
		const run = this.requireRun(id);
		if (run.status !== "paused" || run.pauseReason !== "budget") {
			throw new HttpError(409, "只有因预算/迭代上限暂停的任务可以突破上限继续", "invalid_state");
		}
		if (this.runner.isDriving(id)) throw new HttpError(409, "任务正在运行", "run_driving");
		if (this.store.openBlockingQuestions(id).length > 0) {
			throw new HttpError(409, "还有未回答的问题，请先回答问题卡", "open_questions");
		}
		const charter = this.store.charterOf(run);
		if (!charter) throw badRequest("当前任务没有章程记录，无法调整预算（请先让章程起草完成）");
		const auto = await this.settingsAuto();
		const budget: AutoBudget = { ...autoBudgetDefaultsFromSettings(auto), ...charter.budget };
		const iterations = this.store.listIterations(id);
		const totals = tokenTotals(iterations);
		const wallMs = activeWallClockMs(iterations, this.now());
		const totalExec = iterations.filter((i) => i.role === "executor" && i.milestoneId !== null).length;
		const milestoneIterations = run.currentMilestone ? (this.store.getMilestone(id, run.currentMilestone)?.iterations ?? 0) : 0;
		let changed = false;
		if (totals.total >= budget.maxTokens) {
			budget.maxTokens = Math.min(500_000_000, Math.max(budget.maxTokens * 2, totals.total + 1_000_000));
			changed = true;
		}
		if (wallMs >= budget.maxWallClockMin * 60_000) {
			budget.maxWallClockMin = Math.min(10_080, Math.max(budget.maxWallClockMin * 2, Math.ceil(wallMs / 60_000) + 120));
			changed = true;
		}
		if (totalExec >= budget.maxTotalIterations) {
			budget.maxTotalIterations = Math.min(500, Math.max(budget.maxTotalIterations * 2, totalExec + 20));
			changed = true;
		}
		if (milestoneIterations >= budget.maxIterationsPerMilestone) {
			budget.maxIterationsPerMilestone = Math.min(50, Math.max(budget.maxIterationsPerMilestone * 2, milestoneIterations + 4));
			changed = true;
		}
		if (!changed) {
			// Fallback headroom when the button is pressed without a measured overrun.
			budget.maxTokens = Math.min(500_000_000, budget.maxTokens * 2);
			budget.maxWallClockMin = Math.min(10_080, budget.maxWallClockMin * 2);
			budget.maxTotalIterations = Math.min(500, budget.maxTotalIterations + 10);
			budget.maxIterationsPerMilestone = Math.min(50, budget.maxIterationsPerMilestone + 2);
		}
		const nextCharter: AutoCharter = { ...charter, budget };
		Object.assign(run, {
			charterJson: JSON.stringify(nextCharter),
			charterRev: run.charterRev + 1,
			status: "running",
			pauseReason: null,
			error: null,
			finishedAt: null,
			updatedAt: this.now(),
		});
		this.store.saveRun(run);
		this.publish(id);
		void this.runner.start(id).catch(() => {});
		return this.getDetail(id);
	}

	async cancel(id: string): Promise<AutoRunDetail> {
		const run = this.requireRun(id);
		if (this.runner.isDriving(id)) {
			await this.runner.cancel(id);
		} else if (ACTIVE_OR_PAUSED.includes(run.status)) {
			Object.assign(run, { status: "cancelled", pauseReason: null, updatedAt: this.now(), finishedAt: this.now() });
			this.store.saveRun(run);
			this.publish(id);
		}
		return this.getDetail(id);
	}

	async discard(id: string, options: { keepShadow?: boolean } = {}): Promise<{ ok: true }> {
		this.requireRun(id);
		if (this.runner.isDriving(id)) await this.runner.cancel(id);
		if (!options.keepShadow) await discardShadowWorkspace(this.deps.dataDir, id).catch(() => {});
		this.store.deleteRun(id);
		this.publish(id);
		return { ok: true };
	}
}

/** Re-exported for routes/tests that want the question view type. */
export type { AutoQuestion, AutoCharter };
