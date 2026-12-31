import type { MessageKey } from "./../../i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
	GitHubCheck,
	GitHubCheckLog,
	GitHubComment,
	GitHubLoginPoll,
	GitHubLoginStart,
	GitHubPullDetail,
	GitHubPullSummary,
	GitHubReviewThread,
	GitHubStatus,
	ScmDiffResult,
	ScmStatus,
} from "@app/protocol";
import { api, errorText } from "../../api";
import { Dropdown } from "../../components/Dropdown";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { useI18n } from "../../i18n";
import type { ScmContext } from "./context";
import { splitPatchByFile } from "./diff-utils";
import { DiffView } from "./DiffView";
import {
	allowedMergeMethods,
	canMergePull,
	checkBucketTone,
	checkSummaryText,
	checkSummaryTone,
	MERGE_METHOD_LABEL,
	mergeBlocker,
	pullStateBadge,
	REACTION_OPTIONS,
	reactionEmoji,
	reactionLabel,
	relativeTime,
	reviewDecisionLabel,
	suggestPullTitle,
	viewerReviewLabel,
} from "./git-utils";

export interface ReviewTabProps {
	ctx: ScmContext;
	status: ScmStatus;
	ghStatus: GitHubStatus | null;
	/** True while the connection probe is in flight. */
	ghLoading: boolean;
	onRecheck: () => void;
	/** Open this PR directly (branch chip click). */
	initialPullNumber?: number | null;
	onInitialPullConsumed?: () => void;
	/** Expand the "new pull request" composer (branch context bar action). */
	initialComposerOpen?: boolean;
	onInitialComposerConsumed?: () => void;
}

export interface GitHubConnectPanelProps {
	workspaceId: string;
	ghStatus: GitHubStatus | null;
	loading: boolean;
	onRecheck: () => void;
}

const CODE_HINT_KEYS: Record<string, string> = {
	gh_missing: "scm.gh.hintMissing",
	gh_not_authed: "scm.gh.hintNotAuthed",
	no_remote: "scm.gh.hintNoRemote",
	unsupported_host: "scm.gh.hintUnsupportedHost",
	no_repo: "scm.gh.hintNoRepo",
	gh_error: "scm.gh.hintGhError",
};

/**
 * Shared empty/error state for the GitHub tabs. Besides explaining what is wrong it fixes the two
 * common cases in place: `gh_not_authed` → one-click GitHub device-flow login (the same flow
 * `gh auth login --web` uses, token is written straight into the host's gh config), `gh_missing` →
 * copy the platform's install command.
 */
export function GitHubConnectPanel({ workspaceId, ghStatus, loading, onRecheck }: GitHubConnectPanelProps) {
	const { t, locale } = useI18n();
	const code = ghStatus?.code ?? "";
	const [login, setLogin] = useState<GitHubLoginStart | null>(null);
	const [loginBusy, setLoginBusy] = useState(false);
	const [loginError, setLoginError] = useState<string | null>(null);
	const [loginStatus, setLoginStatus] = useState("");
	const [copied, setCopied] = useState<"code" | "install" | null>(null);
	const timerRef = useRef<number | null>(null);
	const aliveRef = useRef(true);

	const stopPolling = useCallback(() => {
		if (timerRef.current !== null) {
			window.clearTimeout(timerRef.current);
			timerRef.current = null;
		}
	}, []);

	useEffect(() => {
		aliveRef.current = true;
		return () => {
			aliveRef.current = false;
			if (timerRef.current !== null) window.clearTimeout(timerRef.current);
		};
	}, []);

	// Leaving the "not authed" state (or the tab switching away) ends any running login flow.
	useEffect(() => {
		if (ghStatus?.available || (code && code !== "gh_not_authed" && code !== "gh_error")) {
			stopPolling();
			setLogin(null);
		}
	}, [ghStatus?.available, code, stopPolling]);

	const copy = (text: string, key: "code" | "install") => {
		void navigator.clipboard
			?.writeText(text)
			.then(() => {
				setCopied(key);
				window.setTimeout(() => {
					if (aliveRef.current) setCopied(null);
				}, 1500);
			})
			.catch(() => undefined);
	};

	const schedulePoll = useCallback(
		(session: GitHubLoginStart, expiresAt: number, intervalSec: number) => {
			stopPolling();
			timerRef.current = window.setTimeout(async () => {
				if (!aliveRef.current) return;
				if (Date.now() > expiresAt) {
					setLogin(null);
					setLoginError(t("scm.gh.codeExpired"));
					return;
				}
				try {
					const res = await api.post<GitHubLoginPoll>(`/api/workspaces/${workspaceId}/github/login/poll`, {
						sessionId: session.sessionId,
					});
					if (!aliveRef.current) return;
					if (res.status === "pending") {
						setLoginStatus(t("scm.gh.waitingAuth"));
						schedulePoll(session, expiresAt, res.intervalSec ?? intervalSec);
						return;
					}
					if (res.status === "connected") {
						setLogin(null);
						setLoginError(null);
						setLoginStatus("");
						onRecheck();
						return;
					}
					setLogin(null);
					setLoginError(res.message ?? (res.status === "denied" ? t("scm.gh.authDenied") : t("scm.gh.loginFailed")));
				} catch (err) {
					if (!aliveRef.current) return;
					setLogin(null);
					setLoginError(errorText(err));
				}
			}, Math.max(2, intervalSec) * 1000);
		},
		[workspaceId, onRecheck, stopPolling, t, locale],
	);

	const startLogin = async () => {
		setLoginBusy(true);
		setLoginError(null);
		try {
			const res = await api.post<GitHubLoginStart>(`/api/workspaces/${workspaceId}/github/login/start`, {});
			setLogin(res);
			setLoginStatus(t("scm.gh.waitingAuth"));
			copy(res.userCode, "code");
			schedulePoll(res, Date.now() + res.expiresInSec * 1000, res.intervalSec);
		} catch (err) {
			setLoginError(errorText(err));
		} finally {
			setLoginBusy(false);
		}
	};

	return (
		<div className="git-gh-panel">
			<Icon name="git" size={26} />
			<strong style={{ fontSize: 13 }}>{t("scm.gh.notConnected")}</strong>
			<span className="git-gh-reason">{loading ? t("scm.gh.probing") : (ghStatus?.reason ?? t("scm.gh.notChecked"))}</span>
			{code && CODE_HINT_KEYS[code] && !login && <span className="faint git-gh-hint">{t((CODE_HINT_KEYS[code]) as MessageKey)}</span>}

			{login ? (
				<div className="git-gh-login">
					<div className="git-gh-login-step">
						<span className="git-gh-step-num">1</span>
						<span>
							{t("scm.gh.openAuthStep")} <span className="mono">github.com/login/device</span>
						</span>
						<button
							type="button"
							className="btn sm"
							onClick={() => window.open(login.verificationUri, "_blank", "noopener,noreferrer")}
						>
							<Icon name="external" size={12} /> {t("scm.gh.openAuthPage")}
						</button>
					</div>
					<div className="git-gh-login-step">
						<span className="git-gh-step-num">2</span>
						<span>{t("scm.gh.enterCode")}</span>
						<button
							type="button"
							className="git-gh-user-code mono"
							data-tip={t("scm.gh.clickCopyCode")}
							aria-label={t("scm.gh.copyCodeAria")}
							onClick={() => copy(login.userCode, "code")}
						>
							{login.userCode}
						</button>
						<button type="button" className="btn sm ghost" onClick={() => copy(login.userCode, "code")}>
							<Icon name={copied === "code" ? "check" : "copy"} size={12} /> {copied === "code" ? t("scm.common.copied") : t("scm.common.copy")}
						</button>
					</div>
					<span className="faint git-gh-hint">{loginStatus || t("scm.gh.waitingAuth")}{t("scm.gh.autoDetectHint")}</span>
					<button
						type="button"
						className="btn sm ghost"
						onClick={() => {
							stopPolling();
							setLogin(null);
						}}
					>
						{t("scm.gh.cancelLogin")}
					</button>
				</div>
			) : (
				<>
					<div className="git-gh-actions">
						{(code === "gh_not_authed" || code === "gh_error") && (
							<button type="button" className="btn sm primary" disabled={loginBusy} onClick={() => void startLogin()}>
								<Icon name="git" size={12} />{" "}
								{loginBusy ? t("scm.gh.requestingCode") : code === "gh_error" ? t("scm.gh.reloginGitHub") : t("scm.gh.loginGitHub")}
							</button>
						)}
						{code === "gh_missing" && ghStatus?.installCommand && (
							<button type="button" className="btn sm" onClick={() => copy(ghStatus.installCommand!, "install")}>
								<Icon name={copied === "install" ? "check" : "copy"} size={12} /> {copied === "install" ? t("scm.gh.copiedInstall") : t("scm.gh.copyInstall")}
							</button>
						)}
						<button type="button" className="btn sm" disabled={loading} onClick={onRecheck}>
							<Icon name="refresh" size={12} /> {t("scm.gh.recheck")}
						</button>
					</div>
					{code === "gh_missing" && ghStatus?.installCommand && (
						<code className="git-gh-install-command">{ghStatus.installCommand}</code>
					)}
				</>
			)}
			{loginError && <span className="error-banner git-gh-error">{loginError}</span>}
		</div>
	);
}

function stateBadgeClass(tone: string): string {
	if (tone === "green") return "badge green";
	if (tone === "red") return "badge red";
	if (tone === "amber") return "badge amber";
	if (tone === "purple") return "badge accent";
	return "badge";
}

/**
 * Back button of the detail header. Hidden by CSS in the two-pane layout and only shown when the
 * workbench is narrow enough that the detail replaces the list (the file browser's behaviour).
 */
export function GitDetailBack({ label, onClick }: { label: string; onClick: () => void }) {
	return (
		<button type="button" className="icon-btn sm git-detail-back" data-tip={label} aria-label={label} onClick={onClick}>
			<Icon name="chevron-left" size={14} />
		</button>
	);
}

function CommentItem({
	comment,
	onReaction,
	onReply,
	replyBusy,
}: {
	comment: GitHubComment;
	onReaction: (comment: GitHubComment, content: string, remove: boolean) => void;
	/** Present for review-thread comments that carry a numeric REST id. */
	onReply?: (comment: GitHubComment, body: string) => Promise<void>;
	replyBusy?: boolean;
}) {
	const { t } = useI18n();
	const [replyOpen, setReplyOpen] = useState(false);
	const [replyBody, setReplyBody] = useState("");
	const reactions = useMemo(() => comment.reactions ?? [], [comment.reactions]);
	return (
		<div className="gh-comment">
			<div className="gh-comment-head">
				<span className="gh-avatar" aria-hidden="true">
					{(comment.author || "?").slice(0, 1).toUpperCase()}
				</span>
				<strong className="gh-comment-author">{comment.author || t("scm.common.unknown")}</strong>
				<span className="faint">{relativeTime(comment.createdAt)}</span>
				<span className="spacer" />
				{comment.url && (
					<a className="icon-btn sm" href={comment.url} target="_blank" rel="noreferrer" data-tip={t("scm.common.openInGitHub")} aria-label={t("scm.common.openCommentInGitHub")}>
						<Icon name="external" size={12} />
					</a>
				)}
			</div>
			<div className="gh-comment-body">{comment.body}</div>
			<div className="gh-reactions">
				{reactions.map((r) => (
					<button
						key={r.content}
						type="button"
						className={`gh-reaction ${r.viewerHasReacted ? "active" : ""}`}
						data-tip={t("scm.pr.reactionCountTip", { label: reactionLabel(r.content), count: r.count })}
						onClick={() => onReaction(comment, r.content, r.viewerHasReacted)}
					>
						<span aria-hidden="true">{reactionEmoji(r.content)}</span>
						<span>{r.count}</span>
					</button>
				))}
				<Dropdown
					variant="icon"
					align="left"
					direction="down"
					title={t("scm.pr.addReaction")}
					className="icon-btn sm"
					trigger={<span className="gh-reaction-add" aria-hidden="true">＋</span>}
				>
					{(close) => (
						<div className="gh-reaction-picker">
							{REACTION_OPTIONS.map((r) => (
								<button
									key={r.content}
									type="button"
									className="gh-reaction"
									data-tip={r.label}
									onClick={() => {
										close();
										const mine = reactions.find((x) => x.content === r.content)?.viewerHasReacted ?? false;
										onReaction(comment, r.content, mine);
									}}
								>
									<span aria-hidden="true">{r.emoji}</span>
								</button>
							))}
						</div>
					)}
				</Dropdown>
				{onReply && comment.databaseId && (
					<button type="button" className="icon-btn sm" data-tip={t("scm.pr.replyTip")} aria-label={t("scm.pr.replyCommentAria")} onClick={() => setReplyOpen((v) => !v)}>
						<Icon name="chat" size={12} />
					</button>
				)}
			</div>
			{replyOpen && onReply && (
				<div className="gh-reply-box">
					<textarea
						className="input"
						style={{ minHeight: 52, fontSize: 12 }}
						value={replyBody}
						onChange={(e) => setReplyBody(e.target.value)}
						placeholder={t("scm.pr.replyPlaceholder")}
					/>
					<div className="row" style={{ gap: 6 }}>
						<button type="button" className="btn sm ghost" onClick={() => setReplyOpen(false)}>
							{t("scm.common.cancel")}
						</button>
						<span className="spacer" />
						<button
							type="button"
							className="btn sm primary"
							disabled={!replyBody.trim() || Boolean(replyBusy)}
							onClick={() => {
								const body = replyBody.trim();
								if (!body) return;
								void onReply(comment, body).then(() => {
									setReplyBody("");
									setReplyOpen(false);
								});
							}}
						>
							{replyBusy ? t("scm.issues.sending") : t("scm.pr.replyAction")}
						</button>
					</div>
				</div>
			)}
		</div>
	);
}

export function ReviewTab({
	ctx,
	status,
	ghStatus,
	ghLoading,
	onRecheck,
	initialPullNumber,
	onInitialPullConsumed,
	initialComposerOpen,
	onInitialComposerConsumed,
}: ReviewTabProps) {
	const { t } = useI18n();
	const { workspaceId, notify } = ctx;
	const available = Boolean(ghStatus?.available);
	const [stateFilter, setStateFilter] = useState<"open" | "closed" | "all">("open");
	const [searchInput, setSearchInput] = useState("");
	const [search, setSearch] = useState("");
	const [pulls, setPulls] = useState<GitHubPullSummary[]>([]);
	/** List column element + its scroll offset: restored when the detail closes in the paged (narrow) layout. */
	const listRef = useRef<HTMLDivElement | null>(null);
	const listScrollRef = useRef(0);
	const [listLoading, setListLoading] = useState(false);
	const [selectedNumber, setSelectedNumber] = useState<number | null>(null);
	const [detail, setDetail] = useState<GitHubPullDetail | null>(null);
	const [detailTab, setDetailTab] = useState<"overview" | "conversation" | "checks" | "files">("overview");
	const [composerOpen, setComposerOpen] = useState(false);
	const [base, setBase] = useState("");
	const [head, setHead] = useState(status.branch || "");
	const [title, setTitle] = useState("");
	const [body, setBody] = useState("");
	const [draft, setDraft] = useState(false);
	const [reviewOpen, setReviewOpen] = useState(false);
	const [reviewEvent, setReviewEvent] = useState<"comment" | "approve" | "request_changes">("comment");
	const [reviewBody, setReviewBody] = useState("");
	const [commentBody, setCommentBody] = useState("");
	const [mergeDeleteBranch, setMergeDeleteBranch] = useState(true);
	const [busy, setBusy] = useState<string | null>(null);
	const [checkLog, setCheckLog] = useState<GitHubCheckLog | null>(null);
	const [checkLogLoading, setCheckLogLoading] = useState(false);
	const [prFiles, setPrFiles] = useState<{ path: string; diff: string }[]>([]);
	const [prFilesLoading, setPrFilesLoading] = useState(false);
	const [selectedFile, setSelectedFile] = useState<string | null>(null);
	const [tick, setTick] = useState(0);

	const loadPulls = useCallback(async () => {
		if (!workspaceId || !available) return;
		setListLoading(true);
		try {
			const params = new URLSearchParams({ state: stateFilter, limit: "30" });
			if (search.trim()) params.set("q", search.trim());
			const rows = await api.get<GitHubPullSummary[]>(`/api/workspaces/${workspaceId}/github/pulls?${params.toString()}`);
			setPulls(rows);
		} catch (err) {
			notify(errorText(err), "error");
		} finally {
			setListLoading(false);
		}
	}, [workspaceId, available, stateFilter, search, notify]);

	const loadDetail = useCallback(
		async (number: number) => {
			if (!workspaceId) return;
			try {
				const res = await api.get<GitHubPullDetail>(`/api/workspaces/${workspaceId}/github/pulls/${number}`);
				setDetail(res);
				setSelectedFile(null);
				setPrFiles([]);
			} catch (err) {
				setDetail(null);
				notify(errorText(err), "error");
			}
		},
		[workspaceId, notify],
	);

	useEffect(() => {
		void loadPulls();
	}, [loadPulls, tick]);

	useEffect(() => {
		if (selectedNumber === null) {
			setDetail(null);
			return;
		}
		void loadDetail(selectedNumber);
	}, [selectedNumber, loadDetail, tick]);

	useEffect(() => {
		if (initialPullNumber) {
			setSelectedNumber(initialPullNumber);
			setDetailTab("overview");
			onInitialPullConsumed?.();
		}
	}, [initialPullNumber, onInitialPullConsumed]);

	useEffect(() => {
		if (initialComposerOpen) {
			setComposerOpen(true);
			// The composer lives in the list column: make sure it is visible in the paged layout.
			setSelectedNumber(null);
			onInitialComposerConsumed?.();
		}
	}, [initialComposerOpen, onInitialComposerConsumed]);

	useEffect(() => {
		if (detailTab !== "files" || !detail || prFiles.length > 0 || prFilesLoading) return;
		let cancelled = false;
		setPrFilesLoading(true);
		void api
			.get<ScmDiffResult>(`/api/workspaces/${workspaceId}/github/pulls/${detail.number}/diff`)
			.then((res) => {
				if (!cancelled) setPrFiles(splitPatchByFile(res.diff));
			})
			.catch((err) => {
				if (!cancelled) notify(errorText(err), "error");
			})
			.finally(() => {
				if (!cancelled) setPrFilesLoading(false);
			});
		return () => {
			cancelled = true;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [detailTab, detail, prFiles.length, prFilesLoading, workspaceId]);

	useEffect(() => {
		if (!composerOpen) return;
		if (!base) setBase(ghStatus?.repo?.defaultBranch ?? "");
		if (!title) setTitle(suggestPullTitle(status.branch || "", status.headSubject));
		if (!head) setHead(status.branch || "");
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [composerOpen]);

	const act = async (key: string, fn: () => Promise<unknown>, after?: () => void) => {
		setBusy(key);
		try {
			await fn();
			after?.();
			setTick((t) => t + 1);
		} catch (err) {
			notify(errorText(err), "error");
		} finally {
			setBusy(null);
		}
	};

	const openInBrowser = (url: string) => {
		window.open(url, "_blank", "noopener,noreferrer");
	};

	const createPull = () => {
		if (!base || !head || !title.trim()) return;
		void act(
			"create-pr",
			async () => {
				const created = await api.post<GitHubPullDetail>(`/api/workspaces/${workspaceId}/github/pulls`, {
					base: base.trim(),
					head: head.trim(),
					title: title.trim(),
					body: body.trim() || undefined,
					draft,
				});
				notify(t("scm.pr.createdPr", { number: created.number }), "ok");
				setComposerOpen(false);
				setBody("");
				setDraft(false);
				setTitle("");
				setSelectedNumber(created.number);
				setDetail(created);
			},
		);
	};

	const toggleState = (kind: "close" | "reopen" | "ready") =>
		void act(kind, async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/pulls/${detail?.number}/${kind}`, {});
			notify(kind === "close" ? t("scm.pr.closedPrNotify") : kind === "reopen" ? t("scm.pr.reopenedPrNotify") : t("scm.pr.markedReadyNotify"), "ok");
		});

	const merge = (method: string, auto: boolean, removeBranch: boolean) => {
		if (!detail) return;
		const label = MERGE_METHOD_LABEL[method] ?? method;
		if (!auto && !window.confirm(t("scm.pr.confirmMerge", { label, number: detail.number }))) return;
		void act("merge", async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/pulls/${detail.number}/merge`, {
				method,
				auto,
				deleteBranch: removeBranch,
			});
			notify(auto ? t("scm.pr.autoMergeEnabled") : t("scm.pr.mergedPrNotify"), "ok");
		});
	};

	const disableAutoMerge = () => {
		if (!detail) return;
		void act("disable-auto", async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/pulls/${detail.number}/auto-merge/disable`, {});
			notify(t("scm.pr.autoMergeDisabled"), "ok");
		});
	};

	const submitReview = (event: "comment" | "approve" | "request_changes", text: string) => {
		if (!detail) return;
		void act("review", async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/pulls/${detail.number}/review`, { event, body: text.trim() || undefined });
			notify(event === "approve" ? t("scm.pr.approvedPrNotify") : event === "request_changes" ? t("scm.pr.requestedChangesNotify") : t("scm.pr.submittedReviewNotify"), "ok");
			setReviewOpen(false);
			setReviewBody("");
		});
	};

	const comment = () => {
		const text = commentBody.trim();
		if (!detail || !text) return;
		void act("comment", async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/pulls/${detail.number}/comments`, { body: text });
			setCommentBody("");
			notify(t("scm.pr.commentedNotify"), "ok");
		});
	};

	const replyThread = async (threadComment: GitHubComment, text: string) => {
		if (!detail || !threadComment.databaseId) return;
		await act("reply", async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/pulls/${detail.number}/replies`, {
				commentId: threadComment.databaseId,
				body: text,
			});
			notify(t("scm.pr.repliedNotify"), "ok");
		});
	};

	/** Back to the PR list (the detail replaces the list in narrow containers, like the file browser). */
	const backToList = () => {
		setSelectedNumber(null);
		setDetail(null);
		setReviewOpen(false);
		setPrFiles([]);
		setSelectedFile(null);
	};

	const saveListScroll = () => {
		listScrollRef.current = listRef.current?.scrollTop ?? 0;
	};

	// Opening a PR hides the list column in the narrow (paged) layout, which resets its scroll
	// offset — restore it when the detail closes.
	useEffect(() => {
		if (selectedNumber !== null) return;
		const el = listRef.current;
		if (el && listScrollRef.current > 0) el.scrollTop = listScrollRef.current;
	}, [selectedNumber]);

	const react = (target: GitHubComment, content: string, remove: boolean) => {
		void act("reaction", async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/reactions`, { subjectId: target.id, content, remove });
		});
	};

	const openCheckLog = async (check: GitHubCheck) => {
		if (!check.link) return;
		setCheckLogLoading(true);
		setCheckLog({ available: false, link: check.link, log: "", message: t("scm.pr.readingLog") });
		try {
			const res = await api.post<GitHubCheckLog>(`/api/workspaces/${workspaceId}/github/checks/log`, { link: check.link });
			setCheckLog(res);
		} catch (err) {
			setCheckLog({ available: false, link: check.link, log: "", message: errorText(err) });
		} finally {
			setCheckLogLoading(false);
		}
	};

	const baseChoices = Array.from(
		new Set([ghStatus?.repo?.defaultBranch ?? "", ...ctx.branchNames, ...ctx.remoteBranchNames].filter(Boolean)),
	).filter((b) => !b.endsWith("/HEAD"));
	const stateBadge = detail ? pullStateBadge(detail) : null;
	const blocker = detail ? mergeBlocker(detail) : "";
	const methods = allowedMergeMethods(detail);
	const mergeReady = detail ? canMergePull(detail) : false;
	const canAutoMerge = Boolean(detail && detail.state === "OPEN" && !detail.isDraft && detail.mergeable !== "CONFLICTING" && detail.autoMergeAllowed !== false);
	const conversationComments = useMemo(
		() => [...(detail?.comments ?? [])].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)),
		[detail?.comments],
	);
	const sortedThreads = useMemo(
		() =>
			[...(detail?.threads ?? [])].sort((a, b) => {
				const ta = a.comments[a.comments.length - 1]?.createdAt ?? "";
				const tb = b.comments[b.comments.length - 1]?.createdAt ?? "";
				return ta < tb ? 1 : -1;
			}),
		[detail?.threads],
	);
	const sortedReviews = useMemo(
		() => [...(detail?.reviews ?? [])].sort((a, b) => ((a.submittedAt ?? "") < (b.submittedAt ?? "") ? 1 : -1)),
		[detail?.reviews],
	);
	const filesForTab = prFiles.length > 0 ? prFiles : [];

	// All hooks above this line: the connection panel below is a different render tree.
	if (!available) {
		return <GitHubConnectPanel workspaceId={workspaceId} ghStatus={ghStatus} loading={ghLoading} onRecheck={onRecheck} />;
	}

	return (
		<div
			className={`files-body git-review git-paged${selectedNumber !== null ? " has-selection" : ""}`}
			style={{ flex: 1, minHeight: 0 }}
		>
			<div className="scm-side scm-review-side" ref={listRef}>
				<div className="git-review-head">
					<Icon name="globe" size={13} />
					{ghStatus?.repo && (
						<a className="mono git-review-repo" href={ghStatus.repo.url} target="_blank" rel="noreferrer" data-tip={t("scm.pr.openRepoOnGitHub")}>
							{ghStatus.repo.nameWithOwner}
						</a>
					)}
					{ghStatus?.login && <span className="faint" style={{ fontSize: 11 }}>@{ghStatus.login}</span>}
					<span className="spacer" />
					<button type="button" className="icon-btn sm" data-tip={t("scm.pr.refreshPrList")} aria-label={t("scm.pr.refreshPrList")} onClick={() => setTick((t) => t + 1)}>
						<Icon name="refresh" size={12} />
					</button>
				</div>
				<div className="git-review-toolbar">
					{(["open", "closed", "all"] as const).map((s) => (
						<button key={s} type="button" className={`btn sm ${stateFilter === s ? "primary" : "ghost"}`} onClick={() => setStateFilter(s)}>
							{s === "open" ? t("scm.common.stateOpen") : s === "closed" ? t("scm.common.stateClosed") : t("scm.common.allStates")}
						</button>
					))}
					<span className="spacer" />
					<button type="button" className="btn sm primary" data-tip={t("scm.pr.newPrTip")} onClick={() => setComposerOpen((v) => !v)}>
						<Icon name="plus" size={12} /> {t("scm.pr.newPr")}
					</button>
				</div>
				<form
					className="scm-log-search"
					onSubmit={(e) => {
						e.preventDefault();
						setSearch(searchInput);
					}}
				>
					<input
						className="input"
						style={{ height: 26, fontSize: 12 }}
						value={searchInput}
						onChange={(e) => setSearchInput(e.target.value)}
						placeholder={t("scm.pr.searchPrPlaceholder")}
					/>
					<button type="submit" className="btn sm">{t("scm.common.search")}</button>
					{search && (
						<button
							type="button"
							className="btn sm ghost"
							onClick={() => {
								setSearchInput("");
								setSearch("");
							}}
						>
							{t("scm.common.clear")}
						</button>
					)}
				</form>

				{composerOpen && (
					<div className="git-pr-composer">
						<div className="git-pr-composer-row">
							<label>{t("scm.pr.mergeInto")}</label>
							<select className="input" value={base} onChange={(e) => setBase(e.target.value)}>
								<option value="">{t("scm.pr.selectBaseBranch")}</option>
								{baseChoices.map((b) => (
									<option key={b} value={b}>{b}</option>
								))}
							</select>
						</div>
						<div className="git-pr-composer-row">
							<label>{t("scm.pr.headBranch")}</label>
							<select className="input" value={head} onChange={(e) => setHead(e.target.value)}>
								<option value="">{t("scm.pr.selectHeadBranch")}</option>
								{Array.from(new Set([status.branch, ...ctx.branchNames].filter(Boolean))).map((b) => (
									<option key={b} value={b}>{b}</option>
								))}
							</select>
						</div>
						<input className="input" placeholder={t("scm.pr.titlePlaceholder")} value={title} onChange={(e) => setTitle(e.target.value)} />
						<textarea
							className="input"
							style={{ minHeight: 60, fontSize: 12 }}
							placeholder={t("scm.issues.descOptional")}
							value={body}
							onChange={(e) => setBody(e.target.value)}
						/>
						<div className="row" style={{ gap: 8 }}>
							<label className="row" style={{ gap: 5, fontSize: 11.5 }}>
								<input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />
								{t("scm.pr.createAsDraft")}
							</label>
							<span className="spacer" />
							<button type="button" className="btn sm ghost" onClick={() => setComposerOpen(false)}>
								{t("scm.common.cancel")}
							</button>
							<button
								type="button"
								className="btn sm primary"
								disabled={!base || !head || base === head || !title.trim() || busy === "create-pr"}
								onClick={createPull}
							>
								{busy === "create-pr" ? t("scm.issues.creating") : draft ? t("scm.pr.createDraftPr") : t("scm.workbench.createPrShort")}
							</button>
						</div>
					</div>
				)}

				<div className="git-pr-list">
					{listLoading && pulls.length === 0 ? (
						<div className="scm-empty">{t("scm.pr.loadingPrs")}</div>
					) : pulls.length === 0 ? (
						<div className="scm-empty">{t("scm.pr.noMatchingPrs")}</div>
					) : (
						pulls.map((pull) => {
							const badge = pullStateBadge(pull);
							return (
								<button
									key={pull.number}
									type="button"
									className={`commit-row git-pr-row ${selectedNumber === pull.number ? "selected" : ""}`}
									onClick={() => {
										saveListScroll();
										setSelectedNumber(pull.number);
										setDetailTab("overview");
									}}
								>
									<span className="git-pr-number mono">#{pull.number}</span>
									<span className="commit-subject">
										<span className={stateBadgeClass(badge.tone)}>{badge.label}</span> {pull.title}
									</span>
									<span className="commit-meta">
										{pull.author} · {relativeTime(pull.updatedAt)}
										{pull.checks.total > 0 ? t("scm.pr.checksPrefix", { summary: checkSummaryText(pull.checks) }) : ""}
									</span>
								</button>
							);
						})
					)}
				</div>
			</div>

			<div className="files-preview git-pr-detail">
				{selectedNumber === null ? (
					<div className="files-placeholder">{t("scm.pr.selectPrHint")}</div>
				) : !detail || detail.number !== selectedNumber ? (
					<div className="git-detail-head">
						<div className="git-detail-head-main">
							<GitDetailBack label={t("scm.pr.backToReviewList")} onClick={backToList} />
							<span className="git-detail-number mono">#{selectedNumber}</span>
							<strong className="git-detail-title">{t("scm.pr.loadingPrDetail")}</strong>
						</div>
					</div>
				) : (
					<>
						<div className="git-detail-head">
							<div className="git-detail-head-main">
								<GitDetailBack label={t("scm.pr.backToReviewList")} onClick={backToList} />
								<span className="git-detail-number mono">#{detail.number}</span>
								<strong className="git-detail-title" title={detail.title}>
									{detail.title}
								</strong>
								{stateBadge && <span className={stateBadgeClass(stateBadge.tone)}>{stateBadge.label}</span>}
								<span className="spacer" />
								<div className="git-detail-head-actions">
									<button type="button" className="btn sm ghost" data-tip={t("scm.pr.openPrPageBrowser")} onClick={() => openInBrowser(detail.url)}>
										<Icon name="external" size={12} /> GitHub
									</button>
									<Dropdown
										variant="icon"
										align="right"
										direction="down"
										title={t("scm.pr.prActions")}
										className="icon-btn sm"
										trigger={<Icon name="more" size={13} />}
									>
										{(close) => (
											<>
												<button
													type="button"
													className="dropdown-item"
													onClick={() => {
														close();
														void navigator.clipboard?.writeText(detail.url).then(() => notify(t("scm.pr.copiedPrLink"), "ok")).catch(() => notify(t("scm.pr.copyFailed"), "error"));
													}}
												>
													<span className="di-main">{t("scm.pr.copyReviewLink")}</span>
												</button>
												{detail.isDraft && (
													<button
														type="button"
														className="dropdown-item"
														disabled={busy === "ready"}
														onClick={() => {
															close();
															toggleState("ready");
														}}
													>
														<span className="di-main">{t("scm.pr.markReady")}</span>
													</button>
												)}
												{detail.state === "OPEN" ? (
													<button
														type="button"
														className="dropdown-item"
														disabled={busy === "close"}
														onClick={() => {
															close();
															if (window.confirm(t("scm.pr.confirmClose", { number: detail.number }))) toggleState("close");
														}}
													>
														<span className="di-main danger-text">{t("scm.pr.closePr")}</span>
													</button>
												) : (
													<button
														type="button"
														className="dropdown-item"
														disabled={busy === "reopen"}
														onClick={() => {
															close();
															toggleState("reopen");
														}}
													>
														<span className="di-main">{t("scm.pr.reopenPr")}</span>
													</button>
												)}
												<button
													type="button"
													className="dropdown-item"
													onClick={() => {
														close();
														setTick((t) => t + 1);
													}}
												>
													<span className="di-main">{t("scm.pr.refreshDetail")}</span>
												</button>
											</>
										)}
									</Dropdown>
								</div>
							</div>

							<div className="git-detail-meta">
								<span className="git-detail-meta-item git-detail-author-item">
									<span className="gh-avatar" aria-hidden="true">
										{(detail.author || "?").slice(0, 1).toUpperCase()}
									</span>
									<strong className="git-detail-author">{detail.author}</strong>
								</span>
								<span className="git-detail-branches" title={`${detail.headRefName} → ${detail.baseRefName}`}>
									<span className="mono git-detail-branch">{detail.headRefName}</span>
									<Icon name="arrow-right" size={11} />
									<span className="mono git-detail-branch">{detail.baseRefName}</span>
								</span>
								<span className="git-detail-delta" title={`+${detail.additions} -${detail.deletions} · ${t("scm.pr.filesCount", { count: detail.changedFiles })}`}>
									<span className="git-delta-add">+{detail.additions}</span>
									<span className="git-delta-del">-{detail.deletions}</span>
									<span className="faint">{t("scm.pr.filesCount", { count: detail.changedFiles })}</span>
								</span>
								<span className="git-detail-pills">
									{detail.reviewDecision && <span className="badge blue">{reviewDecisionLabel(detail.reviewDecision)}</span>}
									<span
										className={`badge ${checkSummaryTone(detail.checks) === "red" ? "red" : checkSummaryTone(detail.checks) === "amber" ? "amber" : checkSummaryTone(detail.checks) === "green" ? "green" : ""}`}
									>
										{checkSummaryText(detail.checks)}
									</span>
									{detail.viewerReview && <span className="badge accent">{viewerReviewLabel(detail.viewerReview)}</span>}
									{detail.autoMerge?.enabled && <span className="badge blue">{t("scm.pr.autoMergeOnBadge")}</span>}
								</span>
								{blocker && <span className="git-pr-blocker">{blocker}</span>}
							</div>
						</div>

						<div className="git-pr-actions">
							<button type="button" className="btn sm" onClick={() => setReviewOpen((v) => !v)}>
								<Icon name="edit" size={12} /> {t("scm.workbench.tabReview")}
							</button>
							{!detail.viewerDidAuthor && detail.state === "OPEN" && detail.viewerReview !== "APPROVED" && (
								<button
									type="button"
									className="btn sm"
									disabled={busy === "review"}
									data-tip={t("scm.pr.quickApproveTip")}
									onClick={() => {
										setReviewEvent("approve");
										setReviewOpen(true);
									}}
								>
									<Icon name="check" size={12} /> {t("scm.pr.approve")}
								</button>
							)}
							{detail.autoMerge?.enabled ? (
								<button type="button" className="btn sm" disabled={busy === "disable-auto"} onClick={disableAutoMerge}>
									{t("scm.pr.cancelAutoMerge")}
								</button>
							) : (
								<Dropdown
									disabled={!mergeReady || methods.length === 0 || Boolean(busy)}
									title={mergeReady ? t("scm.pr.mergePr") : (blocker || t("scm.pr.cannotMergeYet"))}
									trigger={
										<>
											<Icon name="git" size={12} /> {detail.state === "MERGED" ? t("scm.pr.stateMerged") : t("scm.pr.mergeAction")}
										</>
									}
								>
									{(close) => (
										<>
											<div className="dropdown-label">{t("scm.pr.mergeNow")}</div>
											{methods.map((method) => (
												<button
													key={method}
													type="button"
													className="dropdown-item"
													onClick={() => {
														close();
														merge(method, false, mergeDeleteBranch);
													}}
												>
													<span className="di-main">{MERGE_METHOD_LABEL[method] ?? method}</span>
												</button>
											))}
											{canAutoMerge && (
												<>
													<div className="dropdown-label">{t("scm.pr.autoMergeWhenReady")}</div>
													{methods.map((method) => (
														<button
															key={`auto-${method}`}
															type="button"
															className="dropdown-item"
															onClick={() => {
																close();
																merge(method, true, mergeDeleteBranch);
															}}
														>
															<span className="di-main">{t("scm.pr.autoPrefix", { label: MERGE_METHOD_LABEL[method] ?? method })}</span>
															<span className="di-sub">{t("scm.pr.autoMergeSub")}</span>
														</button>
													))}
												</>
											)}
											<div className="dropdown-label">{t("scm.pr.afterMerge")}</div>
											<label className="dropdown-item" style={{ cursor: "pointer" }} onClick={(e) => e.stopPropagation()}>
												<input type="checkbox" checked={mergeDeleteBranch} onChange={(e) => setMergeDeleteBranch(e.target.checked)} />
												<span className="di-main">{t("scm.pr.deleteBranch")}</span>
											</label>
										</>
									)}
								</Dropdown>
							)}
						</div>

						{reviewOpen && (
							<div className="git-review-box">
								<div className="row" style={{ gap: 6 }}>
									{(["approve", "comment", "request_changes"] as const).map((ev) => (
										<button
											key={ev}
											type="button"
											className={`btn sm ${reviewEvent === ev ? "primary" : "ghost"}`}
											disabled={ev !== "comment" && detail.viewerDidAuthor}
											data-tip={ev !== "comment" && detail.viewerDidAuthor ? t("scm.pr.cannotReviewOwn") : undefined}
											onClick={() => setReviewEvent(ev)}
										>
											{ev === "approve" ? t("scm.pr.approve") : ev === "request_changes" ? t("scm.review.decisionChangesRequested") : t("scm.issues.comment")}
										</button>
									))}
									<span className="spacer" />
									<button type="button" className="btn sm ghost" onClick={() => setReviewOpen(false)}>
										{t("scm.common.cancel")}
									</button>
								</div>
								<textarea
									className="input"
									style={{ minHeight: 70, fontSize: 12 }}
									placeholder={reviewEvent === "approve" ? t("scm.pr.approveNotePlaceholder") : t("scm.pr.reviewNotePlaceholder")}
									value={reviewBody}
									onChange={(e) => setReviewBody(e.target.value)}
									onKeyDown={(e) => {
										if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
											e.preventDefault();
											submitReview(reviewEvent, reviewBody);
										}
									}}
								/>
								<div className="row" style={{ gap: 6 }}>
									<span className="faint" style={{ fontSize: 11 }}>
										{detail.viewerDidAuthor ? t("scm.pr.ownPrCommentOnly") : t("scm.pr.ctrlEnterSubmit")}
									</span>
									<span className="spacer" />
									<button
										type="button"
										className="btn sm primary"
										disabled={busy === "review" || (reviewEvent !== "approve" && !reviewBody.trim())}
										onClick={() => submitReview(reviewEvent, reviewBody)}
									>
										{busy === "review" ? t("scm.pr.submitting") : t("scm.pr.submitReview")}
									</button>
								</div>
							</div>
						)}

						<div className="scm-tabs git-pr-tabs">
							{(
								[
									["overview", t("scm.pr.tabOverview")],
									["conversation", t("scm.pr.tabConversation", { count: detail.comments.length + detail.threads.length + detail.reviews.length })],
									["checks", t("scm.pr.tabChecks", { count: detail.checkList.length })],
									["files", t("scm.pr.tabFiles", { count: detail.files.length })],
								] as const
							).map(([key, label]) => (
								<button key={key} type="button" className={`btn sm ${detailTab === key ? "primary" : "ghost"}`} onClick={() => setDetailTab(key)}>
									{label}
								</button>
							))}
						</div>

						<div className="diff-scroll git-pr-tab-body" style={{ maxHeight: "none", flex: 1 }}>
							{detailTab === "overview" && (
								<div className="git-pr-overview">
									{detail.labels.length > 0 && (
										<div className="row" style={{ gap: 6, flexWrap: "wrap" }}>
											{detail.labels.map((label) => (
												<span key={label} className="badge blue">{label}</span>
											))}
										</div>
									)}
									<pre className="gh-body-text">{detail.body?.trim() || t("scm.common.noDescription")}</pre>
									{sortedReviews.length > 0 && (
										<>
											<div className="git-subhead">{t("scm.pr.reviewsHeading")}</div>
											{sortedReviews.map((review, i) => (
												<div key={`${review.author}-${i}`} className="gh-review-row">
													<strong>{review.author || t("scm.common.unknown")}</strong>
													<span className="badge blue">{review.state}</span>
													<span className="faint">{relativeTime(review.submittedAt)}</span>
													{review.body && <div className="gh-comment-body">{review.body}</div>}
												</div>
											))}
										</>
									)}
								</div>
							)}

							{detailTab === "conversation" && (
								<div className="git-pr-conversation">
									<div className="gh-comment-box">
										<textarea
											className="input"
											style={{ minHeight: 60, fontSize: 12 }}
											placeholder={t("scm.issues.writeCommentPlaceholder")}
											value={commentBody}
											onChange={(e) => setCommentBody(e.target.value)}
											onKeyDown={(e) => {
												if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
													e.preventDefault();
													comment();
												}
											}}
										/>
										<div className="row">
											<span className="spacer" />
											<button type="button" className="btn sm primary" disabled={!commentBody.trim() || busy === "comment"} onClick={comment}>
												{busy === "comment" ? t("scm.issues.sending") : t("scm.issues.comment")}
											</button>
										</div>
									</div>

									{sortedThreads.length > 0 && (
										<>
											<div className="git-subhead">{t("scm.pr.inlineThreadsHeading", { count: sortedThreads.length })}</div>
											{sortedThreads.map((thread: GitHubReviewThread) => (
												<div key={thread.id} className={`gh-thread ${thread.resolved ? "resolved" : ""}`}>
													<div className="gh-thread-head">
														<span className="mono">{thread.path}{typeof thread.line === "number" ? `:${thread.line}` : ""}</span>
														{thread.resolved && <span className="badge green">{t("scm.changes.markResolved")}</span>}
														{thread.outdated && <span className="badge">{t("scm.pr.outdated")}</span>}
													</div>
													{thread.comments.map((c) => (
														<CommentItem
															key={c.id}
															comment={c}
															onReaction={react}
															replyBusy={busy === "reply"}
															onReply={c.databaseId ? (target, text) => replyThread(target, text) : undefined}
														/>
													))}
												</div>
											))}
										</>
									)}

									<div className="git-subhead">{t("scm.pr.conversationCommentsHeading", { count: conversationComments.length })}</div>
									{conversationComments.length === 0 ? (
										<div className="scm-empty">{t("scm.issues.noComments")}</div>
									) : (
										conversationComments.map((c) => <CommentItem key={c.id} comment={c} onReaction={react} />)
									)}
								</div>
							)}

							{detailTab === "checks" && (
								<div className="git-pr-checks">
									<div className="row" style={{ gap: 6, marginBottom: 8 }}>
										<span className="faint" style={{ fontSize: 11.5 }}>
											{checkSummaryText(detail.checks)}
										</span>
										<span className="spacer" />
										<button type="button" className="btn sm ghost" onClick={() => setTick((t) => t + 1)}>
											<Icon name="refresh" size={11} /> {t("scm.common.refresh")}
										</button>
									</div>
									{detail.checkList.length === 0 && <div className="scm-empty">{t("scm.pr.noPrChecks")}</div>}
									{detail.checkList.map((check) => (
										<div key={`${check.workflow ?? ""}-${check.name}`} className="git-check-row">
											<span className={`git-check-dot tone-${checkBucketTone(check.bucket)}`} aria-hidden="true" />
											<div className="git-check-main">
												<div className="git-check-name">
													{check.name}
													{check.workflow && <span className="faint"> · {check.workflow}</span>}
												</div>
												<div className="git-check-sub">
													<span>{check.state}</span>
													{check.description && <span className="faint"> · {check.description}</span>}
													{check.startedAt && <span className="faint"> · {relativeTime(check.startedAt)}</span>}
												</div>
											</div>
											{check.link && (
												<>
													{(check.bucket === "fail" || check.bucket === "cancel") && (
														<button type="button" className="btn sm ghost" disabled={checkLogLoading} onClick={() => void openCheckLog(check)}>
															{t("scm.pr.viewLog")}
														</button>
													)}
													<button type="button" className="icon-btn sm" data-tip={t("scm.common.openInGitHub")} aria-label={t("scm.pr.openCheckOnGitHub")} onClick={() => openInBrowser(check.link!)}>
														<Icon name="external" size={12} />
													</button>
												</>
											)}
										</div>
									))}
								</div>
							)}

							{detailTab === "files" && (
								<div className="git-pr-files">
									<div className="row" style={{ gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
										<button
											type="button"
											className={`btn sm ${selectedFile === null ? "primary" : "ghost"}`}
											onClick={() => setSelectedFile(null)}
										>
											{t("scm.common.allCount", { count: detail.files.length })}
										</button>
										{detail.files.map((f) => (
											<button
												key={f.path}
												type="button"
												className={`scm-file-chip mono ${selectedFile === f.path ? "active" : ""}`}
												title={f.path}
												onClick={() => setSelectedFile(f.path)}
											>
												{f.status} {f.path}
											</button>
										))}
									</div>
									{prFilesLoading ? (
										<div className="files-placeholder">{t("scm.pr.readingPrDiff")}</div>
									) : filesForTab.length === 0 ? (
										<div className="files-placeholder">{t("scm.pr.noDiffToShow")}</div>
									) : (
										filesForTab
											.filter((file) => selectedFile === null || file.path === selectedFile)
											.map((file) => (
												<div key={file.path} className="git-pr-file-block">
													{selectedFile === null && <div className="scm-commit-file-head mono">{file.path}</div>}
													<DiffView text={file.diff} />
												</div>
											))
									)}
								</div>
							)}
						</div>
					</>
				)}
			</div>

			{checkLog && (
				<Modal
					title={<span className="mono" style={{ fontSize: 12.5 }}>{t("scm.pr.checkLogTitle", { suffix: checkLog.jobId ? ` · job ${checkLog.jobId}` : checkLog.runId ? ` · run ${checkLog.runId}` : "" })}</span>}
					onClose={() => setCheckLog(null)}
					size="xl"
					flushBody
					footer={
						<>
							<button type="button" className="btn" onClick={() => window.open(checkLog.link ?? "", "_blank", "noopener,noreferrer")}>
								{t("scm.common.openInGitHub")}
							</button>
							<button type="button" className="btn" onClick={() => setCheckLog(null)}>{t("scm.common.close")}</button>
						</>
					}
				>
					<div className="git-check-log">
						{checkLogLoading ? (
							<div className="files-placeholder">{t("scm.pr.readingLog")}</div>
						) : checkLog.available ? (
							<pre>{checkLog.log || t("scm.pr.emptyLog")}</pre>
						) : (
							<div className="files-placeholder">{checkLog.message ?? t("scm.pr.cannotReadLog")}</div>
						)}
					</div>
				</Modal>
			)}
		</div>
	);
}
