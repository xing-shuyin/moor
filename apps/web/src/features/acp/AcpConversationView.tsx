import { useCallback, useEffect, useState } from "react";
import { acpErrorText, acpTaskDetailUrl, getAcpJson, isAcpAbortError } from "./acp-client";
import { statusLabel } from "./acp-format";
import { AcpTaskDetailPane } from "./AcpTaskDetailPane";
import type { AcpTaskDetailResponse } from "./types";
import { AcpIcon } from "./acp-ui";
import "./acp-viewer.css";

const DETAIL_POLL_MS = 1200;

export interface AcpConversationViewProps {
	/** ACP task selected in the sidebar; rendered in the main column in place of the normal chat. */
	taskId: string;
	/** Parent/child task links inside the detail header jump to another ACP task. */
	onSelectTask: (taskId: string) => void;
	/** Leave the ACP view and show the normal chat / previously active conversation. */
	onBack: () => void;
}

/**
 * Standalone ACP conversation pane for the main column (not an overlay and not a chat transcript).
 * It polls only the read-only `/api/acp/tasks/:id` snapshot and renders its own detail component.
 */
export function AcpConversationView({ taskId, onSelectTask, onBack }: AcpConversationViewProps) {
	const [detail, setDetail] = useState<AcpTaskDetailResponse | null>(null);
	const [detailError, setDetailError] = useState<{ taskId: string; message: string } | null>(null);
	const [refreshTick, setRefreshTick] = useState(0);
	const [refreshing, setRefreshing] = useState(false);
	const [now, setNow] = useState(() => Date.now());

	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), 30_000);
		return () => window.clearInterval(timer);
	}, []);

	useEffect(() => {
		if (!refreshing) return;
		const timer = window.setTimeout(() => setRefreshing(false), 700);
		return () => window.clearTimeout(timer);
	}, [refreshing, refreshTick]);

	useEffect(() => {
		let cancelled = false;
		let timer: number | undefined;
		let controller: AbortController | null = null;
		setDetailError((cur) => (cur && cur.taskId === taskId ? null : cur));

		const load = async () => {
			const current = new AbortController();
			controller = current;
			try {
				const data = await getAcpJson<AcpTaskDetailResponse>(acpTaskDetailUrl(taskId), current.signal);
				if (cancelled) return;
				setDetail(data);
				setDetailError(null);
				if (data.task.status === "queued" || data.task.status === "running") {
					timer = window.setTimeout(() => void load(), DETAIL_POLL_MS);
				}
			} catch (error) {
				if (cancelled || isAcpAbortError(error)) return;
				setDetailError({ taskId, message: acpErrorText(error) });
			}
		};
		void load();
		return () => {
			cancelled = true;
			if (timer !== undefined) window.clearTimeout(timer);
			controller?.abort();
		};
	}, [taskId, refreshTick]);

	const refresh = useCallback(() => {
		setRefreshing(true);
		setRefreshTick((value) => value + 1);
	}, []);

	const activeDetail = detail && detail.task.id === taskId ? detail : null;
	const activeError = detailError?.taskId === taskId ? detailError.message : null;
	const liveStatus = activeDetail && (activeDetail.task.status === "running" || activeDetail.task.status === "queued") ? activeDetail.task.status : null;

	return (
		<div className="acpv-main acpv-root" role="region" aria-label="ACP 对话查看器">
			<header className="acpv-main-bar">
				<div className="acpv-main-heading">
					<span className="acpv-main-mark" aria-hidden="true">
						<AcpIcon name="activity" size={15} />
					</span>
					<span className="acpv-main-label">ACP 对话</span>
					<span className="acpv-main-sub">只读 · 独立于主对话引擎</span>
					{liveStatus && (
						<span className={`acpv-main-live${liveStatus === "running" ? " is-active" : ""}`} aria-live="polite">
							<span className="acpv-status-dot" />
							{statusLabel(liveStatus)}
							{liveStatus === "running" ? " · 自动刷新" : ""}
						</span>
					)}
				</div>
				<div className="acpv-main-actions">
					<button type="button" className="acpv-btn" onClick={refresh} disabled={refreshing} title="刷新当前 ACP 任务">
						<AcpIcon name="refresh" size={14} className={refreshing ? "acpv-spin" : undefined} />
						<span>刷新</span>
					</button>
					<button type="button" className="acpv-btn acpv-btn-back" onClick={onBack} title="返回普通对话">
						<AcpIcon name="chevron" size={13} className="acpv-back-chev" />
						<span>返回对话</span>
					</button>
				</div>
			</header>

			{activeDetail && activeError && (
				<div className="acpv-inline-error" role="alert">
					<AcpIcon name="alert" size={13} />
					<span>刷新失败，当前显示上次结果：{activeError}</span>
				</div>
			)}

			<div className="acpv-main-body">
				{activeDetail ? (
					<AcpTaskDetailPane key={activeDetail.task.id} detail={activeDetail} now={now} onSelectTask={onSelectTask} />
				) : activeError ? (
					<TaskErrorPane message={activeError} onRetry={refresh} onBack={onBack} />
				) : (
					<TaskLoadingPane label="正在加载 ACP 对话…" />
				)}
			</div>
		</div>
	);
}

function TaskLoadingPane({ label }: { label: string }) {
	return (
		<div className="acpv-empty-pane">
			<AcpIcon name="refresh" size={22} className="acpv-spin" />
			<div className="acpv-empty-title">{label}</div>
		</div>
	);
}

function TaskErrorPane({ message, onRetry, onBack }: { message: string; onRetry: () => void; onBack: () => void }) {
	return (
		<div className="acpv-empty-pane">
			<span className="acpv-empty-ico is-error">
				<AcpIcon name="alert" size={22} />
			</span>
			<div className="acpv-empty-title">无法加载 ACP 对话</div>
			<div className="acpv-empty-desc">{message}</div>
			<div className="acpv-empty-actions">
				<button type="button" className="acpv-btn" onClick={onRetry}>
					<AcpIcon name="refresh" size={14} />
					<span>重试</span>
				</button>
				<button type="button" className="acpv-btn" onClick={onBack}>
					<AcpIcon name="chevron" size={13} className="acpv-back-chev" />
					<span>返回对话</span>
				</button>
			</div>
		</div>
	);
}
