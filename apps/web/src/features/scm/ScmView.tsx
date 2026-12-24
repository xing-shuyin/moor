import { useCallback, useEffect, useState } from "react";
import type { ScmDiffResult, ScmFileChange, ScmLogEntry, ScmStatus, Workspace } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Dropdown } from "../../components/Dropdown";
import { Modal } from "../../components/Modal";

export interface ScmViewProps {
	workspace: Workspace | undefined;
	refreshKey: number;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	onClose: () => void;
}

const STATUS_COLOR: Record<string, string> = {
	M: "#fbbf24",
	A: "#34d399",
	D: "#f87171",
	R: "#60a5fa",
	C: "#60a5fa",
	U: "#f87171",
	"??": "#34d399",
};

function statusTitle(file: ScmFileChange): string {
	const map: Record<string, string> = { M: "已修改", A: "新增", D: "已删除", R: "重命名", C: "复制", U: "冲突", "??": "未跟踪" };
	return map[file.status] ?? file.status;
}

export function DiffView({ text, emptyText }: { text: string; emptyText?: string }) {
	if (!text.trim()) {
		return (
			<div className="files-placeholder" style={{ minHeight: 180 }}>
				<Icon name="file-text" size={24} />
				<span>{emptyText ?? "没有可显示的差异"}</span>
			</div>
		);
	}
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	return (
		<div className="diff-view">
			{lines.map((line, i) => {
				let cls = "";
				if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ") || line.startsWith("new file") || line.startsWith("deleted file") || line.startsWith("commit ") || line.startsWith("Author:") || line.startsWith("Date:")) {
					cls = "diff-meta";
				} else if (line.startsWith("@@")) cls = "diff-hunk";
				else if (line.startsWith("+")) cls = "diff-add";
				else if (line.startsWith("-")) cls = "diff-del";
				return (
					<div key={i} className={`diff-line ${cls}`}>
						{line || " "}
					</div>
				);
			})}
		</div>
	);
}

export function ScmView({ workspace, refreshKey, notify, onClose }: ScmViewProps) {
	const workspaceId = workspace?.id ?? "";
	const [status, setStatus] = useState<ScmStatus | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [selected, setSelected] = useState<{ path: string; staged: boolean } | null>(null);
	const [diff, setDiff] = useState<string>("");
	const [diffLoading, setDiffLoading] = useState(false);
	const [tab, setTab] = useState<"changes" | "history">("changes");
	const [log, setLog] = useState<ScmLogEntry[]>([]);
	const [branches, setBranches] = useState<string[]>([]);
	const [commitView, setCommitView] = useState<{ hash: string; diff: string } | null>(null);
	const [message, setMessage] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [tick, setTick] = useState(0);
	const [commitMessage, setCommitMessage] = useState<string | null>(null);

	const loadStatus = useCallback(async () => {
		if (!workspaceId) return;
		setLoading(true);
		setError(null);
		try {
			const [st, lg, br] = await Promise.all([
				api.get<ScmStatus>(`/api/workspaces/${workspaceId}/scm/status`),
				api.get<ScmLogEntry[]>(`/api/workspaces/${workspaceId}/scm/log`),
				api.get<string[]>(`/api/workspaces/${workspaceId}/scm/branches`),
			]);
			setStatus(st);
			setLog(lg);
			setBranches(br);
		} catch (err) {
			setError(errorText(err));
		} finally {
			setLoading(false);
		}
	}, [workspaceId]);

	useEffect(() => {
		setSelected(null);
		setDiff("");
		setStatus(null);
		setLog([]);
		setBranches([]);
		setCommitView(null);
		setCommitMessage(null);
	}, [workspaceId]);

	useEffect(() => {
		void loadStatus();
	}, [loadStatus, refreshKey, tick]);

	const loadDiff = useCallback(
		async (target: { path: string; staged: boolean }) => {
			if (!workspaceId) return;
			setSelected(target);
			setDiffLoading(true);
			setTab("changes");
			try {
				const res = await api.get<ScmDiffResult>(
					`/api/workspaces/${workspaceId}/scm/diff?path=${encodeURIComponent(target.path)}&staged=${target.staged ? "1" : "0"}`,
				);
				setDiff(res.diff);
			} catch (err) {
				setDiff(`读取差异失败：${errorText(err)}`);
			} finally {
				setDiffLoading(false);
			}
		},
		[workspaceId],
	);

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
			if (selected && paths.includes(selected.path) && !selected.staged) {
				await loadDiff({ path: selected.path, staged: true });
			}
		});

	const unstage = (paths: string[]) =>
		runAction(`unstage-${paths.join(",")}`, async () => {
			await api.post(`/api/workspaces/${workspaceId}/scm/unstage`, { paths });
			if (selected && paths.includes(selected.path) && selected.staged) {
				await loadDiff({ path: selected.path, staged: false });
			}
		});

	const commit = () =>
		runAction("commit", async () => {
			const res = await api.post<{ message: string }>(`/api/workspaces/${workspaceId}/scm/commit`, { message: message.trim() });
			setCommitMessage(res.message);
			notify("提交成功", "ok");
			setMessage("");
			setSelected(null);
			setDiff("");
			setCommitView(null);
			setTick((t) => t + 1);
		});

	const checkout = (branch: string) =>
		runAction(`checkout-${branch}`, async () => {
			const res = await api.post<{ message: string }>(`/api/workspaces/${workspaceId}/scm/checkout`, { branch });
			notify(res.message || `已切换到 ${branch}`, "ok");
			setSelected(null);
			setDiff("");
			setCommitView(null);
			setTick((t) => t + 1);
		});

	const createBranch = () => {
		const name = window.prompt("新分支名称");
		if (!name || !name.trim()) return;
		void runAction("branch", async () => {
			const res = await api.post<{ message: string }>(`/api/workspaces/${workspaceId}/scm/branch`, { branch: name.trim() });
			notify(res.message || `已创建分支 ${name.trim()}`, "ok");
			setTick((t) => t + 1);
		});
	};

	const showCommit = async (entry: ScmLogEntry) => {
		setTab("history");
		setBusy(`show-${entry.hash}`);
		try {
			const res = await api.get<ScmDiffResult>(`/api/workspaces/${workspaceId}/scm/show?hash=${encodeURIComponent(entry.hash)}`);
			setCommitView({ hash: entry.hash, diff: res.diff });
		} catch (err) {
			notify(`读取提交失败：${errorText(err)}`, "error");
		} finally {
			setBusy(null);
		}
	};

	if (!workspace) {
		return (
			<Modal
				title={
					<span className="row" style={{ gap: 6 }}>
						<Icon name="git" size={14} /> Git / SCM
					</span>
				}
				onClose={onClose}
				size="xl"
				flushBody
			>
				<div className="files-placeholder">
					<Icon name="git" size={26} />
					<span>请先打开一个工作区（本地或远程 SSH 项目）</span>
				</div>
			</Modal>
		);
	}

	const staged = (status?.files ?? []).filter((f) => f.staged);
	const unstaged = (status?.files ?? []).filter((f) => f.unstaged || f.status === "??");
	const isRepo = Boolean(status?.isRepo);

	return (
		<Modal
			title={
				<span className="row" style={{ gap: 6 }}>
					<Icon name="git" size={14} /> Git / SCM
				</span>
			}
			meta={`${workspace.kind === "ssh" ? "SSH · " : ""}${workspace.name}`}
			onClose={onClose}
			size="xl"
			flushBody
		>
			<div className="files-layout">
				<div className="files-toolbar">
					{workspace.kind === "ssh" && <span className="badge accent">SSH</span>}
					<span
						className="mono"
						title={workspace.path}
						style={{ fontSize: 11.5, color: "var(--text-faint)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0, flex: 1 }}
					>
						{workspace.path}
					</span>
					<span className="spacer" />
					{isRepo && status && (
						<>
							<Dropdown
								direction="down"
								align="right"
								title="切换分支"
								trigger={
									<>
										<Icon name="git" size={12} />
										<span className="label">{status.branch || "HEAD"}</span>
										{(status.ahead > 0 || status.behind > 0) && (
											<span className="sub">
												{status.ahead > 0 ? `↑${status.ahead}` : ""}
												{status.behind > 0 ? `↓${status.behind}` : ""}
											</span>
										)}
									</>
								}
							>
								{(close) => (
									<>
										<div className="dropdown-label">本地分支</div>
										{branches.length === 0 && <div className="dropdown-label">（暂无分支）</div>}
										{branches.map((b) => (
											<button
												key={b}
												type="button"
												className={`dropdown-item ${b === status.branch ? "selected" : ""}`}
												onClick={() => {
													close();
													if (b !== status.branch) void checkout(b);
												}}
											>
												<span className="di-main">{b}</span>
												{b === status.branch && (
													<span className="di-check">
														<Icon name="check" size={12} />
													</span>
												)}
											</button>
										))}
										<button
											type="button"
											className="dropdown-item"
											onClick={() => {
												close();
												createBranch();
											}}
										>
											<span className="di-main">+ 新建分支…</span>
										</button>
									</>
								)}
							</Dropdown>
							<button type="button" className="btn sm" onClick={() => setTick((t) => t + 1)}>
								<Icon name="refresh" size={12} /> 刷新
							</button>
						</>
					)}
				</div>
				{error && <div className="error-banner">{error}</div>}
				{loading && !status && <div className="chat-loading">正在读取 Git 状态…</div>}
				{status && !isRepo && (
					<div className="panel-card">
						<div className="files-placeholder" style={{ padding: "40px 16px" }}>
							<Icon name="git" size={28} />
							<span>当前工作区不是 Git 仓库</span>
							<span className="faint" style={{ fontSize: 11.5 }}>
								{workspace.path}
							</span>
						</div>
					</div>
				)}
				{status && isRepo && (
					<div className="files-panes">
						<div className="scm-side">
							<div className="scm-commit-box">
								<div className="row" style={{ justifyContent: "space-between" }}>
									<span className="field-label">
										提交到 <span className="mono" style={{ color: "var(--text)" }}>{status.branch || "HEAD"}</span>
									</span>
									<span className="faint" style={{ fontSize: 11 }}>
										已暂存 {staged.length} · 未暂存 {unstaged.length}
									</span>
								</div>
								<textarea
									className="input"
									style={{ minHeight: 64 }}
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
									<button
										type="button"
										className="btn sm"
										disabled={staged.length === 0 || Boolean(busy)}
										onClick={() => void unstage([])}
										title="取消暂存全部"
									>
										全部取消暂存
									</button>
									<span className="spacer" />
									<button type="button" className="btn sm primary" disabled={!message.trim() || staged.length === 0 || busy === "commit"} onClick={() => void commit()}>
										<Icon name="check" size={12} /> {busy === "commit" ? "提交中…" : `提交（${staged.length}）`}
									</button>
								</div>
								{commitMessage && <div className="notice-info pre" style={{ fontSize: 11.5, padding: "6px 9px" }}>{commitMessage}</div>}
							</div>

							<div className="scm-section">
								<div className="scm-section-head">
									<span>暂存的更改</span>
									<span className="badge">{staged.length}</span>
									<span className="spacer" />
									<button type="button" className="btn sm ghost" title="取消暂存全部" disabled={staged.length === 0 || Boolean(busy)} onClick={() => void unstage([])}>
										<Icon name="minus" size={12} />
									</button>
								</div>
								{staged.length === 0 && <div className="scm-empty">没有已暂存的更改</div>}
								{staged.map((file) => (
									<div
										key={`s-${file.path}`}
										className={`file-row ${selected?.path === file.path && selected.staged ? "selected" : ""}`}
										onClick={() => void loadDiff({ path: file.path, staged: true })}
									>
										<span className="ico" style={{ color: STATUS_COLOR[file.status] ?? "var(--text-dim)", fontFamily: "var(--mono)", fontSize: 11, fontWeight: 700 }}>
											{file.status === "??" ? "U" : file.status}
										</span>
										<span className="fname" title={file.path}>
											{file.origPath ? `${file.origPath} → ${file.path}` : file.path}
										</span>
										<button
											type="button"
											className="icon-btn sm"
											title="取消暂存"
											onClick={(e) => {
												e.stopPropagation();
												void unstage([file.path]);
											}}
										>
											<Icon name="minus" size={12} />
										</button>
									</div>
								))}
							</div>

							<div className="scm-section">
								<div className="scm-section-head">
									<span>更改</span>
									<span className="badge">{unstaged.length}</span>
									<span className="spacer" />
									<button type="button" className="btn sm ghost" title="暂存全部更改" disabled={unstaged.length === 0 || Boolean(busy)} onClick={() => void stage([])}>
										<Icon name="plus" size={12} />
									</button>
								</div>
								{unstaged.length === 0 && <div className="scm-empty">工作区干净，没有未暂存的更改</div>}
								{unstaged.map((file) => (
									<div
										key={`u-${file.path}`}
										className={`file-row ${selected?.path === file.path && !selected.staged ? "selected" : ""}`}
										onClick={() => void loadDiff({ path: file.path, staged: false })}
									>
										<span className="ico" style={{ color: STATUS_COLOR[file.status] ?? "var(--text-dim)", fontFamily: "var(--mono)", fontSize: 11, fontWeight: 700 }}>
											{file.status === "??" ? "U" : file.status}
										</span>
										<span className="fname" title={file.path}>
											{file.path}
										</span>
										<span className="fmeta">{statusTitle(file)}</span>
										<button
											type="button"
											className="icon-btn sm"
											title="暂存"
											onClick={(e) => {
												e.stopPropagation();
												void stage([file.path]);
											}}
										>
											<Icon name="plus" size={12} />
										</button>
									</div>
								))}
							</div>
						</div>

						<div className="files-editor-pane">
							<div className="files-editor-head">
								<div className="tabs">
									<button type="button" className={`tab ${tab === "changes" ? "active" : ""}`} onClick={() => setTab("changes")}>
										更改
									</button>
									<button type="button" className={`tab ${tab === "history" ? "active" : ""}`} onClick={() => setTab("history")}>
										历史（{log.length}）
									</button>
								</div>
								<span className="fpath">
									{tab === "changes"
										? selected
											? `${selected.path}${selected.staged ? "（已暂存）" : ""}`
											: "选择左侧文件查看差异"
										: commitView
											? `提交 ${commitView.hash.slice(0, 8)}`
											: "选择一条提交查看详情"}
								</span>
							</div>
							<div className="files-editor-body">
								{tab === "changes" && diffLoading && <div className="files-placeholder">正在读取差异…</div>}
								{tab === "changes" && !diffLoading && (
									<DiffView text={diff} emptyText={selected ? "没有差异（可能是空文件或仅权限变化）" : "选择左侧文件查看差异"} />
								)}
								{tab === "history" && commitView && (
									<div style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
										<div className="row" style={{ padding: "6px 12px", borderBottom: "1px solid var(--border-soft)" }}>
											<button type="button" className="btn sm" onClick={() => setCommitView(null)}>
												<Icon name="chevron-left" size={12} /> 返回提交列表
											</button>
										</div>
										<DiffView text={commitView.diff} />
									</div>
								)}
								{tab === "history" && !commitView && (
									<div style={{ display: "flex", flexDirection: "column" }}>
										{log.length === 0 && <div className="files-placeholder">还没有任何提交</div>}
										{log.map((entry) => (
											<button
												key={entry.hash}
												type="button"
												className="commit-row"
												title={`${entry.hash}\n${entry.subject}`}
												onClick={() => void showCommit(entry)}
											>
												<span className="commit-hash mono">{entry.shortHash}</span>
												<span className="commit-subject">{entry.subject}</span>
												<span className="commit-meta">
													{entry.author} · {entry.date}
												</span>
											</button>
										))}
									</div>
								)}
							</div>
						</div>
					</div>
				)}
			</div>
		</Modal>
	);
}
