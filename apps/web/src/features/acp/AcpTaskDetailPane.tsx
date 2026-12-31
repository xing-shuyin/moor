import type { MessageKey } from "./../../i18n";
import { tDynamic } from "./../../i18n";
import { useMemo, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import {
	buildTimeline,
	eventLabel,
	firstLine,
	formatClock,
	formatDateTime,
	normalizePlan,
	safeJson,
	statusLabel,
	statusTone,
	taskDuration,
	toolLocationsText,
	toolOutputText,
	usageSummary,
	valueText,
	type AcpTimelineChunk,
	type AcpTimelineTool,
	type PlanEntryView,
} from "./acp-format";
import { renderAcpMarkdown } from "./acp-markdown";
import type { AcpApproval, AcpTaskDetail, AcpTaskDetailResponse, AcpTaskEvent, AcpToolCallRecord } from "./types";
import { AcpIcon, AgentBadge, CopyButton, Fold, StatusPill, type AcpIconName } from "./acp-ui";
import { useI18n } from "../../i18n";

type DetailTab = "conversation" | "events" | "data";

const TABS: Array<{ id: DetailTab; labelKey: string }> = [
	{ id: "conversation", labelKey: "acp.detail.tabConversation" },
	{ id: "events", labelKey: "acp.detail.tabEvents" },
	{ id: "data", labelKey: "acp.detail.tabData" },
];

export interface AcpTaskDetailPaneProps {
	detail: AcpTaskDetailResponse;
	now: number;
	onSelectTask: (taskId: string) => void;
}

/** Right-side detail view for one ACP task (conversation / event timeline / raw JSON). */
export function AcpTaskDetailPane({ detail, now, onSelectTask }: AcpTaskDetailPaneProps) {
	const { t } = useI18n();
	const { task, approvals, children } = detail;
	const [tab, setTab] = useState<DetailTab>("conversation");
	const replyText = task.output || task.result || "";
	const replyHtml = useMemo(() => renderAcpMarkdown(replyText), [replyText]);
	const toolsById = useMemo(() => new Map(task.tools.map((tool) => [tool.toolCallId, tool])), [task.tools]);

	const handleMarkdownClick = (event: ReactMouseEvent<HTMLDivElement>) => {
		const target = event.target as HTMLElement | null;
		const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
		if (!anchor) return;
		const href = anchor.getAttribute("href") ?? "";
		if (/^https?:\/\//i.test(href)) {
			event.preventDefault();
			window.open(href, "_blank", "noopener,noreferrer");
		} else if (/^(javascript|data|vbscript):/i.test(href)) {
			event.preventDefault();
		}
	};

	const title = firstLine(task.prompt, 110) || t("acp.detail.untitledTask");
	const parentId = task.parentTaskId;
	const usage = usageSummary(task.usage);
	const duration = taskDuration(task, now);

	const metaItems: Array<{ label: string; value: ReactNode; mono?: boolean; wide?: boolean; title?: string }> = [
		{ label: t("acp.detail.cwd"), value: task.cwd || "—", mono: true, wide: true, title: task.cwd },
		{ label: t("acp.detail.createdAt"), value: formatDateTime(task.createdAt) },
	];
	if (task.startedAt !== undefined) metaItems.push({ label: t("acp.detail.startedAt"), value: formatDateTime(task.startedAt) });
	if (task.finishedAt !== undefined) metaItems.push({ label: t("acp.detail.finishedAt"), value: formatDateTime(task.finishedAt) });
	metaItems.push({ label: t("acp.detail.duration"), value: duration });
	if (task.sessionId) metaItems.push({ label: t("acp.detail.sessionId"), value: task.sessionId, mono: true, title: task.sessionId });
	if (task.stopReason) metaItems.push({ label: "Stop reason", value: task.stopReason, mono: true });
	if (task.protocolVersion !== undefined) metaItems.push({ label: t("acp.detail.protocolVersion"), value: `v${task.protocolVersion}`, mono: true });
	if (usage) metaItems.push({ label: t("acp.detail.usage"), value: usage, title: usage });
	if (parentId) {
		metaItems.push({
			label: t("acp.detail.parentTask"),
			value: (
				<button type="button" className="acpv-link" onClick={() => onSelectTask(parentId)} title={t("acp.detail.viewParentTask", { parentId })}>
					{parentId}
				</button>
			),
			mono: true,
		});
	}
	if (task.error) metaItems.push({ label: t("acp.detail.error"), value: <span className="acpv-error-text">{task.error}</span>, wide: true });

	return (
		<div className="acpv-detail" data-task-id={task.id}>
			<header className="acpv-detail-head">
				<div className="acpv-detail-title-row">
					<AgentBadge agent={task.agent} />
					<StatusPill status={task.status} />
					{task.depth > 0 && <span className="acpv-depth-tag">{t("acp.detail.childDepth", { depth: task.depth })}</span>}
					<h2 className="acpv-detail-title" title={task.prompt || title}>
						{title}
					</h2>
					<span className="acpv-spacer" />
					<code className="acpv-id-chip" title={task.id}>
						{task.id}
					</code>
					<CopyButton text={task.id} iconOnly label={t("acp.detail.copyTaskId")} />
				</div>

				<div className="acpv-meta-grid">
					{metaItems.map((item) => (
						<div key={item.label} className={`acpv-meta-item${item.wide ? " wide" : ""}`}>
							<span className="acpv-meta-label">{item.label}</span>
							<span className={`acpv-meta-value${item.mono ? " mono" : ""}`} title={item.title}>
								{item.value}
							</span>
						</div>
					))}
				</div>

				{children.length > 0 && (
					<div className="acpv-children">
						<span className="acpv-children-label">{t("acp.detail.childrenCount", { count: children.length })}</span>
						<div className="acpv-children-list">
							{children.map((child) => (
								<button
									type="button"
									key={child.id}
									className="acpv-child-chip"
									onClick={() => onSelectTask(child.id)}
									title={child.promptPreview || child.id}
								>
									<AgentBadge agent={child.agent} />
									<span className={`acpv-child-state acpv-text-${statusTone(child.status)}`}>{statusLabel(child.status)}</span>
									<code>{child.id}</code>
								</button>
							))}
						</div>
					</div>
				)}
			</header>

			<nav className="acpv-tabs" role="tablist" aria-label={t("acp.detail.tabsAria")}>
				{TABS.map((item) => {
					const active = tab === item.id;
					return (
						<button
							type="button"
							key={item.id}
							id={`acpv-tab-${item.id}`}
							role="tab"
							aria-selected={active}
							aria-controls="acpv-tab-panel"
							className={`acpv-tab${active ? " active" : ""}`}
							onClick={() => setTab(item.id)}
						>
							{t((item.labelKey) as MessageKey)}
							{item.id === "events" && <span className="acpv-tab-count">{task.events.length}</span>}
						</button>
					);
				})}
			</nav>

			<div className="acpv-tab-body" id="acpv-tab-panel" role="tabpanel" aria-labelledby={`acpv-tab-${tab}`}>
				{tab === "conversation" && <ConversationTab task={task} approvals={approvals} replyHtml={replyHtml} onMarkdownClick={handleMarkdownClick} />}
				{tab === "events" && <EventsTab task={task} toolsById={toolsById} />}
				{tab === "data" && <DataTab detail={detail} />}
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Conversation tab

function ConversationTab({
	task,
	approvals,
	replyHtml,
	onMarkdownClick,
}: {
	task: AcpTaskDetail;
	approvals: AcpApproval[];
	replyHtml: string;
	onMarkdownClick: (event: ReactMouseEvent<HTMLDivElement>) => void;
}) {
	const { t } = useI18n();
	const pendingApprovals = approvals.filter((approval) => approval.status === "pending");
	const historyApprovals = approvals.filter((approval) => approval.status !== "pending");
	const planEntries = normalizePlan(task.plan);
	const replyText = task.output || task.result || "";

	return (
		<div className="acpv-conv">
			<PromptSection prompt={task.prompt} />

			{pendingApprovals.map((approval) => (
				<PendingApprovalCard key={approval.id} approval={approval} />
			))}

			{task.thinking.trim().length > 0 && (
				<Fold
					className="acpv-fold-card acpv-fold-thought"
					title={t("acp.common.thinkingProcess")}
					icon={<AcpIcon name="spark" size={14} />}
					meta={t("acp.common.charCount", { count: task.thinking.length.toLocaleString("en-US") })}
					headExtra={<CopyButton text={task.thinking} iconOnly label={t("acp.detail.copyThinking")} />}
				>
					<pre className="acpv-thinking">{task.thinking}</pre>
				</Fold>
			)}

			{task.tools.length > 0 && (
				<section className="acpv-section">
					<div className="acpv-section-title">
						<AcpIcon name="tool" size={14} />
						<span>{t("acp.common.toolCalls")}</span>
						<span className="acpv-count">{task.tools.length}</span>
					</div>
					<div className="acpv-tool-list">
						{task.tools.map((tool, index) => (
							<ToolCallCard key={tool.toolCallId || `tool-${index}`} tool={tool} index={index} />
						))}
					</div>
				</section>
			)}

			{planEntries && <PlanSection entries={planEntries} />}

			<section className="acpv-section acpv-section-reply">
				<div className="acpv-section-title">
					<AcpIcon name="bot" size={14} />
					<span>{t("acp.common.agentReply")}</span>
					<span className="acpv-spacer" />
					{replyText && <CopyButton text={replyText} label={t("acp.detail.copyReply")} />}
				</div>
				{replyText ? (
					<>
						<div className="acpv-md" onClick={onMarkdownClick} dangerouslySetInnerHTML={{ __html: replyHtml }} />
						{task.status === "running" && (
							<div className="acpv-stream-note">
								<span className="acpv-typing">
									<i />
									<i />
									<i />
								</span>
								{t("acp.common.stillGeneratingPoll")}
							</div>
						)}
					</>
				) : task.status === "error" ? (
					<div className="acpv-error-box">
						<AcpIcon name="alert" size={15} />
						<div>
							<strong>{t("acp.detail.agentFailed")}</strong>
							<span>{task.error || t("acp.detail.taskErrorNoReply")}</span>
						</div>
					</div>
				) : task.status === "running" || task.status === "queued" ? (
					<div className="acpv-waiting">
						<span className="acpv-typing">
							<i />
							<i />
							<i />
						</span>
						{task.status === "running" ? t("acp.common.turnRunningWaiting") : t("acp.detail.queuedNotStarted")}
					</div>
				) : (
					<div className="acpv-muted">{t("acp.common.noReplyContent")}</div>
				)}
			</section>

			{historyApprovals.length > 0 && (
				<Fold className="acpv-fold-card acpv-history-fold" title={t("acp.detail.historyApprovals")} icon={<AcpIcon name="shield" size={14} />} meta={t("acp.common.countItems", { count: historyApprovals.length })}>
					<div className="acpv-history-list">
						{historyApprovals.map((approval) => (
							<HistoryApprovalRow key={approval.id} approval={approval} />
						))}
					</div>
				</Fold>
			)}
		</div>
	);
}

function PromptSection({ prompt }: { prompt: string }) {
	const { t } = useI18n();
	return (
		<section className="acpv-prompt-card">
			<div className="acpv-prompt-head">
				<span className="acpv-prompt-role">
					<AcpIcon name="user" size={13} />
					{t("acp.detail.userInstruction")}
				</span>
				<span className="acpv-spacer" />
				{prompt && <CopyButton text={prompt} iconOnly label={t("acp.detail.copyInstruction")} />}
			</div>
			<pre className="acpv-prompt-text">{prompt || t("acp.detail.emptyPrompt")}</pre>
		</section>
	);
}

function PendingApprovalCard({ approval }: { approval: AcpApproval }) {
	const { t } = useI18n();
	return (
		<section className="acpv-approval-card" aria-label={t("acp.common.pendingApprovalLabel", { title: approval.title })}>
			<div className="acpv-approval-head">
				<span className="acpv-approval-ico">
					<AcpIcon name="shield" size={15} />
				</span>
				<div className="acpv-approval-heading">
					<div className="acpv-approval-title">{approval.title}</div>
					<div className="acpv-approval-sub">{t("acp.detail.approvalCreated", { time: formatDateTime(approval.createdAt) })}</div>
				</div>
				<span className="acpv-pill acpv-tone-amber">{t("acp.common.pendingApproval")}</span>
			</div>
			{approval.warning && (
				<div className="acpv-warning">
					<AcpIcon name="alert" size={13} />
					<span>{approval.warning}</span>
				</div>
			)}
			{approval.options.length > 0 && (
				<div className="acpv-approval-options">
					{approval.options.map((option) => (
						<div className="acpv-approval-option" key={option.optionId}>
							<span className="acpv-approval-opt-name">{option.name || option.optionId}</span>
							<code>{option.optionId}</code>
							{option.kind && <span className="acpv-approval-kind">{option.kind}</span>}
						</div>
					))}
				</div>
			)}
			<div className="acpv-approval-hint">
				{t("acp.detail.approvalHintPrefix")}<code>acp_respond</code>{t("acp.detail.approvalHintMid")}<code>optionId</code>{t("acp.detail.approvalHintSuffix")}<code>{approval.id}</code>
			</div>
		</section>
	);
}

function HistoryApprovalRow({ approval }: { approval: AcpApproval }) {
	const { t } = useI18n();
	const meta =
		approval.status === "answered"
			? { label: t("acp.common.approvalAnswered"), tone: "green" as const }
			: approval.status === "timeout"
				? { label: t("acp.common.approvalTimeout"), tone: "amber" as const }
				: approval.status === "cancelled"
					? { label: t("acp.common.approvalCancelled"), tone: "gray" as const }
					: { label: t("acp.common.approvalPending"), tone: "amber" as const };
	const responseText = approval.response
		? approval.response.outcome === "selected"
			? t("acp.common.selectOption", { optionId: approval.response.optionId })
			: t("acp.common.responseCancelled")
		: t("acp.common.noResponseRecord");
	return (
		<div className="acpv-history-row">
			<span className={`acpv-pill acpv-tone-${meta.tone}`}>{meta.label}</span>
			<span className="acpv-history-title">{approval.title}</span>
			<span className="acpv-history-meta">
				{t("acp.common.historyMeta", { response: responseText, time: formatDateTime(approval.createdAt) })}
			</span>
		</div>
	);
}

export function ToolCallCard({ tool, index }: { tool: AcpToolCallRecord; index: number }) {
	const { t } = useI18n();
	const inputText = valueText(tool.rawInput, 16_000);
	const outputText = toolOutputText(tool);
	const locationsText = toolLocationsText(tool);
	const status = tool.status ?? "";
	const tone = status === "completed" ? "done" : status === "failed" || status === "error" ? "err" : "";
	const metaParts = [tool.name, tool.kind, status].filter(Boolean);
	const hasDetails = Boolean(inputText || outputText || locationsText);
	return (
		<Fold
			className="acpv-fold-card acpv-tool-card"
			title={tool.title || tool.toolCallId || t("acp.detail.toolFallback", { index: index + 1 })}
			icon={
				<span className={`acpv-tool-ico ${tone}`.trim()}>
					<AcpIcon name="tool" size={13} />
				</span>
			}
			meta={<span className="acpv-tool-meta">{[...metaParts, ...(hasDetails ? [] : [t("acp.detail.noDetails")])].join(" · ")}</span>}
		>
			<div className="acpv-tool-detail">
				{inputText && (
					<div className="acpv-kv">
						<div className="acpv-kv-label">
							<span>{t("acp.common.input")}</span>
							<CopyButton text={inputText} iconOnly label={t("acp.detail.copyToolInput")} />
						</div>
						<pre className="acpv-pre">{inputText}</pre>
					</div>
				)}
				{outputText && (
					<div className="acpv-kv">
						<div className="acpv-kv-label">
							<span>{t("acp.common.output")}</span>
							<CopyButton text={outputText} iconOnly label={t("acp.detail.copyToolOutput")} />
						</div>
						<pre className="acpv-pre acpv-pre-output">{outputText}</pre>
					</div>
				)}
				{locationsText && (
					<div className="acpv-kv">
						<div className="acpv-kv-label">
							<span>{t("acp.detail.location")}</span>
						</div>
						<pre className="acpv-pre">{locationsText}</pre>
					</div>
				)}
				{!hasDetails && <div className="acpv-muted">{t("acp.detail.noToolDetails")}</div>}
				<div className="acpv-tool-foot">
					<code>{tool.toolCallId}</code>
					{tool.updatedAt !== undefined && <span>{t("acp.detail.updatedAt", { time: formatDateTime(tool.updatedAt) })}</span>}
				</div>
			</div>
		</Fold>
	);
}

function planStatusClass(status?: string): "completed" | "active" | "pending" {
	if (status === "completed") return "completed";
	if (status === "in_progress" || status === "active") return "active";
	return "pending";
}

function planStatusLabel(status: string | undefined, t: (key: string) => string): string {
	if (status === "completed") return t("acp.common.statusCompleted");
	if (status === "in_progress") return t("acp.detail.planStatusInProgress");
	if (status === "pending") return t("acp.common.statusPending");
	return status || t("acp.common.statusPending");
}

export function PlanSection({ entries }: { entries: PlanEntryView[] }) {
	const { t } = useI18n();
	const [collapsed, setCollapsed] = useState(false);
	const [closed, setClosed] = useState(false);
	if (closed) return null;
	return (
		<section className="acpv-section">
			<div className="acpv-section-title acpv-plan-head">
				<AcpIcon name="list" size={14} />
				<span>{t("acp.detail.executionPlan")}</span>
				<span className="acpv-count">{entries.length}</span>
				<span className="acpv-spacer" />
				<button
					type="button"
					className="acpv-plan-act"
					aria-expanded={!collapsed}
					title={collapsed ? t("acp.detail.expandPlan") : t("acp.detail.collapsePlan")}
					aria-label={collapsed ? t("acp.detail.expandPlan") : t("acp.detail.collapsePlan")}
					onClick={() => setCollapsed((value) => !value)}
				>
					<AcpIcon name="chevron" size={12} className={collapsed ? undefined : "acpv-plan-chev-open"} />
				</button>
				<button
					type="button"
					className="acpv-plan-act"
					title={t("acp.detail.closePlan")}
					aria-label={t("acp.detail.closePlan")}
					onClick={() => setClosed(true)}
				>
					<AcpIcon name="close" size={12} />
				</button>
			</div>
			{!collapsed && (
				<div className="acpv-plan-list">
					{entries.map((entry, index) => {
						const state = planStatusClass(entry.status);
						const meta = [planStatusLabel(entry.status, (k: string) => tDynamic(k)), entry.priority].filter(Boolean).join(" · ");
						return (
							<div className={`acpv-plan-item is-${state}`} key={`${index}-${entry.content}`}>
								<span className="acpv-plan-dot" />
								<div className="acpv-plan-body">
									<div className="acpv-plan-content">{entry.content}</div>
									<div className="acpv-plan-meta">{meta}</div>
								</div>
							</div>
						);
					})}
				</div>
			)}
		</section>
	);
}

// ---------------------------------------------------------------------------
// Events tab

function EventsTab({ task, toolsById }: { task: AcpTaskDetail; toolsById: Map<string, AcpToolCallRecord> }) {
	const { t } = useI18n();
	const timeline = useMemo(() => buildTimeline(task.events), [task.events]);
	const firstSeq = useMemo(
		() => (task.events.length > 0 ? task.events.reduce((min, event) => Math.min(min, event.seq), Number.POSITIVE_INFINITY) : 0),
		[task.events],
	);

	if (task.events.length === 0) {
		return (
			<div className="acpv-empty-pane">
				<AcpIcon name="activity" size={22} />
				<div className="acpv-empty-title">{t("acp.detail.noEvents")}</div>
				<div className="acpv-empty-desc">{t("acp.detail.noEventsDesc")}</div>
			</div>
		);
	}

	return (
		<div className="acpv-events">
			{firstSeq > 1 && (
				<div className="acpv-ev-note">
					<AcpIcon name="alert" size={13} />
					<span>
						{t("acp.detail.eventsTruncatedPrefix")}{task.events.length}{t("acp.detail.eventsTruncatedSuffix", { firstSeq })}
					</span>
				</div>
			)}
			<div className="acpv-ev-list">
				{timeline.map((item, index) => {
					if (item.type === "chunk") return <EventChunk key={`chunk-${item.firstSeq}`} chunk={item} />;
					if (item.type === "tool") {
						return <EventTool key={`tool-${item.firstSeq}-${index}`} item={item} tool={item.toolCallId ? toolsById.get(item.toolCallId) : undefined} />;
					}
					return <EventGeneric key={`event-${item.event.seq}-${index}`} event={item.event} />;
				})}
			</div>
		</div>
	);
}

function seqRange(first: number, last: number): string {
	return first === last ? `#${first}` : `#${first}–#${last}`;
}

function EventChunk({ chunk }: { chunk: AcpTimelineChunk }) {
	const { t } = useI18n();
	const roleLabel = chunk.role === "assistant" ? t("acp.common.agentReply") : chunk.role === "thought" ? t("acp.common.agentThought") : t("acp.common.userMessage");
	const icon: AcpIconName = chunk.role === "assistant" ? "bot" : chunk.role === "thought" ? "spark" : "user";
	return (
		<div className={`acpv-ev acpv-ev-chunk acpv-ev-${chunk.role}`}>
			<div className="acpv-ev-rail">
				<span className="acpv-ev-node">
					<AcpIcon name={icon} size={13} />
				</span>
			</div>
			<div className="acpv-ev-main">
				<div className="acpv-ev-meta">
					<span className="acpv-ev-label">{roleLabel}</span>
					<span className="acpv-ev-seq">
						{seqRange(chunk.firstSeq, chunk.lastSeq)}
						{chunk.count > 1 ? t("acp.detail.mergedSegments", { count: chunk.count }) : ""}
					</span>
					<span className="acpv-ev-time">{formatClock(chunk.at)}</span>
				</div>
				<pre className="acpv-ev-text">{chunk.text}</pre>
			</div>
		</div>
	);
}

function EventTool({ item, tool }: { item: AcpTimelineTool; tool?: AcpToolCallRecord }) {
	const { t } = useI18n();
	const inputText = tool ? valueText(tool.rawInput, 12_000) : "";
	const outputText = tool ? toolOutputText(tool) : "";
	return (
		<div className="acpv-ev acpv-ev-tool">
			<div className="acpv-ev-rail">
				<span className="acpv-ev-node acpv-ev-node-tool">
					<AcpIcon name="tool" size={13} />
				</span>
			</div>
			<div className="acpv-ev-main">
				<Fold
					className="acpv-ev-tool-fold"
					title={`${eventLabel(item.updates[0]?.kind ?? "tool_call")} · ${item.title}`}
					meta={`${seqRange(item.firstSeq, item.lastSeq)}${item.status ? ` · ${item.status}` : ""}`}
					headExtra={<span className="acpv-ev-time">{formatClock(item.at)}</span>}
				>
					<div className="acpv-ev-detail">
						{item.toolCallId && (
							<div className="acpv-ev-id">
								<code>{item.toolCallId}</code>
							</div>
						)}
						<ul className="acpv-ev-updates">
							{item.updates.map((update) => (
								<li key={update.seq}>
									<span className="acpv-ev-time">{formatClock(update.at)}</span>
									<span className="acpv-ev-seq">#{update.seq}</span>
									<span>{eventLabel(update.kind)}</span>
									{update.status && <span className="acpv-ev-status">{update.status}</span>}
									{update.raw !== undefined && <pre className="acpv-pre acpv-pre-small">{safeJson(update.raw, 4000)}</pre>}
								</li>
							))}
						</ul>
						{inputText && (
							<div className="acpv-kv">
								<div className="acpv-kv-label">
									<span>{t("acp.common.input")}</span>
								</div>
								<pre className="acpv-pre">{inputText}</pre>
							</div>
						)}
						{outputText && (
							<div className="acpv-kv">
								<div className="acpv-kv-label">
									<span>{t("acp.common.output")}</span>
								</div>
								<pre className="acpv-pre">{outputText}</pre>
							</div>
						)}
						{!inputText && !outputText && <div className="acpv-muted">{t("acp.detail.noToolIo")}</div>}
					</div>
				</Fold>
			</div>
		</div>
	);
}

function eventIcon(kind: string): AcpIconName {
	if (kind.startsWith("approval")) return "shield";
	if (kind === "task_failed" || kind === "update_normalization_error") return "alert";
	if (kind === "plan") return "list";
	if (kind === "usage_update") return "activity";
	if (kind.startsWith("task_") || kind === "cancel_requested") return "clock";
	return "activity";
}

function EventGeneric({ event }: { event: AcpTaskEvent }) {
	const { t } = useI18n();
	const rawText = event.raw !== undefined ? safeJson(event.raw, 12_000) : "";
	const usage = event.kind === "usage_update" ? usageSummary(event.raw) : null;
	const text = usage ?? event.text ?? "";
	const chips = [
		...(event.title ? [event.title] : []),
		...(event.status ? [`status: ${event.status}`] : []),
		...(event.approvalId ? [`approval: ${event.approvalId}`] : []),
		...(event.optionId ? [`option: ${event.optionId}`] : []),
		...(event.toolCallId ? [`tool: ${event.toolCallId}`] : []),
	];
	return (
		<div className="acpv-ev acpv-ev-generic">
			<div className="acpv-ev-rail">
				<span className={`acpv-ev-node${event.kind === "task_failed" || event.kind === "update_normalization_error" ? " acpv-ev-node-err" : ""}`}>
					<AcpIcon name={eventIcon(event.kind)} size={13} />
				</span>
			</div>
			<div className="acpv-ev-main">
				<div className="acpv-ev-meta">
					<span className="acpv-ev-label">{eventLabel(event.kind)}</span>
					<span className="acpv-ev-seq">#{event.seq}</span>
					<span className="acpv-ev-time">{formatClock(event.at)}</span>
				</div>
				{text && <div className="acpv-ev-text acpv-ev-text-plain">{text}</div>}
				{chips.length > 0 && (
					<div className="acpv-ev-chips">
						{chips.map((chip, index) => (
							<span className="acpv-ev-chip" key={`${chip}-${index}`}>
								{chip}
							</span>
						))}
					</div>
				)}
				{rawText && (
					<Fold className="acpv-ev-raw" title="raw JSON" meta={t("acp.detail.rawMeta", { count: rawText.length })} icon={<AcpIcon name="data" size={12} />}>
						<pre className="acpv-pre acpv-pre-small">{rawText}</pre>
					</Fold>
				)}
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Raw data tab

function DataTab({ detail }: { detail: AcpTaskDetailResponse }) {
	const { t } = useI18n();
	const fullJson = useMemo(() => {
		try {
			return JSON.stringify(detail, null, 2) ?? "";
		} catch {
			return String(detail);
		}
	}, [detail]);
	const preview = useMemo(() => safeJson(detail, 200_000), [detail]);
	return (
		<div className="acpv-data-wrap">
			<div className="acpv-data-bar">
				<span>{t("acp.detail.dataBarLabel")}</span>
				<CopyButton text={fullJson} label={t("acp.detail.copyAllJson")} />
			</div>
			<pre className="acpv-json">{preview}</pre>
		</div>
	);
}
