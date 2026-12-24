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

const RUN_STATUS: Record<string, { label: string; tone: Tone; icon: string; iconTone: IconTone }> = {
	drafting: { label: "起草章程中", tone: "live", icon: "brain", iconTone: "blue" },
	awaiting_confirm: { label: "待确认章程", tone: "warn", icon: "edit", iconTone: "amber" },
	running: { label: "运行中", tone: "live", icon: "play", iconTone: "blue" },
	needs_input: { label: "待你回答", tone: "warn", icon: "help", iconTone: "amber" },
	paused: { label: "已暂停", tone: "warn", icon: "pause", iconTone: "amber" },
	done: { label: "机械验收通过 · 待审阅应用", tone: "ok", icon: "check", iconTone: "green" },
	failed: { label: "失败", tone: "bad", icon: "x", iconTone: "red" },
	cancelled: { label: "已取消", tone: "muted", icon: "stop", iconTone: "gray" },
};

/** Human-readable sub-phase while `status === "running"`: delivery/finalization phases don't create a new iteration row. */
const RUN_PHASE: Record<string, { short: string; title: string; hint: string; icon: string }> = {
	prepare: {
		short: "准备工作区",
		title: "正在准备影子工作区",
		hint: "复制工作区、计算基线检查并准备只读依赖缓存…",
		icon: "folder",
	},
	iterate: {
		short: "阶段迭代",
		title: "正在执行阶段迭代",
		hint: "执行者在影子工作区修改并提交，宿主运行当前阶段验收检查；全绿后进入独立审计。",
		icon: "play",
	},
	final_gates: {
		short: "最终验收 / 反证",
		title: "正在做最终验收与反证",
		hint: "重复运行全部 done 检查、抽样变异反证与终局审计…",
		icon: "shield",
	},
	artifact: {
		short: "生成交付工件",
		title: "正在生成交付工件",
		hint: "打包不可变交付树、补丁与交付清单…",
		icon: "file-text",
	},
	clean_room: {
		short: "clean room 隔离复验",
		title: "正在 clean room 隔离复验",
		hint: "在不含影子残留的临时干净副本里重复运行全部验收检查，并生成交付清单与报告（可能需要数分钟）。",
		icon: "shield",
	},
};

const ROLE_LABEL: Record<string, string> = { draft: "规划", executor: "执行", auditor: "审计", system: "系统错误" };

const ITER_STATUS: Record<string, { label: string; tone: Tone }> = {
	running: { label: "进行中", tone: "live" },
	done: { label: "完成", tone: "ok" },
	aborted: { label: "已中止", tone: "warn" },
	failed: { label: "失败", tone: "bad" },
};

const PAUSE_REASON: Record<string, string> = {
	user: "用户暂停",
	needs_input: "等待回答问题",
	preflight: "运行前预检未通过",
	confirm_milestone: "等待确认阶段完成",
	stagnant: "连续无改善",
	audit_exhausted: "审计未通过次数达上限",
	audit_needs_human: "审计需人工裁决",
	budget: "迭代/预算上限",
	check_tampered: "冻结验收文件被改动",
	mutation_dirty: "反证还原失败",
	mutation_weak: "检查反证未通过",
	error: "连续失败",
	final_checks: "最终验收未通过",
	executor_lost: "执行会话丢失",
	delivery_blocked: "交付被阻断",
};

const AUDIT_LABEL: Record<string, { label: string; tone: Tone }> = {
	met: { label: "met · 阶段达成", tone: "ok" },
	not_met: { label: "not_met · 打回返工", tone: "bad" },
	needs_human: { label: "needs_human · 交人工裁决", tone: "warn" },
};

const OUTCOME_LABEL: Record<string, { label: string; tone: Tone }> = {
	done: { label: "机械验收通过 · 待你审阅应用", tone: "ok" },
	failed: { label: "失败", tone: "bad" },
	cancelled: { label: "已取消", tone: "muted" },
	paused: { label: "暂停（可继续）", tone: "warn" },
};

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
	if (results.length === 0) return <div className="muted auto-small">（还没有检查结果）</div>;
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
							{open[r.checkId] ? "收起输出" : "查看输出"}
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
					{question.blocking ? "阻塞问题" : "非阻塞 · 默认继续"}
				</span>
				<span className={`auto-c-pill ${question.status === "open" ? "warn" : question.status === "answered" ? "ok" : "live"}`}>
					{question.status === "open" ? "等待回答" : question.status === "answered" ? "已回答" : "按默认值继续"}
				</span>
				{kind ? <span className="auto-c-pill muted mono">{kind}</span> : null}
				<span className="muted auto-small">{formatRelativeTime(question.createdAt)}</span>
			</div>
			<div className="auto-c-q-text">{question.question}</div>
			{question.status !== "open" && question.answer ? (
				<div className="auto-c-q-answer">
					回答：{chosen ? chosenLabel : ""}
					{question.answer.text ? `${chosen ? "：" : ""}${question.answer.text}` : ""}
					<span className="muted"> （{question.answer.answeredBy === "human" ? "人工" : "默认值"}）</span>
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
							title={o.description ?? ""}
							onClick={() => onAnswer(o.id, text.trim() || undefined)}
						>
							<span className="auto-c-q-opt-label">
								{o.label}
								{o.id === question.defaultOptionId ? "（默认）" : ""}
								{o.reversible ? " · 可回退" : " · 不可回退"}
								{o.checkChange ? ` · 将更新章程检查 ${o.checkChange.id}` : ""}
							</span>
							{o.description ? <span className="auto-c-q-opt-desc">{o.description}</span> : null}
						</button>
					))}
				</div>
			) : null}
			{canAnswer ? (
				<div className="auto-c-q-row">
					<input
						className="input"
						placeholder="补充说明或文字回答…"
						value={text}
						onChange={(e) => setText(e.target.value)}
					/>
					<button
						type="button"
						className="btn sm"
						disabled={busy || !text.trim()}
						onClick={() => onAnswer(undefined, text.trim())}
					>
						只提交文字
					</button>
				</div>
			) : null}
		</div>
	);
}

function CharterSummary({ charter, milestones }: { charter: AutoCharter; milestones: AutoMilestoneView[] }) {
	const statusOf = (id: string) => milestones.find((m) => m.id === id)?.status ?? "pending";
	const byId = new Map(charter.checks.map((c) => [c.id, c]));
	return (
		<div className="auto-c-charter">
			<div className="auto-c-kv">
				<span>目标</span>
				<span>{charter.goal}</span>
			</div>
			<div className="auto-c-kv">
				<span>约束</span>
				<span className="auto-c-tags">
					{charter.constraints.length === 0 ? (
						<span className="muted">（无）</span>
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
				<span>预算</span>
				<span className="mono">
					阶段迭代 ≤ {charter.budget.maxIterationsPerMilestone} · 总迭代 ≤ {charter.budget.maxTotalIterations} · 单轮超时 ≤{" "}
					{charter.budget.iterationTimeoutMin ?? 60} 分钟 · 总时长 ≤ {charter.budget.maxWallClockMin} 分钟 · tokens ≤{" "}
					{fmtInt(charter.budget.maxTokens)} · 审计重试 ≤ {charter.budget.maxAuditsPerMilestone}
				</span>
			</div>
			{charter.models && (charter.models.draft || charter.models.executor || charter.models.auditor) ? (
				<div className="auto-c-kv">
					<span>角色模型</span>
					<span className="mono">
						{(["draft", "executor", "auditor"] as const)
							.filter((role) => Boolean(charter.models?.[role]))
							.map((role) => `${ROLE_LABEL[role]} ${charter.models![role]}`)
							.join(" · ")}
					</span>
				</div>
			) : null}
			<div className="auto-c-kv">
				<span>阶段</span>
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
											{st === "done" ? "已完成" : st === "active" ? "进行中" : "待开始"}
										</span>
										{m.review === "ask" ? <span className="auto-c-pill warn">完成后需人工确认</span> : null}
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
				<div className="auto-c-sub">验收检查（宿主执行、判据冻结）</div>
				<div className="auto-c-defs">
					{charter.checks.map((c) => (
						<div key={c.id} className="auto-c-def">
							<span className="auto-c-def-id">{c.id}</span>
							<span className="auto-c-def-desc">{c.desc}</span>
							<code className="auto-c-def-cmd">
								{c.cmd ??
									(c.expect
										? `${c.expect.file}${c.expect.contains !== undefined ? ` 包含 ${JSON.stringify(c.expect.contains)}` : ` jsonPath ${JSON.stringify(c.expect.jsonPath)}`}`
										: "")}
							</code>
							{c.negative ? <span className="auto-c-pill warn">负向</span> : null}
							{charter.done.includes(c.id) ? <span className="auto-c-pill ok">最终验收</span> : null}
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
	const isSystem = it.role === "system";
	const status = isSystem ? { label: "已记录", tone: "warn" as Tone } : ITER_STATUS[it.status] ?? { label: it.status, tone: "muted" as Tone };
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
						"系统错误"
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
				{handover?.status === "milestone_ready" ? <span className="auto-c-pill ok">声明阶段就绪</span> : null}
				{handover?.status === "blocked" ? <span className="auto-c-pill warn">声明被阻塞</span> : null}
				{handover?.updatedBy === "human" ? <span className="auto-c-pill warn">人工改过交接单</span> : null}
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
							<Icon name="eye" size={11} /> {sessionLoading ? "加载中…" : sessionShown ? "收起会话" : "查看会话"}
						</button>
					) : null}
				</span>
			</div>
			{hasBody ? (
				<div className="auto-c-t-body">
					{it.error ? <p className={errClass}>{it.errorKind ? `[${it.errorKind}] ` : ""}{it.error}</p> : null}
					{isSystem ? (
						<p className="dim" style={{ marginTop: 4 }}>
							运行没有因此中断：下一轮执行会先看到这条报错并尝试修复；连续多次失败会暂停询问是否继续。
						</p>
					) : null}
					{handover?.summary ? <p className={it.error ? "dim" : ""}>{handover.summary}</p> : null}
					{!handover?.summary && !it.error && it.role === "draft" ? (
						<p className="dim">起草章程（阶段 / 验收检查 / 预算）</p>
					) : null}
					{hasHandoverExtra && handover ? (
						<Fold summary="交接单详情">
							<div className="auto-c-well auto-c-kvs">
								{handover.decisions.length > 0 ? (
									<div>
										<b>决定</b>
										{handover.decisions.join("；")}
									</div>
								) : null}
								{handover.nextSteps.length > 0 ? (
									<div>
										<b>下一步</b>
										{handover.nextSteps.join("；")}
									</div>
								) : null}
								{handover.openQuestions && handover.openQuestions.length > 0 ? (
									<div>
										<b>悬而未决</b>
										{handover.openQuestions.join("；")}
									</div>
								) : null}
								{handover.updatedBy === "human" ? (
									<div>
										<b>来源</b>交接单已被人工修改
									</div>
								) : null}
							</div>
						</Fold>
					) : null}
					{audit && auditMeta ? (
						<div className="auto-c-audit">
							<p>{audit.summary}</p>
							{audit.concerns.length > 0 || audit.outOfScope.length > 0 ? (
								<Fold summary="审计意见" hint={`${audit.concerns.length} 条关注 · ${audit.outOfScope.length} 条范围外`}>
									<div className="auto-c-well">
										{audit.concerns.length > 0 ? (
											<ul className="auto-c-bullets">
												{audit.concerns.map((c, i) => (
													<li key={i}>
														{c.item} <span className="auto-c-ev">（证据：{c.evidence}）</span>
													</li>
												))}
											</ul>
										) : null}
										{audit.outOfScope.length > 0 ? (
											<div className="auto-c-kvs auto-c-audit-out">
												<b>越界 / 范围外</b>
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
							summary="检查结果"
							hint={`${it.checks.filter((c) => c.ok).length} / ${it.checks.length} 通过`}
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
								<b>会话记录 · {session?.model ?? "…"}</b>
								{session ? (
									<span>
										{session.messages.length} 条消息{session.running ? " · 进行中（每 2 秒刷新）" : ""}
									</span>
								) : (
									<span>正在加载…</span>
								)}
								<span className="auto-c-pill muted">显示模式：{displayLabel(display)}（跟随对话）</span>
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
									<div className="auto-c-session-empty">（尚无消息）</div>
								)
							) : sessionLoading ? (
								<div className="auto-c-session-empty">正在加载会话记录…</div>
							) : (
								<div className="auto-c-session-empty">（会话暂时不可用）</div>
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
	const outcome = OUTCOME_LABEL[report.outcome] ?? { label: report.outcome, tone: "muted" as Tone };
	const outTone = report.outcome === "done" ? "executor" : report.outcome === "failed" ? "bad" : "warn";
	const outIcon = report.outcome === "done" ? "check" : report.outcome === "failed" ? "x" : "clipboard";
	const copyHint = async () => {
		try {
			await navigator.clipboard.writeText(report.applyHint);
			notify("已复制应用命令", "ok");
		} catch (err) {
			notify(`复制失败：${errorText(err)}`, "error");
		}
	};
	return (
		<div className="auto-c-report">
			<div className="auto-c-report-head">
				<span className={`auto-c-av ${outTone}`}>
					<Icon name={outIcon} size={14} />
				</span>
				<span className="auto-c-report-title">{report.outcome === "done" ? "全部阶段完成 · 交付报告" : "交付报告"}</span>
				<span className={`auto-c-pill ${outcome.tone}`}>{outcome.label}</span>
				<span className="auto-c-report-cost">
					输入 {fmtTokens(report.cost.inputTokens)} · 输出 {fmtTokens(report.cost.outputTokens)} · 用时 {fmtDuration(report.cost.wallClockMs)}
					{report.cost.invocationTokens
						? ` · 调用树叶子 输入 ${fmtTokens(report.cost.invocationTokens.input)} / 输出 ${fmtTokens(report.cost.invocationTokens.output)}`
						: ""}
				</span>
			</div>
			<div>
				<div className="auto-c-sub">最终验收检查</div>
				{report.doneChecks.length > 0 ? (
					<CheckList results={report.doneChecks} />
				) : (
					<div className="muted auto-small">（还没有跑过最终验收）</div>
				)}
			</div>
			{report.mutationProofs && report.mutationProofs.length > 0 ? (
				<div>
					<div className="auto-c-sub">反证（变异 / 基线回退）</div>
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
					<div className="auto-c-sub">终局审计（advisory，不改变 done 判定）</div>
					<div className="auto-c-audit">
						<div className="auto-c-audit-head">
							<span>{report.finalAudit.summary}</span>
						</div>
						{report.finalAudit.concerns.length > 0 ? (
							<ul className="auto-c-bullets" style={{ marginTop: 4 }}>
								{report.finalAudit.concerns.map((c, i) => (
									<li key={i}>
										{c.item} <span className="auto-c-ev">（证据：{c.evidence}）</span>
									</li>
								))}
							</ul>
						) : null}
						{report.finalAudit.outOfScope.length > 0 ? (
							<div className="auto-c-kvs auto-c-audit-out">
								<b>范围外</b>
								{report.finalAudit.outOfScope.join("；")}
							</div>
						) : null}
					</div>
				</div>
			) : null}
			{report.advisories.length > 0 ? (
				<div>
					<div className="auto-c-sub">待你复核 / 提示</div>
					<ul className="auto-c-bullets">
						{report.advisories.map((a, i) => (
							<li key={i}>{a}</li>
						))}
					</ul>
				</div>
			) : null}
			{report.nextSteps.length > 0 ? (
				<div>
					<div className="auto-c-sub">下一步</div>
					<ul className="auto-c-bullets">
						{report.nextSteps.map((s, i) => (
							<li key={i}>{s}</li>
						))}
					</ul>
				</div>
			) : null}
			{onContinueNext ? (
				<div className="auto-c-report-copyrow">
					<div className="auto-c-sub">接续下一任务</div>
					<span className="grow" />
					<button type="button" className="btn sm" onClick={onContinueNext}>
						<Icon name="play" size={11} /> 用下一步建议新建任务（可先修改）
					</button>
				</div>
			) : null}
			{applyInfo ? (
				<div>
					<div className="auto-c-sub">应用到真实工作区</div>
					<div className="auto-c-applyinfo">
						<span
							className={`auto-c-pill ${applyInfo.status === "applied" ? "ok" : applyInfo.status === "failed" ? "bad" : "warn"}`}
						>
							{applyInfo.status === "applied" ? "已应用" : applyInfo.status === "failed" ? "未应用" : "已回滚"}
						</span>
						{applyInfo.status === "applied" && applyInfo.strategy === "git_branch" ? (
							<span className="mono">
								{applyInfo.branch}
								{applyInfo.commit ? ` @ ${applyInfo.commit.slice(0, 8)}` : ""}
							</span>
						) : null}
						{applyInfo.status === "applied" && applyInfo.strategy === "files" ? (
							<span>文件已写入工作区（可用「撤销应用」恢复原文件）</span>
						) : null}
						{applyInfo.message ? <span>{applyInfo.message}</span> : null}
						{applyInfo.nextRunId ? <span>已自动接续下一任务（起草章程中）</span> : null}
						{applyInfo.cleanedAt ? <span>影子工作区已清理（磁盘已释放；撤销应用仍可用分支/备份）</span> : null}
					</div>
					{applyInfo.push ? (
						<div className="auto-c-applyinfo" style={{ marginTop: 2 }}>
							<span
								className={`auto-c-pill ${
									applyInfo.push.status === "failed" ? "bad" : applyInfo.push.status === "pr_created" ? "ok" : "warn"
								}`}
							>
								{applyInfo.push.status === "pr_created" ? "已创建 PR" : applyInfo.push.status === "pushed" ? "已推送分支" : "推送失败"}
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
						<div className="auto-c-sub">影子工作区与审阅命令</div>
						<span className="grow" />
						<button type="button" className="btn ghost sm" onClick={() => void copyHint()}>
							<Icon name="copy" size={12} /> 复制命令
						</button>
					</div>
					<pre className="auto-c-report-pre">{report.applyHint}</pre>
				</div>
			) : null}
		</div>
	);
}

function modelTargetLabel(spec: string | null | undefined, models: readonly MagpieModel[], agents: readonly ModelSelectAcpAgent[]): string {
	if (!spec) return "默认模型";
	const agentId = acpAgentFromModel(spec);
	if (agentId) return `ACP · ${agents.find((agent) => agent.id === agentId)?.name?.trim() || agentId}`;
	return models.find((model) => model.id === spec)?.name ?? spec;
}

export function AutoRunsView({ workspaces, models, activeWorkspaceId, version, display, notify, onClose }: AutoRunsViewProps) {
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
		(id: string) => workspaces.find((w) => w.id === id)?.name ?? "（已移除的工作区）",
		[workspaces],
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
		if (!formWorkspace) return setFormError("请选择工作区（先在左侧打开一个项目）");
		if (!formGoal.trim()) return setFormError("请填写目标（可以先写个大概，再让 AI 帮你整理成具体目标）");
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
			notify("已创建自动任务，正在起草章程…", "ok");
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
			setCharterError(`JSON 解析失败：${errorText(err)}`);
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
			"已确认章程，开始运行",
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
			"章程已更新",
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
			setCharterError(`JSON 解析失败：${errorText(err)}`);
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
			notify(res.delivery === "steer" ? "已注入当前执行会话" : "已排入下一轮提示词", "ok");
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
		if (!window.confirm(`丢弃自动任务「${run.goal.slice(0, 40)}」？会删除影子工作区与运行记录（真实工作区不受影响）。`)) return;
		setBusy(`discard-${run.id}`);
		setActionError("");
		try {
			await api.del(`/api/auto/runs/${run.id}`);
			notify("已丢弃自动任务", "info");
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
		const reason = run.pauseReason ? PAUSE_REASON[run.pauseReason] ?? run.pauseReason : "已暂停";
		const err = clip(run.error ?? "", 160);
		if (run.pauseReason === "budget") {
			pauseHeadline = {
				icon: "zap",
				title: `已暂停 · ${clip(run.error || "预算已达上限", 140)}`,
				hint: "点「突破上限并继续」会自动抬高已达到的上限（token / 总时长 / 迭代次数）并接着跑；也可以先「编辑章程」手动改预算。",
			};
		} else if (run.pauseReason === "final_checks") {
			pauseHeadline = {
				icon: "help",
				title: "已暂停 · 最终验收未全部通过",
				hint: err ? `需要你决定是否继续收口迭代：${err}` : "需要你决定是否继续收口迭代；详情见上方问题卡与最终验收结果。",
			};
		} else if (run.pauseReason === "confirm_milestone") {
			pauseHeadline = {
				icon: "check",
				title: "已暂停 · 阶段已完成，等待你确认",
				hint: "在上方问题卡选择「确认并继续下一阶段」或「停止运行」；确认前不会进入下一阶段。",
			};
		} else if (run.status === "needs_input") {
			pauseHeadline = {
				icon: "help",
				title: `已暂停 · ${run.pauseReason === "error" ? "连续出错，等待你决定" : "等待你回答问题"}`,
				hint: hasOpenBlockingQuestion
					? err
						? `回答下方问题卡后继续：${err}`
						: "回答下方问题卡后会自动继续，问题卡里可以选择继续或停止。"
					: "没有待回答的问题卡；可以直接点「继续运行」，或先编辑章程调整预算。",
			};
		} else {
			pauseHeadline = {
				icon: "pause",
				title: `已暂停 · ${reason}`,
				hint: "可以从这里继续运行；也可以先给运行留言，或编辑章程调整预算后再继续。",
			};
		}
	}

	return (
		<Modal
			title={
				<span className="row" style={{ gap: 6 }}>
					<Icon name="workflow" size={14} /> 自动任务
				</span>
			}
			meta="目标章程 · 交接迭代 · 阶段审计 · 影子工作区（不碰真实工作区）"
			onClose={onClose}
			size="lg"
			flushBody
			className="auto-modal"
			headExtra={
				showCreate ? undefined : (
					<button type="button" className="btn sm primary" style={{ marginLeft: "auto" }} onClick={() => openCreate()}>
						<Icon name="plus" size={12} /> 新建自动任务
					</button>
				)
			}
		>
			<div className="auto-c">
				{/* LEFT RAIL: runs list */}
				<aside className="auto-c-rail">
					<div className="auto-c-rail-head">
						<b>自动任务</b>
						<small>{runs.length}</small>
					</div>
					<div className="auto-c-search">
						<Icon name="search" size={12} />
						<input
							placeholder="搜索任务…"
							aria-label="搜索自动任务"
							value={runQuery}
							onChange={(e) => setRunQuery(e.target.value)}
						/>
					</div>
					<div className="auto-c-runs">
						{loading && runs.length === 0 ? <div className="auto-c-rail-empty">正在加载…</div> : null}
						{!loading && loadError ? <div className="auto-c-rail-empty">{loadError}</div> : null}
						{!loading && !loadError && runs.length === 0 ? <div className="auto-c-rail-empty">还没有自动任务</div> : null}
						{!loading && runs.length > 0 && filteredRuns.length === 0 ? (
							<div className="auto-c-rail-empty">没有匹配「{runQuery.trim()}」的任务</div>
						) : null}
						{todayRuns.length > 0 ? (
							<>
								<div className="auto-c-group">今天</div>
								{todayRuns.map(renderRunCard)}
							</>
						) : null}
						{olderRuns.length > 0 ? (
							<>
								<div className="auto-c-group">更早</div>
								{olderRuns.map(renderRunCard)}
							</>
						) : null}
					</div>
					<div className="auto-c-rail-foot">
						<Icon name="shield" size={12} /> 影子工作区 · 不触碰真实工作区
					</div>
				</aside>

				{/* MAIN */}
				<main className="auto-c-main">
					{showCreate ? (
						/* ============ CREATE VIEW ============ */
						<div className="auto-c-view">
							<div className="auto-c-create-head">
								<b>新建自动任务</b>
								<span className="auto-c-pill muted">只读规划会话先起草章程 · 确认后才开始</span>
								<span style={{ flex: 1 }} />
								<button type="button" className="btn ghost sm" onClick={closeCreate}>
									<Icon name="x" size={12} /> 取消
								</button>
							</div>
							<div className="auto-c-create-scroll">
								<div className="auto-c-create">
									<h1>要自动完成什么？</h1>
									<p className="lede">
										像发一条消息一样描述你的目标——可以只写个大概想法，也可以让 AI 参考工作区和选中的文档帮你整理。
									</p>

									<div className="auto-c-bigbox">
										<textarea
											rows={3}
											placeholder="例如：按迁移文档继续做阶段 2.1；或者留空，让 AI 参考工作区帮你提一个目标"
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
												title="根据你的粗略想法和选中的参考文档，让 AI 起草一个具体目标；生成后可修改再使用"
												onClick={() => void generateGoal()}
											>
												<Icon name="brain" size={12} />{" "}
												{goalGenerating ? "正在生成目标…" : goalSuggestion ? "重新生成目标" : "AI 帮我生成目标"}
											</button>
											<button
												type="button"
												className="auto-c-toolbtn"
												disabled={!formWorkspace}
												onClick={() => setDocPickerOpen(true)}
											>
												<Icon name="file-plus" size={12} /> 选择参考文档…
											</button>
											<span className="grow" />
											<button
												type="button"
												className="auto-c-go"
												disabled={busy === "create"}
												onClick={() => void createRun()}
											>
												<Icon name="play" size={13} /> {busy === "create" ? "创建中…" : "创建并起草章程"}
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
													<span>AI 建议的目标</span>
													<span className="grow" />
													{formGoal.trim() !== goalSuggestion.goal ? (
														<button type="button" className="btn primary sm" onClick={adoptGoalSuggestion}>
															<Icon name="check" size={11} /> 采用并替换
														</button>
													) : (
														<span className="auto-c-suggest-ok">已填入输入框，可直接修改</span>
													)}
												</div>
												<p>{renderGoal(goalSuggestion.goal)}</p>
												{goalSuggestion.rationale ? <small>依据：{goalSuggestion.rationale}</small> : null}
												<small>
													这是目标建议：创建后仍会由规划会话生成章程（验收检查 + 阶段），并等你确认后才开始运行。
												</small>
											</div>
										</div>
									) : null}
									{goalSuggestError ? (
										<div className="error-banner" style={{ marginTop: 10 }}>
											{goalSuggestError}
										</div>
									) : null}

									<div className="auto-c-label">参考文档（可选 · 可多次添加，AI 生成目标与起草章程时都会读取）</div>
									<div className="auto-c-docs">
										{formDocs.length === 0 ? (
											<span className="muted auto-small">尚未选择参考文档</span>
										) : (
											formDocs.map((p) => (
												<span key={p} className="docpicker-chip" title={p}>
													<Icon name="file-text" size={11} />
													{p}
													<button
														type="button"
														aria-label={`移除 ${p}`}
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
											<Icon name="plus" size={11} /> 选择文件…
										</button>
									</div>

									<div className="auto-c-selects">
										<div className="field">
											<label>工作区（切换后会清空已选的参考文档）</label>
											<ProjectSelect
												workspaces={workspaces}
												value={formWorkspace}
												onChange={changeWorkspace}
												direction="down"
												triggerVariant="field"
												tip="工作区"
												placeholder="选择工作区…"
											/>
										</div>
										<div className="field">
											<label>默认模型与思考强度（未指定角色模型时使用）</label>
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
												title="默认模型"
												defaultLabel="默认模型"
												placeholder="选择模型"
											/>
										</div>
									</div>

									<div className="auto-c-rolemodels">
										<div className="auto-c-rolemodels-head">
											<span>分角色模型（可选）</span>
											<small>
												留空 = 跟随默认模型 / 设置里的角色模型；可选 magpie 模型或 ACP Agent
												{acpAgents.length > 0 ? `（已发现 ${acpAgents.length} 个：${acpAgents.map((a) => a.name?.trim() || a.id).join("、")}）` : "（当前没有已配置的 ACP Agent）"}
											</small>
										</div>
										<div className="auto-c-selects auto-c-rolemodels-grid">
											<div className="field">
												<label>规划（章程 / 目标建议）</label>
												<ModelSelect
													models={models}
													acpAgents={acpAgents}
													value={formDraftModel}
													onChange={setFormDraftModel}
													allowDefault
													defaultLabel="跟随默认"
													direction="down"
													triggerVariant="field"
													title="规划模型"
													placeholder="跟随默认"
												/>
											</div>
											<div className="field">
												<label>执行（阶段迭代 / 收口）</label>
												<ModelSelect
													models={models}
													acpAgents={acpAgents}
													value={formExecutorModel}
													onChange={setFormExecutorModel}
													allowDefault
													defaultLabel="跟随默认"
													direction="down"
													triggerVariant="field"
													title="执行模型"
													placeholder="跟随默认"
												/>
											</div>
											<div className="field">
												<label>审计（阶段 / 终局审计）</label>
												<ModelSelect
													models={models}
													acpAgents={acpAgents}
													value={formAuditorModel}
													onChange={setFormAuditorModel}
													allowDefault
													defaultLabel="跟随默认"
													direction="down"
													triggerVariant="field"
													title="审计模型"
													placeholder="跟随默认"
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
											真实工作区全程不会被修改：每次迭代提交在影子工作区，阶段完成由独立审计会话验收并冻结检查文件；交付时给你报告与{" "}
											<code>git diff</code> 命令。预算上限默认读取 设置 → 自动任务。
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
											? "待你确认 · 阶段完成"
											: run.status === "running" && run.phase
												? `运行中 · ${RUN_PHASE[run.phase]?.short ?? run.phase}`
												: (RUN_STATUS[run.status] ?? { label: run.status }).label}
										{run.status === "paused" && run.pauseReason
											? ` · ${PAUSE_REASON[run.pauseReason] ?? run.pauseReason}`
											: ""}
									</span>
									<span className="auto-c-head-pill">{wsName(run.workspaceId)}</span>
									{run.currentMilestone ? (
										<span className="auto-c-head-pill">
											阶段 {run.currentMilestone}
											{charter ? ` / ${charter.milestones.length}` : ""}
										</span>
									) : null}
									{run.charterRev > 0 ? <span className="auto-c-head-pill">章程 v{run.charterRev}</span> : null}
									<span className="auto-c-head-id">{run.id}</span>
								</div>
								<div className="auto-c-head-actions">
									<button
										type="button"
										className="icon-btn sm"
										data-tip="刷新"
										aria-label="刷新"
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
												void runAction("pause", () => api.post(`/api/auto/runs/${run.id}/pause`), "已请求暂停")
											}
										>
											<Icon name="pause" size={12} /> 暂停
										</button>
									) : null}
									{canEditCharter && charterDraft === null ? (
										<button type="button" className="btn ghost sm" onClick={openCharterEditor}>
											<Icon name="edit" size={12} /> 编辑章程
										</button>
									) : null}
									{["drafting", "awaiting_confirm", "running", "needs_input", "paused"].includes(run.status) ? (
										<button
											type="button"
											className="btn ghost sm"
											disabled={busy === "cancel"}
											onClick={() =>
												void runAction("cancel", () => api.post(`/api/auto/runs/${run.id}/cancel`), "已取消")
											}
										>
											<Icon name="stop" size={12} /> 取消
										</button>
									) : null}
									<button
										type="button"
										className="icon-btn sm auto-c-danger"
										data-tip="丢弃"
										aria-label="丢弃"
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
										<Icon name="layers" size={12} /> 自动任务 · 从目标到交付报告自主迭代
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
										<span>{formatRelativeTime(run.updatedAt)}更新</span>
										{iterations.length > 0 ? (
											<>
												<i />
												<span>{iterations.length} 轮迭代</span>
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
															title={`${m.id} ${m.title} · ${st === "done" ? "已完成" : st === "active" ? "进行中" : "待开始"}`}
														>
															<b>
																{m.id} {m.title}
															</b>{" "}
															· {st === "done" ? "已完成" : st === "active" ? "进行中" : "待开始"}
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
												title={`输入 ${fmtInt(usage.input)} · 输出 ${fmtInt(usage.output)}`}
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
													{Math.round(usage.wallMs / 60_000)} / {charter.budget.maxWallClockMin} 分钟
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
												迭代{" "}
												<b>
													{usage.execTotal} / {charter.budget.maxTotalIterations}
												</b>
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
													阶段迭代{" "}
													<b>
														{usage.milestoneIters} / {charter.budget.maxIterationsPerMilestone}
													</b>
												</span>
											) : null}
										</div>
									) : null}

									{/* charter JSON editor */}
									{charterDraft !== null ? (
										<div className="auto-c-editor" ref={editorRef}>
											<div className="auto-c-editor-head">
												<b>编辑章程（{charterFormat === "v3" ? "v3 分区：contract / plan / verification" : "v1 JSON"}）</b>
												<button type="button" className="btn ghost sm" onClick={toggleCharterFormat}>
													{charterFormat === "v1" ? "切换 v3 分区格式" : "切换 v1 精简格式"}
												</button>
												<span>修改会刷新冻结文件的哈希；不会自动继续运行</span>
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
														<Icon name="play" size={12} /> 用修改后的章程开始
													</button>
												) : (
													<button
														type="button"
														className="btn primary sm"
														disabled={busy === "charter"}
														onClick={() => void saveCharter()}
													>
														<Icon name="save" size={12} /> 保存章程修改
													</button>
												)}
												<button type="button" className="btn ghost sm" onClick={closeCharterEditor}>
													放弃编辑
												</button>
												<small>修改章程不会自动继续运行；保存后按需点继续 / 突破上限并继续</small>
											</div>
										</div>
									) : null}

									{detail.decisions && detail.decisions.length > 0 ? (
										<details className="auto-c-fold">
											<summary>
												<Icon name="chevron-right" size={12} className="auto-c-fold-chev" />
												<span>人工决定记录（DecisionLedger）</span>
												<small>{detail.decisions.length} 条</small>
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
												<span>已回答的问题</span>
												<small>{answeredQuestions.length} 个</small>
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
											summary="章程摘要"
											hint="目标 · 约束 · 阶段 · 验收检查 · 预算"
											defaultOpen={run.status === "awaiting_confirm"}
											className="auto-c-charter-fold"
										>
											<CharterSummary charter={charter} milestones={milestones} />
										</Fold>
									) : null}

									{run.baseline ? (
										<Fold
											summary="基线检查"
											hint={`${run.baseline.filter((c) => c.ok).length}/${run.baseline.length} 通过 · 确认时先跑一遍；迁移仓库常有本来就红的测试`}
										>
											<div className="auto-c-well">
												<CheckList results={run.baseline} />
											</div>
										</Fold>
									) : null}

									{run.status === "failed" && run.error ? <div className="auto-c-runerr">{run.error}</div> : null}

									{/* turns */}
									{iterations.length > 0 ? <div className="auto-c-divider">最近进展</div> : null}
									{iterations.length === 0 ? (
										<div className="auto-c-well" style={{ marginTop: 18, fontSize: 12, color: "var(--text-dim)", lineHeight: 1.65 }}>
											{run.status === "drafting"
												? "只读规划会话正在阅读工作区与参考文档，起草章程（目标 / 约束 / 阶段 / 验收检查 / 预算）…"
												: run.status === "awaiting_confirm"
													? "章程已起草完成，确认后开始第一轮执行迭代。"
													: "还没有迭代记录。"}
											{detail.charterError ? `（章程解析失败：${detail.charterError}）` : ""}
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
																"已突破上限并继续运行",
															)
														}
													>
														<Icon name="zap" size={12} /> {busy === "boost" ? "继续中…" : "突破上限并继续"}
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
																"已继续运行",
															)
														}
													>
														<Icon name="play" size={12} /> {busy === "resume" ? "继续中…" : "继续运行"}
													</button>
												)}
												{canEditCharter && charterDraft === null ? (
													<button type="button" className="btn ghost sm" onClick={openCharterEditor}>
														<Icon name="edit" size={12} /> 编辑章程（预算/超时等）
													</button>
												) : null}
											</div>
										</div>
									) : null}
									{run.status === "awaiting_confirm" ? (
										<div className="auto-c-pausebar">
											<Icon name="edit" size={16} />
											<div className="auto-c-pause-txt">
												<b>章程待确认</b>
												<small>{run.error ? run.error : "确认后才会开始运行；可以先编辑章程 JSON 修改预算、阶段或验收检查。"}</small>
											</div>
											<div className="auto-c-pause-actions">
												<button
													type="button"
													className="btn primary sm"
													disabled={busy === "confirm"}
													onClick={() => void confirmRun()}
												>
													<Icon name="play" size={12} /> {busy === "confirm" ? "启动中…" : "确认章程并开始"}
												</button>
												{charterDraft === null ? (
													<button type="button" className="btn ghost sm" onClick={openCharterEditor}>
														<Icon name="edit" size={12} /> 编辑章程（JSON）
													</button>
												) : null}
											</div>
										</div>
									) : null}
									{run.status === "running" ? (
										<div className="auto-c-statusbar neutral">
											<Icon name={RUN_PHASE[run.phase ?? ""]?.icon ?? "play"} size={15} />
											<b>
												{RUN_PHASE[run.phase ?? ""]?.title ?? "正在运行任务"}
												{(() => {
													const active = [...iterations].reverse().find((it) => it.status === "running");
													return active ? ` · 第 ${active.idx} 轮（${ROLE_LABEL[active.role] ?? active.role}）` : "";
												})()}
											</b>
											<small>
												{RUN_PHASE[run.phase ?? ""]?.hint ??
													"正在推进当前阶段；宿主会在每轮后运行验收检查，阶段完成由独立审计验证。"}
												{run.currentMilestone ? ` 当前阶段 ${run.currentMilestone}。` : ""}
											</small>
										</div>
									) : null}
									{run.status === "drafting" ? (
										<div className="auto-c-statusbar neutral">
											<Icon name="brain" size={15} />
											<b>正在起草章程</b>
											<small>只读规划会话正在阅读工作区与参考文档；完成后会停下来等你确认。</small>
										</div>
									) : null}
									{run.status === "done" ? (
										<div className="auto-c-statusbar">
											<Icon name="check" size={15} />
											<b>{run.apply?.status === "applied" ? "已应用到工作区" : "任务已完成"}</b>
											{run.apply?.status === "applied" ? (
												<small>
													{run.apply.strategy === "git_branch"
														? `已提交 ${run.apply.commit?.slice(0, 8) ?? ""} 到分支 ${run.apply.branch ?? ""}（真实工作区已更新，复验通过）`
														: (run.apply.message ?? "文件已写入真实工作区并复验通过（可撤销）")}
													{run.apply.nextRunId ? " · 已自动接续下一任务（起草章程中）" : ""}
												</small>
											) : (
												<small>
													{run.apply?.status === "rolled_back"
														? `上次应用未成功并已回滚：${run.apply.message ?? "复验未通过"}`
														: run.apply?.status === "failed"
															? `上次应用未执行：${run.apply.message ?? "前置检查未通过"}`
															: "机械验收通过 · 可直接应用到真实工作区（自动复验并提交，失败自动回滚）。"}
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
															"已推送并尝试创建 PR",
														)
													}
												>
													<Icon name="git" size={12} /> {busy === "push" ? "推送中…" : run.apply.push?.status === "pushed" ? "重新推送 / 开 PR" : "推送并开 PR"}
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
													<Icon name="chevron-right" size={12} /> 查看下一任务
												</button>
											) : null}
											{run.apply?.status === "applied" ? (
												<button
													type="button"
													className="btn ghost sm"
													disabled={busy === "undo-apply"}
													onClick={() => {
														if (!window.confirm("撤销应用？将把真实工作区恢复到应用前状态。")) return;
														void runAction(
															"undo-apply",
															() => api.post(`/api/auto/runs/${run.id}/undo-apply`),
															"已撤销应用",
														);
													}}
												>
													<Icon name="undo" size={12} /> {busy === "undo-apply" ? "撤销中…" : "撤销应用"}
												</button>
											) : (
												<button
													type="button"
													className="btn primary sm"
													disabled={busy === "apply" || (run.apply?.status === "rolled_back" && !!run.apply.cleanedAt)}
													title={
														run.apply?.status === "rolled_back" && run.apply.cleanedAt
															? "应用成功后影子工作区已清理，无法重新应用；可以新建任务"
															: undefined
													}
													onClick={() =>
														void runAction(
															"apply",
															() => api.post(`/api/auto/runs/${run.id}/apply`),
															"已应用到工作区",
														)
													}
												>
													<Icon name="check" size={12} />{" "}
													{busy === "apply"
														? "正在应用并复验…"
														: run.apply?.status === "rolled_back" && run.apply.cleanedAt
															? "影子已清理"
															: run.apply?.status === "rolled_back" || run.apply?.status === "failed"
																? "重新应用到工作区"
																: "应用到工作区"}
												</button>
											)}
											{detail.report?.applyHint && run.apply?.status !== "applied" ? (
												<button
													type="button"
													className="btn ghost sm"
													onClick={() => {
														void navigator.clipboard
															.writeText(detail.report!.applyHint)
															.then(() => notify("已复制审阅命令", "ok"))
															.catch((err) => notify(`复制失败：${errorText(err)}`, "error"));
													}}
												>
													<Icon name="copy" size={12} /> 复制审阅命令
												</button>
											) : null}
										</div>
									) : null}
									{run.status === "failed" ? (
										<div className="auto-c-statusbar bad">
											<Icon name="x" size={15} />
											<b>任务失败</b>
											<small>{run.error || "查看上方迭代错误与检查输出；真实工作区未被修改。"}</small>
											<button
												type="button"
												className="btn primary sm"
												disabled={busy === "resume"}
												onClick={() =>
													void runAction(
														"resume",
														() => api.post(`/api/auto/runs/${run.id}/resume`),
														"已继续运行",
													)
												}
											>
												<Icon name="play" size={12} /> {busy === "resume" ? "继续中…" : "继续运行"}
											</button>
										</div>
									) : null}
									{run.status === "cancelled" ? (
										<div className="auto-c-statusbar neutral">
											<Icon name="stop" size={15} />
											<b>任务已取消</b>
											<small>真实工作区未被修改；可以丢弃该任务或重新新建一个。</small>
										</div>
									) : null}
									{canSteer ? (
										<>
											<div className="auto-c-composer">
												<input
													placeholder="给运行留言…（运行中注入当前会话，空闲时进入下一轮提示词）"
													value={steerText}
													onChange={(e) => setSteerText(e.target.value)}
													onKeyDown={(e) => {
														if (e.key === "Enter" && !e.nativeEvent.isComposing) void steer();
													}}
												/>
												<button
													type="button"
													className="auto-c-send"
													data-tip="发送"
													aria-label="发送留言"
													disabled={busy === "steer" || !steerText.trim()}
													onClick={() => void steer()}
												>
													<Icon name="send" size={15} />
												</button>
											</div>
											<div className="auto-c-dock-hint">
												<Icon name="chat" size={11} /> 你的留言会出现在下一轮上下文里；运行中会即时注入当前会话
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
								<span>正在加载详情…</span>
							) : runs.length === 0 ? (
								<>
									<b>{loading ? "正在加载自动任务…" : "还没有自动任务"}</b>
									{loadError ? (
										<p>{loadError}</p>
									) : (
										<p>新建一个自动任务，让它按章程自己迭代，交付报告和 diff 给你。</p>
									)}
									{!loading && !loadError ? (
										<button type="button" className="btn primary sm" onClick={() => openCreate()}>
											<Icon name="plus" size={12} /> 新建自动任务
										</button>
									) : null}
								</>
							) : (
								<>
									<b>选择左侧的自动任务</b>
									<p>查看它的目标、迭代时间线、会话记录和交付报告。</p>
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
