import { useCallback, useEffect, useRef, useState } from "react";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { socket } from "../../ws";
import { useI18n, tDynamic } from "../../i18n";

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

function phaseLabel(status: UpdateStatus, t: (key: string, params?: Record<string, unknown>) => string): string {
	switch (status.phase) {
		case "downloading":
			return status.progress === null ? t("update.phase.downloading") : t("update.phase.downloadingProgress", { percent: Math.round(status.progress * 100) });
		case "verifying":
			return t("update.phase.verifying");
		case "installing":
			return t("update.phase.installing");
		case "restarting":
			return t("update.phase.restarting");
		case "checking":
			return t("update.phase.checking");
		default:
			return t("update.button");
	}
}

/**
 * 安装版自更新入口：顶栏按钮 + 更新弹窗。
 *
 * 服务端每 15 分钟自动检查一次更新，检测到新版本后这里会显示「更新」按钮；
 * 点击后由服务端在后台执行下载 → 校验 → 安装 → 重启，前端轮询进度并在服务重启完成后刷新页面。
 */
export function UpdateButton() {
	const { t, locale } = useI18n();
	const formatFullTime = (value: number | null): string => (value ? new Date(value).toLocaleString(locale, { hour12: false }) : "—");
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
			setLocalError(t("update.startFailed", { error: errorText(error) }));
			setOpen(true);
		} finally {
			setSubmitting(false);
		}
	}, [t]);

	const checkNow = useCallback(async () => {
		setLocalError(null);
		try {
			const next = await api.post<UpdateStatus>("/api/system/update/check");
			if (next) setStatus(next);
		} catch (error) {
			setLocalError(t("update.checkFailed", { error: errorText(error) }));
			setOpen(true);
		}
	}, [t]);

	if (!status) return null;
	const available = status.updateAvailable;
	const active = ACTIVE_PHASES.includes(status.phase);
	if (!available && !active && !open) return null;

	const label = active ? phaseLabel(status, (k: string) => tDynamic(k)) : t("update.button");
	const tip = available && status.latestVersion ? t("update.tipAvailable", { version: status.latestVersion }) : t("update.tipCheck");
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
							<Icon name="download" size={15} /> {t("update.modalTitle")}
						</span>
					}
					meta={t("update.currentVersionMeta", { version: status.currentVersion })}
					onClose={() => setOpen(false)}
					footer={
						<div className="update-foot">
							<button type="button" className="btn ghost" onClick={() => void checkNow()} disabled={active}>
								{t("update.checkNow")}
							</button>
							<div className="update-foot-right">
								<button type="button" className="btn ghost" onClick={() => setOpen(false)}>
									{t("update.close")}
								</button>
								{available && (
									<button type="button" className="btn primary" onClick={() => void startInstall()} disabled={submitting || active || !status.canInstall}>
										{submitting || active ? t("update.updating") : t("update.updateNow")}
									</button>
								)}
							</div>
						</div>
					}
				>
					<div className="update-body">
						<div className="update-versions">
							<span>
								{t("update.currentVersionLabel")} <strong>v{status.currentVersion}</strong>
							</span>
							<Icon name="chevron-right" size={13} />
							<span>
								{status.latestVersion ? (
									<>
										{t("update.latestVersionLabel")} <strong>v{status.latestVersion}</strong>
									</>
								) : (
									t("update.latestVersionUnknown")
								)}
							</span>
						</div>

						{status.phase !== "idle" && (
							<div className={`update-step${status.error ? " error" : ""}`}>
								{status.step || phaseLabel(status, (k: string) => tDynamic(k))}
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
								<div className="update-notes-title">{t("update.releaseNotes")}</div>
								<pre>{status.releaseNotes}</pre>
							</div>
						)}

						<div className="update-meta">
							{status.publishedAt && <span>{t("update.publishedAt", { time: formatFullTime(Date.parse(status.publishedAt)) })}</span>}
							{status.checkedAt && <span>{t("update.lastCheckedAt", { time: formatFullTime(status.checkedAt) })}</span>}
							{status.nextCheckAt && <span>{t("update.nextCheckAt", { time: formatFullTime(status.nextCheckAt) })}</span>}
						</div>

						{!status.canInstall && available && (
							<div className="update-hint">{t("update.notInstalledHint")}</div>
						)}
						{status.canInstall && available && (
							<div className="update-hint">{t("update.installHint")}</div>
						)}
						{status.releaseUrl && (
							<div className="update-link">
								<a href={status.releaseUrl} target="_blank" rel="noreferrer">
									{t("update.viewReleasePage")}
								</a>
							</div>
						)}
					</div>
				</Modal>
			)}
		</>
	);
}
