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

/** Compact Git panel shown in the right sidebar (Files / Git icon switch): branch, commit box, staged/unstaged files, diff modal. */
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
		if (!workspaceId) {
			setStatus(null);
			return;
		}
		setLoading(true);
		setError(null);
		try {
			const st = await api.get<ScmStatus>(`/api/workspaces/${workspaceId}/scm/status`);
			setStatus(st);
		} catch (err) {
			setError(errorText(err));
			setStatus(null);
		} finally {
			setLoading(false);
		}
	}, [workspaceId]);

	useEffect(() => {
		setDiffTarget(null);
		setDiff("");
		setMessage("");
		void loadStatus();
	}, [loadStatus, refreshToken]);

	const openDiff = async (path: string, staged: boolean) => {
		setDiffTarget({ path, staged });
		setDiffLoading(true);
		try {
			const res = await api.get<ScmDiffResult>(`/api/workspaces/${workspaceId}/scm/diff?path=${encodeURIComponent(path)}&staged=${staged ? "1" : "0"}`);
			setDiff(res.diff);
		} catch (err) {
			setDiff(`读取差异失败：${errorText(err)}`);
		} finally {
			setDiffLoading(false);
		}
	};

	const runAction = async (key: string, fn: () => Promise<void>) => {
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

	const stage = (paths: string[]) =>
		runAction(`stage-${paths.join(",")}`, async () => {
			await api.post(`/api/workspaces/${workspaceId}/scm/stage`, { paths });
		});

	const unstage = (paths: string[]) =>
		runAction(`unstage-${paths.join(",")}`, async () => {
			await api.post(`/api/workspaces/${workspaceId}/scm/unstage`, { paths });
			if (diffTarget && diffTarget.staged && paths.includes(diffTarget.path)) setDiffTarget(null);
		});

	const commit = () =>
		runAction("commit", async () => {
			await api.post(`/api/workspaces/${workspaceId}/scm/commit`, { message: message.trim() });
			notify("提交成功", "ok");
			setMessage("");
			setDiffTarget(null);
		});

	if (!workspace) {
		return <div className="sidebar-empty">尚未打开工作区</div>;
	}

	const staged = (status?.files ?? []).filter((f) => f.staged);
	const unstaged = (status?.files ?? []).filter((f) => f.unstaged || f.status === "??");
	const isRepo = Boolean(status?.isRepo);

	const renderFile = (file: ScmFileChange, stagedSide: boolean) => (
		<div
			key={`${stagedSide ? "s" : "u"}-${file.path}`}
			role="button"
			tabIndex={0}
			className="file-row git-file-row"
			data-tip="查看差异"
			onClick={() => void openDiff(file.path, stagedSide)}
			onKeyDown={(e) => {
				if (e.key === "Enter" || e.key === " ") {
					e.preventDefault();
					void openDiff(file.path, stagedSide);
				}
			}}
		>
			<span className="ico" style={{ color: STATUS_COLOR[file.status] ?? "var(--text-dim)", fontFamily: "var(--mono)", fontSize: 11, fontWeight: 700 }}>
				{file.status === "??" ? "U" : file.status}
			</span>
			<span className="fname">{file.origPath ? `${file.origPath} → ${file.path}` : file.path}</span>
			<button
				type="button"
				className="icon-btn sm"
				data-tip={stagedSide ? "取消暂存" : "暂存"}
				aria-label={stagedSide ? "取消暂存" : "暂存此文件"}
				onClick={(e) => {
					e.stopPropagation();
					if (stagedSide) void unstage([file.path]);
					else void stage([file.path]);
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
				<div className="files-placeholder" style={{ padding: "26px 10px" }}>
					<Icon name="git" size={24} />
					<span>当前工作区不是 Git 仓库</span>
				</div>
			)}
			{status && isRepo && (
				<>
					<div className="right-git-branch">
						<Icon name="git" size={13} />
						<span className="mono" style={{ fontSize: 12, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
							{status.branch || "HEAD"}
						</span>
						{status.ahead > 0 && <span className="badge green" data-tip="领先">↑{status.ahead}</span>}
						{status.behind > 0 && <span className="badge amber" data-tip="落后">↓{status.behind}</span>}
						<span className="spacer" />
						{onOpenScm && (
							<button type="button" className="icon-btn sm" data-tip="Git 视图" aria-label="在 Git/SCM 视图中打开" onClick={onOpenScm}>
								<Icon name="maximize" size={12} />
							</button>
						)}
					</div>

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
									void commit();
								}
							}}
						/>
						<div className="row">
							<span className="faint" style={{ fontSize: 11 }}>
								已暂存 {staged.length} · 未暂存 {unstaged.length}
							</span>
							<span className="spacer" />
							<button
								type="button"
								className="btn sm primary"
								disabled={!message.trim() || staged.length === 0 || busy === "commit"}
								onClick={() => void commit()}
							>
								<Icon name="check" size={12} /> {busy === "commit" ? "提交中…" : `提交（${staged.length}）`}
							</button>
						</div>
					</div>

					<div className="scm-section">
						<div className="scm-section-head">
							<span>暂存的更改</span>
							<span className="badge">{staged.length}</span>
							<span className="spacer" />
							<button
								type="button"
								className="btn sm ghost"
								data-tip="取消暂存"
								aria-label="全部取消暂存"
								disabled={staged.length === 0 || Boolean(busy)}
								onClick={() => void unstage([])}
							>
								<Icon name="minus" size={12} />
							</button>
						</div>
						{staged.length === 0 && <div className="scm-empty">没有已暂存的更改</div>}
						{staged.map((file) => renderFile(file, true))}
					</div>

					<div className="scm-section">
						<div className="scm-section-head">
							<span>更改</span>
							<span className="badge">{unstaged.length}</span>
							<span className="spacer" />
							<button
								type="button"
								className="btn sm ghost"
								data-tip="暂存"
								aria-label="全部暂存"
								disabled={unstaged.length === 0 || Boolean(busy)}
								onClick={() => void stage([])}
							>
								<Icon name="plus" size={12} />
							</button>
						</div>
						{unstaged.length === 0 && <div className="scm-empty">工作区干净，没有未暂存的更改</div>}
						{unstaged.map((file) => renderFile(file, false))}
					</div>
				</>
			)}

			{diffTarget && (
				<Modal
					title={
						<span className="row" style={{ gap: 6 }}>
							<Icon name="git" size={14} />
							{diffTarget.path}
						</span>
					}
					meta={diffTarget.staged ? "已暂存 diff" : "工作区 diff"}
					onClose={() => setDiffTarget(null)}
					flushBody
					footer={
						<>
							<button
								type="button"
								className="btn"
								onClick={() => {
									const target = diffTarget;
									void runAction("modal-toggle", async () => {
										if (target.staged) await api.post(`/api/workspaces/${workspaceId}/scm/unstage`, { paths: [target.path] });
										else await api.post(`/api/workspaces/${workspaceId}/scm/stage`, { paths: [target.path] });
									});
									setDiffTarget(null);
								}}
							>
								{diffTarget.staged ? "取消暂存" : "暂存此文件"}
							</button>
							<button type="button" className="btn" onClick={() => setDiffTarget(null)}>
								关闭
							</button>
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
