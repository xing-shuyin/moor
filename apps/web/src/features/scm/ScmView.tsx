import { useCallback, useEffect, useMemo, useState, type SyntheticEvent } from "react";
import type {
	ScmCommitDetail,
	ScmDiffResult,
	ScmFileChange,
	ScmLogEntry,
	ScmStashEntry,
	ScmStatus,
	ScmSyncResult,
	Workspace,
} from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { buildSplitRows, computeGraph, type GraphRow } from "./diff-utils";

export interface ScmViewProps {
	workspace: Workspace | undefined;
	refreshKey?: number;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	onClose: () => void;
}

export interface HunkDiffViewProps {
	text: string;
	emptyText?: string;
	/** When provided, hunk headers get inline stage/unstage/discard buttons. */
	hunkActions?: { staged: boolean; onAction: (hunkIndex: number, action: "stage" | "unstage" | "discard") => void };
}

function SplitDiff({ text }: { text: string }) {
	const rows = useMemo(() => buildSplitRows(text), [text]);
	return (
		<div className="diff-split">
			{rows.map((row, i) => {
				if (row.kind === "full") {
					return (
						<div key={i} className={`diff-line ${row.cls}`}>
							{row.text || " "}
						</div>
					);
				}
				return (
					<div key={i} className="diff-split-row">
						<div className={`diff-split-cell ${row.left ? row.left.cls : "diff-split-empty"}`}>{row.left ? row.left.text : ""}</div>
						<div className={`diff-split-cell ${row.right ? row.right.cls : "diff-split-empty"}`}>{row.right ? row.right.text : ""}</div>
					</div>
				);
			})}
		</div>
	);
}

export function DiffView({ text, emptyText, hunkActions }: HunkDiffViewProps) {
	const [mode, setMode] = useState<"unified" | "split">("unified");
	const canSplit = !hunkActions && text.trim().length > 0;
	if (!text.trim()) {
		return <div className="files-placeholder">{emptyText ?? "选择左侧文件查看差异"}</div>;
	}
	if (mode === "split" && canSplit) {
		return (
			<div className="diff-wrap">
				<div className="diff-mode-toggle">
					<button type="button" className="btn sm ghost" onClick={() => setMode("unified")}>统一视图</button>
					<button type="button" className="btn sm primary" onClick={() => setMode("split")}>并排对比</button>
				</div>
				<SplitDiff text={text} />
			</div>
		);
	}
	let hunkIndex = 0;
	return (
		<div className="diff-wrap">
			{canSplit && (
				<div className="diff-mode-toggle">
					<button type="button" className="btn sm primary" onClick={() => setMode("unified")}>统一视图</button>
					<button type="button" className="btn sm ghost" onClick={() => setMode("split")}>并排对比</button>
				</div>
			)}
			<div className="diff-view">
				{text.split("\n").map((line, i) => {
					if (line.startsWith("@@") && hunkActions) {
						const idx = hunkIndex++;
						const { staged, onAction } = hunkActions;
						return (
							<div key={i} className="diff-line diff-hunk diff-hunk-interactive">
								<span className="mono">{line}</span>
								<span className="diff-hunk-btns">
									{staged ? (
										<button type="button" className="btn sm ghost" onClick={() => onAction(idx, "unstage")}>取消暂存此块</button>
									) : (
										<button type="button" className="btn sm ghost" onClick={() => onAction(idx, "stage")}>暂存此块</button>
									)}
									{!staged && (
										<button type="button" className="btn sm ghost danger-text" onClick={() => onAction(idx, "discard")}>丢弃此块</button>
									)}
								</span>
							</div>
						);
					}
					let cls = "";
					if (line.startsWith("+++") || line.startsWith("---")) cls = "diff-meta";
					else if (line.startsWith("@@")) cls = "diff-hunk";
					else if (line.startsWith("+")) cls = "diff-add";
					else if (line.startsWith("-")) cls = "diff-del";
					else if (line.startsWith("diff ") || line.startsWith("index ")) cls = "diff-meta";
					return (
						<div key={i} className={`diff-line ${cls}`}>
							{line || " "}
						</div>
					);
				})}
			</div>
		</div>
	);
}

type CommitSelection = { hash: string; subject: string; filePath?: string };

const PAGE_SIZE = 30;

function GraphCell({ row }: { row: GraphRow }) {
	const step = 10;
	const w = Math.max(row.width, 1) * step;
	const x = row.lane * step + step / 2;
	return (
		<svg className="commit-graph" width={w} height={34} viewBox={`0 0 ${w} 34`} aria-hidden="true">
			{Array.from({ length: Math.max(row.width, 1) }).map((_, i) => (
				<line key={i} x1={i * step + step / 2} y1="0" x2={i * step + step / 2} y2="34" className="graph-line" />
			))}
			<circle cx={x} cy="17" r="3.2" className={`graph-dot lane-${row.lane % 4}`} />
		</svg>
	);
}

export function ScmView({ workspace, refreshKey, notify, onClose }: ScmViewProps) {
	const workspaceId = workspace?.id ?? "";
	const [status, setStatus] = useState<ScmStatus | null>(null);
	const [branches, setBranches] = useState<string[]>([]);
	const [remoteBranches, setRemoteBranches] = useState<string[]>([]);
	const [stashes, setStashes] = useState<ScmStashEntry[]>([]);
	const [showStashForm, setShowStashForm] = useState(false);
	const [stashMessage, setStashMessage] = useState("");
	const [stashIncludeUntracked, setStashIncludeUntracked] = useState(false);
	const [showMergeForm, setShowMergeForm] = useState(false);
	const [mergeTarget, setMergeTarget] = useState("");
	const [tab, setTab] = useState<"changes" | "history">("changes");
	const [selected, setSelected] = useState<{ path: string; staged: boolean } | null>(null);
	const [diff, setDiff] = useState("");
	const [diffLoading, setDiffLoading] = useState(false);

	const [logEntries, setLogEntries] = useState<ScmLogEntry[]>([]);
	const [logHasMore, setLogHasMore] = useState(false);
	const [logQuery, setLogQuery] = useState("");
	const [logSearchInput, setLogSearchInput] = useState("");
	const [loadingLog, setLoadingLog] = useState(false);
	const [loadingMoreLog, setLoadingMoreLog] = useState(false);

	const [commitView, setCommitView] = useState<CommitSelection | null>(null);
	const [commitDetail, setCommitDetail] = useState<ScmCommitDetail | null>(null);
	const [commitFileDiff, setCommitFileDiff] = useState("");
	const [loadingCommit, setLoadingCommit] = useState(false);

	const [message, setMessage] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [newBranch, setNewBranch] = useState("");
	const [showBranchForm, setShowBranchForm] = useState(false);
	const [syncOutput, setSyncOutput] = useState<string | null>(null);
	const [tick, setTick] = useState(0);

	const refresh = useCallback(async () => {
		if (!workspaceId) return;
		try {
			const [st, br, rbr, stashes] = await Promise.all([
				api.get<ScmStatus>(`/api/workspaces/${workspaceId}/scm/status`),
				api.get<string[]>(`/api/workspaces/${workspaceId}/scm/branches`),
				api.get<string[]>(`/api/workspaces/${workspaceId}/scm/remote-branches`),
				api.get<ScmStashEntry[]>(`/api/workspaces/${workspaceId}/scm/stash`),
			]);
			setStatus(st);
			setBranches(br);
			setRemoteBranches(rbr);
			setStashes(stashes);
		} catch (err) {
			notify(errorText(err), "error");
		}
	}, [workspaceId, notify]);

	const loadLog = useCallback(async (reset: boolean, query: string, currentCount: number) => {
		if (!workspaceId) return;
		if (reset) setLoadingLog(true);
		else setLoadingMoreLog(true);
		try {
			const skip = reset ? 0 : currentCount;
			const params = new URLSearchParams({ limit: String(PAGE_SIZE), skip: String(skip) });
			if (query.trim()) params.set("q", query.trim());
			const page = await api.get<{ entries: ScmLogEntry[]; hasMore: boolean }>(
				`/api/workspaces/${workspaceId}/scm/log?${params.toString()}`,
			);
			setLogEntries((prev) => (reset ? page.entries : [...prev, ...page.entries]));
			setLogHasMore(page.hasMore);
		} catch (err) {
			notify(errorText(err), "error");
		} finally {
			setLoadingLog(false);
			setLoadingMoreLog(false);
		}
	}, [workspaceId, notify]);

	useEffect(() => {
		void refresh();
	}, [refresh, refreshKey, tick]);

	useEffect(() => {
		if (tab === "history") void loadLog(true, logQuery, 0);
	}, [tab, logQuery, refreshKey, tick, loadLog]);

	const loadDiff = useCallback(async (target: { path: string; staged: boolean } | null) => {
		if (!target || !workspaceId) {
			setDiff("");
			return;
		}
		setDiffLoading(true);
		try {
			const res = await api.get<ScmDiffResult>(
				`/api/workspaces/${workspaceId}/scm/diff?path=${encodeURIComponent(target.path)}&staged=${target.staged ? "1" : "0"}`,
			);
			setDiff(res.diff);
		} catch (err) {
			setDiff("");
			notify(errorText(err), "error");
		} finally {
			setDiffLoading(false);
		}
	}, [workspaceId, notify]);

	const conflictPaths = useMemo(() => new Set(status?.conflicts ?? []), [status]);
	const conflicted = (status?.files ?? []).filter((f) => conflictPaths.has(f.path));
	const staged = (status?.files ?? []).filter((f) => f.staged && !conflictPaths.has(f.path));
	const unstaged = (status?.files ?? []).filter((f) => (f.unstaged || f.status === "??") && !conflictPaths.has(f.path));
	const graphRows = useMemo(() => computeGraph(logEntries), [logEntries]);

	useEffect(() => {
		if (tab !== "changes" || !status?.isRepo) return;
		if (selected) {
			void loadDiff(selected);
			return;
		}
		const first = unstaged[0] ?? staged[0];
		if (first) {
			setSelected({ path: first.path, staged: first.staged && !first.unstaged });
		} else {
			setDiff("");
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [selected, status, tab, loadDiff]);

	useEffect(() => {
		if (!commitView || !workspaceId) {
			setCommitDetail(null);
			return;
		}
		let cancelled = false;
		setLoadingCommit(true);
		const run = async () => {
			try {
				const detail = commitDetail?.hash === commitView.hash
					? commitDetail
					: await api.get<ScmCommitDetail>(`/api/workspaces/${workspaceId}/scm/commit?hash=${encodeURIComponent(commitView.hash)}`);
				if (cancelled) return;
				setCommitDetail(detail);
				if (commitView.filePath) {
					const fileRes = await api.get<ScmDiffResult>(
						`/api/workspaces/${workspaceId}/scm/commit/file?hash=${encodeURIComponent(commitView.hash)}&path=${encodeURIComponent(commitView.filePath)}`,
					);
					if (!cancelled) setCommitFileDiff(fileRes.diff);
				}
			} catch (err) {
				if (!cancelled) notify(errorText(err), "error");
			} finally {
				if (!cancelled) setLoadingCommit(false);
			}
		};
		void run();
		return () => { cancelled = true; };
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [commitView, workspaceId, notify]);

	if (!workspace) {
		return (
			<Modal title={<span className="row" style={{ gap: 6 }}><Icon name="git" size={14} /> Git / SCM</span>} onClose={onClose} size="xl" flushBody>
				<div className="files-placeholder">
					<Icon name="git" size={26} />
					<span>请先打开一个工作区（本地或远程 SSH 项目）</span>
				</div>
			</Modal>
		);
	}

	const post = (suffix: string, body: unknown) => api.post<{ ok: boolean; message: string }>(
		`/api/workspaces/${workspaceId}/scm/${suffix}`,
		body,
	);

	const runAction = async (key: string, label: string, fn: () => Promise<{ message?: string }>) => {
		setBusy(key);
		try {
			const res = await fn();
			if (res.message) notify(res.message, "ok");
			setSelected(null);
			setTick((t) => t + 1);
		} catch (err) {
			notify(`${label}失败：${errorText(err)}`, "error");
		} finally {
			setBusy(null);
		}
	};

	const doSync = async (kind: "fetch" | "pull" | "push") => {
		setBusy(kind);
		try {
			const body = kind === "fetch" && status?.remote ? { remote: status.remote } : {};
			const res = await api.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/${kind}`, body);
			setStatus(res.status);
			setSyncOutput(res.output || `${kind.toUpperCase()} 完成（无额外输出）`);
			setTick((t) => t + 1);
			notify(kind === "fetch" ? "Fetch 完成" : kind === "pull" ? "Pull 完成" : "Push 完成", "ok");
		} catch (err) {
			notify(`${kind.toUpperCase()} 失败：${errorText(err)}`, "error");
		} finally {
			setBusy(null);
		}
	};

	const commit = () => {
		if (!message.trim()) return;
		void runAction("commit", "提交", async () => {
			const r = await post("commit", { message: message.trim() });
			setMessage("");
			return r;
		});
	};

	const discardOne = (file: ScmFileChange) => {
		if (!window.confirm(`确定丢弃「${file.path}」的更改？\n未跟踪文件将从磁盘删除，此操作不可恢复。`)) return;
		void runAction("discard", "丢弃更改", () => post("discard", { paths: [file.path] }));
	};

	const discardAll = () => {
		if (!window.confirm("确定丢弃所有未暂存更改并清理未跟踪文件？此操作不可恢复。")) return;
		void runAction("discard-all", "丢弃全部更改", () => post("discard", { paths: [] }));
	};

	const initRepo = () => {
		void runAction("init", "初始化仓库", async () => {
			const st = await api.post<ScmStatus>(`/api/workspaces/${workspaceId}/scm/init`, {});
			return { message: `已初始化 Git 仓库（分支 ${st.branch || "默认分支"}）` };
		});
	};

	const createBranch = (e: SyntheticEvent) => {
		e.preventDefault();
		const name = newBranch.trim();
		if (!name) return;
		void runAction("branch", "创建分支", async () => {
			const r = await post("branch", { branch: name });
			setNewBranch("");
			setShowBranchForm(false);
			return r;
		});
	};

	const doMerge = (mode: "merge" | "rebase") => {
		const target = mergeTarget.trim();
		if (!target) return;
		setBusy(mode);
		api.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/${mode}`, { branch: target })
			.then((res) => {
				setStatus(res.status);
				setSyncOutput(res.output || (res.status.operation ? "出现冲突，请解决后继续" : mode === "merge" ? "合并完成" : "Rebase 完成"));
				setShowMergeForm(false);
				setTick((t) => t + 1);
				notify(
					res.status.operation ? "存在冲突，请解决冲突文件后继续" : mode === "merge" ? "合并完成" : "Rebase 完成",
					res.status.operation ? "info" : "ok",
				);
			})
			.catch((err) => notify(`${mode === "merge" ? "合并" : "Rebase"}失败：${errorText(err)}`, "error"))
			.finally(() => setBusy(null));
	};

	const resolveConflict = (filePath: string, resolution: "ours" | "theirs" | "mark") => {
		void runAction(`resolve-${resolution}`, "解决冲突", () => post("resolve", { path: filePath, resolution }));
	};

	const continueRebase = () => {
		setBusy("rebase-continue");
		api.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/rebase/continue`, {})
			.then((res) => {
				setStatus(res.status);
				setSyncOutput(res.output || "Rebase 已推进");
				setTick((t) => t + 1);
				notify(res.status.operation ? "仍有冲突需要解决" : "Rebase 完成", res.status.operation ? "info" : "ok");
			})
			.catch((err) => notify(`继续 Rebase 失败：${errorText(err)}`, "error"))
			.finally(() => setBusy(null));
	};

	const skipRebaseStep = () => {
		setBusy("rebase-skip");
		api.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/rebase/skip`, {})
			.then((res) => {
				setStatus(res.status);
				setSyncOutput(res.output || "已跳过当前提交");
				setTick((t) => t + 1);
			})
			.catch((err) => notify(`跳过提交失败：${errorText(err)}`, "error"))
			.finally(() => setBusy(null));
	};

	const abortOperation = () => {
		const op = status?.operation;
		if (!op) return;
		const tip = op === "rebase" ? "确定中止 Rebase 并回到 Rebase 前的状态？" : `确定中止 ${op}？`;
		if (!window.confirm(tip)) return;
		const suffix = op === "rebase" ? "rebase/abort" : "merge/abort";
		void runAction("op-abort", "中止操作", async () => {
			const res = await api.post<{ ok: boolean; message: string; status: ScmStatus }>(`/api/workspaces/${workspaceId}/scm/${suffix}`, {});
			setStatus(res.status);
			setTick((t) => t + 1);
			return res;
		});
	};

	const isRepo = Boolean(status?.isRepo);

	return (
		<Modal
			title={<span className="row" style={{ gap: 6 }}><Icon name="git" size={14} /> Git / SCM</span>}
			meta={`${workspace.kind === "ssh" ? "SSH · " : ""}${workspace.name}`}
			onClose={onClose}
			size="xl"
			flushBody
		>
			<div className="scm-modal-layout">
				<div className="files-toolbar">
					{workspace.kind === "ssh" && <span className="badge accent">SSH</span>}
					<span className="mono" title={workspace.path} style={{ fontSize: 11.5, color: "var(--text-faint)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
						{workspace.path}
					</span>
					<span className="spacer" />
					{isRepo && status && (
						<>
							<button type="button" className="btn sm" disabled={Boolean(busy)} data-tip="git fetch --prune" onClick={() => void doSync("fetch")}>
								{busy === "fetch" ? "Fetch…" : "Fetch"}
							</button>
							<button type="button" className="btn sm" disabled={Boolean(busy) || !status.hasCommits} title={status.upstream ? "git pull --ff-only" : `git pull --ff-only ${status.remote || "origin"} ${status.branch}`} onClick={() => void doSync("pull")}>
								{busy === "pull" ? "Pull…" : "Pull"}
							</button>
							<button type="button" className="btn sm" disabled={Boolean(busy) || !status.hasCommits} title={status.upstream ? "git push" : "git push -u（发布当前分支）"} onClick={() => void doSync("push")}>
								<Icon name="upload" size={12} /> {busy === "push" ? "Push…" : status.upstream ? "Push" : "发布分支"}
							</button>
						</>
					)}
					<button type="button" className="btn sm" onClick={() => setTick((t) => t + 1)}>
						<Icon name="refresh" size={12} /> 刷新
					</button>
				</div>

				{status && !isRepo && (
					<div className="files-placeholder" style={{ gap: 12, padding: "40px 16px" }}>
						<Icon name="git" size={28} />
						<span>当前工作区还不是 Git 仓库</span>
						<button type="button" className="btn primary sm" disabled={busy === "init"} onClick={initRepo}>
							{busy === "init" ? "初始化中…" : "初始化仓库 (git init)"}
						</button>
					</div>
				)}

				{isRepo && status && (
					<>
						<div className="scm-branch-strip">
							<span className="row" style={{ gap: 5, fontSize: 12 }}>
								<Icon name="git" size={12} />
								<strong className="mono">{status.branch || "detached"}</strong>
							</span>
							{status.upstream && (
								<span className="faint" style={{ fontSize: 11 }}>
									上游 {status.upstream}
									{status.ahead > 0 ? ` · ↑${status.ahead}` : ""}
									{status.behind > 0 ? ` · ↓${status.behind}` : ""}
									{status.ahead === 0 && status.behind === 0 ? " · 已同步" : ""}
								</span>
							)}
							<span style={{ width: 10 }} />
							<select
								className="input scm-branch-select"
								value={branches.includes(status.branch) ? status.branch : ""}
								disabled={Boolean(busy)}
								onChange={(e) => {
									const val = e.target.value;
									if (!val || val === status.branch) return;
									if (val.startsWith("remote:")) {
										const rb = val.slice("remote:".length);
										void runAction("checkout-remote", "检出远程分支", () => post("checkout-remote", { branch: rb }));
									} else {
										void runAction("checkout", "切换分支", () => post("checkout", { branch: val }));
									}
								}}
							>
								{!branches.includes(status.branch) && <option value="">{status.branch || "HEAD"}</option>}
								{branches.map((b) => <option key={b} value={b}>{b}</option>)}
								{remoteBranches.filter((rb) => !branches.includes(rb.slice(rb.indexOf("/") + 1))).length > 0 && (
									<optgroup label="远程分支（检出后自动建立跟踪）">
										{remoteBranches
											.filter((rb) => !branches.includes(rb.slice(rb.indexOf("/") + 1)))
											.map((rb) => <option key={rb} value={`remote:${rb}`}>{rb}</option>)}
									</optgroup>
								)}
							</select>
							<button
								type="button"
								className="btn sm ghost"
								onClick={() => void runAction("fetch", "Fetch", async () => {
									const res = await api.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/fetch`, status.remote ? { remote: status.remote } : {});
									setSyncOutput(res.output || "Fetch 完成");
									return { message: "Fetch 完成（已更新远程分支列表）" };
								})}
								disabled={Boolean(busy)}
								data-tip="获取远端最新分支引用"
							>
								获取分支
							</button>
							<button type="button" className="btn sm ghost" onClick={() => setShowBranchForm((v) => !v)}>
								<Icon name="plus" size={11} /> 新建分支
							</button>
							{showBranchForm && (
								<form className="row" style={{ gap: 6 }} onSubmit={createBranch}>
									<input className="input" style={{ height: 26, fontSize: 12 }} value={newBranch} onChange={(e) => setNewBranch(e.target.value)} placeholder="feature/xxx" autoFocus />
									<button type="submit" className="btn sm primary" disabled={Boolean(busy) || !newBranch.trim()}>创建并切换</button>
								</form>
							)}
							<button
								type="button"
								className="btn sm ghost"
								disabled={Boolean(busy) || !status.hasCommits || Boolean(status.operation)}
								title="合并其他分支到当前分支，或把当前分支变基到其他分支"
								onClick={() => setShowMergeForm((v) => !v)}
							>
								<Icon name="git" size={11} /> 合并 / 变基
							</button>
							{showMergeForm && (
								<form className="row" style={{ gap: 6 }} onSubmit={(e) => { e.preventDefault(); doMerge("merge"); }}>
									<select
										className="input scm-branch-select"
										value={mergeTarget}
										onChange={(e) => setMergeTarget(e.target.value)}
										autoFocus
									>
										<option value="">选择目标分支…</option>
										{branches.filter((b) => b !== status.branch).map((b) => <option key={b} value={b}>{b}</option>)}
										{remoteBranches.map((rb) => <option key={`r-${rb}`} value={rb}>{rb}</option>)}
									</select>
									<button type="submit" className="btn sm primary" disabled={Boolean(busy) || !mergeTarget}>合并到当前</button>
									<button type="button" className="btn sm" disabled={Boolean(busy) || !mergeTarget} onClick={() => doMerge("rebase")}>变基到该分支</button>
								</form>
							)}
							<span className="spacer" />
							<div className="scm-tabs">
								<button type="button" className={`btn sm ${tab === "changes" ? "primary" : "ghost"}`} onClick={() => setTab("changes")}>
									更改 ({status.files.length})
								</button>
								<button type="button" className={`btn sm ${tab === "history" ? "primary" : "ghost"}`} onClick={() => setTab("history")}>
									提交历史
								</button>
							</div>
						</div>

						{status.operation && (
							<div className="scm-op-banner">
								<Icon name="alert" size={14} />
								<div className="scm-op-text">
									<strong>
										{status.operation === "merge"
											? "正在合并 (merge) 中"
											: status.operation === "rebase"
												? "正在变基 (rebase) 中"
												: status.operation === "cherry-pick"
													? "正在 cherry-pick 中"
													: "正在 revert 中"}
									</strong>
									<span>
										{status.conflicts.length > 0
											? `还有 ${status.conflicts.length} 个冲突文件未解决`
											: status.operation === "merge"
												? "冲突已全部解决，填写提交信息后点击提交即可完成合并"
												: "冲突已全部解决，点击「继续」推进操作"}
									</span>
								</div>
								<span className="spacer" />
								{status.operation === "rebase" && (
									<>
										<button type="button" className="btn sm primary" disabled={Boolean(busy) || status.conflicts.length > 0} onClick={continueRebase}>
											继续 Rebase
										</button>
										<button type="button" className="btn sm" disabled={Boolean(busy)} onClick={skipRebaseStep}>
											跳过此提交
										</button>
									</>
								)}
								<button type="button" className="btn sm" disabled={Boolean(busy)} onClick={abortOperation}>
									中止 {status.operation}
								</button>
							</div>
						)}

						{syncOutput !== null && (
							<div className="scm-sync-banner">
								<pre>{syncOutput}</pre>
								<button type="button" className="btn sm ghost" onClick={() => setSyncOutput(null)}>关闭</button>
							</div>
						)}

						{tab === "changes" && (
							<div className="files-body" style={{ flex: 1, minHeight: 0 }}>
								<div className="scm-side">
									<div className="scm-commit-box">
										<textarea
											className="input"
											value={message}
											onChange={(e) => setMessage(e.target.value)}
											placeholder="提交信息（Ctrl+Enter 提交已暂存更改）"
											style={{ minHeight: 64, fontSize: 12 }}
											onKeyDown={(e) => {
												if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && message.trim() && staged.length > 0) {
													e.preventDefault();
													commit();
												}
											}}
										/>
										<div className="row" style={{ gap: 6 }}>
											<button type="button" className="btn sm primary" disabled={Boolean(busy) || staged.length === 0 || !message.trim()} onClick={commit}>
												<Icon name="check" size={12} /> 提交 ({staged.length})
											</button>
											<span className="spacer" />
											{unstaged.length > 0 && (
												<button type="button" className="btn sm ghost" disabled={Boolean(busy)} onClick={() => void runAction("stage-all", "暂存全部", () => post("stage", { paths: [] }))}>
													全部暂存
												</button>
											)}
										</div>
									</div>

									{conflicted.length > 0 && (
										<div className="scm-section scm-conflict-section">
											<div className="scm-section-head">
												<span className="danger-text">冲突文件</span>
												<span className="badge danger">{conflicted.length}</span>
											</div>
											{conflicted.map((f) => (
												<div
													key={`c-${f.path}`}
													className={`file-row git-file-row ${selected?.path === f.path ? "active" : ""}`}
													onClick={() => setSelected({ path: f.path, staged: false })}
												>
													<span className="ico mono" style={{ fontSize: 11, fontWeight: 700, color: "var(--red)" }}>U</span>
													<span className="fname" title={f.path}>{f.path}</span>
													<button type="button" className="btn sm ghost" data-tip="采用当前分支版本" onClick={(e) => { e.stopPropagation(); resolveConflict(f.path, "ours"); }}>
														当前
													</button>
													<button type="button" className="btn sm ghost" data-tip="采用传入分支版本 (theirs)" onClick={(e) => { e.stopPropagation(); resolveConflict(f.path, "theirs"); }}>
														传入
													</button>
													<button type="button" className="btn sm ghost" data-tip="手工改完后标记为已解决 (git add)" onClick={(e) => { e.stopPropagation(); resolveConflict(f.path, "mark"); }}>
														已解决
													</button>
												</div>
											))}
										</div>
									)}

									<div className="scm-section">
										<div className="scm-section-head">
											<span>暂存的更改</span>
											<span className="badge">{staged.length}</span>
											<span className="spacer" />
											<button type="button" className="icon-btn sm" title="全部取消暂存" disabled={staged.length === 0 || Boolean(busy)} onClick={() => void runAction("unstage-all", "取消暂存", () => post("unstage", { paths: [] }))}>
												<Icon name="minus" size={12} />
											</button>
										</div>
										{staged.map((f) => (
											<ScmFileLine
												key={`s-${f.path}`}
												file={f}
												selected={selected?.path === f.path}
												onSelect={() => setSelected({ path: f.path, staged: true })}
												primaryIcon="minus"
												primaryTip="取消暂存"
												onPrimary={() => void runAction("unstage", "取消暂存", () => post("unstage", { paths: [f.path] }))}
											/>
										))}
										{staged.length === 0 && <div className="scm-empty">没有已暂存的更改</div>}
									</div>

									<div className="scm-section">
										<div className="scm-section-head">
											<span>更改</span>
											<span className="badge">{unstaged.length}</span>
											<span className="spacer" />
											{unstaged.length > 0 && (
												<button type="button" className="btn sm ghost danger-text" disabled={Boolean(busy)} title="丢弃所有未暂存更改" onClick={discardAll}>
													全部丢弃
												</button>
											)}
										</div>
										{unstaged.map((f) => (
											<ScmFileLine
												key={`u-${f.path}`}
												file={f}
												selected={selected?.path === f.path}
												onSelect={() => setSelected({ path: f.path, staged: false })}
												primaryIcon="plus"
												primaryTip="暂存此文件"
												onPrimary={() => void runAction("stage", "暂存", () => post("stage", { paths: [f.path] }))}
												onDiscard={() => discardOne(f)}
											/>
										))}
										{status.files.length === 0 && <div className="scm-empty">工作区干净，没有更改</div>}
									</div>

									<div className="scm-section">
										<div className="scm-section-head">
											<span>Stash 暂存架</span>
											<span className="badge">{stashes.length}</span>
											<span className="spacer" />
											<button type="button" className="icon-btn sm" title="保存当前更改到 Stash" aria-label="保存到 Stash" disabled={Boolean(busy) || status.files.length === 0} onClick={() => setShowStashForm((v) => !v)}>
												<Icon name="plus" size={12} />
											</button>
										</div>
										{showStashForm && (
											<form className="scm-stash-form" onSubmit={(e) => {
												e.preventDefault();
												void runAction("stash-push", "保存 Stash", async () => {
													const r = await post("stash", { message: stashMessage.trim() || undefined, includeUntracked: stashIncludeUntracked });
													setStashMessage("");
													setShowStashForm(false);
													return r;
												});
											}}>
												<input className="input" style={{ height: 26, fontSize: 12 }} value={stashMessage} onChange={(e) => setStashMessage(e.target.value)} placeholder="备注（可选）" />
												<label className="row" style={{ fontSize: 11, gap: 4, whiteSpace: "nowrap" }}>
													<input type="checkbox" checked={stashIncludeUntracked} onChange={(e) => setStashIncludeUntracked(e.target.checked)} /> 含未跟踪文件
												</label>
												<button type="submit" className="btn sm primary" disabled={Boolean(busy)}>保存</button>
											</form>
										)}
										{stashes.map((s) => (
											<div key={s.ref} className="scm-stash-row" title={`${s.ref} · ${s.hash.slice(0, 8)}\n${s.subject}`}>
												<span className="mono" style={{ fontSize: 10.5, color: "var(--accent)", flexShrink: 0 }}>{s.ref.replace("stash@", "")}</span>
												<span className="fname">{s.subject.replace(/^WIP on [^:]*: |^On [^:]*: /, "")}</span>
												<button type="button" className="icon-btn sm" title="Pop（应用并删除）" aria-label={`弹出 ${s.ref}`} disabled={Boolean(busy)} onClick={() => void runAction("stash-pop", "弹出 Stash", () => post("stash/pop", { ref: s.ref }))}>
													<Icon name="arrow-down" size={12} />
												</button>
												<button type="button" className="icon-btn sm" title="Drop（丢弃此 stash）" aria-label={`删除 ${s.ref}`} disabled={Boolean(busy)} onClick={() => {
													if (window.confirm(`确定丢弃 ${s.ref}？`)) void runAction("stash-drop", "删除 Stash", () => post("stash/drop", { ref: s.ref }));
												}}>
													<Icon name="x" size={12} />
												</button>
											</div>
										))}
										{stashes.length === 0 && !showStashForm && <div className="scm-empty">暂无 stash</div>}
									</div>
								</div>
								<div className="files-preview" style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
									<div className="files-preview-head mono">
										{selected ? `${selected.path}（${selected.staged ? "已暂存" : "未暂存"}）` : "差异预览"}
									</div>
									<div className="diff-scroll" style={{ maxHeight: "none" }}>
										{diffLoading ? (
											<div className="files-placeholder">正在读取差异…</div>
										) : (
											<DiffView
												text={diff}
												hunkActions={selected ? {
													staged: selected.staged,
													onAction: (hunkIndex, action) => void runAction(`hunk-${hunkIndex}`, "应用补丁块", () => post("hunk", {
														path: selected.path,
														staged: selected.staged,
														hunkIndex,
														action,
													})),
												} : undefined}
											/>
										)}
									</div>
								</div>
							</div>
						)}

						{tab === "history" && (
							<div className="files-body" style={{ flex: 1, minHeight: 0 }}>
								<div className="scm-side" style={{ width: 380 }}>
									<form className="scm-log-search" onSubmit={(e) => { e.preventDefault(); setLogQuery(logSearchInput); }}>
										<input className="input" style={{ height: 26, fontSize: 12 }} value={logSearchInput} onChange={(e) => setLogSearchInput(e.target.value)} placeholder="按提交说明搜索…" />
										<button type="submit" className="btn sm">搜索</button>
										{logQuery && <button type="button" className="btn sm ghost" onClick={() => { setLogSearchInput(""); setLogQuery(""); }}>清除</button>}
									</form>
									{loadingLog ? (
										<div className="scm-empty">正在加载提交历史…</div>
									) : logEntries.length === 0 ? (
										<div className="scm-empty">{status.hasCommits ? "没有匹配的提交" : "还没有任何提交"}</div>
									) : (
										<>
											{logEntries.map((entry, idx) => (
												<button
													key={entry.hash}
													type="button"
													className={`commit-row ${commitView?.hash === entry.hash ? "selected" : ""}`}
													title={`${entry.hash}\n${entry.subject}`}
													onClick={() => setCommitView({ hash: entry.hash, subject: entry.subject })}
												>
													<GraphCell row={graphRows[idx] ?? { lane: 0, width: 1 }} />
													<span className="commit-hash mono">{entry.shortHash}</span>
													<span className="commit-subject">
														{entry.refs.split(",").map((r) => r.trim()).filter(Boolean).map((ref) => (
															<span key={ref} className={`commit-ref ${ref.startsWith("HEAD") ? "head" : ref.startsWith("tag:") ? "tag" : "branch"}`}>
																{ref.replace(/^tag: /, "tag ")}
															</span>
														))}
														{entry.subject}
													</span>
													<span className="commit-meta">{entry.author} · {entry.date}</span>
												</button>
											))}
											{logHasMore && (
												<div style={{ padding: 10, textAlign: "center" }}>
													<button type="button" className="btn sm" disabled={loadingMoreLog} onClick={() => void loadLog(false, logQuery, logEntries.length)}>
														{loadingMoreLog ? "加载中…" : "加载更多"}
													</button>
												</div>
											)}
										</>
									)}
								</div>
								<div className="files-preview" style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
									{commitView ? (
										<>
											<div className="scm-commit-meta-bar">
												<div className="row" style={{ gap: 8 }}>
													<button type="button" className="btn sm ghost" onClick={() => setCommitView(null)}>
														<Icon name="chevron-left" size={12} /> 返回
													</button>
													<strong style={{ fontSize: 12.5 }}>{commitView.subject}</strong>
													<span className="mono faint" style={{ fontSize: 11 }}>{commitView.hash.slice(0, 8)}</span>
												</div>
												{commitDetail && commitDetail.files.length > 0 && (
													<div className="scm-commit-file-chips">
														<button
															type="button"
															className={`scm-file-chip ${!commitView.filePath ? "active" : ""}`}
															onClick={() => setCommitView({ hash: commitView.hash, subject: commitView.subject })}
														>
															全部 ({commitDetail.files.length})
														</button>
														{commitDetail.files.map((f) => (
															<button
																key={f.path}
																type="button"
																title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
																className={`scm-file-chip mono ${commitView.filePath === f.path ? "active" : ""}`}
																onClick={() => setCommitView({ hash: commitView.hash, subject: commitView.subject, filePath: f.path })}
															>
																{f.status} {f.path}
															</button>
														))}
													</div>
												)}
											</div>
											<div className="diff-scroll" style={{ maxHeight: "none" }}>
												{loadingCommit ? (
													<div className="files-placeholder">正在读取提交…</div>
												) : (
													<DiffView
														text={commitView.filePath ? commitFileDiff : (commitDetail?.diff ?? "")}
														emptyText="此文件没有文本差异（可能是二进制或空提交）"
													/>
												)}
											</div>
										</>
									) : (
										<div className="files-placeholder">选择左侧提交查看详情（可按单个文件筛选差异）</div>
									)}
								</div>
							</div>
						)}
					</>
				)}
			</div>
		</Modal>
	);
}

function ScmFileLine(props: {
	file: ScmFileChange;
	selected: boolean;
	onSelect: () => void;
	primaryIcon: "minus" | "plus";
	primaryTip: string;
	onPrimary: () => void;
	onDiscard?: () => void;
}) {
	const { file } = props;
	return (
		<div className={`file-row git-file-row ${props.selected ? "active" : ""}`} style={props.selected ? { background: "var(--glow-08)" } : undefined} onClick={props.onSelect}>
			<span className="ico mono" style={{ fontSize: 11, fontWeight: 700, width: 18, flexShrink: 0, color: file.status === "D" ? "var(--red)" : file.status === "M" ? "var(--amber)" : "var(--green)" }}>
				{file.status === "??" ? "U" : file.status}
			</span>
			<span className="fname mono" title={file.origPath ? `${file.origPath} → ${file.path}` : file.path}>
				{file.origPath ? `${file.origPath} → ` : ""}{file.path}
			</span>
			{props.onDiscard && (
				<button type="button" className="icon-btn sm" data-tip="丢弃更改" aria-label={`丢弃 ${file.path}`} onClick={(e) => { e.stopPropagation(); props.onDiscard!(); }}>
					<Icon name="rotate-ccw" size={12} />
				</button>
			)}
			<button type="button" className="icon-btn sm" data-tip={props.primaryTip} aria-label={props.primaryTip} onClick={(e) => { e.stopPropagation(); props.onPrimary(); }}>
				<Icon name={props.primaryIcon} size={12} />
			</button>
		</div>
	);
}
