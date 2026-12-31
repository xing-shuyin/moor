import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ContentBlock, MessageEntry, SubagentDetail, SubagentEntriesPage, SubagentRun, ToolResultMessage } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { toQuietSettings, type DisplaySettings } from "../../display";
import { formatDuration, shortModelName } from "../../format";
import { entryKey, foldQuiet, type MessageEntryRef, type QuietDisplayItem, type QuietSettings } from "../../quiet";
import { AssistantFlow, DISABLED_ACTIONS, DISABLED_NOCOPY_ACTIONS, MessageItem, type MessageDisplay } from "./MessageItem";
import { buildCapsuleRenderItems, finalAssistantEntryIds } from "./capsule-blocks";
import { QuietFoldRow } from "./ChatView";
import { useStickyScroll } from "./useStickyScroll";
import { earliestLoadedSeq, loadedServerCount, mergeEarlierEntries, mergeLatestEntries } from "./entry-pages";
import { ScrollJumpButton } from "./ScrollJumpButton";
import { t, useI18n } from "../../i18n";

export interface SubagentConversationProps {
	subagentId: string;
	display: DisplaySettings;
	/** All runs (for live status + nested subagent cards inside the subagent transcript). */
	allSubagents: readonly SubagentRun[];
	/** Back to the parent conversation. */
	onBack: () => void;
	/** Open another subagent (nested card / click) in this same conversation-style view. */
	onOpenSubagent: (run: SubagentRun) => void;
	onCancelSubagent: (run: SubagentRun) => void;
	onPreviewFile?: (path: string) => void;
	/** Jump from an `acp_start` / `acp_wait` tool detail to the matching ACP conversation viewer. */
	onOpenAcpTask?: (taskId: string) => void;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	/** Refresh the sidebar/App run list after sending a follow-up message. */
	onChanged?: () => void;
}

function textOf(message: { content: unknown }): string {
	if (typeof message.content === "string") return message.content;
	if (!Array.isArray(message.content)) return "";
	return message.content
		.filter((b): b is { type: "text"; text: string } => Boolean(b) && b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

/**
 * Subagent shown like a normal conversation in the main area (no modal): same message stream, display
 * modes (普通 / 极简 / 安静折叠 / 安静), tool detail cards, file links and a composer at the bottom to
 * send follow-up messages (POST /api/subagents/:id/turns reopens the subagent transcript and continues it).
 */
export function SubagentConversation({
	subagentId,
	display,
	allSubagents,
	onBack,
	onOpenSubagent,
	onCancelSubagent,
	onPreviewFile,
	onOpenAcpTask,
	notify,
	onChanged,
}: SubagentConversationProps) {
	const { t } = useI18n();
	const [detail, setDetail] = useState<SubagentDetail | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [loading, setLoading] = useState(true);
	const [loadingEarlier, setLoadingEarlier] = useState(false);
	const loadingEarlierRef = useRef(false);
	const detailRef = useRef<SubagentDetail | null>(null);
	const [draft, setDraft] = useState("");
	const [sending, setSending] = useState(false);
	const [optimistic, setOptimistic] = useState<{ entry: MessageEntry; text: string; at: number } | null>(null);
	const [expandedFolds, setExpandedFolds] = useState<Set<string>>(new Set());
	const {
		ref: scrollRef,
		contentRef: scrollContentRef,
		onScroll: handleChatScroll,
		jumpToBottom,
		following,
		captureAnchor,
		preserveAnchor,
		stopFollowing,
	} = useStickyScroll<HTMLDivElement>();
	const textareaRef = useRef<HTMLTextAreaElement>(null);

	const liveRun = allSubagents.find((run) => run.id === subagentId) ?? null;
	const run = liveRun ?? detail?.run ?? null;
	const running = run?.status === "running";

	const refresh = useCallback(
		async (silent = false) => {
			if (!silent) setLoading(true);
			try {
				const data = await api.get<SubagentDetail>(`/api/subagents/${subagentId}?limit=80`);
				setDetail((prev) => {
					const total = data.totalEntries ?? data.entries.length;
					if (!prev || prev.run.id !== data.run.id) {
						return {
							...data,
							totalEntries: total,
							hasEarlier: Boolean(data.hasEarlier),
							nextBeforeSeq: data.nextBeforeSeq ?? null,
						};
					}
					const merged = mergeLatestEntries(prev.entries, data.entries);
					const hasEarlier = loadedServerCount(merged) < total;
					const nextBeforeSeq = hasEarlier ? (earliestLoadedSeq(merged) ?? data.nextBeforeSeq ?? null) : null;
					// Polling while running: keep the previous detail reference when nothing changed.
					if (
						prev.entries.length === merged.length &&
						prev.entries.every((entry, index) => entry.id === merged[index]?.id) &&
						JSON.stringify(prev.run) === JSON.stringify(data.run) &&
						prev.hasEarlier === hasEarlier &&
						prev.nextBeforeSeq === nextBeforeSeq
					) {
						return prev;
					}
					return { ...data, entries: merged, totalEntries: total, hasEarlier, nextBeforeSeq };
				});
				setError(null);
			} catch (err) {
				setError(errorText(err));
			} finally {
				if (!silent) setLoading(false);
			}
		},
		[subagentId],
	);

	const loadEarlier = useCallback(async () => {
		if (loadingEarlierRef.current) return;
		const cursor = detailRef.current?.nextBeforeSeq;
		if (cursor === null || cursor === undefined) return;
		loadingEarlierRef.current = true;
		setLoadingEarlier(true);
		try {
			const page = await api.get<SubagentEntriesPage>(`/api/subagents/${subagentId}/entries?limit=80&beforeSeq=${cursor}`);
			stopFollowing();
			captureAnchor();
			setDetail((d) =>
				d
					? {
							...d,
							entries: mergeEarlierEntries(page.entries, d.entries),
							hasEarlier: page.hasEarlier,
							nextBeforeSeq: page.nextBeforeSeq,
							totalEntries: page.totalEntries,
						}
					: d,
			);
		} catch (err) {
			notify(t("chat.subConv.loadEarlierFailed", { detail: errorText(err) }), "error");
		} finally {
			loadingEarlierRef.current = false;
			setLoadingEarlier(false);
		}
	}, [captureAnchor, notify, stopFollowing, subagentId]);

	useLayoutEffect(() => {
		detailRef.current = detail;
		preserveAnchor();
	}, [detail, preserveAnchor]);

	// Load when switching to another subagent.
	useEffect(() => {
		loadingEarlierRef.current = false;
		setLoadingEarlier(false);
		setDetail(null);
		setError(null);
		setDraft("");
		setOptimistic(null);
		setExpandedFolds(new Set());
		void refresh();
	}, [subagentId, refresh]);

	const runStatus = run?.status;
	const runFinishedAt = run?.finishedAt;
	const runSteps = run?.steps;
	// Refresh when the run snapshot changes (completed / new step) and poll while it is running.
	useEffect(() => {
		if (!running) return;
		const timer = window.setInterval(() => void refresh(true), 650);
		return () => window.clearInterval(timer);
	}, [running, refresh]);
	useEffect(() => {
		if (runStatus !== "running") void refresh(true);
	}, [runStatus, runFinishedAt, runSteps, refresh]);

	const entries = useMemo<MessageEntry[]>(() => detail?.entries ?? [], [detail]);

	// Drop the optimistic user message once the transcript contains it.
	useEffect(() => {
		if (!optimistic) return;
		const found = entries.some(
			(entry) =>
				entry.message.role === "user" &&
				entry.message.timestamp >= optimistic.at - 3000 &&
				textOf(entry.message).trim() === optimistic.text,
		);
		if (found) setOptimistic(null);
	}, [entries, optimistic]);

	// Reset optimistic message if the turn ended without it ever appearing.
	useEffect(() => {
		if (optimistic && run && run.status !== "running" && !sending) {
			const timer = window.setTimeout(() => setOptimistic((cur) => (cur === optimistic ? null : cur)), 1200);
			return () => window.clearTimeout(timer);
		}
	}, [optimistic, run, sending]);

	const allEntries = useMemo<MessageEntry[]>(
		() => (optimistic ? [...entries, optimistic.entry] : entries),
		[entries, optimistic],
	);
	const entryRefs = useMemo<MessageEntryRef[]>(
		() => allEntries.map((entry) => ({ id: entry.id, message: entry.message, ...(entry.stableKey ? { stableKey: entry.stableKey } : {}) })),
		[allEntries],
	);

	const mode = display.mode;
	const quietEnabled = mode === "quiet";
	const quiet: QuietSettings = toQuietSettings(display);
	const messageDisplay: MessageDisplay = mode === "normal" ? "normal" : "capsule";

	const toolResults = useMemo(() => {
		const map = new Map<string, ToolResultMessage>();
		for (const entry of allEntries) {
			if (entry.message.role === "tool_result") map.set(entry.message.callId, entry.message);
		}
		return map;
	}, [allEntries]);

	const toolDurations = useMemo(() => {
		const map = new Map<string, number>();
		for (let i = 0; i < allEntries.length; i++) {
			const msg = allEntries[i]!.message;
			if (msg.role !== "assistant") continue;
			const calls = msg.content.filter((b): b is Extract<ContentBlock, { type: "tool_call" }> => b.type === "tool_call");
			if (calls.length === 0) continue;
			for (const call of calls) {
				for (let j = i + 1; j < allEntries.length; j++) {
					const next = allEntries[j]!.message;
					if (next.role === "assistant" || next.role === "user") break;
					if (next.role === "tool_result" && next.callId === call.callId) {
						const ms = next.timestamp - msg.timestamp;
						if (Number.isFinite(ms) && ms >= 0) map.set(call.callId, ms);
						break;
					}
				}
			}
		}
		return map;
	}, [allEntries]);

	const callIds = useMemo(() => {
		const ids = new Set<string>();
		for (const entry of allEntries) {
			if (entry.message.role !== "assistant") continue;
			for (const block of entry.message.content) if (block.type === "tool_call") ids.add(block.callId);
		}
		return ids;
	}, [allEntries]);

	const hasEarlier = Boolean(detail?.hasEarlier);
	// A tool_result whose tool_call is already in the transcript is represented inside that call's card/pill
	// in every display mode; standalone tool_result rows are only a fallback for orphan results. Leading
	// unmatched tool_result rows from a page boundary stay hidden until their tool_call page is loaded.
	const visibleEntries = useMemo<MessageEntryRef[]>(() => {
		const out: MessageEntryRef[] = [];
		let leadingBoundary = hasEarlier;
		for (const entry of entryRefs) {
			const msg = entry.message;
			if (msg.role === "tool_result" && callIds.has(msg.callId)) continue;
			if (leadingBoundary) {
				if (msg.role === "tool_result") continue;
				leadingBoundary = false;
			}
			out.push(entry);
		}
		return out;
	}, [entryRefs, callIds, hasEarlier]);

	const displayItems = useMemo<QuietDisplayItem[]>(() => {
		if (!quietEnabled) return visibleEntries.map((entry) => ({ kind: "entry", entry }));
		return foldQuiet(visibleEntries);
	}, [visibleEntries, quietEnabled]);

	// Capsule (极简) mode: consecutive assistant steps grouped into prose + one continuous capsule flow.
	const capsuleRenderItems = useMemo(() => buildCapsuleRenderItems(visibleEntries), [visibleEntries]);
	const finalAssistantIds = useMemo(() => finalAssistantEntryIds(visibleEntries), [visibleEntries]);
	const actionsForEntry = (entry: MessageEntryRef) =>
		entry.message.role === "assistant" && !finalAssistantIds.has(entry.id) ? DISABLED_NOCOPY_ACTIONS : DISABLED_ACTIONS;
	const imageBase = `/api/subagents/${encodeURIComponent(subagentId)}/entries`;
	const cancelSubagentRef = useRef(onCancelSubagent);
	cancelSubagentRef.current = onCancelSubagent;
	const handleCancelSubagent = useCallback((run: SubagentRun) => {
		cancelSubagentRef.current?.(run);
	}, []);

	const subagentsByCall = useMemo(() => {
		const map = new Map<string, SubagentRun>();
		const parentConv = run?.parentConversationId;
		for (const item of allSubagents) {
			if (parentConv && item.parentConversationId === parentConv) map.set(item.parentCallId, item);
		}
		return map;
	}, [allSubagents, run?.parentConversationId]);

	// Jump to the latest message when switching subagent conversations.
	useEffect(() => {
		jumpToBottom();
	}, [subagentId, jumpToBottom]);

	useEffect(() => {
		const ta = textareaRef.current;
		if (!ta) return;
		ta.style.height = "auto";
		ta.style.height = `${Math.min(160, Math.max(44, ta.scrollHeight))}px`;
	}, [draft]);

	const toggleFold = (id: string) =>
		setExpandedFolds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});

	const submitText = async (text: string): Promise<boolean> => {
		if (!text || sending || running || !run) return false;
		const at = Date.now();
		jumpToBottom();
		setSending(true);
		setOptimistic({
			entry: { id: `optimistic-${at}`, message: { role: "user", content: text, timestamp: at } },
			text,
			at,
		});
		try {
			await api.post(`/api/subagents/${subagentId}/turns`, { text });
			onChanged?.();
			window.setTimeout(() => void refresh(true), 350);
			return true;
		} catch (err) {
			setOptimistic(null);
			notify(t("chat.subConv.sendFailed", { detail: errorText(err) }), "error");
			return false;
		} finally {
			setSending(false);
		}
	};

	const send = async () => {
		const text = draft.trim();
		if (!text || sending || running || !run) return;
		setDraft("");
		const ok = await submitText(text);
		if (!ok) setDraft(text);
	};

	/** One-click retry after a failed/interrupted run: reopen the subagent transcript and ask it to continue. */
	const retryRun = () => {
		void submitText("上次运行因错误中断。请从中断处继续完成原任务。");
	};

	const statusLabel = run
		? run.status === "running"
			? t("chat.subagent.running")
			: run.status === "done"
				? t("chat.subagent.done")
				: run.status === "cancelled"
					? t("chat.subagent.cancelled")
					: t("chat.subagent.failed")
		: "";

	return (
		<div className="chat subagent-conversation">
			<div className="subagent-view-head">
				<button type="button" className="icon-btn sm" data-tip={t("chat.subConv.backTip")} aria-label={t("chat.subConv.backTip")} onClick={onBack}>
					<Icon name="chevron-left" size={13} />
				</button>
				<Icon name="layers" size={14} className="subagent-view-icon" />
				<span className="badge accent subagent-view-kind">{t("chat.subConv.kindBadge")}</span>
				<span className="subagent-view-title" title={run?.title ?? ""}>
					{run?.title ?? t("chat.subConv.kindBadge")}
				</span>
				{run && (
					<span className={`subagent-status ${run.status}`}>
						<Icon
							name={run.status === "running" ? "spinner" : run.status === "done" ? "check" : run.status === "cancelled" ? "minus" : "x"}
							size={11}
							className={run.status === "running" ? "spin" : undefined}
						/>
						{statusLabel}
					</span>
				)}
				{run?.readOnly && <span className="badge">{t("chat.subagent.readOnly")}</span>}
				{run && run.depth > 1 && <span className="badge accent">{t("chat.subagent.depthBadge", { depth: run.depth })}</span>}
				{run?.background && <span className="badge">{t("chat.subagent.background")}</span>}
				{run && (
					<span className="badge mono" title={run.model}>
						{shortModelName(run.model)}
					</span>
				)}
				{run && (
					<span className="subagent-view-meta">
						{t("chat.subagent.steps", { count: run.steps ?? 0 })}
						{run.usage ? ` · tokens ${run.usage.inputTokens}/${run.usage.outputTokens}` : ""}
						{run.durationMs !== undefined ? ` · ${formatDuration(run.durationMs)}` : ""}
					</span>
				)}
				<span className="spacer" />
				{running && run && (
					<button type="button" className="icon-btn sm" data-tip={t("chat.subagent.cancelTip")} aria-label={t("chat.subagent.cancelAria")} onClick={() => onCancelSubagent(run)}>
						<Icon name="stop" size={11} />
					</button>
				)}
			</div>
			<div className="chat-scroll" ref={scrollRef} onScroll={handleChatScroll}>
				<div className="chat-inner" ref={scrollContentRef}>
					{loading && allEntries.length === 0 && <div className="chat-loading">{t("chat.subConv.loading")}</div>}
					{error && (
						<div className="msg-error">
							<Icon name="x" size={13} />
							<span className="grow">{error}</span>
						</div>
					)}
					{run?.status === "error" && run.error && (
						<div className="msg-error subagent-error-banner">
							<Icon name="x" size={13} />
							<span className="grow">{t("chat.subConv.lastFailed", { error: run.error })}</span>
							<button type="button" className="btn sm" disabled={sending || running} onClick={retryRun}>
								<Icon name="refresh" size={11} /> {t("common.retry")}
							</button>
						</div>
					)}
					{hasEarlier && (
						<button type="button" className="chat-load-earlier" onClick={() => void loadEarlier()} disabled={loadingEarlier}>
							<Icon name="chevron-up" size={12} /> {loadingEarlier ? t("chat.subConv.loadingEarlier") : t("chat.subConv.showEarlier")}
						</button>
					)}
					{quietEnabled
						? displayItems.map((item) =>
								item.kind === "fold" ? (
									<QuietFoldRow
										key={item.id}
										item={item}
										style={quiet.style}
										expanded={expandedFolds.has(item.id)}
										onToggle={() => toggleFold(item.id)}
										renderEntry={(entry) => (
											<MessageItem
												key={entryKey(entry)}
												entry={entry}
												display="capsule"
												imageBase={imageBase}
												toolResults={toolResults}
												toolDurations={toolDurations}
												subagents={subagentsByCall}
												onOpenSubagent={onOpenSubagent}
												onCancelSubagent={handleCancelSubagent}
												onPreviewFile={onPreviewFile}
												onOpenAcpTask={onOpenAcpTask}
												compact
												actions={DISABLED_NOCOPY_ACTIONS}
											/>
										)}
									/>
								) : (
									<MessageItem
										key={entryKey(item.entry)}
										entry={item.entry}
										display="capsule"
										imageBase={imageBase}
										toolResults={toolResults}
										toolDurations={toolDurations}
										subagents={subagentsByCall}
										onOpenSubagent={onOpenSubagent}
										onCancelSubagent={handleCancelSubagent}
										onPreviewFile={onPreviewFile}
										onOpenAcpTask={onOpenAcpTask}
										actions={actionsForEntry(item.entry)}
									/>
								),
							)
						: mode === "capsule"
							? capsuleRenderItems.map((item) =>
									item.kind === "assistant-flow" ? (
										<AssistantFlow
											key={item.id}
											entryId={item.entry.id}
											blocks={item.blocks}
											copyMarkdown={item.copyMarkdown}
											toolResults={toolResults}
											toolDurations={toolDurations}
											subagents={subagentsByCall}
											onOpenSubagent={onOpenSubagent}
											onCancelSubagent={handleCancelSubagent}
											onPreviewFile={onPreviewFile}
											onOpenAcpTask={onOpenAcpTask}
											actions={actionsForEntry(item.entry)}
										/>
									) : (
										<MessageItem
											key={entryKey(item.entry)}
											entry={item.entry}
											display="capsule"
											imageBase={imageBase}
											toolResults={toolResults}
											toolDurations={toolDurations}
											subagents={subagentsByCall}
											onOpenSubagent={onOpenSubagent}
											onCancelSubagent={handleCancelSubagent}
											onPreviewFile={onPreviewFile}
											onOpenAcpTask={onOpenAcpTask}
											actions={actionsForEntry(item.entry)}
										/>
									),
								)
							: displayItems.map((item) =>
									item.kind === "fold" ? null : (
										<MessageItem
											key={entryKey(item.entry)}
											entry={item.entry}
											display="normal"
											imageBase={imageBase}
											toolResults={toolResults}
											toolDurations={toolDurations}
											subagents={subagentsByCall}
											onOpenSubagent={onOpenSubagent}
											onCancelSubagent={handleCancelSubagent}
											onPreviewFile={onPreviewFile}
											onOpenAcpTask={onOpenAcpTask}
											actions={actionsForEntry(item.entry)}
										/>
									),
								)}
					{running && (
						<div className="spinner-row">
							<Icon name="spinner" size={12} className="spin" />
							{run?.lastActivity ? run.lastActivity : t("chat.subConv.thinking")}
						</div>
					)}
				</div>
			</div>

			<div className="inputbar">
				<div className="inputbar-inner">
					{!following && <ScrollJumpButton onJump={jumpToBottom} />}
					<div className="inputbox subagent-composer">
						<textarea
							ref={textareaRef}
							className="subagent-composer-input"
							placeholder={running ? t("chat.subConv.placeholderRunning") : t("chat.subConv.placeholderIdle")}
							value={draft}
							rows={1}
							disabled={running || sending || !run}
							onChange={(event) => setDraft(event.target.value)}
							onKeyDown={(event) => {
								if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
									event.preventDefault();
									void send();
								}
							}}
						/>
						<div className="composer-tools">
							<div className="composer-tools-left">
								<span className="hint" style={{ fontSize: 11 }}>
									{t("chat.subConv.hint")}
								</span>
							</div>
							<div className="composer-tools-right">
								{running ? (
									<button type="button" className="send-btn stop" data-tip={t("shell.bg.stop")} aria-label={t("shell.bg.stop")} onClick={() => run && onCancelSubagent(run)}>
										<Icon name="stop-outline" size={15} />
									</button>
								) : (
									<button
										type="button"
										className="send-btn"
										data-tip={t("chat.sendMessage")}
										aria-label={t("chat.sendMessage")}
										disabled={!draft.trim() || sending || !run}
										onClick={() => void send()}
									>
										<Icon name="send" size={15} />
									</button>
								)}
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}
