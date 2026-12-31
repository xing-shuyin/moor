import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { socket } from "../../ws";

type UpdatePhase = "idle" | "checking" | "up-to-date" | "available" | "downloading" | "verifying" | "installing" | "restarting" | "error";

interface UpdateStatus {
	currentVersion: string;
	latestVersion: string | null;
	phase: UpdatePhase;
	canInstall: boolean;
	updateAvailable: boolean;
	releaseUrl: string | null;
	releaseNotes: string | null;
	publishedAt: string | null;
	progress: number | null;
	step: string;
	error: string | null;
	checkedAt: number | null;
	nextCheckAt: number | null;
	startedAt: number | null;
	finishedAt: number | null;
}

/** 服务端正在执行更新任务（用于加密轮询）。 */
const ACTIVE_PHASES: readonly UpdatePhase[] = ["checking", "downloading", "verifying", "installing", "restarting"];
const POLL_IDLE_MS = 60_000;
const POLL_ACTIVE_MS = 1_200;
const POLL_RESTART_MS = 2_000;

function phaseLabel(status: UpdateStatus): string {
	switch (status.phase) {
		case "downloading":
			return status.progress === null ? "下载中" : `下载中 ${Math.round(status.progress * 100)}%`;
		case "verifying":
			return "校验中";
		case "installing":
			return "安装中";
		case "restarting":
			return "重启中";
		case "checking":
			return "检查中";
		default:
			return "更新";
	}
}

function formatTime(value: number | null): string {
	if (!value) return "—";
	return new Date(value).toLocaleString("zh-CN", { hour12: false });
}

/**
 * 安装版自更新入口：顶栏按钮 + 更新弹窗。
 *
 * 服务端每 15 分钟自动检查一次更新，检测到新版本后这里会显示「更新」按钮；
 * 点击后由服务端在后台执行下载 → 校验 → 安装 → 重启，前端轮询进度并在服务重启完成后刷新页面。
 */
export function UpdateButton() {
	const [status, setStatus] = useState<UpdateStatus | null>(null);
	const [open, setOpen] = useState(false);
	const [submitting, setSubmitting] = useState(false);
	const [localError, setLocalError] = useState<string | null>(null);
	const baselinePid = useRef<number | null>(null);

	const refresh = useCallback(async (): Promise<UpdateStatus | null> => {
		try {
			const next = await api.get<UpdateStatus>("/api/system/update");
			setStatus(next);
			return next;
		} catch {
			return null;
		}
	}, []);

	// 记录当前服务 pid，用于判断重启是否真的发生。
	useEffect(() => {
		let cancelled = false;
		void api
			.get<{ pid?: number }>("/api/health")
			.then((health) => {
				if (!cancelled && typeof health.pid === "number") baselinePid.current = health.pid;
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, []);

	// 服务端状态变化时立即刷新（WS 推送），空闲时低频兜底轮询。
	useEffect(() => {
		const off = socket.onEvent((event) => {
			if (event.channel === "update") void refresh();
		});
		let cancelled = false;
		let timer: number | undefined;
		const tick = async () => {
			const next = await refresh();
			if (cancelled) return;
			const active = next ? ACTIVE_PHASES.includes(next.phase) : false;
			timer = window.setTimeout(() => void tick(), active ? POLL_ACTIVE_MS : POLL_IDLE_MS);
		};
		void tick();
		return () => {
			cancelled = true;
			off();
			if (timer) window.clearTimeout(timer);
		};
	}, [refresh]);

	// 服务重启中：等服务端恢复且 pid 变化后整页刷新，加载新版前端资源。
	const restarting = status?.phase === "restarting";
	useEffect(() => {
		if (!restarting) return;
		let cancelled = false;
		let timer: number | undefined;
		const probe = async () => {
			try {
				const health = await api.get<{ pid?: number }>("/api/health");
				if (cancelled) return;
				const pid = typeof health.pid === "number" ? health.pid : null;
				if (pid !== null && baselinePid.current !== null && pid !== baselinePid.current) {
					window.location.reload();
					return;
				}
			} catch {
				// 服务正在重启，稍后重试
			}
			if (!cancelled) timer = window.setTimeout(() => void probe(), POLL_RESTART_MS);
		};
		timer = window.setTimeout(() => void probe(), POLL_RESTART_MS);
		return () => {
			cancelled = true;
			if (timer) window.clearTimeout(timer);
		};
	}, [restarting]);

	const startInstall = useCallback(async () => {
		setSubmitting(true);
		setLocalError(null);
		try {
			const next = await api.post<UpdateStatus>("/api/system/update/install");
			if (next) setStatus(next);
			setOpen(true);
		} catch (error) {
			setLocalError(`启动更新失败：${errorText(error)}`);
			setOpen(true);
		} finally {
			setSubmitting(false);
		}
	}, []);

	const checkNow = useCallback(async () => {
		setLocalError(null);
		try {
			const next = await api.post<UpdateStatus>("/api/system/update/check");
			if (next) setStatus(next);
		} catch (error) {
			setLocalError(`检查更新失败：${errorText(error)}`);
			setOpen(true);
		}
	}, []);

	if (!status) return null;
	const available = status.updateAvailable;
	const active = ACTIVE_PHASES.includes(status.phase);
	if (!available && !active && !open) return null;

	const label = active ? phaseLabel(status) : "更新";
	const tip = available && status.latestVersion ? `发现新版本 v${status.latestVersion}` : "检查更新";
	const progress = status.phase === "downloading" && status.progress !== null ? Math.max(0, Math.min(1, status.progress)) : null;
	const btnClass = `icon-btn update-btn${available || active ? " active" : ""}${active ? " busy" : ""}`;

	return (
		<>
			<button
				type="button"
				className={btnClass}
				data-tip={tip}
				data-tip-align="end"
				aria-label={tip}
				onClick={() => setOpen(true)}
			>
				{progress !== null && <span className="update-btn-fill" style={{ width: `${Math.round(progress * 100)}%` }} aria-hidden="true" />}
				<Icon name={active ? "refresh" : "download"} size={15} />
				<span className="update-btn-label">{label}</span>
			</button>

			{open && (
				<Modal
					className="update-modal"
					narrow
					title={
						<span className="row" style={{ gap: 7 }}>
							<Icon name="download" size={15} /> 软件更新
						</span>
					}
					meta={`当前版本 v${status.currentVersion}`}
					onClose={() => setOpen(false)}
					footer={
						<div className="update-foot">
							<button type="button" className="btn ghost" onClick={() => void checkNow()} disabled={active}>
								检查更新
							</button>
							<div className="update-foot-right">
								<button type="button" className="btn ghost" onClick={() => setOpen(false)}>
									关闭
								</button>
								{available && (
									<button type="button" className="btn primary" onClick={() => void startInstall()} disabled={submitting || active || !status.canInstall}>
										{submitting || active ? "更新中…" : "立即更新"}
									</button>
								)}
							</div>
						</div>
					}
				>
					<div className="update-body">
						<div className="update-versions">
							<span>
								当前版本 <strong>v{status.currentVersion}</strong>
							</span>
							<Icon name="chevron-right" size={13} />
							<span>
								{status.latestVersion ? (
									<>
										最新版本 <strong>v{status.latestVersion}</strong>
									</>
								) : (
									"最新版本未知"
								)}
							</span>
						</div>

						{status.phase !== "idle" && (
							<div className={`update-step${status.error ? " error" : ""}`}>
								{status.step || phaseLabel(status)}
								{status.error && <div className="update-error">{status.error}</div>}
							</div>
						)}

						{localError && (
							<div className="update-step error">
								<div className="update-error">{localError}</div>
							</div>
						)}

						{status.phase === "downloading" && status.progress !== null && (
							<div className="update-progress">
								<div className="update-progress-bar" style={{ width: `${Math.round(status.progress * 100)}%` }} />
							</div>
						)}

						{status.releaseNotes && (
							<div className="update-notes">
								<div className="update-notes-title">更新说明</div>
								<pre>{status.releaseNotes}</pre>
							</div>
						)}

						<div className="update-meta">
							{status.publishedAt && <span>发布时间 {formatTime(Date.parse(status.publishedAt))}</span>}
							{status.checkedAt && <span>上次检查 {formatTime(status.checkedAt)}</span>}
							{status.nextCheckAt && <span>下次检查 {formatTime(status.nextCheckAt)}</span>}
						</div>

						{!status.canInstall && available && (
							<div className="update-hint">当前进程不是安装版，请手动更新。</div>
						)}
						{status.canInstall && available && (
							<div className="update-hint">更新会在后台下载并替换安装文件，完成后自动重启服务。</div>
						)}
						{status.releaseUrl && (
							<div className="update-link">
								<a href={status.releaseUrl} target="_blank" rel="noreferrer">
									查看发布页面
								</a>
							</div>
						)}
					</div>
				</Modal>
			)}
		</>
	);
}
