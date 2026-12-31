import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type {
	AutoApplyInfo,
	AutoCharter,
	AutoCheckResult,
	AutoGoalSuggestion,
	AutoIterationView,
	AutoMilestoneView,
	AutoModelOverrides,
	AutoQuestion,
	AutoReport,
	AutoRun,
	AutoRunDetail,
	AutoSessionDetail,
	MagpieModel,
	ThinkingLevel,
	Workspace,
} from "@app/protocol";
import { acpAgentFromModel, deriveAutoNextGoal } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { ModelSelect, ProjectSelect, type ModelSelectAcpAgent } from "../../components/selectors";
import { formatRelativeTime } from "../../format";
import { t, useI18n } from "../../i18n";
import { displayLabel, type DisplaySettings } from "../../display";
import { TranscriptStream } from "../chat/TranscriptStream";
import { DocPicker } from "./DocPicker";
import { fromCharterV3View, toCharterV3View } from "./charter-v3";

export interface AutoRunsViewProps {
	workspaces: Workspace[];
	models: MagpieModel[];
	activeWorkspaceId: string;
	version: number;
	/** Chat display mode (普通 / 极简 / 安静折叠 / 安静); session transcripts inside auto mode follow it too. */
	display: DisplaySettings;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	onClose: () => void;
}

type Tone = "ok" | "warn" | "bad" | "live" | "muted";
type IconTone = "amber" | "blue" | "green" | "red" | "gray";

function runStatusMap(): Record<string, { label: string; tone: Tone; icon: string; iconTone: IconTone }> {
	return {
		drafting: { label: t("auto.status.drafting"), tone: "live", icon: "brain", iconTone: "blue" },
		awaiting_confirm: { label: t("auto.status.awaitingConfirm"), tone: "warn", icon: "edit", iconTone: "amber" },
		running: { label: t("auto.status.running"), tone: "live", icon: "play", iconTone: "blue" },
		needs_input: { label: t("auto.status.needsInput"), tone: "warn", icon: "help", iconTone: "amber" },
		paused: { label: t("auto.status.paused"), tone: "warn", icon: "pause", iconTone: "amber" },
		done: { label: t("auto.status.done"), tone: "ok", icon: "check", iconTone: "green" },
		failed: { label: t("auto.status.failed"), tone: "bad", icon: "x", iconTone: "red" },
		cancelled: { label: t("auto.status.cancelled"), tone: "muted", icon: "stop", iconTone: "gray" },
	};
}

/** Human-readable sub-phase while `status === "running"`: delivery/finalization phases don't create a new iteration row. */
function runPhaseMap(): Record<string, { short: string; title: string; hint: string; icon: string }> {
	return {
		prepare: {
			short: t("auto.phase.prepare.short"),
			title: t("auto.phase.prepare.title"),
			hint: t("auto.phase.prepare.hint"),
			icon: "folder",
		},
		iterate: {
			short: t("auto.phase.iterate.short"),
			title: t("auto.phase.iterate.title"),
			hint: t("auto.phase.iterate.hint"),
			icon: "play",
		},
		final_gates: {
			short: t("auto.phase.finalGates.short"),
			title: t("auto.phase.finalGates.title"),
			hint: t("auto.phase.finalGates.hint"),
			icon: "shield",
		},
		artifact: {
			short: t("auto.phase.artifact.short"),
			title: t("auto.phase.artifact.title"),
			hint: t("auto.phase.artifact.hint"),
			icon: "file-text",
		},
		clean_room: {
			short: t("auto.phase.cleanRoom.short"),
			title: t("auto.phase.cleanRoom.title"),
			hint: t("auto.phase.cleanRoom.hint"),
			icon: "shield",
		},
	};
}

function roleLabels(): Record<string, string> {
	return { draft: t("auto.role.draft"), executor: t("auto.role.executor"), auditor: t("auto.role.auditor"), system: t("auto.role.system") };
}

function iterStatusMap(): Record<string, { label: string; tone: Tone }> {
	return {
		running: { label: t("auto.iterStatus.running"), tone: "live" },
		done: { label: t("auto.iterStatus.done"), tone: "ok" },
		aborted: { label: t("auto.iterStatus.aborted"), tone: "warn" },
		failed: { label: t("auto.iterStatus.failed"), tone: "bad" },
	};
}

function pauseReasonLabel(key: string): string {
	switch (key) {
		case "user": return t("auto.pause.user");
		case "needs_input": return t("auto.pause.needsInput");
		case "preflight": return t("auto.pause.preflight");
		case "confirm_milestone": return t("auto.pause.confirmMilestone");
		case "stagnant": return t("auto.pause.stagnant");
		case "audit_exhausted": return t("auto.pause.auditExhausted");
		case "audit_needs_human": return t("auto.pause.auditNeedsHuman");
		case "budget": return t("auto.pause.budget");
		case "check_tampered": return t("auto.pause.checkTampered");
		case "mutation_dirty": return t("auto.pause.mutationDirty");
		case "mutation_weak": return t("auto.pause.mutationWeak");
		case "error": return t("auto.pause.error");
		case "final_checks": return t("auto.pause.finalChecks");
		case "executor_lost": return t("auto.pause.executorLost");
		case "delivery_blocked": return t("auto.pause.deliveryBlocked");
		default: return key;
	}
}

function auditLabelMap(): Record<string, { label: string; tone: Tone }> {
	return {
		met: { label: t("auto.audit.met"), tone: "ok" },
		not_met: { label: t("auto.audit.notMet"), tone: "bad" },
		needs_human: { label: t("auto.audit.needsHuman"), tone: "warn" },
	};
}

function outcomeLabelMap(): Record<string, { label: string; tone: Tone }> {
	return {
		done: { label: t("auto.outcome.done"), tone: "ok" },
		failed: { label: t("auto.outcome.failed"), tone: "bad" },
		cancelled: { label: t("auto.outcome.cancelled"), tone: "muted" },
		paused: { label: t("auto.outcome.paused"), tone: "warn" },
	};
}

function fmtDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "—";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
	const m = Math.floor(ms / 60_000);
	const s = Math.round((ms % 60_000) / 1000);
	if (m >= 60) {
		const h = Math.floor(m / 60);
		const rm = m % 60;
		return rm > 0 ? `${h}h ${rm}m` : `${h}h`;
	}
	return `${m}m ${s}s`;
}

function fmtTokens(n: number): string {
	if (!Number.isFinite(n) || n <= 0) return "0";
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
	if (n >= 100_000) return `${Math.round(n / 1_000)}k`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
	return String(Math.round(n));
}

function fmtInt(n: number): string {
	return Math.round(n).toLocaleString("en-US");
}

/** Closing next steps: report nextSteps first, then fall back to the last executor handover that had any. */
function nextStepsOf(detail: AutoRunDetail): string[] {
	const fromReport = detail.report?.nextSteps ?? [];
	if (fromReport.length > 0) return fromReport;
	const handover = [...detail.iterations].reverse().find((i) => i.role === "executor" && (i.handover?.nextSteps?.length ?? 0) > 0)?.handover;
	return handover?.nextSteps ?? [];
}

/** Renders backtick-wrapped spans in a goal as inline code chips. */
function renderGoal(text: string): ReactNode {
	const parts = text.split(/(`[^`]+`)/g);
	return parts.map((part, i) =>
		part.length > 2 && part.startsWith("`") && part.endsWith("`") ? (
			<code key={i}>{part.slice(1, -1)}</code>
		) : (
			<span key={i}>{part}</span>
		),
	);
}

interface Usage {
	tokens: number;
	input: number;
	output: number;
	wallMs: number;
	execTotal: number;
	milestoneIters: number;
}

/** Mirrors the server's budget accounting (tokenTotals / activeWallClockMs / executor counts). */
function computeUsage(detail: AutoRunDetail, run: AutoRun, now: number): Usage {
	let input = 0;
	let output = 0;
	let wallMs = 0;
	let execTotal = 0;
	for (const it of detail.iterations) {
		input += it.tokens?.input ?? 0;
		output += it.tokens?.output ?? 0;
		const end = it.finishedAt ?? (it.status === "running" ? now : it.startedAt);
		wallMs += Math.max(0, end - it.startedAt);
		if (it.role === "executor" && it.milestoneId !== null) execTotal += 1;
	}
	const current = run.currentMilestone ? detail.milestones.find((m) => m.id === run.currentMilestone) : undefined;
	return { tokens: input + output, input, output, wallMs, execTotal, milestoneIters: current?.iterations ?? 0 };
}

function pct(value: number, max: number): number {
	if (!Number.isFinite(max) || max <= 0) return 0;
	return Math.min(100, Math.max(0, (value / max) * 100));
}

function ActionError({ text }: { text: string }) {
	if (!text) return null;
	return <div className="error-banner">{text}</div>;
}

/** Collapsible block with a rotating chevron and a polling-safe open state. */
function Fold({
	summary,
	hint,
	defaultOpen,
	className,
	children,
}: {
	summary: ReactNode;
	hint?: ReactNode;
	defaultOpen?: boolean;
	className?: string;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(() => !!defaultOpen);
	return (
		<details
			className={`auto-c-fold${className ? ` ${className}` : ""}`}
			open={open}
			onToggle={(e) => setOpen(e.currentTarget.open)}
		>
			<summary>
				<Icon name="chevron-right" size={12} className="auto-c-fold-chev" />
				<span>{summary}</span>
				{hint ? <small>{hint}</small> : null}
			</summary>
			<div className="auto-c-fold-body">{children}</div>
		</details>
	);
}

function CheckList({ results }: { results: readonly AutoCheckResult[] }) {
	const [open, setOpen] = useState<Record<string, boolean>>({});
	if (results.length === 0) return <div className="muted auto-small">{t("auto.checks.empty")}</div>;
	return (
		<div className="auto-c-checks">
			{results.map((r) => (
				<div key={r.checkId} className={`auto-c-chk ${r.ok ? "pass" : "fail"}`}>
					<span className="auto-c-chk-ic">
						<Icon name={r.ok ? "check" : "x"} size={13} />
					</span>
					<span className="auto-c-chk-id">{r.checkId}</span>
					<span className="auto-c-chk-desc">{r.summary}</span>
					<span className="auto-c-chk-meta">{fmtDuration(r.durationMs)}</span>
					{r.output ? (
						<button
							type="button"
							className="auto-c-chk-output-btn"
							onClick={() => setOpen((cur) => ({ ...cur, [r.checkId]: !cur[r.checkId] }))}
						>
							{open[r.checkId] ? t("auto.checks.hideOutput") : t("auto.checks.viewOutput")}
						</button>
					) : null}
					{open[r.checkId] && r.output ? <pre className="auto-pre">{r.output}</pre> : null}
				</div>
			))}
		</div>
	);
}

function QuestionCard({
	question,
	busy,
	onAnswer,
}: {
	question: AutoQuestion;
	busy: boolean;
	onAnswer: (optionId: string | undefined, text: string | undefined) => void;
}) {
	const [text, setText] = useState("");
	const kind = typeof question.meta?.kind === "string" ? question.meta.kind : "";
	const canAnswer = question.status === "open" || question.status === "defaulted";
	const chosen = question.answer?.optionId;
	const chosenLabel = question.options.find((o) => o.id === chosen)?.label ?? chosen ?? "";
	return (
		<div className={`auto-c-q${question.status === "open" && question.blocking ? " blocking" : ""}`}>
			<div className="auto-c-q-head">
				<span className={`auto-c-pill ${question.blocking ? "warn" : "live"}`}>
					{question.blocking ? t("auto.question.blocking") : t("auto.question.nonBlocking")}
				</span>
				<span className={`auto-c-pill ${question.status === "open" ? "warn" : question.status === "answered" ? "ok" : "live"}`}>
					{question.status === "open" ? t("auto.question.waitingAnswer") : question.status === "answered" ? t("auto.question.answered") : t("auto.question.defaultContinue")}
				</span>
				{kind ? <span className="auto-c-pill muted mono">{kind}</span> : null}
				<span className="muted auto-small">{formatRelativeTime(question.createdAt)}</span>
			</div>
			<div className="auto-c-q-text">{question.question}</div>
			{question.status !== "open" && question.answer ? (
				<div className="auto-c-q-answer">
					{t("auto.question.answerPrefix", {
					answer: `${chosen ? chosenLabel : ""}${question.answer.text ? `${chosen ? t("auto.question.colon") : ""}${question.answer.text}` : ""}`,
				})}
				<span className="muted">{t("auto.question.byWrap", { who: question.answer.answeredBy === "human" ? t("auto.question.byHuman") : t("auto.question.byDefault") })}</span>
				</div>
			) : null}
			{canAnswer && question.options.length > 0 ? (
				<div className="auto-c-q-options">
					{question.options.map((o) => (
						<button
							key={o.id}
							type="button"
							className={`btn sm auto-c-q-opt${o.id === question.defaultOptionId ? " primary" : ""}`}
							disabled={busy}
							onClick={() => onAnswer(o.id, text.trim() || undefined)}
						>
							<span className="auto-c-q-opt-label">
								{o.label}
								{o.id === question.defaultOptionId ? t("auto.question.defaultTag") : ""}
								{o.reversible ? t("auto.question.reversible") : t("auto.question.irreversible")}
								{o.checkChange ? t("auto.question.checkChange", { id: o.checkChange.id }) : ""}
							</span>
						</button>
					))}
				</div>
			) : null}
			{canAnswer ? (
				<div className="auto-c-q-row">
					<input
						className="input"
						placeholder={t("auto.question.textPlaceholder")}
						value={text}
						onChange={(e) => setText(e.target.value)}
					/>
					<button
						type="button"
						className="btn sm"
						disabled={busy || !text.trim()}
						onClick={() => onAnswer(undefined, text.trim())}
					>
						{t("auto.question.submitTextOnly")}
					</button>
				</div>
			) : null}
		</div>
	);
}

function CharterSummary({ charter, milestones }: { charter: AutoCharter; milestones: AutoMilestoneView[] }) {
	const ROLE_LABEL = roleLabels();
	const statusOf = (id: string) => milestones.find((m) => m.id === id)?.status ?? "pending";
	const byId = new Map(charter.checks.map((c) => [c.id, c]));
	return (
		<div className="auto-c-charter">
			<div className="auto-c-kv">
				<span>{t("auto.charter.goal")}</span>
				<span>{charter.goal}</span>
			</div>
			<div className="auto-c-kv">
				<span>{t("auto.charter.constraints")}</span>
				<span className="auto-c-tags">
					{charter.constraints.length === 0 ? (
						<span className="muted">{t("auto.charter.none")}</span>
					) : (
						charter.constraints.map((c, i) => (
							<span key={i} className="auto-c-tag">
								{c}
							</span>
						))
					)}
				</span>
			</div>
			<div className="auto-c-kv">
				<span>{t("auto.charter.budget")}</span>
				<span className="mono">
					{t("auto.charter.budgetSummary", {
						maxPerMs: charter.budget.maxIterationsPerMilestone,
						maxTotal: charter.budget.maxTotalIterations,
						timeout: charter.budget.iterationTimeoutMin ?? 60,
						maxWall: charter.budget.maxWallClockMin,
						maxTokens: fmtInt(charter.budget.maxTokens),
						maxAudits: charter.budget.maxAuditsPerMilestone,
					})}
				</span>
			</div>
			{charter.models && (charter.models.draft || charter.models.executor || charter.models.auditor) ? (
				<div className="auto-c-kv">
					<span>{t("auto.charter.roleModels")}</span>
					<span className="mono">
						{(["draft", "executor", "auditor"] as const)
							.filter((role) => Boolean(charter.models?.[role]))
							.map((role) => `${ROLE_LABEL[role]} ${charter.models![role]}`)
							.join(" · ")}
					</span>
				</div>
			) : null}
			<div className="auto-c-kv">
				<span>{t("auto.charter.milestones")}</span>
				<div className="auto-c-ms-grid">
					{charter.milestones.map((m) => {
						const st = statusOf(m.id);
						return (
							<div key={m.id} className={`auto-c-ms ${st}`}>
								<span className="auto-c-ms-dot">
									{st === "done" ? <Icon name="check" size={11} /> : st === "active" ? <Icon name="chevron-right" size={11} /> : null}
								</span>
								<div>
									<div className="auto-c-ms-title">
										<span>
											{m.id} {m.title}
										</span>
										<span className={`auto-c-pill ${st === "done" ? "ok" : st === "active" ? "live" : "muted"}`}>
											{st === "done" ? t("auto.ms.done") : st === "active" ? t("auto.ms.active") : t("auto.ms.pending")}
										</span>
										{m.review === "ask" ? <span className="auto-c-pill warn">{t("auto.ms.reviewAsk")}</span> : null}
									</div>
									<p>{m.brief}</p>
									<div className="auto-c-tags">
										{m.checks.map((id) => (
											<span key={id} className="auto-c-tag mono">
												{id}: {byId.get(id)?.desc ?? "?"}
											</span>
										))}
									</div>
								</div>
							</div>
						);
					})}
				</div>
			</div>
			<div>
				<div className="auto-c-sub">{t("auto.charter.checksTitle")}</div>
				<div className="auto-c-defs">
					{charter.checks.map((c) => (
						<div key={c.id} className="auto-c-def">
							<span className="auto-c-def-id">{c.id}</span>
							<span className="auto-c-def-desc">{c.desc}</span>
							<code className="auto-c-def-cmd">
								{c.cmd ??
									(c.expect
										? `${c.expect.contains !== undefined ? t("auto.charter.checkContains", { file: c.expect.file, value: JSON.stringify(c.expect.contains) }) : `${c.expect.file} jsonPath ${JSON.stringify(c.expect.jsonPath)}`}`
										: "")}
							</code>
							{c.negative ? <span className="auto-c-pill warn">{t("auto.charter.negative")}</span> : null}
							{charter.done.includes(c.id) ? <span className="auto-c-pill ok">{t("auto.charter.finalCheck")}</span> : null}
						</div>
					))}
				</div>
			</div>
		</div>
	);
}

function IterationTurn({
	it,
	session,
	sessionLoading,
	sessionShown,
	onToggleSession,
	display,
	expandedFolds,
	onToggleFold,
}: {
	it: AutoIterationView;
	session: AutoSessionDetail | null;
	sessionLoading: boolean;
	sessionShown: boolean;
	onToggleSession: () => void;
	display: DisplaySettings;
	expandedFolds: ReadonlySet<string>;
	onToggleFold: (id: string) => void;
}) {
	const ROLE_LABEL = roleLabels();
	const ITER_STATUS = iterStatusMap();
	const AUDIT_LABEL = auditLabelMap();
	const isSystem = it.role === "system";
	const status = isSystem ? { label: t("auto.iter.logged"), tone: "warn" as Tone } : ITER_STATUS[it.status] ?? { label: it.status, tone: "muted" as Tone };
	const handover = it.handover;
	const audit = it.audit;
	const auditMeta = audit ? AUDIT_LABEL[audit.verdict] : null;
	const avatarTone = isSystem
		? "warn"
		: it.status === "failed"
			? "bad"
			: it.status === "aborted"
				? "warn"
				: it.role === "auditor"
					? "auditor"
					: it.role === "draft"
						? "draft"
						: "executor";
	const avatarIcon = isSystem
		? "shield"
		: avatarTone === "bad"
			? "x"
			: avatarTone === "warn"
				? "clock"
				: it.role === "auditor"
					? "eye"
					: it.role === "draft"
						? "layers"
						: "play";
	const errClass = it.status === "failed" ? "bad" : "err";
	const hasHandoverExtra =
		!!handover &&
		(handover.decisions.length > 0 || handover.nextSteps.length > 0 || (handover.openQuestions?.length ?? 0) > 0 || handover.updatedBy === "human");
	const elapsed = fmtDuration((it.finishedAt ?? Date.now()) - it.startedAt);
	const hasBody =
		Boolean(it.error) ||
		isSystem ||
		Boolean(handover?.summary) ||
		(!handover?.summary && !it.error && it.role === "draft") ||
		hasHandoverExtra ||
		Boolean(audit && auditMeta) ||
		Boolean(it.checks) ||
		sessionShown;
	return (
		<div className={`auto-c-turn ${it.status}${hasBody ? " has-body" : ""}`}>
			<div className="auto-c-t-head">
				<span className={`auto-c-av ${avatarTone}`}>
					<Icon name={avatarIcon} size={13} />
				</span>
				<span className="auto-c-t-name">
					{isSystem ? (
						t("auto.role.system")
					) : (
						<>
							{ROLE_LABEL[it.role] ?? it.role}
							{it.milestoneId ? ` · ${it.milestoneId}` : it.role !== "draft" ? " · final" : ""}
						</>
					)}
				</span>
				<span className="auto-c-t-idx">#{it.idx}</span>
				<span className={`auto-c-pill ${status.tone}`}>
					{it.status === "running" ? <span className="auto-c-pulse" /> : null}
					{status.label}
				</span>
				{audit && auditMeta ? <span className={`auto-c-pill ${auditMeta.tone}`}>{auditMeta.label}</span> : null}
				{handover?.status === "milestone_ready" ? <span className="auto-c-pill ok">{t("auto.iter.milestoneReady")}</span> : null}
				{handover?.status === "blocked" ? <span className="auto-c-pill warn">{t("auto.iter.declaredBlocked")}</span> : null}
				{handover?.updatedBy === "human" ? <span className="auto-c-pill warn">{t("auto.iter.handoverEdited")}</span> : null}
				<span className="auto-c-t-right">
					{!isSystem ? (
						<span className="auto-c-t-when">
							{elapsed}
							{it.tokens ? ` · ↑${fmtTokens(it.tokens.input)} ↓${fmtTokens(it.tokens.output)}` : ""}
						</span>
					) : null}
					{it.sessionId ? (
						<button
							type="button"
							className="btn ghost sm auto-c-session-btn"
							disabled={sessionLoading}
							onClick={onToggleSession}
						>
							<Icon name="eye" size={11} /> {sessionLoading ? t("auto.common.loading") : sessionShown ? t("auto.iter.collapseSession") : t("auto.iter.viewSession")}
						</button>
					) : null}
				</span>
			</div>
			{hasBody ? (
				<div className="auto-c-t-body">
					{it.error ? <p className={errClass}>{it.errorKind ? `[${it.errorKind}] ` : ""}{it.error}</p> : null}
					{isSystem ? (
						<p className="dim" style={{ marginTop: 4 }}>
							{t("auto.iter.systemNote")}
						</p>
					) : null}
					{handover?.summary ? <p className={it.error ? "dim" : ""}>{handover.summary}</p> : null}
					{!handover?.summary && !it.error && it.role === "draft" ? (
						<p className="dim">{t("auto.iter.draftingSummary")}</p>
					) : null}
					{hasHandoverExtra && handover ? (
						<Fold summary={t("auto.iter.handoverDetails")}>
							<div className="auto-c-well auto-c-kvs">
								{handover.decisions.length > 0 ? (
									<div>
										<b>{t("auto.iter.decisions")}</b>
										{handover.decisions.join("；")}
									</div>
								) : null}
								{handover.nextSteps.length > 0 ? (
									<div>
										<b>{t("auto.iter.nextSteps")}</b>
										{handover.nextSteps.join("；")}
									</div>
								) : null}
								{handover.openQuestions && handover.openQuestions.length > 0 ? (
									<div>
										<b>{t("auto.iter.openQuestions")}</b>
										{handover.openQuestions.join("；")}
									</div>
								) : null}
								{handover.updatedBy === "human" ? (
									<div>
										<b>{t("auto.iter.source")}</b>{t("auto.iter.humanModified")}
									</div>
								) : null}
							</div>
						</Fold>
					) : null}
					{audit && auditMeta ? (
						<div className="auto-c-audit">
							<p>{audit.summary}</p>
							{audit.concerns.length > 0 || audit.outOfScope.length > 0 ? (
								<Fold summary={t("auto.iter.auditOpinions")} hint={t("auto.iter.auditHint", { concerns: audit.concerns.length, outOfScope: audit.outOfScope.length })}>
									<div className="auto-c-well">
										{audit.concerns.length > 0 ? (
											<ul className="auto-c-bullets">
												{audit.concerns.map((c, i) => (
													<li key={i}>
														{c.item} <span className="auto-c-ev">{t("auto.iter.evidence", { evidence: c.evidence })}</span>
													</li>
												))}
											</ul>
										) : null}
										{audit.outOfScope.length > 0 ? (
											<div className="auto-c-kvs auto-c-audit-out">
												<b>{t("auto.iter.outOfScopeLabel")}</b>
												{audit.outOfScope.join("；")}
											</div>
										) : null}
									</div>
								</Fold>
							) : null}
						</div>
					) : null}
					{it.checks ? (
						<Fold
							summary={t("auto.iter.checkResults")}
							hint={t("auto.iter.checksPassed", { passed: it.checks.filter((c) => c.ok).length, total: it.checks.length })}
							defaultOpen={it.status === "running"}
						>
							<div className="auto-c-well">
								<CheckList results={it.checks} />
							</div>
						</Fold>
					) : null}
					{sessionShown ? (
						<div className="auto-c-session">
							<div className="auto-c-session-head">
								<b>{t("auto.iter.sessionRecord", { model: session?.model ?? "…" })}</b>
								{session ? (
									<span>
										{t("auto.iter.messageCount", { count: session.messages.length, running: session.running ? t("auto.iter.liveRefresh") : "" })}
									</span>
								) : (
									<span>{t("auto.iter.loadingShort")}</span>
								)}
								<span className="auto-c-pill muted">{t("auto.iter.displayMode", { mode: displayLabel(display) })}</span>
							</div>
							{session ? (
								session.entries && session.entries.length > 0 ? (
									<div className="auto-session-stream">
										<TranscriptStream
											entries={session.entries}
											display={display}
											expandedFolds={expandedFolds}
											onToggleFold={onToggleFold}
										/>
									</div>
								) : (
									<div className="auto-c-session-empty">{t("auto.iter.noMessagesYet")}</div>
								)
							) : sessionLoading ? (
								<div className="auto-c-session-empty">{t("auto.iter.loadingSession")}</div>
							) : (
								<div className="auto-c-session-empty">{t("auto.iter.sessionUnavailable")}</div>
							)}
						</div>
					) : null}
				</div>
			) : null}
		</div>
	);
}

function ReportView({
	report,
	applyInfo,
	onContinueNext,
	notify,
}: {
	report: AutoReport;
	applyInfo?: AutoApplyInfo | null;
	onContinueNext?: (() => void) | null;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
}) {
	const OUTCOME_LABEL = outcomeLabelMap();
	const outcome = OUTCOME_LABEL[report.outcome] ?? { label: report.outcome, tone: "muted" as Tone };
	const outTone = report.outcome === "done" ? "executor" : report.outcome === "failed" ? "bad" : "warn";
	const outIcon = report.outcome === "done" ? "check" : report.outcome === "failed" ? "x" : "clipboard";
	const copyHint = async () => {
		try {
			await navigator.clipboard.writeText(report.applyHint);
			notify(t("auto.report.copiedApplyCmd"), "ok");
		} catch (err) {
			notify(t("auto.report.copyFailed", { error: errorText(err) }), "error");
		}
	};
	return (
		<div className="auto-c-report">
			<div className="auto-c-report-head">
				<span className={`auto-c-av ${outTone}`}>
					<Icon name={outIcon} size={14} />
				</span>
				<span className="auto-c-report-title">{report.outcome === "done" ? t("auto.report.titleDone") : t("auto.report.title")}</span>
				<span className={`auto-c-pill ${outcome.tone}`}>{outcome.label}</span>
				<span className="auto-c-report-cost">
					{t("auto.report.costSummary", {
						input: fmtTokens(report.cost.inputTokens),
						output: fmtTokens(report.cost.outputTokens),
						wall: fmtDuration(report.cost.wallClockMs),
					})}
					{report.cost.invocationTokens
						? t("auto.report.leafCostSummary", {
								input: fmtTokens(report.cost.invocationTokens.input),
								output: fmtTokens(report.cost.invocationTokens.output),
							})
						: ""}
				</span>
			</div>
			<div>
				<div className="auto-c-sub">{t("auto.report.doneChecks")}</div>
				{report.doneChecks.length > 0 ? (
					<CheckList results={report.doneChecks} />
				) : (
					<div className="muted auto-small">{t("auto.report.noFinalChecks")}</div>
				)}
			</div>
			{report.mutationProofs && report.mutationProofs.length > 0 ? (
				<div>
					<div className="auto-c-sub">{t("auto.report.proofsTitle")}</div>
					<div className="auto-c-proofs">
						{report.mutationProofs.map((p) => (
							<div key={p.checkId} className="auto-c-proof">
								<span className="auto-c-proof-id">{p.checkId}</span>
								<span className={`auto-c-pill ${p.status === "proven" ? "ok" : p.status === "skipped" ? "muted" : "warn"}`}>
									{p.status}
								</span>
								<span className="auto-c-proof-detail">{p.detail}</span>
							</div>
						))}
					</div>
				</div>
			) : null}
			{report.finalAudit ? (
				<div>
					<div className="auto-c-sub">{t("auto.report.finalAuditTitle")}</div>
					<div className="auto-c-audit">
						<div className="auto-c-audit-head">
							<span>{report.finalAudit.summary}</span>
						</div>
						{report.finalAudit.concerns.length > 0 ? (
							<ul className="auto-c-bullets" style={{ marginTop: 4 }}>
								{report.finalAudit.concerns.map((c, i) => (
									<li key={i}>
										{c.item} <span className="auto-c-ev">{t("auto.iter.evidence", { evidence: c.evidence })}</span>
									</li>
								))}
							</ul>
						) : null}
						{report.finalAudit.outOfScope.length > 0 ? (
							<div className="auto-c-kvs auto-c-audit-out">
								<b>{t("auto.report.outOfScope")}</b>
								{report.finalAudit.outOfScope.join("；")}
							</div>
						) : null}
					</div>
				</div>
			) : null}
			{report.advisories.length > 0 ? (
				<div>
					<div className="auto-c-sub">{t("auto.report.advisories")}</div>
					<ul className="auto-c-bullets">
						{report.advisories.map((a, i) => (
							<li key={i}>{a}</li>
						))}
					</ul>
				</div>
			) : null}
			{report.nextSteps.length > 0 ? (
				<div>
					<div className="auto-c-sub">{t("auto.iter.nextSteps")}</div>
					<ul className="auto-c-bullets">
						{report.nextSteps.map((s, i) => (
							<li key={i}>{s}</li>
						))}
					</ul>
				</div>
			) : null}
			{onContinueNext ? (
				<div className="auto-c-report-copyrow">
					<div className="auto-c-sub">{t("auto.report.continueTitle")}</div>
					<span className="grow" />
					<button type="button" className="btn sm" onClick={onContinueNext}>
						<Icon name="play" size={11} /> {t("auto.report.newFromNextSteps")}
					</button>
				</div>
			) : null}
			{applyInfo ? (
				<div>
					<div className="auto-c-sub">{t("auto.report.applyTitle")}</div>
					<div className="auto-c-applyinfo">
						<span
							className={`auto-c-pill ${applyInfo.status === "applied" ? "ok" : applyInfo.status === "failed" ? "bad" : "warn"}`}
						>
							{applyInfo.status === "applied" ? t("auto.report.applied") : applyInfo.status === "failed" ? t("auto.report.notApplied") : t("auto.report.rolledBack")}
						</span>
						{applyInfo.status === "applied" && applyInfo.strategy === "git_branch" ? (
							<span className="mono">
								{applyInfo.branch}
								{applyInfo.commit ? ` @ ${applyInfo.commit.slice(0, 8)}` : ""}
							</span>
						) : null}
						{applyInfo.status === "applied" && applyInfo.strategy === "files" ? (
							<span>{t("auto.report.filesApplied")}</span>
						) : null}
						{applyInfo.message ? <span>{applyInfo.message}</span> : null}
						{applyInfo.nextRunId ? <span>{t("auto.report.autoContinued")}</span> : null}
						{applyInfo.cleanedAt ? <span>{t("auto.report.shadowCleaned")}</span> : null}
					</div>
					{applyInfo.push ? (
						<div className="auto-c-applyinfo" style={{ marginTop: 2 }}>
							<span
								className={`auto-c-pill ${
									applyInfo.push.status === "failed" ? "bad" : applyInfo.push.status === "pr_created" ? "ok" : "warn"
								}`}
							>
								{applyInfo.push.status === "pr_created" ? t("auto.report.prCreated") : applyInfo.push.status === "pushed" ? t("auto.report.branchPushed") : t("auto.report.pushFailed")}
							</span>
							{applyInfo.push.prUrl ? (
								<a className="auto-c-extlink" href={applyInfo.push.prUrl} target="_blank" rel="noreferrer">
									{applyInfo.push.prUrl}
								</a>
							) : null}
							{applyInfo.push.message ? <span>{applyInfo.push.message}</span> : null}
						</div>
					) : null}
					{applyInfo.checks && applyInfo.checks.length > 0 ? <CheckList results={applyInfo.checks} /> : null}
				</div>
			) : null}
			{report.applyHint ? (
				<div>
					<div className="auto-c-report-copyrow">
						<div className="auto-c-sub">{t("auto.report.applyHintTitle")}</div>
						<span className="grow" />
						<button type="button" className="btn ghost sm" onClick={() => void copyHint()}>
							<Icon name="copy" size={12} /> {t("auto.report.copyCommand")}
						</button>
					</div>
					<pre className="auto-c-report-pre">{report.applyHint}</pre>
				</div>
			) : null}
		</div>
	);
}

function modelTargetLabel(spec: string | null | undefined, models: readonly MagpieModel[], agents: readonly ModelSelectAcpAgent[]): string {
	if (!spec) return t("auto.model.default");
	const agentId = acpAgentFromModel(spec);
	if (agentId) return `ACP · ${agents.find((agent) => agent.id === agentId)?.name?.trim() || agentId}`;
	return models.find((model) => model.id === spec)?.name ?? spec;
}

export function AutoRunsView({ workspaces, models, activeWorkspaceId, version, display, notify, onClose }: AutoRunsViewProps) {
	const { t, locale } = useI18n();
	const RUN_STATUS = useMemo(runStatusMap, [locale]);
	const RUN_PHASE = useMemo(runPhaseMap, [locale]);
	const ROLE_LABEL = useMemo(roleLabels, [locale]);
		const [runs, setRuns] = useState<AutoRun[]>([]);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [selectedId, setSelectedId] = useState<string | null>(null);
	const [detail, setDetail] = useState<AutoRunDetail | null>(null);
	const [detailLoading, setDetailLoading] = useState(false);
	const [actionError, setActionError] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [tick, setTick] = useState(0);
	const [runQuery, setRunQuery] = useState("");

	// create view
	const [showCreate, setShowCreate] = useState(false);
	const [formWorkspace, setFormWorkspace] = useState(activeWorkspaceId || workspaces[0]?.id || "");
	const [formGoal, setFormGoal] = useState("");
	const [formDocs, setFormDocs] = useState<string[]>([]);
	const [formModel, setFormModel] = useState<string | null>(null);
	const [formDraftModel, setFormDraftModel] = useState<string | null>(null);
	const [formExecutorModel, setFormExecutorModel] = useState<string | null>(null);
	const [formAuditorModel, setFormAuditorModel] = useState<string | null>(null);
	const [acpAgents, setAcpAgents] = useState<readonly ModelSelectAcpAgent[]>([]);
	const [formThinking, setFormThinking] = useState<ThinkingLevel | null>(null);
	const [formError, setFormError] = useState("");
	const [docPickerOpen, setDocPickerOpen] = useState(false);
	const [goalSuggestion, setGoalSuggestion] = useState<AutoGoalSuggestion | null>(null);
	const [goalGenerating, setGoalGenerating] = useState(false);
	const [goalSuggestError, setGoalSuggestError] = useState("");
	const goalWasAutoFilledRef = useRef(false);

	// ACP agents available as `acp:<id>` role models alongside magpie models.
	useEffect(() => {
		let cancelled = false;
		fetch("/api/acp/agents")
			.then((res) => (res.ok ? res.json() : null))
			.then((data: unknown) => {
				if (cancelled || !data || typeof data !== "object") return;
				const list = (data as { agents?: unknown }).agents;
				if (!Array.isArray(list)) return;
				const parsed: ModelSelectAcpAgent[] = [];
				for (const item of list) {
					if (!item || typeof item !== "object") continue;
					const raw = item as { id?: unknown; name?: unknown; description?: unknown };
					if (typeof raw.id !== "string" || !raw.id.trim()) continue;
					parsed.push({
						id: raw.id.trim(),
						...(typeof raw.name === "string" ? { name: raw.name } : {}),
						...(typeof raw.description === "string" ? { description: raw.description } : {}),
					});
				}
				setAcpAgents(parsed);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, []);

	// charter JSON editing
	const [charterDraft, setCharterDraft] = useState<string | null>(null);
	const [charterFormat, setCharterFormat] = useState<"v1" | "v3">("v1");
	const [charterError, setCharterError] = useState("");
	const editorRef = useRef<HTMLDivElement | null>(null);
	const scrollRef = useRef<HTMLDivElement | null>(null);

	const [steerText, setSteerText] = useState("");
	const [sessionView, setSessionView] = useState<{ idx: number; data: AutoSessionDetail | null } | null>(null);
	const [sessionLoading, setSessionLoading] = useState(false);
	/** Quiet-mode fold rows expanded inside the session transcript viewer. */
	const [sessionFolds, setSessionFolds] = useState<Set<string>>(() => new Set());
	const toggleSessionFold = useCallback((id: string) => {
		setSessionFolds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	}, []);

	const wsName = useCallback(
		(id: string) => workspaces.find((w) => w.id === id)?.name ?? t("auto.workspace.removed"),
		[workspaces, locale],
	);

	const loadRuns = useCallback(async () => {
		try {
			const list = await api.get<AutoRun[]>("/api/auto/runs");
			setRuns(list);
			setLoadError(null);
			setSelectedId((cur) => (cur && list.some((r) => r.id === cur) ? cur : (list[0]?.id ?? null)));
		} catch (err) {
			setLoadError(errorText(err));
		} finally {
			setLoading(false);
		}
	}, []);

	const loadDetail = useCallback(async (id: string | null) => {
		if (!id) {
			setDetail(null);
			return;
		}
		setDetailLoading(true);
		try {
			const data = await api.get<AutoRunDetail>(`/api/auto/runs/${id}`);
			setDetail(data);
		} catch (err) {
			setDetail(null);
			setActionError(errorText(err));
		} finally {
			setDetailLoading(false);
		}
	}, []);

	useEffect(() => {
		void loadRuns();
	}, [loadRuns, version, tick]);

	// Reset per-run UI state only when switching runs (polling refreshes must not close the session viewer / charter editor).
	useEffect(() => {
		setCharterDraft(null);
		setCharterError("");
		setSessionView(null);
		setSessionFolds(new Set());
		setActionError("");
		setSteerText("");
		if (scrollRef.current) scrollRef.current.scrollTop = 0;
	}, [selectedId]);

	useEffect(() => {
		void loadDetail(selectedId);
	}, [selectedId, loadDetail, version, tick]);

	// Bring the charter editor into view whenever it opens (head / pause-bar edit buttons can be clicked while scrolled elsewhere).
	const editorOpen = charterDraft !== null;
	useEffect(() => {
		if (editorOpen) editorRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
	}, [editorOpen]);

	// While the session viewer is open: fetch the session whenever the detail refreshes, and keep polling
	// every 2 seconds while that iteration's session is still running (live snapshot from the server).
	const sessionViewIdx = sessionView?.idx ?? null;
	useEffect(() => {
		if (!detail || sessionViewIdx === null) return;
		const it = detail.iterations.find((i) => i.idx === sessionViewIdx);
		if (!it?.sessionId) return;
		const runId = detail.run.id;
		const sessionId = it.sessionId;
		const live = it.status === "running";
		let stopped = false;
		let timer: number | null = null;
		const poll = async () => {
			try {
				const data = await api.get<AutoSessionDetail>(`/api/auto/runs/${runId}/sessions/${sessionId}`);
				if (stopped) return;
				setSessionView((cur) => (cur && cur.idx === sessionViewIdx ? { idx: sessionViewIdx, data } : cur));
			} catch {
				// Transient errors while polling a live session are ignored; the next tick retries.
			}
			if (!stopped && live) timer = window.setTimeout(() => void poll(), 2000);
		};
		void poll();
		return () => {
			stopped = true;
			if (timer !== null) window.clearTimeout(timer);
		};
	}, [detail, sessionViewIdx]);

	// Poll while any run is actively moving through the loop (drafting/running).
	const activeRun = useMemo(() => runs.some((r) => r.status === "drafting" || r.status === "running"), [runs]);
	useEffect(() => {
		if (!activeRun) return;
		const timer = window.setInterval(() => setTick((t) => t + 1), 2500);
		return () => window.clearInterval(timer);
	}, [activeRun]);

	const runAction = async (key: string, fn: () => Promise<unknown>, okText?: string): Promise<boolean> => {
		setBusy(key);
		setActionError("");
		try {
			await fn();
			if (okText) notify(okText, "ok");
			await loadRuns();
			await loadDetail(selectedId);
			return true;
		} catch (err) {
			setActionError(errorText(err));
			if (selectedId) void loadDetail(selectedId);
			return false;
		} finally {
			setBusy(null);
		}
	};

	const openCreate = (prefill?: {
		goal?: string;
		workspaceId?: string;
		docPaths?: readonly string[];
		model?: string | null;
		models?: AutoModelOverrides | null;
	}) => {
		if (prefill) {
			if (prefill.workspaceId) setFormWorkspace(prefill.workspaceId);
			if (prefill.docPaths) setFormDocs([...new Set(prefill.docPaths)]);
			if (prefill.model !== undefined) setFormModel(prefill.model);
			if (prefill.models !== undefined) {
				setFormDraftModel(prefill.models?.draft ?? null);
				setFormExecutorModel(prefill.models?.executor ?? null);
				setFormAuditorModel(prefill.models?.auditor ?? null);
			}
			setFormGoal(prefill.goal ?? "");
			setGoalSuggestion(null);
		}
		goalWasAutoFilledRef.current = false;
		setShowCreate(true);
		setFormError("");
		setGoalSuggestError("");
	};

	/** Prefill the create view with a follow-up goal built from the closing nextSteps (editable before creating). */
	const continueNextTask = () => {
		if (!detail) return;
		const goal = deriveAutoNextGoal(detail.run.goal, nextStepsOf(detail));
		openCreate({
			goal,
			workspaceId: detail.run.workspaceId,
			docPaths: detail.run.docPaths,
			model: detail.run.model,
			models: detail.run.models ?? null,
		});
	};

	const closeCreate = () => {
		setShowCreate(false);
		setFormError("");
		setGoalSuggestion(null);
		setGoalSuggestError("");
		goalWasAutoFilledRef.current = false;
	};

	const createRun = async () => {
		setFormError("");
		if (!formWorkspace) return setFormError(t("auto.form.errNoWorkspace"));
		if (!formGoal.trim()) return setFormError(t("auto.form.errNoGoal"));
		setBusy("create");
		try {
			const roleModels: AutoModelOverrides = {
				...(formDraftModel ? { draft: formDraftModel } : {}),
				...(formExecutorModel ? { executor: formExecutorModel } : {}),
				...(formAuditorModel ? { auditor: formAuditorModel } : {}),
			};
			const run = await api.post<AutoRun>("/api/auto/runs", {
				workspaceId: formWorkspace,
				goal: formGoal.trim(),
				...(formDocs.length > 0 ? { docPaths: formDocs } : {}),
				model: formModel,
				...(Object.keys(roleModels).length > 0 ? { models: roleModels } : {}),
				thinkingLevel: formThinking,
			});
			notify(t("auto.form.createdNotify"), "ok");
			setShowCreate(false);
			setFormGoal("");
			setFormDocs([]);
			setFormDraftModel(null);
			setFormExecutorModel(null);
			setFormAuditorModel(null);
			setGoalSuggestion(null);
			setGoalSuggestError("");
			goalWasAutoFilledRef.current = false;
			setSelectedId(run.id);
			await loadRuns();
			await loadDetail(run.id);
		} catch (err) {
			setFormError(errorText(err));
		} finally {
			setBusy(null);
		}
	};

	const generateGoal = async () => {
		if (!formWorkspace || goalGenerating) return;
		const draft = formGoal.trim();
		setGoalGenerating(true);
		setGoalSuggestError("");
		try {
			const suggestion = await api.post<AutoGoalSuggestion>("/api/auto/goal-suggestion", {
				workspaceId: formWorkspace,
				...(formDocs.length > 0 ? { docPaths: formDocs } : {}),
				...(draft ? { hint: draft } : {}),
				model: formModel,
				...(formDraftModel ? { models: { draft: formDraftModel } } : {}),
			});
			setGoalSuggestion(suggestion);
			// Auto-fill only when the box is empty or still holds a previous AI suggestion — never overwrite the user's own draft.
			if (!draft || goalWasAutoFilledRef.current) {
				setFormGoal(suggestion.goal);
				goalWasAutoFilledRef.current = true;
			}
		} catch (err) {
			setGoalSuggestError(errorText(err));
		} finally {
			setGoalGenerating(false);
		}
	};

	const adoptGoalSuggestion = () => {
		if (!goalSuggestion) return;
		setFormGoal(goalSuggestion.goal);
		goalWasAutoFilledRef.current = true;
	};

	const changeWorkspace = (id: string) => {
		if (id === formWorkspace) return;
		setFormWorkspace(id);
		setFormDocs([]);
		setGoalSuggestion(null);
		setGoalSuggestError("");
	};

	const parseCharterDraft = (): unknown | undefined => {
		if (charterDraft === null) return undefined;
		try {
			return JSON.parse(charterDraft);
		} catch (err) {
			setCharterError(t("auto.form.jsonParseError", { error: errorText(err) }));
			return null;
		}
	};

	const confirmRun = async () => {
		if (!detail) return;
		const parsed = parseCharterDraft();
		if (parsed === null) return;
		const ok = await runAction(
			"confirm",
			() => api.post(`/api/auto/runs/${detail.run.id}/confirm`, parsed !== undefined ? { charter: parsed } : {}),
			t("auto.form.confirmedNotify"),
		);
		if (ok) {
			setCharterDraft(null);
			setCharterError("");
		}
	};

	const saveCharter = async () => {
		if (!detail) return;
		const parsed = parseCharterDraft();
		if (parsed === null) return;
		if (parsed === undefined) return;
		setCharterError("");
		const ok = await runAction(
			"charter",
			() => api.patch(`/api/auto/runs/${detail.run.id}/charter`, { charter: parsed }),
			t("auto.form.charterSavedNotify"),
		);
		if (ok) setCharterDraft(null);
	};

	const openCharterEditor = () => {
		if (!detail?.charter) return;
		setCharterDraft(JSON.stringify(detail.charter, null, 2));
		setCharterFormat("v1");
		setCharterError("");
	};

	const closeCharterEditor = () => {
		setCharterDraft(null);
		setCharterFormat("v1");
		setCharterError("");
	};

	const toggleCharterFormat = () => {
		if (charterDraft === null) return;
		try {
			const parsed = JSON.parse(charterDraft) as Record<string, unknown>;
			if (charterFormat === "v1") {
				setCharterDraft(JSON.stringify(toCharterV3View(parsed), null, 2));
				setCharterFormat("v3");
			} else {
				setCharterDraft(JSON.stringify(fromCharterV3View(parsed), null, 2));
				setCharterFormat("v1");
			}
			setCharterError("");
		} catch (err) {
			setCharterError(t("auto.form.jsonParseError", { error: errorText(err) }));
		}
	};

	const answer = async (q: AutoQuestion, optionId: string | undefined, text: string | undefined) => {
		if (!detail) return;
		await runAction(`answer-${q.id}`, () =>
			api.post(`/api/auto/runs/${detail.run.id}/questions/${q.id}/answer`, {
				...(optionId ? { optionId } : {}),
				...(text ? { text } : {}),
			}),
		);
	};

	const steer = async () => {
		if (!detail || !steerText.trim()) return;
		setBusy("steer");
		setActionError("");
		try {
			const res = await api.post<{ delivery: "steer" | "queued" }>(`/api/auto/runs/${detail.run.id}/steer`, {
				text: steerText.trim(),
			});
			setSteerText("");
			notify(res.delivery === "steer" ? t("auto.form.steerInjected") : t("auto.form.steerQueued"), "ok");
			await loadDetail(detail.run.id);
		} catch (err) {
			setActionError(errorText(err));
		} finally {
			setBusy(null);
		}
	};

	const toggleSession = async (it: AutoIterationView) => {
		if (!detail || !it.sessionId) return;
		if (sessionView?.idx === it.idx) {
			setSessionView(null);
			setSessionFolds(new Set());
			return;
		}
		setSessionFolds(new Set());
		setSessionView({ idx: it.idx, data: null });
		setSessionLoading(true);
		try {
			const data = await api.get<AutoSessionDetail>(`/api/auto/runs/${detail.run.id}/sessions/${it.sessionId}`);
			setSessionView((cur) => (cur && cur.idx === it.idx ? { idx: it.idx, data } : cur));
		} catch (err) {
			setActionError(errorText(err));
			setSessionView((cur) => (cur && cur.idx === it.idx ? null : cur));
		} finally {
			setSessionLoading(false);
		}
	};

	const removeRun = async (run: AutoRun) => {
		if (!window.confirm(t("auto.remove.confirm", { goal: run.goal.slice(0, 40) }))) return;
		setBusy(`discard-${run.id}`);
		setActionError("");
		try {
			await api.del(`/api/auto/runs/${run.id}`);
			notify(t("auto.remove.done"), "info");
			setSelectedId(null);
			setDetail(null);
			await loadRuns();
		} catch (err) {
			setActionError(errorText(err));
		} finally {
			setBusy(null);
		}
	};

	const run = detail?.run ?? null;
	const questions = detail?.questions ?? [];
	const openQuestions = questions.filter((q) => q.status === "open" || q.status === "defaulted");
	const answeredQuestions = questions.filter((q) => q.status === "answered");
	const charter = detail?.charter ?? null;
	const milestones = detail?.milestones ?? [];
	const iterations = detail?.iterations ?? [];
	const canSteer = run ? ["running", "needs_input", "paused", "awaiting_confirm"].includes(run.status) : false;
	const canEditCharter = run ? ["awaiting_confirm", "needs_input", "paused"].includes(run.status) : false;
	const showReport = !!detail?.report && !!run && !["drafting", "awaiting_confirm", "running"].includes(run.status);
	const now = Date.now();
	const usage = detail && run ? computeUsage(detail, run, now) : null;
	const isBudgetPaused = run?.status === "paused" && run.pauseReason === "budget";

	const filteredRuns = useMemo(() => {
		const q = runQuery.trim().toLowerCase();
		if (!q) return runs;
		return runs.filter(
			(r) =>
				r.goal.toLowerCase().includes(q) ||
				wsName(r.workspaceId).toLowerCase().includes(q) ||
				(r.model ?? "").toLowerCase().includes(q),
		);
	}, [runs, runQuery, wsName]);
	const startOfToday = new Date();
	startOfToday.setHours(0, 0, 0, 0);
	const todayStart = startOfToday.getTime();
	const todayRuns = filteredRuns.filter((r) => r.updatedAt >= todayStart);
	const olderRuns = filteredRuns.filter((r) => r.updatedAt < todayStart);

	const renderRunCard = (r: AutoRun) => {
		const meta = RUN_STATUS[r.status] ?? { label: r.status, tone: "muted", icon: "workflow", iconTone: "gray" as IconTone };
		const selected = !showCreate && selectedId === r.id;
		return (
			<button
				key={r.id}
				type="button"
				className={`auto-c-run${selected ? " selected" : ""}`}
				onClick={() => {
					setShowCreate(false);
					setSelectedId(r.id);
				}}
			>
				<span className={`auto-c-run-ic ${meta.iconTone}`}>
					<Icon name={meta.icon} size={11} />
				</span>
				<span className="auto-c-run-body">
					<span className="auto-c-run-title">{r.goal}</span>
					<span className="auto-c-run-meta">
						{wsName(r.workspaceId)}
						<i />
						{formatRelativeTime(r.updatedAt)}
					</span>
				</span>
			</button>
		);
	};

	// Dock headline for paused / needs_input states (clipped: blocking questions carry the full error text).
	const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);
	const hasOpenBlockingQuestion = openQuestions.some((q) => q.blocking && q.status === "open");
	let pauseHeadline: { icon: string; title: string; hint: string } | null = null;
	if (run && (run.status === "paused" || run.status === "needs_input")) {
		const reason = run.pauseReason ? pauseReasonLabel(run.pauseReason) ?? run.pauseReason : t("auto.status.paused");
		const err = clip(run.error ?? "", 160);
		if (run.pauseReason === "budget") {
			pauseHeadline = {
				icon: "zap",
				title: t("auto.common.pausedPrefix", { reason: clip(run.error || t("auto.pauseHeadline.budgetFallback"), 140) }),
				hint: t("auto.pauseHeadline.budgetHint"),
			};
		} else if (run.pauseReason === "final_checks") {
			pauseHeadline = {
				icon: "help",
				title: t("auto.pauseHeadline.finalChecksTitle"),
				hint: err ? t("auto.pauseHeadline.finalChecksHintErr", { error: err }) : t("auto.pauseHeadline.finalChecksHint"),
			};
		} else if (run.pauseReason === "confirm_milestone") {
			pauseHeadline = {
				icon: "check",
				title: t("auto.pauseHeadline.confirmMilestoneTitle"),
				hint: t("auto.pauseHeadline.confirmMilestoneHint"),
			};
		} else if (run.status === "needs_input") {
			pauseHeadline = {
				icon: "help",
				title: t("auto.common.pausedPrefix", { reason: run.pauseReason === "error" ? t("auto.pauseHeadline.errorTitle") : t("auto.pauseHeadline.waitingAnswerTitle") }),
				hint: hasOpenBlockingQuestion
					? err
						? t("auto.pauseHeadline.answerWithErr", { error: err })
						: t("auto.pauseHeadline.answerHint")
					: t("auto.pauseHeadline.noQuestionHint"),
			};
		} else {
			pauseHeadline = {
				icon: "pause",
				title: t("auto.common.pausedPrefix", { reason }),
				hint: t("auto.pauseHeadline.genericHint"),
			};
		}
	}

	return (
		<Modal
			title={
				<span className="row" style={{ gap: 6 }}>
					<Icon name="workflow" size={14} /> {t("auto.modal.title")}
				</span>
			}
			meta={t("auto.modal.meta")}
			onClose={onClose}
			size="lg"
			flushBody
			className="auto-modal"
			headExtra={
				showCreate ? undefined : (
					<button type="button" className="btn sm primary" style={{ marginLeft: "auto" }} onClick={() => openCreate()}>
						<Icon name="plus" size={12} /> {t("auto.modal.newTask")}
					</button>
				)
			}
		>
			<div className="auto-c">
				{/* LEFT RAIL: runs list */}
				<aside className="auto-c-rail">
					<div className="auto-c-rail-head">
						<b>{t("auto.modal.title")}</b>
						<small>{runs.length}</small>
					</div>
					<div className="auto-c-search">
						<Icon name="search" size={12} />
						<input
							placeholder={t("auto.rail.searchPlaceholder")}
							aria-label={t("auto.rail.searchAria")}
							value={runQuery}
							onChange={(e) => setRunQuery(e.target.value)}
						/>
					</div>
					<div className="auto-c-runs">
						{loading && runs.length === 0 ? <div className="auto-c-rail-empty">{t("auto.iter.loadingShort")}</div> : null}
						{!loading && loadError ? <div className="auto-c-rail-empty">{loadError}</div> : null}
						{!loading && !loadError && runs.length === 0 ? <div className="auto-c-rail-empty">{t("auto.rail.empty")}</div> : null}
						{!loading && runs.length > 0 && filteredRuns.length === 0 ? (
							<div className="auto-c-rail-empty">{t("auto.rail.noMatch", { query: runQuery.trim() })}</div>
						) : null}
						{todayRuns.length > 0 ? (
							<>
								<div className="auto-c-group">{t("auto.rail.today")}</div>
								{todayRuns.map(renderRunCard)}
							</>
						) : null}
						{olderRuns.length > 0 ? (
							<>
								<div className="auto-c-group">{t("auto.rail.earlier")}</div>
								{olderRuns.map(renderRunCard)}
							</>
						) : null}
					</div>
					<div className="auto-c-rail-foot">
						<Icon name="shield" size={12} /> {t("auto.rail.footer")}
					</div>
				</aside>

				{/* MAIN */}
				<main className="auto-c-main">
					{showCreate ? (
						/* ============ CREATE VIEW ============ */
						<div className="auto-c-view">
							<div className="auto-c-create-head">
								<b>{t("auto.modal.newTask")}</b>
								<span className="auto-c-pill muted">{t("auto.create.badge")}</span>
								<span style={{ flex: 1 }} />
								<button type="button" className="btn ghost sm" onClick={closeCreate}>
									<Icon name="x" size={12} /> {t("auto.common.cancel")}
								</button>
							</div>
							<div className="auto-c-create-scroll">
								<div className="auto-c-create">
									<h1>{t("auto.create.heading")}</h1>
									<p className="lede">
										{t("auto.create.lede")}
									</p>

									<div className="auto-c-bigbox">
										<textarea
											rows={3}
											placeholder={t("auto.create.goalPlaceholder")}
											value={formGoal}
											onChange={(e) => {
												setFormGoal(e.target.value);
												goalWasAutoFilledRef.current = false;
											}}
										/>
										<div className="auto-c-bigbox-tools">
											<button
												type="button"
												className="auto-c-toolbtn ai"
												disabled={goalGenerating || !formWorkspace || busy === "create"}
												title={t("auto.create.goalAiTip")}
												onClick={() => void generateGoal()}
											>
												<Icon name="brain" size={12} />{" "}
												{goalGenerating ? t("auto.create.goalGenerating") : goalSuggestion ? t("auto.create.regenerateGoal") : t("auto.create.aiGenerateGoal")}
											</button>
											<button
												type="button"
												className="auto-c-toolbtn"
												disabled={!formWorkspace}
												onClick={() => setDocPickerOpen(true)}
											>
												<Icon name="file-plus" size={12} /> {t("auto.create.selectDocs")}
											</button>
											<span className="grow" />
											<button
												type="button"
												className="auto-c-go"
												disabled={busy === "create"}
												onClick={() => void createRun()}
											>
												<Icon name="play" size={13} /> {busy === "create" ? t("auto.create.creating") : t("auto.create.createAndDraft")}
											</button>
										</div>
									</div>

									{goalSuggestion ? (
										<div className="auto-c-suggest">
											<span className="auto-c-av draft">
												<Icon name="brain" size={14} />
											</span>
											<div className="auto-c-suggest-card">
												<div className="auto-c-suggest-head">
													<Icon name="brain" size={12} />
													<span>{t("auto.create.suggestionTitle")}</span>
													<span className="grow" />
													{formGoal.trim() !== goalSuggestion.goal ? (
														<button type="button" className="btn primary sm" onClick={adoptGoalSuggestion}>
															<Icon name="check" size={11} /> {t("auto.create.adoptReplace")}
														</button>
													) : (
														<span className="auto-c-suggest-ok">{t("auto.create.suggestionFilled")}</span>
													)}
												</div>
												<p>{renderGoal(goalSuggestion.goal)}</p>
												{goalSuggestion.rationale ? <small>{t("auto.create.rationale", { text: goalSuggestion.rationale })}</small> : null}
												<small>
													{t("auto.create.suggestionNote")}
												</small>
											</div>
										</div>
									) : null}
									{goalSuggestError ? (
										<div className="error-banner" style={{ marginTop: 10 }}>
											{goalSuggestError}
										</div>
									) : null}

									<div className="auto-c-label">{t("auto.create.docsLabel")}</div>
									<div className="auto-c-docs">
										{formDocs.length === 0 ? (
											<span className="muted auto-small">{t("auto.create.noDocs")}</span>
										) : (
											formDocs.map((p) => (
												<span key={p} className="docpicker-chip" title={p}>
													<Icon name="file-text" size={11} />
													{p}
													<button
														type="button"
														aria-label={t("auto.create.removeDoc", { path: p })}
														onClick={() => setFormDocs((cur) => cur.filter((x) => x !== p))}
													>
														<Icon name="x" size={10} />
													</button>
												</span>
											))
										)}
										<button
											type="button"
											className="auto-c-adddoc"
											disabled={!formWorkspace}
											onClick={() => setDocPickerOpen(true)}
										>
											<Icon name="plus" size={11} /> {t("auto.create.selectFiles")}
										</button>
									</div>

									<div className="auto-c-selects">
										<div className="field">
											<label>{t("auto.create.workspaceLabel")}</label>
											<ProjectSelect
												workspaces={workspaces}
												value={formWorkspace}
												onChange={changeWorkspace}
												direction="down"
												triggerVariant="field"
												tip={t("auto.create.workspaceTip")}
												placeholder={t("auto.create.workspacePlaceholder")}
											/>
										</div>
										<div className="field">
											<label>{t("auto.create.defaultModelLabel")}</label>
											<ModelSelect
												models={models}
												acpAgents={acpAgents}
												value={formModel}
												onChange={setFormModel}
												thinking={formThinking}
												onThinkingChange={setFormThinking}
												allowDefault
												allowThinkingDefault
												direction="down"
												triggerVariant="field"
												title={t("auto.model.default")}
												defaultLabel={t("auto.model.default")}
												placeholder={t("auto.create.selectModel")}
											/>
										</div>
									</div>

									<div className="auto-c-rolemodels">
										<div className="auto-c-rolemodels-head">
											<span>{t("auto.create.roleModelsTitle")}</span>
											<small>
												{t("auto.create.roleModelsHint")}
												{acpAgents.length > 0
													? t("auto.create.acpFound", { count: acpAgents.length, names: acpAgents.map((a) => a.name?.trim() || a.id).join(t("auto.create.acpJoin")) })
													: t("auto.create.acpNone")}
											</small>
										</div>
										<div className="auto-c-selects auto-c-rolemodels-grid">
											<div className="field">
												<label>{t("auto.create.draftRoleLabel")}</label>
												<ModelSelect
													models={models}
													acpAgents={acpAgents}
													value={formDraftModel}
													onChange={setFormDraftModel}
													allowDefault
													defaultLabel={t("auto.create.followDefault")}
													direction="down"
													triggerVariant="field"
													title={t("auto.create.draftModelTitle")}
													placeholder={t("auto.create.followDefault")}
												/>
											</div>
											<div className="field">
												<label>{t("auto.create.execRoleLabel")}</label>
												<ModelSelect
													models={models}
													acpAgents={acpAgents}
													value={formExecutorModel}
													onChange={setFormExecutorModel}
													allowDefault
													defaultLabel={t("auto.create.followDefault")}
													direction="down"
													triggerVariant="field"
													title={t("auto.create.execModelTitle")}
													placeholder={t("auto.create.followDefault")}
												/>
											</div>
											<div className="field">
												<label>{t("auto.create.auditRoleLabel")}</label>
												<ModelSelect
													models={models}
													acpAgents={acpAgents}
													value={formAuditorModel}
													onChange={setFormAuditorModel}
													allowDefault
													defaultLabel={t("auto.create.followDefault")}
													direction="down"
													triggerVariant="field"
													title={t("auto.create.auditModelTitle")}
													placeholder={t("auto.create.followDefault")}
												/>
											</div>
										</div>
									</div>

									{formError ? (
										<div className="error-banner auto-c-formerr">
											{formError}
										</div>
									) : null}

									<div className="auto-c-boundary">
										<Icon name="shield" size={13} />
										<span>
											{t("auto.create.boundaryBefore")}
											<code>git diff</code>
											{t("auto.create.boundaryAfter")}
										</span>
									</div>
								</div>
							</div>
						</div>
					) : detail && run ? (
						/* ============ DETAIL VIEW ============ */
						<div className="auto-c-view">
							<div className="auto-c-head">
								<div className="auto-c-head-status">
									<span className={`auto-c-pill ${(RUN_STATUS[run.status] ?? { tone: "muted" as Tone }).tone}`}>
										{run.status === "running" ? <span className="auto-c-pulse" /> : null}
										{run.status === "needs_input" && run.pauseReason === "confirm_milestone"
											? t("auto.detail.confirmMilestoneShort")
											: run.status === "running" && run.phase
												? t("auto.detail.runningPhase", { phase: RUN_PHASE[run.phase]?.short ?? run.phase })
												: (RUN_STATUS[run.status] ?? { label: run.status }).label}
										{run.status === "paused" && run.pauseReason
											? ` · ${pauseReasonLabel(run.pauseReason) ?? run.pauseReason}`
											: ""}
									</span>
									<span className="auto-c-head-pill">{wsName(run.workspaceId)}</span>
									{run.currentMilestone ? (
										<span className="auto-c-head-pill">
											{t("auto.detail.milestonePill", { id: run.currentMilestone })}
											{charter ? ` / ${charter.milestones.length}` : ""}
										</span>
									) : null}
									{run.charterRev > 0 ? <span className="auto-c-head-pill">{t("auto.detail.charterRev", { rev: run.charterRev })}</span> : null}
									<span className="auto-c-head-id">{run.id}</span>
								</div>
								<div className="auto-c-head-actions">
									<button
										type="button"
										className="icon-btn sm"
										data-tip={t("auto.common.refresh")}
										aria-label={t("auto.common.refresh")}
										onClick={() => {
											void loadRuns();
											void loadDetail(run.id);
										}}
									>
										<Icon name="refresh" size={13} />
									</button>
									{run.status === "running" ? (
										<button
											type="button"
											className="btn sm"
											disabled={busy === "pause"}
											onClick={() =>
												void runAction("pause", () => api.post(`/api/auto/runs/${run.id}/pause`), t("auto.action.pausedRequested"))
											}
										>
											<Icon name="pause" size={12} /> {t("auto.action.pause")}
										</button>
									) : null}
									{canEditCharter && charterDraft === null ? (
										<button type="button" className="btn ghost sm" onClick={openCharterEditor}>
											<Icon name="edit" size={12} /> {t("auto.action.editCharter")}
										</button>
									) : null}
									{["drafting", "awaiting_confirm", "running", "needs_input", "paused"].includes(run.status) ? (
										<button
											type="button"
											className="btn ghost sm"
											disabled={busy === "cancel"}
											onClick={() =>
												void runAction("cancel", () => api.post(`/api/auto/runs/${run.id}/cancel`), t("auto.action.cancelledNotify"))
											}
										>
											<Icon name="stop" size={12} /> {t("auto.common.cancel")}
										</button>
									) : null}
									<button
										type="button"
										className="icon-btn sm auto-c-danger"
										data-tip={t("auto.action.discard")}
										aria-label={t("auto.action.discard")}
										disabled={busy === `discard-${run.id}`}
										onClick={() => void removeRun(run)}
									>
										<Icon name="trash" size={13} />
									</button>
								</div>
							</div>

							<div className="auto-c-scroll" ref={scrollRef}>
								<div className="auto-c-thread">
									<div className="auto-c-task-chip">
										<Icon name="layers" size={12} /> {t("auto.detail.chipTagline")}
									</div>
									<h1 className="auto-c-goal">{renderGoal(run.goal)}</h1>
									<div className="auto-c-meta">
										{run.docPaths.map((p) => (
											<span key={p} className="auto-c-docchip" title={p}>
												<Icon name="file" size={11} /> {p}
											</span>
										))}
										{run.docPaths.length > 0 ? <i /> : null}
										<span>{modelTargetLabel(run.model, models, acpAgents)}</span>
										{(["draft", "executor", "auditor"] as const)
											.filter((role) => Boolean(run.models?.[role]))
											.map((role) => (
												<span key={role} className="auto-c-rolechip">
													{ROLE_LABEL[role]} {modelTargetLabel(run.models![role], models, acpAgents)}
												</span>
											))}
										<i />
										<span>{t("auto.detail.updatedSuffix", { time: formatRelativeTime(run.updatedAt) })}</span>
										{iterations.length > 0 ? (
											<>
												<i />
												<span>{t("auto.detail.iterCount", { count: iterations.length })}</span>
											</>
										) : null}
									</div>

									{/* milestone progress capsule */}
									{charter && charter.milestones.length > 0 ? (
										<div className="auto-c-progress">
											<div className="auto-c-prog-bars">
												{charter.milestones.map((m) => {
													const st = milestones.find((x) => x.id === m.id)?.status ?? "pending";
													return <span key={m.id} className={st} />;
												})}
											</div>
											<div className="auto-c-prog-labels">
												{charter.milestones.map((m) => {
													const st = milestones.find((x) => x.id === m.id)?.status ?? "pending";
													return (
														<span
															key={m.id}
															className={st === "active" ? "on" : ""}
															title={t("auto.detail.msTooltip", { id: m.id, title: m.title, status: st === "done" ? t("auto.ms.done") : st === "active" ? t("auto.ms.active") : t("auto.ms.pending") })}
														>
															<b>
																{m.id} {m.title}
															</b>{" "}
															· {st === "done" ? t("auto.ms.done") : st === "active" ? t("auto.ms.active") : t("auto.ms.pending")}
														</span>
													);
												})}
											</div>
										</div>
									) : null}

									{/* budget usage row (mirrors server budget accounting) */}
									{charter && usage ? (
										<div className="auto-c-usage">
											<span
												className={`auto-c-usage-item${usage.tokens >= charter.budget.maxTokens ? " over" : ""}`}
												title={t("auto.usage.tokensTip", { input: fmtInt(usage.input), output: fmtInt(usage.output) })}
											>
												<b>
													{fmtTokens(usage.tokens)} / {fmtTokens(charter.budget.maxTokens)}
												</b>{" "}
												tokens
												<span className="auto-c-umb">
													<span style={{ width: `${pct(usage.tokens, charter.budget.maxTokens)}%` }} />
												</span>
											</span>
											<span
												className={`auto-c-usage-item${usage.wallMs >= charter.budget.maxWallClockMin * 60_000 ? " over" : ""}`}
											>
												<b>
													{t("auto.usage.minutes", { used: Math.round(usage.wallMs / 60_000), max: charter.budget.maxWallClockMin })}
												</b>
												<span className="auto-c-umb">
													<span
														style={{
															width: `${pct(usage.wallMs, charter.budget.maxWallClockMin * 60_000)}%`,
														}}
													/>
												</span>
											</span>
											<span
												className={`auto-c-usage-item${usage.execTotal >= charter.budget.maxTotalIterations ? " over" : ""}`}
											>
												{t("auto.usage.iterations", { used: usage.execTotal, max: charter.budget.maxTotalIterations })}
												<span className="auto-c-umb">
													<span
														style={{ width: `${pct(usage.execTotal, charter.budget.maxTotalIterations)}%` }}
													/>
												</span>
											</span>
											{run.currentMilestone ? (
												<span
													className={`auto-c-usage-item${
														usage.milestoneIters >= charter.budget.maxIterationsPerMilestone ? " over" : ""
													}`}
												>
													{t("auto.usage.milestoneIters", { used: usage.milestoneIters, max: charter.budget.maxIterationsPerMilestone })}
												</span>
											) : null}
										</div>
									) : null}

									{/* charter JSON editor */}
									{charterDraft !== null ? (
										<div className="auto-c-editor" ref={editorRef}>
											<div className="auto-c-editor-head">
												<b>{t("auto.editor.titlePrefix", { format: charterFormat === "v3" ? t("auto.editor.titleV3") : "v1 JSON" })}</b>
												<button type="button" className="btn ghost sm" onClick={toggleCharterFormat}>
													{charterFormat === "v1" ? t("auto.editor.toV3") : t("auto.editor.toV1")}
												</button>
												<span>{t("auto.editor.hashNote")}</span>
											</div>
											<textarea
												className="auto-c-textarea mono auto-c-editor-ta"
												rows={16}
												value={charterDraft}
												onChange={(e) => setCharterDraft(e.target.value)}
												spellCheck={false}
											/>
											{charterError ? <div className="error-banner">{charterError}</div> : null}
											<div className="auto-c-editor-actions">
												{run.status === "awaiting_confirm" ? (
													<button
														type="button"
														className="btn primary sm"
														disabled={busy === "confirm"}
														onClick={() => void confirmRun()}
													>
														<Icon name="play" size={12} /> {t("auto.editor.startModified")}
													</button>
												) : (
													<button
														type="button"
														className="btn primary sm"
														disabled={busy === "charter"}
														onClick={() => void saveCharter()}
													>
														<Icon name="save" size={12} /> {t("auto.editor.saveChanges")}
													</button>
												)}
												<button type="button" className="btn ghost sm" onClick={closeCharterEditor}>
													{t("auto.editor.discardEdits")}
												</button>
												<small>{t("auto.editor.noAutoResume")}</small>
											</div>
										</div>
									) : null}

									{detail.decisions && detail.decisions.length > 0 ? (
										<details className="auto-c-fold">
											<summary>
												<Icon name="chevron-right" size={12} className="auto-c-fold-chev" />
												<span>{t("auto.decisions.title")}</span>
												<small>{t("auto.decisions.count", { count: detail.decisions.length })}</small>
											</summary>
											<div className="auto-c-fold-body">
												<div className="auto-c-well">
													{detail.decisions.map((d) => (
														<div key={d.id} className="auto-c-proof">
															<span className="auto-c-pill muted">{d.kind}</span>
															<span className="auto-c-proof-detail">
																{d.summary}
																{d.charterRev !== undefined ? ` · charterRev ${d.charterRev}` : ""}
															</span>
															<span className="muted auto-small">
																{d.actor} · {formatRelativeTime(d.at)}
															</span>
														</div>
													))}
												</div>
											</div>
										</details>
									) : null}

									{/* open question cards */}
									{openQuestions.map((q) => (
										<QuestionCard
											key={q.id}
											question={q}
											busy={busy === `answer-${q.id}`}
											onAnswer={(opt, text) => void answer(q, opt, text)}
										/>
									))}
									{answeredQuestions.length > 0 ? (
										<details className="auto-c-fold auto-c-q-fold">
											<summary>
												<Icon name="chevron-right" size={12} className="auto-c-fold-chev" />
												<span>{t("auto.questions.answeredTitle")}</span>
												<small>{t("auto.questions.answeredCount", { count: answeredQuestions.length })}</small>
											</summary>
											<div className="auto-c-fold-body">
												<div className="auto-c-well">
													{answeredQuestions.map((q) => (
														<QuestionCard key={q.id} question={q} busy={false} onAnswer={() => {}} />
													))}
												</div>
											</div>
										</details>
									) : null}

									{/* delivery report: first thing in the thread once done; after the timeline for paused / failed / cancelled */}
									{showReport && detail.report && run.status === "done" ? (
										<ReportView
											report={detail.report}
											applyInfo={run.apply ?? null}
											onContinueNext={nextStepsOf(detail).length > 0 ? continueNextTask : null}
											notify={notify}
										/>
									) : null}

									{/* charter summary (open by default while awaiting confirmation) */}
									{charter ? (
										<Fold
											summary={t("auto.charterSummary.title")}
											hint={t("auto.charterSummary.hint")}
											defaultOpen={run.status === "awaiting_confirm"}
											className="auto-c-charter-fold"
										>
											<CharterSummary charter={charter} milestones={milestones} />
										</Fold>
									) : null}

									{run.baseline ? (
										<Fold
											summary={t("auto.baseline.title")}
											hint={t("auto.baseline.hint", { passed: run.baseline.filter((c) => c.ok).length, total: run.baseline.length })}
										>
											<div className="auto-c-well">
												<CheckList results={run.baseline} />
											</div>
										</Fold>
									) : null}

									{run.status === "failed" && run.error ? <div className="auto-c-runerr">{run.error}</div> : null}

									{/* turns */}
									{iterations.length > 0 ? <div className="auto-c-divider">{t("auto.thread.recent")}</div> : null}
									{iterations.length === 0 ? (
										<div className="auto-c-well" style={{ marginTop: 18, fontSize: 12, color: "var(--text-dim)", lineHeight: 1.65 }}>
											{run.status === "drafting"
												? t("auto.thread.draftingText")
												: run.status === "awaiting_confirm"
													? t("auto.thread.awaitingText")
													: t("auto.thread.noIterations")}
											{detail.charterError ? t("auto.thread.charterParseErr", { error: detail.charterError }) : ""}
										</div>
									) : (
										<div className="auto-c-turns">
											{[...iterations].reverse().map((it) => (
												<IterationTurn
													key={it.idx}
													it={it}
													session={sessionView?.idx === it.idx ? sessionView.data : null}
													sessionShown={sessionView?.idx === it.idx}
													sessionLoading={sessionLoading && sessionView?.idx === it.idx}
													onToggleSession={() => void toggleSession(it)}
													display={display}
													expandedFolds={sessionFolds}
													onToggleFold={toggleSessionFold}
												/>
											))}
										</div>
									)}
									{showReport && detail.report && run.status !== "done" ? (
										<ReportView
											report={detail.report}
											applyInfo={run.apply ?? null}
											onContinueNext={nextStepsOf(detail).length > 0 ? continueNextTask : null}
											notify={notify}
										/>
									) : null}
								</div>
							</div>

							{/* bottom dock: pause / rescue bar + composer or status bar */}
							<div className="auto-c-dock">
								<div className="auto-c-dock-inner">
									<ActionError text={actionError} />
									{pauseHeadline ? (
										<div className="auto-c-pausebar">
											<Icon name={pauseHeadline.icon} size={16} />
											<div className="auto-c-pause-txt">
												<b>{pauseHeadline.title}</b>
												<small>{pauseHeadline.hint}</small>
											</div>
											<div className="auto-c-pause-actions">
												{isBudgetPaused ? (
													<button
														type="button"
														className="btn sm auto-c-amber-btn"
														disabled={busy === "boost"}
														onClick={() =>
															void runAction(
																"boost",
																() => api.post(`/api/auto/runs/${run.id}/boost-resume`),
																t("auto.dock.boostedNotify"),
															)
														}
													>
														<Icon name="zap" size={12} /> {busy === "boost" ? t("auto.dock.resuming") : t("auto.dock.boostBtn")}
													</button>
												) : hasOpenBlockingQuestion ? null : (
													<button
														type="button"
														className="btn primary sm"
														disabled={busy === "resume"}
														onClick={() =>
															void runAction(
																"resume",
																() => api.post(`/api/auto/runs/${run.id}/resume`),
																t("auto.dock.resumedNotify"),
															)
														}
													>
														<Icon name="play" size={12} /> {busy === "resume" ? t("auto.dock.resuming") : t("auto.dock.resumeBtn")}
													</button>
												)}
												{canEditCharter && charterDraft === null ? (
													<button type="button" className="btn ghost sm" onClick={openCharterEditor}>
														<Icon name="edit" size={12} /> {t("auto.dock.editCharterBudget")}
													</button>
												) : null}
											</div>
										</div>
									) : null}
									{run.status === "awaiting_confirm" ? (
										<div className="auto-c-pausebar">
											<Icon name="edit" size={16} />
											<div className="auto-c-pause-txt">
												<b>{t("auto.dock.confirmTitle")}</b>
												<small>{run.error ? run.error : t("auto.dock.confirmHint")}</small>
											</div>
											<div className="auto-c-pause-actions">
												<button
													type="button"
													className="btn primary sm"
													disabled={busy === "confirm"}
													onClick={() => void confirmRun()}
												>
													<Icon name="play" size={12} /> {busy === "confirm" ? t("auto.dock.starting") : t("auto.dock.confirmStart")}
												</button>
												{charterDraft === null ? (
													<button type="button" className="btn ghost sm" onClick={openCharterEditor}>
														<Icon name="edit" size={12} /> {t("auto.dock.editCharterJson")}
													</button>
												) : null}
											</div>
										</div>
									) : null}
									{run.status === "running" ? (
										<div className="auto-c-statusbar neutral">
											<Icon name={RUN_PHASE[run.phase ?? ""]?.icon ?? "play"} size={15} />
											<b>
												{RUN_PHASE[run.phase ?? ""]?.title ?? t("auto.dock.runningFallbackTitle")}
												{(() => {
													const active = [...iterations].reverse().find((it) => it.status === "running");
													return active ? t("auto.dock.activeTurnInfo", { idx: active.idx, role: ROLE_LABEL[active.role] ?? active.role }) : "";
												})()}
											</b>
											<small>
												{RUN_PHASE[run.phase ?? ""]?.hint ?? t("auto.dock.defaultRunningHint")}
													{run.currentMilestone ? t("auto.dock.currentMilestone", { id: run.currentMilestone }) : ""}
											</small>
										</div>
									) : null}
									{run.status === "drafting" ? (
										<div className="auto-c-statusbar neutral">
											<Icon name="brain" size={15} />
											<b>{t("auto.dock.draftingTitle")}</b>
											<small>{t("auto.dock.draftingHint")}</small>
										</div>
									) : null}
									{run.status === "done" ? (
										<div className="auto-c-statusbar">
											<Icon name="check" size={15} />
											<b>{run.apply?.status === "applied" ? t("auto.dock.appliedToWorkspace") : t("auto.dock.taskDone")}</b>
											{run.apply?.status === "applied" ? (
												<small>
													{run.apply.strategy === "git_branch"
														? t("auto.dock.appliedBranch", { commit: run.apply.commit?.slice(0, 8) ?? "", branch: run.apply.branch ?? "" })
														: (run.apply.message ?? t("auto.dock.appliedFilesFallback"))}
													{run.apply.nextRunId ? ` · ${t("auto.report.autoContinued")}` : ""}
												</small>
											) : (
												<small>
													{run.apply?.status === "rolled_back"
														? t("auto.dock.lastApplyRolledBack", { message: run.apply.message ?? t("auto.dock.lastApplyRecheckFallback") })
														: run.apply?.status === "failed"
															? t("auto.dock.lastApplySkipped", { message: run.apply.message ?? t("auto.dock.lastApplyPrecheckFallback") })
															: t("auto.dock.readyToApply")}
												</small>
											)}
											{run.apply?.status === "applied" && run.apply.strategy === "git_branch" && run.apply.push?.status !== "pr_created" ? (
												<button
													type="button"
													className="btn ghost sm"
													disabled={busy === "push"}
													onClick={() =>
														void runAction(
															"push",
															() => api.post(`/api/auto/runs/${run.id}/push`),
															t("auto.dock.pushedPrNotify"),
														)
													}
												>
													<Icon name="git" size={12} /> {busy === "push" ? t("auto.dock.pushing") : run.apply.push?.status === "pushed" ? t("auto.dock.repushPr") : t("auto.dock.pushPr")}
												</button>
											) : null}
											{run.apply?.status === "applied" && run.apply.nextRunId ? (
												<button
													type="button"
													className="btn sm"
													onClick={() => {
														setShowCreate(false);
														if (run.apply?.nextRunId) setSelectedId(run.apply.nextRunId);
													}}
												>
													<Icon name="chevron-right" size={12} /> {t("auto.dock.viewNextTask")}
												</button>
											) : null}
											{run.apply?.status === "applied" ? (
												<button
													type="button"
													className="btn ghost sm"
													disabled={busy === "undo-apply"}
													onClick={() => {
														if (!window.confirm(t("auto.dock.undoConfirm"))) return;
														void runAction(
															"undo-apply",
															() => api.post(`/api/auto/runs/${run.id}/undo-apply`),
															t("auto.dock.undoneNotify"),
														);
													}}
												>
													<Icon name="undo" size={12} /> {busy === "undo-apply" ? t("auto.dock.undoing") : t("auto.dock.undoApply")}
												</button>
											) : (
												<button
													type="button"
													className="btn primary sm"
													disabled={busy === "apply" || (run.apply?.status === "rolled_back" && !!run.apply.cleanedAt)}
													title={
														run.apply?.status === "rolled_back" && run.apply.cleanedAt
															? t("auto.dock.shadowCleanedTip")
															: undefined
													}
													onClick={() =>
														void runAction(
															"apply",
															() => api.post(`/api/auto/runs/${run.id}/apply`),
															t("auto.dock.appliedNotify"),
														)
													}
												>
													<Icon name="check" size={12} />{" "}
													{busy === "apply"
														? t("auto.dock.applying")
														: run.apply?.status === "rolled_back" && run.apply.cleanedAt
															? t("auto.dock.shadowCleanedShort")
															: run.apply?.status === "rolled_back" || run.apply?.status === "failed"
																? t("auto.dock.reapply")
																: t("auto.dock.applyToWorkspace")}
												</button>
											)}
											{detail.report?.applyHint && run.apply?.status !== "applied" ? (
												<button
													type="button"
													className="btn ghost sm"
													onClick={() => {
														void navigator.clipboard
															.writeText(detail.report!.applyHint)
															.then(() => notify(t("auto.dock.copiedReviewCmd"), "ok"))
															.catch((err) => notify(t("auto.report.copyFailed", { error: errorText(err) }), "error"));
													}}
												>
													<Icon name="copy" size={12} /> {t("auto.dock.copyReviewCmd")}
												</button>
											) : null}
										</div>
									) : null}
									{run.status === "failed" ? (
										<div className="auto-c-statusbar bad">
											<Icon name="x" size={15} />
											<b>{t("auto.dock.failedTitle")}</b>
											<small>{run.error || t("auto.dock.failedFallbackHint")}</small>
											<button
												type="button"
												className="btn primary sm"
												disabled={busy === "resume"}
												onClick={() =>
													void runAction(
														"resume",
														() => api.post(`/api/auto/runs/${run.id}/resume`),
														t("auto.dock.resumedNotify"),
													)
												}
											>
												<Icon name="play" size={12} /> {busy === "resume" ? t("auto.dock.resuming") : t("auto.dock.resumeBtn")}
											</button>
										</div>
									) : null}
									{run.status === "cancelled" ? (
										<div className="auto-c-statusbar neutral">
											<Icon name="stop" size={15} />
											<b>{t("auto.dock.cancelledTitle")}</b>
											<small>{t("auto.dock.cancelledHint")}</small>
										</div>
									) : null}
									{canSteer ? (
										<>
											<div className="auto-c-composer">
												<input
													placeholder={t("auto.steer.placeholder")}
													value={steerText}
													onChange={(e) => setSteerText(e.target.value)}
													onKeyDown={(e) => {
														if (e.key === "Enter" && !e.nativeEvent.isComposing) void steer();
													}}
												/>
												<button
													type="button"
													className="auto-c-send"
													data-tip={t("auto.steer.sendTip")}
													aria-label={t("auto.steer.sendAria")}
													disabled={busy === "steer" || !steerText.trim()}
													onClick={() => void steer()}
												>
													<Icon name="send" size={15} />
												</button>
											</div>
											<div className="auto-c-dock-hint">
												<Icon name="chat" size={11} /> {t("auto.steer.hint")}
											</div>
										</>
									) : null}
								</div>
							</div>
						</div>
					) : (
						/* ============ EMPTY / LOADING ============ */
						<div className="auto-c-empty">
							<span className="auto-c-empty-ic">
								<Icon name="workflow" size={22} />
							</span>
							{detailLoading ? (
								<span>{t("auto.empty.loadingDetail")}</span>
							) : runs.length === 0 ? (
								<>
									<b>{loading ? t("auto.empty.loadingRuns") : t("auto.rail.empty")}</b>
									{loadError ? (
										<p>{loadError}</p>
									) : (
										<p>{t("auto.empty.intro")}</p>
									)}
									{!loading && !loadError ? (
										<button type="button" className="btn primary sm" onClick={() => openCreate()}>
											<Icon name="plus" size={12} /> {t("auto.modal.newTask")}
										</button>
									) : null}
								</>
							) : (
								<>
									<b>{t("auto.empty.selectTitle")}</b>
									<p>{t("auto.empty.selectHint")}</p>
								</>
							)}
							{actionError && !detailLoading ? <p>{actionError}</p> : null}
						</div>
					)}
				</main>
			</div>
			{docPickerOpen && formWorkspace ? (
				<DocPicker
					workspaceId={formWorkspace}
					workspaceName={wsName(formWorkspace)}
					initial={formDocs}
					onCancel={() => setDocPickerOpen(false)}
					onConfirm={(paths) => {
						setFormDocs(paths);
						setDocPickerOpen(false);
					}}
				/>
			) : null}
		</Modal>
	);
}
