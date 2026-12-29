import { useCallback, useEffect, useState } from "react";
import type { ScmDiffResult, ScmFileChange, ScmStatus, Workspace } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { DiffView } from "./ScmView";

const STATUS_COLOR: Record<string, string> = {
	M: "var(--amber)",
	A: "var(--green)",
	D: "var(--red)",
	R: "var(--blue)",
	C: "var(--blue)",
	U: "var(--red)",
	"??": "var(--green)",
};

export interface RightGitPanelProps {
	workspace: Workspace | undefined;
	refreshToken: number;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	onOpenScm?: () => void;
}

/** Compact Git panel shown in the right sidebar (Files / Git icon switch). */
export function RightGitPanel({ workspace, refreshToken, notify, onOpenScm }: RightGitPanelProps) {
	const workspaceId = workspace?.id ?? "";
	const [status, setStatus] = useState<ScmStatus | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [message, setMessage] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [diffTarget, setDiffTarget] = useState<{ path: string; staged: boolean } | null>(null);
	const [diff, setDiff] = useState<string>("");
	const [diffLoading, setDiffLoading] = useState(false);

	const loadStatus = useCallback(async () => {
		if (!workspaceId) return;
		setLoading(true);
		setError(null);
		try {
			const st = await api.get<ScmStatus>(`/api/workspaces/${workspaceId}/scm/status`);
			setStatus(st);
		} catch (err) {
			setError(errorText(err));
		} finally {
			setLoading(false);
		}
	}, [workspaceId]);

	useEffect(() => {
		void loadStatus();
	}, [loadStatus, refreshToken]);

	useEffect(() => {
		if (!diffTarget || !workspaceId) return;
		let cancelled = false;
		setDiffLoading(true);
		api.get<ScmDiffResult>(`/api/workspaces/${workspaceId}/scm/diff?path=${encodeURIComponent(diffTarget.path)}&staged=${diffTarget.staged ? "1" : "0"}`)
			.then((res) => { if (!cancelled) setDiff(res.diff); })
			.catch(() => { if (!cancelled) setDiff(""); })
			.finally(() => { if (!cancelled) setDiffLoading(false); });
		return () => { cancelled = true; };
	}, [diffTarget, workspaceId]);

	if (!workspace) return <div className="sidebar-empty">尚未打开工作区</div>;

	const run = async (key: string, fn: () => Promise<unknown>) => {
		setBusy(key);
		try {
			await fn();
			await loadStatus();
		} catch (err) {
			notify(errorText(err), "error");
		} finally {
			setBusy(null);
		}
	};

	const post = (suffix: string, body: unknown) => api.post<{ ok: boolean; message: string }>(`/api/workspaces/${workspaceId}/scm/${suffix}`, body);
	const commit = () => {
		if (!message.trim()) return;
		void run("commit", async () => {
			await post("commit", { message: message.trim() });
			notify("提交成功", "ok");
			setMessage("");
			setDiffTarget(null);
		});
	};

	const stage = (paths: string[]) => void run("stage", () => post("stage", { paths }));
	const unstage = (paths: string[]) => void run("unstage", () => post("unstage", { paths }));
	const discard = (paths: string[]) => {
		const tip = paths.length > 0
			? `确定丢弃「${paths[0]}」的更改？未跟踪文件将被删除。`
			: "确定丢弃所有未暂存更改并删除未跟踪文件？此操作不可恢复。";
		if (!window.confirm(tip)) return;
		void run("discard", async () => {
			await post("discard", { paths });
			setDiffTarget(null);
		});
	};

	const staged = (status?.files ?? []).filter((f) => f.staged);
	const unstaged = (status?.files ?? []).filter((f) => f.unstaged || f.status === "??");
	const isRepo = Boolean(status?.isRepo);

	const renderFile = (file: ScmFileChange, stagedSide: boolean) => (
		<div
			key={`${stagedSide ? "s" : "u"}-${file.path}`}
			role="button"
			tabIndex={0}
			className="file-row git-file-row"
			title="查看差异"
			onClick={() => setDiffTarget({ path: file.path, staged: stagedSide })}
			onKeyDown={(e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					setDiffTarget({ path: file.path, staged: stagedSide });
				}
			}}
		>
			<span className="ico" style={{ color: STATUS_COLOR[file.status] ?? "var(--text-dim)", fontFamily: "var(--mono)", fontSize: 11, fontWeight: 700 }}>
				{file.status === "??" ? "U" : file.status}
			</span>
			<span className="fname">{file.origPath ? `${file.origPath} → ${file.path}` : file.path}</span>
			{!stagedSide && (
				<button
					type="button"
					className="icon-btn sm"
					data-tip="丢弃更改"
					aria-label={`丢弃 ${file.path}`}
					onClick={(e) => { e.stopPropagation(); discard([file.path]); }}
				>
					<Icon name="rotate-ccw" size={12} />
				</button>
			)}
			<button
				type="button"
				className="icon-btn sm"
				data-tip={stagedSide ? "取消暂存" : "暂存"}
				aria-label={stagedSide ? "取消暂存" : "暂存此文件"}
				onClick={(e) => {
					e.stopPropagation();
					if (stagedSide) unstage([file.path]);
					else stage([file.path]);
				}}
			>
				<Icon name={stagedSide ? "minus" : "plus"} size={12} />
			</button>
		</div>
	);

	return (
		<div className="right-git">
			{error && <div className="error-banner" style={{ fontSize: 11.5 }}>{error}</div>}
			{loading && !status && <div className="sidebar-empty">正在读取 Git 状态…</div>}
			{status && !isRepo && (
				<div className="files-placeholder" style={{ padding: "26px 10px", gap: 10 }}>
					<Icon name="git" size={24} />
					<span>当前工作区不是 Git 仓库</span>
					<button type="button" className="btn sm primary" disabled={busy === "init"} onClick={() => void run("init", async () => {
						await api.post(`/api/workspaces/${workspaceId}/scm/init`, {});
						notify("已初始化 Git 仓库", "ok");
					})}>
						初始化仓库
					</button>
				</div>
			)}
			{status && isRepo && (
				<>
					<div className="right-git-branch">
						<Icon name="git" size={13} />
						<span className="mono" style={{ fontSize: 12, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
							{status.branch || "HEAD"}
						</span>
						{status.ahead > 0 && <span className="badge green" title="领先远端提交数">↑{status.ahead}</span>}
						{status.behind > 0 && <span className="badge amber" title="落后远端提交数">↓{status.behind}</span>}
						<span className="spacer" />
						<button
							type="button"
							className="icon-btn sm"
							data-tip="拉取 (git pull --ff-only)"
							aria-label="拉取"
							disabled={Boolean(busy) || !status.hasCommits}
							onClick={() => void run("pull", async () => {
								await post("pull", {});
								notify("拉取完成", "ok");
							})}
						>
							<Icon name="arrow-down" size={12} />
						</button>
						<button
							type="button"
							className="icon-btn sm"
							data-tip={status.upstream ? "推送 (git push)" : "发布当前分支 (git push -u)"}
							aria-label="推送"
							disabled={Boolean(busy) || !status.hasCommits}
							onClick={() => void run("push", async () => {
								await post("push", {});
								notify("推送完成", "ok");
							})}
						>
							<Icon name="arrow-up" size={12} />
						</button>
						{onOpenScm && (
							<button type="button" className="icon-btn sm" data-tip="Git 视图" aria-label="在 Git/SCM 视图中打开" onClick={onOpenScm}>
								<Icon name="maximize" size={12} />
							</button>
						)}
						<button type="button" className="icon-btn sm" data-tip="刷新" aria-label="刷新 Git 状态" onClick={() => void loadStatus()}>
							<Icon name="refresh" size={12} />
						</button>
					</div>

					{status.operation && (
						<div className="scm-op-banner right-git-op" style={{ margin: "6px 8px 0" }}>
							<Icon name="alert" size={13} />
							<span className="scm-op-text">
								<strong>{status.operation === "merge" ? "合并进行中" : status.operation === "rebase" ? "变基进行中" : `${status.operation} 进行中`}</strong>
								<span>{status.conflicts.length} 个冲突待解决</span>
							</span>
							<span className="spacer" />
							{onOpenScm && (
								<button type="button" className="btn sm" onClick={onOpenScm}>去解决</button>
							)}
						</div>
					)}

					<div className="right-git-commit">
						<textarea
							className="input"
							style={{ minHeight: 52, fontSize: 12 }}
							placeholder="提交信息（Ctrl+Enter 提交）"
							value={message}
							onChange={(e) => setMessage(e.target.value)}
							onKeyDown={(e) => {
								if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && message.trim() && staged.length > 0) {
									e.preventDefault();
									commit();
								}
							}}
						/>
						<div className="row">
							<span className="faint" style={{ fontSize: 11 }}>
								已暂存 {staged.length} · 未暂存 {unstaged.length}
							</span>
							<span className="spacer" />
							<button type="button" className="btn sm primary" disabled={!message.trim() || staged.length === 0 || busy === "commit"} onClick={commit}>
								<Icon name="check" size={12} /> {busy === "commit" ? "提交中…" : `提交（${staged.length}）`}
							</button>
						</div>
					</div>

					<div className="scm-section">
						<div className="scm-section-head">
							<span>暂存的更改</span>
							<span className="badge">{staged.length}</span>
							<span className="spacer" />
							<button type="button" className="icon-btn sm" data-tip="全部取消暂存" aria-label="全部取消暂存" disabled={staged.length === 0 || Boolean(busy)} onClick={() => unstage([])}>
								<Icon name="minus" size={12} />
							</button>
						</div>
						{staged.map((f) => renderFile(f, true))}
						{staged.length === 0 && <div className="scm-empty">没有已暂存的更改</div>}
					</div>

					<div className="scm-section">
						<div className="scm-section-head">
							<span>更改</span>
							<span className="badge">{unstaged.length}</span>
							<span className="spacer" />
							{unstaged.length > 0 && (
								<>
									<button type="button" className="icon-btn sm" data-tip="全部丢弃" aria-label="全部丢弃更改" disabled={Boolean(busy)} onClick={() => discard([])}>
										<Icon name="rotate-ccw" size={12} />
									</button>
									<button type="button" className="icon-btn sm" data-tip="全部暂存" aria-label="全部暂存" disabled={Boolean(busy)} onClick={() => stage([])}>
										<Icon name="plus" size={12} />
									</button>
								</>
							)}
						</div>
						{unstaged.map((f) => renderFile(f, false))}
						{status.files.length === 0 && <div className="scm-empty">工作区干净，没有更改</div>}
					</div>
				</>
			)}

			{diffTarget && (
				<Modal
					title={<span className="mono" style={{ fontSize: 12.5 }}>{diffTarget.path}（{diffTarget.staged ? "已暂存" : "未暂存"}）</span>}
					onClose={() => setDiffTarget(null)}
					size="xl"
					flushBody
					footer={
						<>
							{!diffTarget.staged && (
								<button type="button" className="btn" onClick={() => discard([diffTarget.path])}>
									丢弃更改
								</button>
							)}
							<button type="button" className="btn" onClick={() => {
								const target = diffTarget;
								void run("toggle", async () => {
									if (target.staged) await api.post(`/api/workspaces/${workspaceId}/scm/unstage`, { paths: [target.path] });
									else await api.post(`/api/workspaces/${workspaceId}/scm/stage`, { paths: [target.path] });
								});
								setDiffTarget(null);
							}}>
								{diffTarget.staged ? "取消暂存" : "暂存此文件"}
							</button>
							<button type="button" className="btn" onClick={() => setDiffTarget(null)}>关闭</button>
						</>
					}
				>
					<div className="diff-scroll">
						{diffLoading ? <div className="files-placeholder">正在读取差异…</div> : <DiffView text={diff} />}
					</div>
				</Modal>
			)}
		</div>
	);
}
