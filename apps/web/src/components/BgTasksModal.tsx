import { useCallback, useEffect, useRef, useState } from "react";
import type { BgTaskInfo, BgTaskOutputView, BgTasksView } from "@app/protocol";
import { api, errorText } from "../api";
import { formatDuration } from "../format";
import { Icon } from "./Icon";
import { Modal } from "./Modal";
import { useI18n } from "../i18n";

function elapsedLabel(startedAt: number, now: number): string {
	const ms = Math.max(0, now - startedAt);
	if (ms < 60_000) return `${Math.max(0, Math.round(ms / 1000))}s`;
	return formatDuration(ms);
}

export interface BgTasksModalProps {
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	onClose: () => void;
	/** Notify the top-bar badge that the running count may have changed. */
	onChanged?: () => void;
}

/**
 * Top-bar 后台任务 modal: lists every background task (`bg_task`) across all workspaces, with live status,
 * elapsed time, workspace, pid, stop action and expandable output tail.
 */
export function BgTasksModal({ notify, onClose, onChanged }: BgTasksModalProps) {
	const { t, formatTime, locale } = useI18n();
	const statusLabels: Record<BgTaskInfo["status"], string> = {
		running: t("shell.bg.status.running"),
		exited: t("shell.bg.status.exited"),
		failed: t("shell.bg.status.failed"),
		stopped: t("shell.bg.status.stopped"),
	};
	const [tasks, setTasks] = useState<BgTaskInfo[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState<string | null>(null);
	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [outputs, setOutputs] = useState<Record<string, BgTaskOutputView>>({});
	const [stopping, setStopping] = useState<Set<string>>(new Set());
	const [now, setNow] = useState(() => Date.now());
	const mountedRef = useRef(true);

	const refresh = useCallback(async (silent = false) => {
		try {
			const data = await api.get<BgTasksView>("/api/bg-tasks");
			if (!mountedRef.current) return;
			setTasks(data.tasks ?? []);
			setError(null);
		} catch (err) {
			if (!silent && mountedRef.current) setError(errorText(err));
		} finally {
			if (!silent && mountedRef.current) setLoading(false);
		}
	}, []);

	useEffect(() => {
		mountedRef.current = true;
		void refresh();
		const timer = window.setInterval(() => {
			setNow(Date.now());
			void refresh(true);
		}, 1200);
		return () => {
			mountedRef.current = false;
			window.clearInterval(timer);
		};
	}, [refresh]);

	// Live output tail for the expanded task.
	useEffect(() => {
		if (!expandedId) return;
		let cancelled = false;
		const load = async () => {
			try {
				const out = await api.get<BgTaskOutputView>(`/api/bg-tasks/${encodeURIComponent(expandedId)}/output?lines=200`);
				if (!cancelled) {
					setOutputs((prev) => ({ ...prev, [expandedId]: out }));
					if (out.status !== "running") void refresh(true);
				}
			} catch (err) {
				if (!cancelled) {
					setOutputs((prev) => ({
						...prev,
						[expandedId]: { taskId: expandedId, status: "failed", output: t("shell.bg.readOutputFailed", { detail: errorText(err) }) },
					}));
				}
			}
		};
		void load();
		const timer = window.setInterval(() => void load(), 1400);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [locale, expandedId, refresh]);

	const stopTask = async (taskId: string) => {
		setStopping((prev) => new Set(prev).add(taskId));
		try {
			await api.post(`/api/bg-tasks/${encodeURIComponent(taskId)}/stop`);
			await refresh(true);
			onChanged?.();
		} catch (err) {
			notify(t("shell.bg.stopFailed", { detail: errorText(err) }), "error");
		} finally {
			setStopping((prev) => {
				const next = new Set(prev);
				next.delete(taskId);
				return next;
			});
		}
	};

	const clearFinished = async () => {
		try {
			await api.post("/api/bg-tasks/clear");
			setOutputs({});
			await refresh(true);
			onChanged?.();
		} catch (err) {
			notify(t("shell.bg.clearFailed", { detail: errorText(err) }), "error");
		}
	};

	const runningCount = tasks.filter((t) => t.status === "running").length;
	const finishedCount = tasks.length - runningCount;

	return (
		<Modal
			className="bg-tasks-modal"
			size="lg"
			title={
				<span className="row" style={{ gap: 7 }}>
					<Icon name="layers" size={15} /> {t("shell.bg.title")}
				</span>
			}
			meta={
				tasks.length > 0
					? t("shell.bg.metaSummary", { running: runningCount, finished: finishedCount > 0 ? t("shell.bg.metaFinishedPart", { count: finishedCount }) : "" })
					: undefined
			}
			headExtra={
				<button
					type="button"
					className="icon-btn sm"
					data-tip={t("common.refresh")}
					data-tip-align="end"
					aria-label={t("shell.bg.refreshAria")}
					onClick={() => {
						void refresh();
						if (expandedId) {
							setOutputs((prev) => {
								const next = { ...prev };
								delete next[expandedId];
								return next;
							});
						}
					}}
				>
					<Icon name="refresh" size={13} />
				</button>
			}
			onClose={onClose}
		>
			<div className="bg-tasks-body">
				{error && (
					<div className="msg-error">
						<Icon name="x" size={13} />
						<span className="grow">{error}</span>
					</div>
				)}
				{loading && tasks.length === 0 && <div className="settings-empty">{t("shell.bg.loading")}</div>}
				{!loading && tasks.length === 0 && !error && (
					<div className="bg-tasks-empty">
						<Icon name="layers" size={22} />
						<span>{t("shell.bg.empty")}</span>
						<small>{t("shell.bg.emptyHint")}</small>
					</div>
				)}
				{tasks.length > 0 && (
					<div className="bg-task-list">
						{tasks.map((task) => {
							const expanded = expandedId === task.taskId;
							const out = outputs[task.taskId];
							const busy = stopping.has(task.taskId);
							return (
								<div key={task.taskId} className={`bg-task-card ${task.status}${expanded ? " expanded" : ""}`}>
									<div className="bg-task-row">
										<button
											type="button"
											className="bg-task-row-main"
											aria-expanded={expanded}
											onClick={() => setExpandedId(expanded ? null : task.taskId)}
										>
											<span className={`bg-task-status-dot ${task.status}`} aria-hidden="true" />
											<span className="bg-task-main">
												<span className="bg-task-name-line">
													<span className="bg-task-name">{task.name}</span>
													<span className="badge">{task.workspaceName}</span>
													{task.kind === "ssh" && <span className="badge accent">SSH</span>}
												</span>
												<span className="bg-task-sub">
													<span className={`bg-task-state ${task.status}`}>{statusLabels[task.status]}</span>
													{task.pid !== undefined && <span>pid {task.pid}</span>}
													<span>{task.status === "running" ? t("shell.bg.elapsed", { time: elapsedLabel(task.startedAt, now) }) : t("shell.bg.startedAt", { time: formatTime(task.startedAt) })}</span>
													<span className="bg-task-id mono">{task.taskId}</span>
												</span>
												<span className="bg-task-cmd mono" title={task.command}>
													{task.command}
												</span>
												{task.error && <span className="bg-task-error">{task.error}</span>}
											</span>
											<Icon name={expanded ? "chevron-up" : "chevron-down"} size={12} className="bg-task-expand" />
										</button>
										<div className="bg-task-row-actions">
											{task.status === "running" ? (
												<button
													type="button"
													className="btn sm danger"
													disabled={busy}
													onClick={() => void stopTask(task.taskId)}
												>
													<Icon name={busy ? "spinner" : "stop"} size={11} className={busy ? "spin" : undefined} /> {t("shell.bg.stop")}
												</button>
											) : null}
										</div>
									</div>
									{expanded && (
										<div className="bg-task-detail">
											<div className="bg-task-detail-meta">
												<span>{t("shell.bg.workspace", { name: task.workspaceName })}</span>
												<span>cwd {task.cwd}</span>
												{task.exitCode !== undefined && <span>exit {task.exitCode}</span>}
											</div>
											<pre className="bg-task-output">{out ? out.output || t("shell.bg.noOutput") : t("shell.bg.readingOutput")}</pre>
										</div>
									)}
								</div>
							);
						})}
					</div>
				)}
			</div>
			<div className="bg-tasks-foot">
				<span className="faint" style={{ fontSize: 11 }}>
					{t("shell.bg.footerSummary", { total: tasks.length, running: runningCount > 0 ? t("shell.bg.footerRunningPart", { count: runningCount }) : "" })}
				</span>
				<span className="spacer" />
				<button type="button" className="btn sm" disabled={finishedCount === 0} onClick={() => void clearFinished()}>
					<Icon name="trash" size={11} /> {t("shell.bg.clearFinished")}
				</button>
			</div>
		</Modal>
	);
}
