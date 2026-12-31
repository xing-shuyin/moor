import { useCallback, useEffect, useMemo, useState } from "react";
import type {
	GitHubPullSummary,
	GitHubStatus,
	ScmBranchInfo,
	ScmStashEntry,
	ScmStatus,
	ScmSyncResult,
	Workspace,
} from "@app/protocol";
import { api, errorText } from "../../api";
import { Dropdown } from "../../components/Dropdown";
import { Icon } from "../../components/Icon";
import { BranchesTab } from "./BranchesTab";
import { ChangesTab } from "./ChangesTab";
import type { ScmContext } from "./context";
import { checkSummaryText, checkSummaryTone, pullStateBadge, type Tone } from "./git-utils";
import { HistoryTab } from "./HistoryTab";
import { IssuesTab } from "./IssuesTab";
import { ReviewTab } from "./ReviewTab";

export type ScmWorkbenchVariant = "panel" | "modal";

export interface ScmWorkbenchProps {
	workspace: Workspace | undefined;
	refreshKey?: number;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	/** "panel" = inline in the right sidebar; "modal" = enlarged view of the very same workbench. */
	variant: ScmWorkbenchVariant;
	/** True inside the enlarged modal (flips the toggle icon + tooltip). */
	fullscreen?: boolean;
	/** Toggle the enlarged view. Hidden on mobile by CSS (both surfaces are already fullscreen). */
	onToggleFullscreen?: () => void;
}

type ScmTab = "changes" | "history" | "branches" | "review" | "issues";

const EMPTY_STATUS: ScmStatus = {
	isRepo: false,
	branch: "",
	remote: "",
	hasCommits: false,
	ahead: 0,
	behind: 0,
	files: [],
	operation: "",
	conflicts: [],
};

function badgeToneClass(tone: Tone): string {
	if (tone === "green") return "badge green";
	if (tone === "red") return "badge red";
	if (tone === "amber") return "badge amber";
	if (tone === "blue") return "badge blue";
	if (tone === "purple") return "badge accent";
	return "badge";
}

function operationLabel(op: string): string {
	if (op === "merge") return "正在合并 (merge)";
	if (op === "rebase") return "正在变基 (rebase)";
	if (op === "cherry-pick") return "正在 cherry-pick";
	if (op === "revert") return "正在回滚 (revert)";
	return `正在 ${op}`;
}

/**
 * Git workbench: local version control (changes / history / branches) + GitHub reviews, checks
 * and issues in one workspace-scoped surface. Rendered inline in the right sidebar (`panel`) and
 * enlarged in the Git modal (`modal`) — the modal is the same surface, just bigger.
 */
export function ScmWorkbench({
	workspace,
	refreshKey,
	notify,
	variant,
	fullscreen = false,
	onToggleFullscreen,
}: ScmWorkbenchProps) {
	const workspaceId = workspace?.id ?? "";
	const [tab, setTabState] = useState<ScmTab>(() => {
		try {
			const saved = localStorage.getItem("app.scmTab");
			if (saved === "history" || saved === "branches" || saved === "review" || saved === "issues") return saved;
		} catch {
			// ignore unavailable storage
		}
		return "changes";
	});
	// Remember the active tab across panel/modal switches (and right-sidebar tab switches, which unmount us).
	const setTab = (next: ScmTab) => {
		setTabState(next);
		try {
			localStorage.setItem("app.scmTab", next);
		} catch {
			// ignore unavailable storage
		}
	};
	const [status, setStatus] = useState<ScmStatus | null>(null);
	const [branchInfos, setBranchInfos] = useState<ScmBranchInfo[]>([]);
	const [remoteBranches, setRemoteBranches] = useState<string[]>([]);
	const [stashes, setStashes] = useState<ScmStashEntry[]>([]);
	const [ghStatus, setGhStatus] = useState<GitHubStatus | null>(null);
	const [ghLoading, setGhLoading] = useState(false);
	const [branchPull, setBranchPull] = useState<GitHubPullSummary | null>(null);
	const [syncOutput, setSyncOutput] = useState<string | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [tick, setTick] = useState(0);
	const [historyPath, setHistoryPath] = useState("");
	const [openPullNumber, setOpenPullNumber] = useState<number | null>(null);
	const [openComposer, setOpenComposer] = useState(false);

	const refresh = useCallback(() => setTick((t) => t + 1), []);

	const post = useCallback(
		<T = { ok: boolean; message: string }>(suffix: string, body?: unknown): Promise<T> =>
			api.post<T>(`/api/workspaces/${workspaceId}/scm/${suffix}`, body ?? {}),
		[workspaceId],
	);

	const loadStatus = useCallback(async () => {
		if (!workspaceId) return;
		try {
			const [st, infos, rbr, stash] = await Promise.all([
				api.get<ScmStatus>(`/api/workspaces/${workspaceId}/scm/status`),
				api.get<ScmBranchInfo[]>(`/api/workspaces/${workspaceId}/scm/branch-info`),
				api.get<string[]>(`/api/workspaces/${workspaceId}/scm/remote-branches`),
				api.get<ScmStashEntry[]>(`/api/workspaces/${workspaceId}/scm/stash`),
			]);
			setStatus(st);
			setBranchInfos(infos);
			setRemoteBranches(rbr);
			setStashes(stash);
		} catch (err) {
			notify(errorText(err), "error");
		}
	}, [workspaceId, notify]);

	const loadGitHub = useCallback(
		async (refresh = false) => {
			if (!workspaceId) return;
			setGhLoading(true);
			try {
				const res = await api.get<GitHubStatus>(
					`/api/workspaces/${workspaceId}/github/status${refresh ? "?refresh=1" : ""}`,
				);
				setGhStatus(res);
			} catch (err) {
				setGhStatus({ available: false, code: "gh_error", reason: errorText(err) });
			} finally {
				setGhLoading(false);
			}
		},
		[workspaceId],
	);

	useEffect(() => {
		void loadStatus();
	}, [loadStatus, refreshKey, tick]);

	// Probe the GitHub provider once per workspace (and on manual refresh from the tabs).
	useEffect(() => {
		if (!workspaceId) return;
		setGhStatus(null);
		setBranchPull(null);
		void loadGitHub(false);
	}, [workspaceId, loadGitHub, refreshKey]);

	// The pull request linked to the current branch (open first, then most recent merged).
	const branch = status?.branch ?? "";
	useEffect(() => {
		if (!workspaceId || !ghStatus?.available || !branch) {
			setBranchPull(null);
			return;
		}
		let cancelled = false;
		void api
			.get<{ pull: GitHubPullSummary | null }>(`/api/workspaces/${workspaceId}/github/pull-for-branch?branch=${encodeURIComponent(branch)}`)
			.then((res) => {
				if (!cancelled) setBranchPull(res.pull);
			})
			.catch(() => {
				if (!cancelled) setBranchPull(null);
			});
		return () => {
			cancelled = true;
		};
	}, [workspaceId, ghStatus?.available, branch, tick]);

	const runAction = useCallback(
		async (key: string, label: string, fn: () => Promise<{ message?: string } | void>) => {
			setBusy(key);
			try {
				const res = await fn();
				if (res && "message" in res && res.message) notify(res.message, "ok");
				setTick((t) => t + 1);
			} catch (err) {
				notify(`${label}失败：${errorText(err)}`, "error");
			} finally {
				setBusy(null);
			}
		},
		[notify],
	);

	const ctx: ScmContext = useMemo(
		() => ({
			workspaceId,
			notify,
			busy,
			setBusy,
			post,
			runAction,
			refresh,
			branchNames: branchInfos.map((b) => b.name),
			remoteBranchNames: remoteBranches,
		}),
		[workspaceId, notify, busy, post, runAction, refresh, branchInfos, remoteBranches],
	);

	if (!workspace) {
		return (
			<div className={`scm-workbench scm-${variant}`}>
				<div className="files-placeholder" style={{ flex: 1 }}>
					<Icon name="git" size={24} />
					<span>请先打开一个工作区（本地或远程 SSH 项目）</span>
				</div>
			</div>
		);
	}

	const isRepo = Boolean(status?.isRepo);
	const current = status ?? EMPTY_STATUS;

	const doSync = async (kind: "fetch" | "pull" | "push", options: { rebase?: boolean; force?: boolean } = {}) => {
		setBusy(kind);
		try {
			const body =
				kind === "fetch"
					? current.remote
						? { remote: current.remote }
						: {}
					: kind === "pull"
						? { rebase: Boolean(options.rebase) }
						: { force: Boolean(options.force) };
			const res = await api.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/${kind}`, body);
			setStatus(res.status);
			setSyncOutput(res.output || `${kind.toUpperCase()} 完成`);
			setTick((t) => t + 1);
			notify(
				kind === "fetch" ? "Fetch 完成" : kind === "pull" ? (options.rebase ? "Pull --rebase 完成" : "Pull 完成") : options.force ? "已强制推送（force-with-lease）" : "Push 完成",
				"ok",
			);
		} catch (err) {
			notify(`${kind.toUpperCase()} 失败：${errorText(err)}`, "error");
		} finally {
			setBusy(null);
		}
	};

	const continueOperation = () => {
		setBusy("op-continue");
		void api
			.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/op/continue`, {})
			.then((res) => {
				setStatus(res.status);
				setSyncOutput(res.output || "操作已推进");
				setTick((t) => t + 1);
				notify(res.status.operation ? "仍有冲突需要解决" : "操作完成", res.status.operation ? "info" : "ok");
			})
			.catch((err) => notify(`继续操作失败：${errorText(err)}`, "error"))
			.finally(() => setBusy(null));
	};

	const skipOperation = () => {
		setBusy("op-skip");
		void api
			.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/op/skip`, {})
			.then((res) => {
				setStatus(res.status);
				setSyncOutput(res.output || "已跳过当前提交");
				setTick((t) => t + 1);
			})
			.catch((err) => notify(`跳过失败：${errorText(err)}`, "error"))
			.finally(() => setBusy(null));
	};

	const abortOperation = () => {
		if (!current.operation) return;
		if (!window.confirm(`确定中止 ${current.operation} 并回到操作前的状态？`)) return;
		setBusy("op-abort");
		void api
			.post<{ ok: boolean; message: string; status: ScmStatus }>(`/api/workspaces/${workspaceId}/scm/op/abort`, {})
			.then((res) => {
				setStatus(res.status);
				setTick((t) => t + 1);
				notify(res.message || "已中止操作", "ok");
			})
			.catch((err) => notify(`中止失败：${errorText(err)}`, "error"))
			.finally(() => setBusy(null));
	};

	const initRepo = () => {
		void runAction("init", "初始化仓库", async () => {
			const st = await api.post<ScmStatus>(`/api/workspaces/${workspaceId}/scm/init`, {});
			setStatus(st);
			return { message: `已初始化 Git 仓库（分支 ${st.branch || "默认分支"}）` };
		});
	};

	const branchBadge = branchPull ? pullStateBadge(branchPull) : null;
	const pullTone = branchPull ? checkSummaryTone(branchPull.checks) : "muted";

	return (
		<div className={`scm-workbench scm-${variant}${fullscreen ? " is-fullscreen" : ""}`}>
			<div className="scm-modal-layout">
				<div className="files-toolbar">
					{workspace.kind === "ssh" && <span className="badge accent">SSH</span>}
					<span
						className="mono scm-workspace-path"
						title={workspace.path}
						style={{ fontSize: 11.5, color: "var(--text-faint)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
					>
						{workspace.path}
					</span>
					<span className="spacer" />
					{isRepo && (
						<>
							<button type="button" className="btn sm" disabled={Boolean(busy)} data-tip="git fetch --prune" onClick={() => void doSync("fetch")}>
								{busy === "fetch" ? "Fetch…" : "Fetch"}
							</button>
							<Dropdown
								disabled={Boolean(busy) || !current.hasCommits}
								title="拉取方式"
								trigger={busy === "pull" ? "Pull…" : "Pull"}
							>
								{(close) => (
									<>
										<button
											type="button"
											className="dropdown-item"
											onClick={() => {
												close();
												void doSync("pull");
											}}
										>
											<span className="di-main">快进拉取（--ff-only）</span>
											<span className="di-sub">有分叉时会失败，不会产生合并提交</span>
										</button>
										<button
											type="button"
											className="dropdown-item"
											onClick={() => {
												close();
												void doSync("pull", { rebase: true });
											}}
										>
											<span className="di-main">变基拉取（--rebase）</span>
											<span className="di-sub">把本地提交重放到远端最新之上</span>
										</button>
									</>
								)}
							</Dropdown>
							<Dropdown
								disabled={Boolean(busy) || !current.hasCommits}
								title={current.upstream ? "推送当前分支" : "发布当前分支 (push -u)"}
								trigger={
									<>
										<Icon name="upload" size={12} /> {busy === "push" ? "Push…" : current.upstream ? "Push" : "发布分支"}
									</>
								}
							>
								{(close) => (
									<>
										<button
											type="button"
											className="dropdown-item"
											onClick={() => {
												close();
												void doSync("push");
											}}
										>
											<span className="di-main">{current.upstream ? "推送 (git push)" : "发布分支 (git push -u)"}</span>
										</button>
										<button
											type="button"
											className="dropdown-item"
											onClick={() => {
												close();
												if (window.confirm("强制推送（--force-with-lease）？\n会覆盖远端分支，但若远端已被别人更新则会中止。")) {
													void doSync("push", { force: true });
												}
											}}
										>
											<span className="di-main danger-text">强制推送（force-with-lease）</span>
											<span className="di-sub">远端被别人更新过时会安全失败</span>
										</button>
									</>
								)}
							</Dropdown>
						</>
					)}
					<button type="button" className="btn sm git-refresh-btn" onClick={refresh}>
						<Icon name="refresh" size={12} /> 刷新
					</button>
					{onToggleFullscreen && (
						<button
							type="button"
							className="btn sm ghost git-fs-toggle"
							data-tip={fullscreen ? "收起回侧栏" : "放大"}
							aria-label={fullscreen ? "收起回侧栏" : "放大 Git 视图"}
							onClick={onToggleFullscreen}
						>
							<Icon name={fullscreen ? "minimize" : "maximize"} size={12} />
						</button>
					)}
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
						<div className="scm-branch-strip git-branch-strip">
							<span className="row" style={{ gap: 5, fontSize: 12 }}>
								<Icon name="git" size={12} />
								<strong className="mono">{status.detached ? "HEAD（分离）" : status.branch || "HEAD"}</strong>
							</span>
							{status.upstream ? (
								<span className="faint" style={{ fontSize: 11 }}>
									上游 {status.upstream}
									{status.ahead > 0 ? ` · ↑${status.ahead}` : ""}
									{status.behind > 0 ? ` · ↓${status.behind}` : ""}
									{status.ahead === 0 && status.behind === 0 ? " · 已同步" : ""}
								</span>
							) : (
								<span className="faint" style={{ fontSize: 11 }}>
									没有上游分支
								</span>
							)}
							{status.headSubject && (
								<span className="git-head-commit" title={status.headSubject}>
									<span className="mono faint">{status.headHash?.slice(0, 7)}</span>
									<span className="git-head-subject">{status.headSubject}</span>
									{status.headDate && <span className="faint"> · {status.headDate}</span>}
								</span>
							)}
							<span className="spacer" />
							{branchPull && branchBadge ? (
								<>
									<button
										type="button"
										className={`git-pr-chip ${badgeToneClass(branchBadge.tone)}`}
										data-tip="打开该 Pull Request"
										onClick={() => {
											setOpenPullNumber(branchPull.number);
											setTab("review");
										}}
									>
										#{branchPull.number} {branchBadge.label}
										{branchPull.checks.total > 0 ? ` · ${checkSummaryText(branchPull.checks)}` : ""}
									</button>
									<span className={`git-check-pill tone-${pullTone}`} aria-hidden="true" />
									<button
										type="button"
										className="btn sm ghost"
										data-tip="在浏览器打开评审页面"
										aria-label="在浏览器打开 PR"
										onClick={() => window.open(branchPull.url, "_blank", "noopener,noreferrer")}
									>
										<Icon name="external" size={12} />
									</button>
								</>
							) : ghStatus?.available ? (
								<button
									type="button"
									className="btn sm"
									data-tip="为当前分支创建 Pull Request"
									onClick={() => {
										setTab("review");
										setOpenComposer(true);
									}}
								>
									<Icon name="plus" size={11} /> 创建 PR
								</button>
							) : null}
						</div>

						{status.operation && (
							<div className="scm-op-banner">
								<Icon name="alert" size={14} />
								<div className="scm-op-text">
									<strong>{operationLabel(status.operation)}</strong>
									<span>
										{status.conflicts.length > 0
											? `还有 ${status.conflicts.length} 个冲突文件未解决`
											: status.operation === "merge"
												? "冲突已全部解决，点「继续」生成合并提交"
												: "冲突已全部解决，点击「继续」推进操作"}
									</span>
								</div>
								<span className="spacer" />
								<button type="button" className="btn sm primary" disabled={Boolean(busy) || status.conflicts.length > 0} onClick={continueOperation}>
									{busy === "op-continue" ? "继续中…" : status.operation === "merge" ? "完成合并" : "继续"}
								</button>
								{(status.operation === "rebase" || status.operation === "cherry-pick") && (
									<button type="button" className="btn sm" disabled={Boolean(busy)} onClick={skipOperation}>
										跳过此提交
									</button>
								)}
								<button type="button" className="btn sm" disabled={Boolean(busy)} onClick={abortOperation}>
									中止 {status.operation}
								</button>
							</div>
						)}

						{syncOutput !== null && (
							<div className="scm-sync-banner">
								<pre>{syncOutput}</pre>
								<button type="button" className="btn sm ghost" onClick={() => setSyncOutput(null)}>
									关闭
								</button>
							</div>
						)}

						<div className="scm-tabs git-main-tabs">
							{(
								[
									["changes", `更改 (${status.files.length})`],
									["history", "历史"],
									["branches", `分支 (${branchInfos.length})`],
									["review", branchPull ? `评审 #${branchPull.number}` : "评审"],
									["issues", "议题"],
								] as const
							).map(([key, label]) => (
								<button key={key} type="button" className={`btn sm ${tab === key ? "primary" : "ghost"}`} onClick={() => setTab(key)}>
									{label}
								</button>
							))}
							<span className="spacer" />
							{ghStatus && (
								<span className={`git-gh-state ${ghStatus.available ? "on" : "off"}`} data-tip={ghStatus.available ? `已连接 ${ghStatus.repo?.nameWithOwner}` : ghStatus.reason}>
									<span className="git-gh-dot" aria-hidden="true" />
									{ghStatus.available ? `GitHub · ${ghStatus.login ?? "已连接"}` : "GitHub 未连接"}
								</span>
							)}
						</div>

						{tab === "changes" && (
							<ChangesTab
								ctx={ctx}
								status={status}
								stashes={stashes}
								onFileHistory={(path) => {
									setHistoryPath(path);
									setTab("history");
								}}
							/>
						)}
						{tab === "history" && (
							<HistoryTab ctx={ctx} refreshKey={tick} pathFilter={historyPath} onPathFilterChange={setHistoryPath} />
						)}
						{tab === "branches" && (
							<BranchesTab
								ctx={ctx}
								status={status}
								branchInfos={branchInfos}
								remoteBranches={remoteBranches}
								onOperationResult={(output) => setSyncOutput(output)}
							/>
						)}
						{tab === "review" && (
							<ReviewTab
								ctx={ctx}
								status={status}
								ghStatus={ghStatus}
								ghLoading={ghLoading}
								onRecheck={() => void loadGitHub(true)}
								initialPullNumber={openPullNumber}
								onInitialPullConsumed={() => setOpenPullNumber(null)}
								initialComposerOpen={openComposer}
								onInitialComposerConsumed={() => setOpenComposer(false)}
							/>
						)}
						{tab === "issues" && <IssuesTab ctx={ctx} ghStatus={ghStatus} ghLoading={ghLoading} onRecheck={() => void loadGitHub(true)} />}

						<div className="git-status-foot">
							<span className="faint">
								已暂存 {status.stagedCount ?? 0} · 未暂存 {status.unstagedCount ?? 0}
								{status.conflictCount ? ` · 冲突 ${status.conflictCount}` : ""}
							</span>
							{status.headDate && <span className="faint">最后提交 {status.headDate}</span>}
							<span className="spacer" />
							{workspace.kind === "local" && status.hasCommits && <span className="faint">工作区 {workspace.path}</span>}
						</div>
					</>
				)}
			</div>
		</div>
	);
}

