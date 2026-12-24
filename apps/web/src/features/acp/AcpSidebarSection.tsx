import { storageKey } from "../../app-identity";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { refreshAcpLists, useAcpLists } from "./acp-list-store";
import { agentTone, formatRelativeTime, statusLabel, statusTone } from "./acp-format";
import { acpTargetMatchesChat, acpTargetMatchesTask, type AcpChatStatus, type AcpOpenTarget } from "./types";
import { AcpIcon, type AcpIconName } from "./acp-ui";

const COLLAPSED_KEY = storageKey("acp.sidebarCollapsed");

function readCollapsed(): boolean {
	try {
		return localStorage.getItem(COLLAPSED_KEY) === "1";
	} catch {
		return false;
	}
}

function taskStatusIcon(status: string): AcpIconName {
	switch (status) {
		case "running":
		case "queued":
			return "refresh";
		case "error":
			return "alert";
		case "cancelled":
			return "close";
		case "done":
			return "activity";
		default:
			return "activity";
	}
}

function chatStatusIcon(status: AcpChatStatus): AcpIconName {
	switch (status) {
		case "running":
		case "queued":
			return "refresh";
		case "error":
			return "alert";
		case "cancelled":
			return "close";
		case "done":
		case "idle":
			return "chat";
		default:
			return "chat";
	}
}

function chatStateLabel(status: AcpChatStatus): string {
	return status === "idle" ? "就绪" : statusLabel(status);
}

export interface AcpSidebarSectionProps {
	/** ACP task/chat/new-chat draft currently shown in the main column. */
	activeTarget: AcpOpenTarget | null;
	onOpenTask: (taskId: string) => void;
	onOpenChat: (chatId: string) => void;
}

/**
 * ACP section at the top of the left conversation list:
 * - independent multi-turn ACP chats (editable, click opens the in-column chat component);
 * - read-only task records started from the main conversation (`acp_start`), still viewable.
 *
 * It consumes the shared read-only ACP list store (shared with the app shell's running-conversation
 * shortcuts) and only reports clicks upward; App decides what the main area shows. No
 * ChatRuntime/WS/protocol/API-client imports.
 */
export function AcpSidebarSection({ activeTarget, onOpenTask, onOpenChat }: AcpSidebarSectionProps) {
	const { tasks, chats, loaded, error } = useAcpLists();
	const [refreshTick, setRefreshTick] = useState(0);
	const [refreshing, setRefreshing] = useState(false);
	const [now, setNow] = useState(() => Date.now());
	const [collapsed, setCollapsed] = useState(readCollapsed);
	/** Just-finished ACP chats/tasks (key `chat:<id>` / `task:<id>`): show a green check until opened. */
	const [recentDone, setRecentDone] = useState<Set<string>>(() => new Set());
	const prevActiveRef = useRef<Map<string, boolean>>(new Map());

	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), 30_000);
		return () => window.clearInterval(timer);
	}, []);

	useEffect(() => {
		const prev = prevActiveRef.current;
		const next = new Map<string, boolean>();
		const finished: string[] = [];
		for (const chat of chats) {
			const key = `chat:${chat.id}`;
			const active = chat.status === "running" || chat.status === "queued";
			next.set(key, active);
			if (prev.get(key) === true && !active && chat.status === "done") finished.push(key);
		}
		for (const task of tasks) {
			const key = `task:${task.id}`;
			const active = task.status === "running" || task.status === "queued";
			next.set(key, active);
			if (prev.get(key) === true && !active && task.status === "done") finished.push(key);
		}
		prevActiveRef.current = next;
		if (finished.length > 0) {
			setRecentDone((prevDone) => {
				if (finished.every((key) => prevDone.has(key))) return prevDone;
				const nextDone = new Set(prevDone);
				for (const key of finished) nextDone.add(key);
				return nextDone;
			});
		}
	}, [chats, tasks]);

	const clearRecentDone = useCallback((key: string) => {
		setRecentDone((prev) => {
			if (!prev.has(key)) return prev;
			const next = new Set(prev);
			next.delete(key);
			return next;
		});
	}, []);

	useEffect(() => {
		if (!refreshing) return;
		const timer = window.setTimeout(() => setRefreshing(false), 700);
		return () => window.clearTimeout(timer);
	}, [refreshing, refreshTick]);

	const refresh = useCallback(() => {
		setRefreshing(true);
		setRefreshTick((value) => value + 1);
		refreshAcpLists();
	}, []);

	const toggleCollapsed = () => {
		setCollapsed((value) => {
			const next = !value;
			try {
				localStorage.setItem(COLLAPSED_KEY, next ? "1" : "0");
			} catch {
				// Storage unavailable: keep the toggle in memory only.
			}
			return next;
		});
	};

	const activeCount = useMemo(
		() =>
			chats.filter((chat) => chat.status === "queued" || chat.status === "running").length +
			tasks.filter((task) => task.status === "queued" || task.status === "running").length,
		[chats, tasks],
	);

	const total = chats.length + tasks.length;

	return (
		<section className="acpv-side acpv-root" aria-label="ACP 对话列表">
			<div className="acpv-side-head">
				<button
					type="button"
					className="acpv-side-toggle"
					aria-expanded={!collapsed}
					onClick={toggleCollapsed}
					title={collapsed ? "展开 ACP 对话" : "折叠 ACP 对话"}
				>
					<AcpIcon name="chevron" size={12} className={`acpv-side-chev${collapsed ? "" : " open"}`} />
					<span className="acpv-side-heading">ACP 对话</span>
				</button>
				{activeCount > 0 && (
					<span className="acpv-side-live" title={`${activeCount} 个进行中的 ACP 对话/任务`}>
						<span className="acpv-side-live-dot" />
						{activeCount}
					</span>
				)}
				<span className="acpv-side-count" title={`${chats.length} 个独立对话 · ${tasks.length} 个只读任务`}>
					{total}
				</span>
				<button
					type="button"
					className="acpv-side-refresh"
					aria-label="刷新 ACP 列表"
					title="刷新 ACP 列表"
					onClick={refresh}
					disabled={refreshing}
				>
					<AcpIcon name="refresh" size={12} className={refreshing ? "acpv-spin" : undefined} />
				</button>
			</div>

			{!collapsed && (
				<>
					{error && total > 0 && (
						<div className="acpv-side-note" role="status" title={error}>
							<AcpIcon name="alert" size={11} />
							<span>刷新失败，显示上次结果</span>
						</div>
					)}

					<div className="acpv-side-list" role="list">
						{!loaded && total === 0 && (
							<div className="acpv-side-skeleton" aria-hidden="true">
								<div className="acpv-side-skel-row">
									<span />
									<span />
								</div>
								<div className="acpv-side-skel-row">
									<span />
									<span />
								</div>
							</div>
						)}

						{loaded && error && total === 0 && (
							<div className="acpv-side-empty is-error">
								<span title={error}>读取失败：{error}</span>
								<button type="button" className="acpv-side-retry" onClick={refresh}>
									重试
								</button>
							</div>
						)}

						{loaded && !error && total === 0 && (
							<div className="acpv-side-empty">
								<span>暂无 ACP 对话</span>
								<small>点「新建对话」右侧小三角新建 ACP 对话，或在主对话中用 acp_start 启动任务</small>
							</div>
						)}

						{chats.length > 0 && tasks.length > 0 && <div className="acpv-side-label">独立对话</div>}

						{chats.map((chat) => {
							const active = acpTargetMatchesChat(activeTarget, chat.id);
							const tone = chat.status === "idle" ? "gray" : statusTone(chat.status);
							const running = chat.status === "running";
							const showState = chat.status === "running" || chat.status === "queued" || chat.status === "error" || chat.status === "cancelled";
							const doneKey = `chat:${chat.id}`;
							const justDone = recentDone.has(doneKey) && !showState;
							return (
								<button
									type="button"
									role="listitem"
									key={chat.id}
									className={`acpv-side-row${active ? " active" : ""}`}
									onClick={() => {
										clearRecentDone(doneKey);
										onOpenChat(chat.id);
									}}
									aria-current={active ? "true" : undefined}
									title={`独立 ACP 对话 · ${chat.agent} · ${chatStateLabel(chat.status)}\n${chat.preview}\n${chat.cwd}`}
								>
									<span className={`acpv-side-ico acpv-text-${tone}`}>
										<AcpIcon name={chatStatusIcon(chat.status)} size={13} className={running ? "acpv-spin" : undefined} />
									</span>
									<span className={`acpv-agent acpv-agent-${agentTone(chat.agent)} acpv-side-agent`}>{chat.agent}</span>
									<span className="acpv-side-prompt">{chat.title}</span>
									<span className="acpv-side-meta">
										{chat.pendingApprovalCount > 0 && (
											<span className="acpv-side-pending" title={`${chat.pendingApprovalCount} 条待审批`}>
												<AcpIcon name="shield" size={10} />
												{chat.pendingApprovalCount}
											</span>
										)}
										{showState ? (
											<span className={`acpv-side-state acpv-text-${tone}`}>{chatStateLabel(chat.status)}</span>
										) : justDone ? (
											<span className="acpv-side-done" title="刚结束" aria-label="刚结束">
												<AcpIcon name="check" size={12} />
											</span>
										) : (
											<span className="acpv-side-time">{formatRelativeTime(chat.updatedAt, now)}</span>
										)}
									</span>
								</button>
							);
						})}

						{tasks.length > 0 && <div className="acpv-side-label">主对话 ACP 任务 · 只读</div>}

						{tasks.map((task) => {
							const active = acpTargetMatchesTask(activeTarget, task.id);
							const tone = statusTone(task.status);
							const showState = task.status === "running" || task.status === "queued" || task.status === "error" || task.status === "cancelled";
							const doneKey = `task:${task.id}`;
							const justDone = recentDone.has(doneKey) && !showState;
							return (
								<button
									type="button"
									role="listitem"
									key={task.id}
									className={`acpv-side-row${active ? " active" : ""}`}
									onClick={() => {
										clearRecentDone(doneKey);
										onOpenTask(task.id);
									}}
									aria-current={active ? "true" : undefined}
									title={`只读 ACP 任务 · ${task.agent} · ${statusLabel(task.status)}\n${task.promptPreview || "（无指令）"}\n${task.id}`}
								>
									<span className={`acpv-side-ico acpv-text-${tone}`}>
										<AcpIcon name={taskStatusIcon(task.status)} size={13} className={task.status === "running" ? "acpv-spin" : undefined} />
									</span>
									<span className={`acpv-agent acpv-agent-${agentTone(task.agent)} acpv-side-agent`}>{task.agent}</span>
									<span className="acpv-side-prompt">{task.promptPreview || "（无指令）"}</span>
									<span className="acpv-side-meta">
										{task.pendingApprovalCount > 0 && (
											<span className="acpv-side-pending" title={`${task.pendingApprovalCount} 条待审批`}>
												<AcpIcon name="shield" size={10} />
												{task.pendingApprovalCount}
											</span>
										)}
										{showState ? (
											<span className={`acpv-side-state acpv-text-${tone}`}>{statusLabel(task.status)}</span>
										) : justDone ? (
											<span className="acpv-side-done" title="刚结束" aria-label="刚结束">
												<AcpIcon name="check" size={12} />
											</span>
										) : (
											<span className="acpv-side-time">{formatRelativeTime(task.createdAt, now)}</span>
										)}
									</span>
								</button>
							);
						})}
					</div>
				</>
			)}
		</section>
	);
}
