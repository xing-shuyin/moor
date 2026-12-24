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

type DetailTab = "conversation" | "events" | "data";

const TABS: Array<{ id: DetailTab; label: string }> = [
	{ id: "conversation", label: "对话" },
	{ id: "events", label: "事件" },
	{ id: "data", label: "数据" },
];

export interface AcpTaskDetailPaneProps {
	detail: AcpTaskDetailResponse;
	now: number;
	onSelectTask: (taskId: string) => void;
}

/** Right-side detail view for one ACP task (conversation / event timeline / raw JSON). */
export function AcpTaskDetailPane({ detail, now, onSelectTask }: AcpTaskDetailPaneProps) {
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

	const title = firstLine(task.prompt, 110) || "未命名任务";
	const parentId = task.parentTaskId;
	const usage = usageSummary(task.usage);
	const duration = taskDuration(task, now);

	const metaItems: Array<{ label: string; value: ReactNode; mono?: boolean; wide?: boolean; title?: string }> = [
		{ label: "工作目录", value: task.cwd || "—", mono: true, wide: true, title: task.cwd },
		{ label: "创建时间", value: formatDateTime(task.createdAt) },
	];
	if (task.startedAt !== undefined) metaItems.push({ label: "开始时间", value: formatDateTime(task.startedAt) });
	if (task.finishedAt !== undefined) metaItems.push({ label: "结束时间", value: formatDateTime(task.finishedAt) });
	metaItems.push({ label: "耗时", value: duration });
	if (task.sessionId) metaItems.push({ label: "会话 ID", value: task.sessionId, mono: true, title: task.sessionId });
	if (task.stopReason) metaItems.push({ label: "Stop reason", value: task.stopReason, mono: true });
	if (task.protocolVersion !== undefined) metaItems.push({ label: "协议版本", value: `v${task.protocolVersion}`, mono: true });
	if (usage) metaItems.push({ label: "用量", value: usage, title: usage });
	if (parentId) {
		metaItems.push({
			label: "父任务",
			value: (
				<button type="button" className="acpv-link" onClick={() => onSelectTask(parentId)} title={`查看父任务 ${parentId}`}>
					{parentId}
				</button>
			),
			mono: true,
		});
	}
	if (task.error) metaItems.push({ label: "错误", value: <span className="acpv-error-text">{task.error}</span>, wide: true });

	return (
		<div className="acpv-detail" data-task-id={task.id}>
			<header className="acpv-detail-head">
				<div className="acpv-detail-title-row">
					<AgentBadge agent={task.agent} />
					<StatusPill status={task.status} />
					{task.depth > 0 && <span className="acpv-depth-tag">子任务 · 深度 {task.depth}</span>}
					<h2 className="acpv-detail-title" title={task.prompt || title}>
						{title}
					</h2>
					<span className="acpv-spacer" />
					<code className="acpv-id-chip" title={task.id}>
						{task.id}
					</code>
					<CopyButton text={task.id} iconOnly label="复制任务 ID" />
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
						<span className="acpv-children-label">子任务 ({children.length})</span>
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

			<nav className="acpv-tabs" role="tablist" aria-label="ACP 任务详情页签">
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
							{item.label}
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
					title="思考过程"
					icon={<AcpIcon name="spark" size={14} />}
					meta={`${task.thinking.length.toLocaleString("en-US")} 字符`}
					headExtra={<CopyButton text={task.thinking} iconOnly label="复制思考内容" />}
				>
					<pre className="acpv-thinking">{task.thinking}</pre>
				</Fold>
			)}

			{task.tools.length > 0 && (
				<section className="acpv-section">
					<div className="acpv-section-title">
						<AcpIcon name="tool" size={14} />
						<span>工具调用</span>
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
					<span>Agent 回复</span>
					<span className="acpv-spacer" />
					{replyText && <CopyButton text={replyText} label="复制回复" />}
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
								仍在生成，内容会随轮询更新
							</div>
						)}
					</>
				) : task.status === "error" ? (
					<div className="acpv-error-box">
						<AcpIcon name="alert" size={15} />
						<div>
							<strong>Agent 执行失败</strong>
							<span>{task.error || "任务以 error 状态结束，没有返回回复。"}</span>
						</div>
					</div>
				) : task.status === "running" || task.status === "queued" ? (
					<div className="acpv-waiting">
						<span className="acpv-typing">
							<i />
							<i />
							<i />
						</span>
						{task.status === "running" ? "Agent 正在执行，回复内容会实时出现在这里…" : "任务排队中，尚未开始执行。"}
					</div>
				) : (
					<div className="acpv-muted">没有回复内容。</div>
				)}
			</section>

			{historyApprovals.length > 0 && (
				<Fold className="acpv-fold-card acpv-history-fold" title="历史审批" icon={<AcpIcon name="shield" size={14} />} meta={`${historyApprovals.length} 条`}>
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
	return (
		<section className="acpv-prompt-card">
			<div className="acpv-prompt-head">
				<span className="acpv-prompt-role">
					<AcpIcon name="user" size={13} />
					用户指令
				</span>
				<span className="acpv-spacer" />
				{prompt && <CopyButton text={prompt} iconOnly label="复制用户指令" />}
			</div>
			<pre className="acpv-prompt-text">{prompt || "（空指令）"}</pre>
		</section>
	);
}

function PendingApprovalCard({ approval }: { approval: AcpApproval }) {
	return (
		<section className="acpv-approval-card" aria-label={`待审批：${approval.title}`}>
			<div className="acpv-approval-head">
				<span className="acpv-approval-ico">
					<AcpIcon name="shield" size={15} />
				</span>
				<div className="acpv-approval-heading">
					<div className="acpv-approval-title">{approval.title}</div>
					<div className="acpv-approval-sub">等待审批 · 创建于 {formatDateTime(approval.createdAt)}</div>
				</div>
				<span className="acpv-pill acpv-tone-amber">待审批</span>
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
				此查看器只读。请在主对话中让模型调用 <code>acp_respond</code> 选择 <code>optionId</code> 或取消；审批 ID：<code>{approval.id}</code>
			</div>
		</section>
	);
}

function HistoryApprovalRow({ approval }: { approval: AcpApproval }) {
	const meta =
		approval.status === "answered"
			? { label: "已处理", tone: "green" as const }
			: approval.status === "timeout"
				? { label: "已超时", tone: "amber" as const }
				: approval.status === "cancelled"
					? { label: "已取消", tone: "gray" as const }
					: { label: "待处理", tone: "amber" as const };
	const responseText = approval.response
		? approval.response.outcome === "selected"
			? `选择 ${approval.response.optionId}`
			: "已取消"
		: "无响应记录";
	return (
		<div className="acpv-history-row">
			<span className={`acpv-pill acpv-tone-${meta.tone}`}>{meta.label}</span>
			<span className="acpv-history-title">{approval.title}</span>
			<span className="acpv-history-meta">
				{responseText} · {formatDateTime(approval.createdAt)}
			</span>
		</div>
	);
}

export function ToolCallCard({ tool, index }: { tool: AcpToolCallRecord; index: number }) {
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
			title={tool.title || tool.toolCallId || `工具 #${index + 1}`}
			icon={
				<span className={`acpv-tool-ico ${tone}`.trim()}>
					<AcpIcon name="tool" size={13} />
				</span>
			}
			meta={<span className="acpv-tool-meta">{[...metaParts, ...(hasDetails ? [] : ["无详情"])].join(" · ")}</span>}
		>
			<div className="acpv-tool-detail">
				{inputText && (
					<div className="acpv-kv">
						<div className="acpv-kv-label">
							<span>输入</span>
							<CopyButton text={inputText} iconOnly label="复制工具输入" />
						</div>
						<pre className="acpv-pre">{inputText}</pre>
					</div>
				)}
				{outputText && (
					<div className="acpv-kv">
						<div className="acpv-kv-label">
							<span>输出</span>
							<CopyButton text={outputText} iconOnly label="复制工具输出" />
						</div>
						<pre className="acpv-pre acpv-pre-output">{outputText}</pre>
					</div>
				)}
				{locationsText && (
					<div className="acpv-kv">
						<div className="acpv-kv-label">
							<span>位置</span>
						</div>
						<pre className="acpv-pre">{locationsText}</pre>
					</div>
				)}
				{!hasDetails && <div className="acpv-muted">该工具没有记录输入、输出或位置。</div>}
				<div className="acpv-tool-foot">
					<code>{tool.toolCallId}</code>
					{tool.updatedAt !== undefined && <span>更新于 {formatDateTime(tool.updatedAt)}</span>}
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

function planStatusLabel(status?: string): string {
	if (status === "completed") return "已完成";
	if (status === "in_progress") return "进行中";
	if (status === "pending") return "待处理";
	return status || "待处理";
}

export function PlanSection({ entries }: { entries: PlanEntryView[] }) {
	const [collapsed, setCollapsed] = useState(false);
	const [closed, setClosed] = useState(false);
	if (closed) return null;
	return (
		<section className="acpv-section">
			<div className="acpv-section-title acpv-plan-head">
				<AcpIcon name="list" size={14} />
				<span>执行计划</span>
				<span className="acpv-count">{entries.length}</span>
				<span className="acpv-spacer" />
				<button
					type="button"
					className="acpv-plan-act"
					aria-expanded={!collapsed}
					title={collapsed ? "展开计划" : "收起计划"}
					aria-label={collapsed ? "展开计划" : "收起计划"}
					onClick={() => setCollapsed((value) => !value)}
				>
					<AcpIcon name="chevron" size={12} className={collapsed ? undefined : "acpv-plan-chev-open"} />
				</button>
				<button
					type="button"
					className="acpv-plan-act"
					title="关闭计划"
					aria-label="关闭计划"
					onClick={() => setClosed(true)}
				>
					<AcpIcon name="close" size={12} />
				</button>
			</div>
			{!collapsed && (
				<div className="acpv-plan-list">
					{entries.map((entry, index) => {
						const state = planStatusClass(entry.status);
						const meta = [planStatusLabel(entry.status), entry.priority].filter(Boolean).join(" · ");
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
	const timeline = useMemo(() => buildTimeline(task.events), [task.events]);
	const firstSeq = useMemo(
		() => (task.events.length > 0 ? task.events.reduce((min, event) => Math.min(min, event.seq), Number.POSITIVE_INFINITY) : 0),
		[task.events],
	);

	if (task.events.length === 0) {
		return (
			<div className="acpv-empty-pane">
				<AcpIcon name="activity" size={22} />
				<div className="acpv-empty-title">暂无事件流水</div>
				<div className="acpv-empty-desc">任务可能尚未开始，或账本里还没有写入事件。</div>
			</div>
		);
	}

	return (
		<div className="acpv-events">
			{firstSeq > 1 && (
				<div className="acpv-ev-note">
					<AcpIcon name="alert" size={13} />
					<span>
						账本只保留最近 {task.events.length} 条事件（最早 #{firstSeq}），更早的流水已被事件上限裁剪；完整回复请查看「对话」页签。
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
	const roleLabel = chunk.role === "assistant" ? "Agent 回复" : chunk.role === "thought" ? "Agent 思考" : "用户消息";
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
						{chunk.count > 1 ? ` · 合并 ${chunk.count} 段` : ""}
					</span>
					<span className="acpv-ev-time">{formatClock(chunk.at)}</span>
				</div>
				<pre className="acpv-ev-text">{chunk.text}</pre>
			</div>
		</div>
	);
}

function EventTool({ item, tool }: { item: AcpTimelineTool; tool?: AcpToolCallRecord }) {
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
									<span>输入</span>
								</div>
								<pre className="acpv-pre">{inputText}</pre>
							</div>
						)}
						{outputText && (
							<div className="acpv-kv">
								<div className="acpv-kv-label">
									<span>输出</span>
								</div>
								<pre className="acpv-pre">{outputText}</pre>
							</div>
						)}
						{!inputText && !outputText && <div className="acpv-muted">该工具没有记录输入或输出。</div>}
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
					<Fold className="acpv-ev-raw" title="raw JSON" meta={`${rawText.length} 字符`} icon={<AcpIcon name="data" size={12} />}>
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
				<span>任务、审批与子任务摘要（只读快照，内容与接口返回一致）</span>
				<CopyButton text={fullJson} label="复制全部 JSON" />
			</div>
			<pre className="acpv-json">{preview}</pre>
		</div>
	);
}
