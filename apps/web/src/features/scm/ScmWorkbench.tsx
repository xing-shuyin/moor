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
import { useI18n } from "../../i18n";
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

function operationLabel(op: string, t: ReturnType<typeof useI18n>["t"]): string {
	if (op === "merge") return t("scm.workbench.opMerge");
	if (op === "rebase") return t("scm.workbench.opRebase");
	if (op === "cherry-pick") return t("scm.workbench.opCherryPick");
	if (op === "revert") return t("scm.workbench.opRevert");
	return t("scm.workbench.opOther", { op });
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
	const { t, locale } = useI18n();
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
				notify(t("scm.workbench.actionFailed", { label, detail: errorText(err) }), "error");
			} finally {
				setBusy(null);
			}
		},
		[notify, t, locale],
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
					<span>{t("scm.workbench.openWorkspaceFirst")}</span>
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
			setSyncOutput(res.output || t("scm.workbench.syncDone", { kind: kind.toUpperCase() }));
			setTick((t) => t + 1);
			notify(
				kind === "fetch" ? t("scm.workbench.fetchDone") : kind === "pull" ? (options.rebase ? t("scm.workbench.pullRebaseDone") : t("scm.workbench.pullDone")) : options.force ? t("scm.workbench.forcePushDone") : t("scm.workbench.pushDone"),
				"ok",
			);
		} catch (err) {
			notify(t("scm.workbench.syncFailed", { kind: kind.toUpperCase(), detail: errorText(err) }), "error");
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
				setSyncOutput(res.output || t("scm.workbench.opProgressed"));
				setTick((t) => t + 1);
				notify(res.status.operation ? t("scm.workbench.stillConflicts") : t("scm.workbench.opDone"), res.status.operation ? "info" : "ok");
			})
			.catch((err) => notify(t("scm.workbench.continueFailed", { detail: errorText(err) }), "error"))
			.finally(() => setBusy(null));
	};

	const skipOperation = () => {
		setBusy("op-skip");
		void api
			.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/op/skip`, {})
			.then((res) => {
				setStatus(res.status);
				setSyncOutput(res.output || t("scm.workbench.skippedCommit"));
				setTick((t) => t + 1);
			})
			.catch((err) => notify(t("scm.workbench.skipFailed", { detail: errorText(err) }), "error"))
			.finally(() => setBusy(null));
	};

	const abortOperation = () => {
		if (!current.operation) return;
		if (!window.confirm(t("scm.workbench.confirmAbort", { op: current.operation }))) return;
		setBusy("op-abort");
		void api
			.post<{ ok: boolean; message: string; status: ScmStatus }>(`/api/workspaces/${workspaceId}/scm/op/abort`, {})
			.then((res) => {
				setStatus(res.status);
				setTick((t) => t + 1);
				notify(res.message || t("scm.workbench.opAborted"), "ok");
			})
			.catch((err) => notify(t("scm.workbench.abortFailed", { detail: errorText(err) }), "error"))
			.finally(() => setBusy(null));
	};

	const initRepo = () => {
		void runAction("init", t("scm.workbench.initRepoLabel"), async () => {
			const st = await api.post<ScmStatus>(`/api/workspaces/${workspaceId}/scm/init`, {});
			setStatus(st);
			return { message: t("scm.workbench.repoInitialized", { branch: st.branch || t("scm.workbench.defaultBranch") }) };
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
								title={t("scm.workbench.pullMethod")}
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
											<span className="di-main">{t("scm.workbench.pullFfOnly")}</span>
											<span className="di-sub">{t("scm.workbench.pullFfOnlySub")}</span>
										</button>
										<button
											type="button"
											className="dropdown-item"
											onClick={() => {
												close();
												void doSync("pull", { rebase: true });
											}}
										>
											<span className="di-main">{t("scm.workbench.pullRebase")}</span>
											<span className="di-sub">{t("scm.workbench.pullRebaseSub")}</span>
										</button>
									</>
								)}
							</Dropdown>
							<Dropdown
								disabled={Boolean(busy) || !current.hasCommits}
								title={current.upstream ? t("scm.workbench.pushCurrent") : t("scm.workbench.publishCurrent")}
								trigger={
									<>
										<Icon name="upload" size={12} /> {busy === "push" ? "Push…" : current.upstream ? "Push" : t("scm.workbench.publishBranch")}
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
											<span className="di-main">{current.upstream ? t("scm.workbench.pushAction") : t("scm.workbench.publishAction")}</span>
										</button>
										<button
											type="button"
											className="dropdown-item"
											onClick={() => {
												close();
												if (window.confirm(t("scm.workbench.confirmForcePush"))) {
													void doSync("push", { force: true });
												}
											}}
										>
											<span className="di-main danger-text">{t("scm.workbench.forcePushLabel")}</span>
											<span className="di-sub">{t("scm.workbench.forcePushSub")}</span>
										</button>
									</>
								)}
							</Dropdown>
						</>
					)}
					<button type="button" className="btn sm git-refresh-btn" onClick={refresh}>
						<Icon name="refresh" size={12} /> {t("scm.common.refresh")}
					</button>
					{onToggleFullscreen && (
						<button
							type="button"
							className="btn sm ghost git-fs-toggle"
							data-tip={fullscreen ? t("scm.workbench.collapseToSidebar") : t("scm.workbench.enlarge")}
							aria-label={fullscreen ? t("scm.workbench.collapseToSidebar") : t("scm.workbench.enlargeGit")}
							onClick={onToggleFullscreen}
						>
							<Icon name={fullscreen ? "minimize" : "maximize"} size={12} />
						</button>
					)}
				</div>

				{status && !isRepo && (
					<div className="files-placeholder" style={{ gap: 12, padding: "40px 16px" }}>
						<Icon name="git" size={28} />
						<span>{t("scm.workbench.notGitRepo")}</span>
						<button type="button" className="btn primary sm" disabled={busy === "init"} onClick={initRepo}>
							{busy === "init" ? t("scm.workbench.initializing") : t("scm.workbench.initGitRepo")}
						</button>
					</div>
				)}

				{isRepo && status && (
					<>
						<div className="scm-branch-strip git-branch-strip">
							<span className="row" style={{ gap: 5, fontSize: 12 }}>
								<Icon name="git" size={12} />
								<strong className="mono">{status.detached ? t("scm.workbench.detachedHead") : status.branch || "HEAD"}</strong>
							</span>
							{status.upstream ? (
								<span className="faint" style={{ fontSize: 11 }}>
									{t("scm.workbench.upstreamPrefix", { upstream: status.upstream })}
									{status.ahead > 0 ? ` · ↑${status.ahead}` : ""}
									{status.behind > 0 ? ` · ↓${status.behind}` : ""}
									{status.ahead === 0 && status.behind === 0 ? t("scm.workbench.synced") : ""}
								</span>
							) : (
								<span className="faint" style={{ fontSize: 11 }}>
									{t("scm.workbench.noUpstream")}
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
										data-tip={t("scm.workbench.openPrTip")}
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
										data-tip={t("scm.workbench.openReviewInBrowser")}
										aria-label={t("scm.workbench.openPrInBrowser")}
										onClick={() => window.open(branchPull.url, "_blank", "noopener,noreferrer")}
									>
										<Icon name="external" size={12} />
									</button>
								</>
							) : ghStatus?.available ? (
								<button
									type="button"
									className="btn sm"
									data-tip={t("scm.workbench.createPrForBranch")}
									onClick={() => {
										setTab("review");
										setOpenComposer(true);
									}}
								>
									<Icon name="plus" size={11} /> {t("scm.workbench.createPrShort")}
								</button>
							) : null}
						</div>

						{status.operation && (
							<div className="scm-op-banner">
								<Icon name="alert" size={14} />
								<div className="scm-op-text">
									<strong>{operationLabel(status.operation, t)}</strong>
									<span>
										{status.conflicts.length > 0
											? t("scm.workbench.conflictsRemaining", { count: status.conflicts.length })
											: status.operation === "merge"
												? t("scm.workbench.mergeConflictsResolved")
												: t("scm.workbench.opConflictsResolved")}
									</span>
								</div>
								<span className="spacer" />
								<button type="button" className="btn sm primary" disabled={Boolean(busy) || status.conflicts.length > 0} onClick={continueOperation}>
									{busy === "op-continue" ? t("scm.workbench.continuing") : status.operation === "merge" ? t("scm.workbench.completeMerge") : t("scm.workbench.continue")}
								</button>
								{(status.operation === "rebase" || status.operation === "cherry-pick") && (
									<button type="button" className="btn sm" disabled={Boolean(busy)} onClick={skipOperation}>
										{t("scm.workbench.skipCommit")}
									</button>
								)}
								<button type="button" className="btn sm" disabled={Boolean(busy)} onClick={abortOperation}>
									{t("scm.workbench.abortOp", { op: status.operation })}
								</button>
							</div>
						)}

						{syncOutput !== null && (
							<div className="scm-sync-banner">
								<pre>{syncOutput}</pre>
								<button type="button" className="btn sm ghost" onClick={() => setSyncOutput(null)}>
									{t("scm.common.close")}
								</button>
							</div>
						)}

						<div className="scm-tabs git-main-tabs">
							{(
								[
									["changes", t("scm.workbench.tabChanges", { count: status.files.length })],
									["history", t("scm.workbench.tabHistory")],
									["branches", t("scm.workbench.tabBranches", { count: branchInfos.length })],
									["review", branchPull ? t("scm.workbench.tabReviewNumber", { number: branchPull.number }) : t("scm.workbench.tabReview")],
									["issues", t("scm.workbench.tabIssues")],
								] as const
							).map(([key, label]) => (
								<button key={key} type="button" className={`btn sm ${tab === key ? "primary" : "ghost"}`} onClick={() => setTab(key)}>
									{label}
								</button>
							))}
							<span className="spacer" />
							{ghStatus && (
								<span className={`git-gh-state ${ghStatus.available ? "on" : "off"}`} data-tip={ghStatus.available ? t("scm.workbench.connectedTo", { repo: ghStatus.repo?.nameWithOwner }) : ghStatus.reason}>
									<span className="git-gh-dot" aria-hidden="true" />
									{ghStatus.available ? `GitHub · ${ghStatus.login ?? t("scm.workbench.connected")}` : t("scm.workbench.githubDisconnected")}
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
								{t("scm.workbench.footerStaged", { staged: status.stagedCount ?? 0, unstaged: status.unstagedCount ?? 0 })}
								{status.conflictCount ? t("scm.workbench.footerConflicts", { count: status.conflictCount }) : ""}
							</span>
							{status.headDate && <span className="faint">{t("scm.workbench.lastCommit", { date: status.headDate })}</span>}
							<span className="spacer" />
							{workspace.kind === "local" && status.hasCommits && <span className="faint">{t("scm.workbench.workspaceLabel", { path: workspace.path })}</span>}
						</div>
					</>
				)}
			</div>
		</div>
	);
}

