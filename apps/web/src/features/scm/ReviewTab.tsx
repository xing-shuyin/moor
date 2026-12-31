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

const CODE_HINT: Record<string, string> = {
	gh_missing: "先安装 GitHub CLI（下面的命令可复制），装好后回来点「重新检测」，再一键登录即可。",
	gh_not_authed: "还没登录 GitHub。点「一键登录 GitHub」：这里会给出一次性验证码，在 GitHub 输入后自动完成登录——不用去 GitHub 设置，也不用开终端敲 gh auth login。",
	no_remote: "为仓库添加 GitHub 远端：`git remote add origin git@github.com:owner/repo.git`。",
	unsupported_host: "当前只集成 GitHub（github.com）；其他托管平台的 PR 仍可在浏览器中查看。",
	no_repo: "先在当前工作区执行 `git init` 并关联远端仓库。",
	gh_error: "gh 已安装但访问仓库失败：可能是令牌权限/过期，重新登录通常可以修好；也可能是当前账号没有该仓库的访问权限。",
};

/**
 * Shared empty/error state for the GitHub tabs. Besides explaining what is wrong it fixes the two
 * common cases in place: `gh_not_authed` → one-click GitHub device-flow login (the same flow
 * `gh auth login --web` uses, token is written straight into the host's gh config), `gh_missing` →
 * copy the platform's install command.
 */
export function GitHubConnectPanel({ workspaceId, ghStatus, loading, onRecheck }: GitHubConnectPanelProps) {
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
					setLoginError("验证码已过期，请重新点击「一键登录 GitHub」。");
					return;
				}
				try {
					const res = await api.post<GitHubLoginPoll>(`/api/workspaces/${workspaceId}/github/login/poll`, {
						sessionId: session.sessionId,
					});
					if (!aliveRef.current) return;
					if (res.status === "pending") {
						setLoginStatus("等待你在浏览器里确认授权…");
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
					setLoginError(res.message ?? (res.status === "denied" ? "你取消了 GitHub 授权。" : "登录失败，请重试。"));
				} catch (err) {
					if (!aliveRef.current) return;
					setLogin(null);
					setLoginError(errorText(err));
				}
			}, Math.max(2, intervalSec) * 1000);
		},
		[workspaceId, onRecheck, stopPolling],
	);

	const startLogin = async () => {
		setLoginBusy(true);
		setLoginError(null);
		try {
			const res = await api.post<GitHubLoginStart>(`/api/workspaces/${workspaceId}/github/login/start`, {});
			setLogin(res);
			setLoginStatus("等待你在浏览器里确认授权…");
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
			<strong style={{ fontSize: 13 }}>GitHub 集成未连接</strong>
			<span className="git-gh-reason">{loading ? "正在检测 gh 与远端仓库…" : (ghStatus?.reason ?? "尚未检测")}</span>
			{code && CODE_HINT[code] && !login && <span className="faint git-gh-hint">{CODE_HINT[code]}</span>}

			{login ? (
				<div className="git-gh-login">
					<div className="git-gh-login-step">
						<span className="git-gh-step-num">1</span>
						<span>
							打开 <span className="mono">github.com/login/device</span>
						</span>
						<button
							type="button"
							className="btn sm"
							onClick={() => window.open(login.verificationUri, "_blank", "noopener,noreferrer")}
						>
							<Icon name="external" size={12} /> 打开授权页
						</button>
					</div>
					<div className="git-gh-login-step">
						<span className="git-gh-step-num">2</span>
						<span>输入一次性验证码</span>
						<button
							type="button"
							className="git-gh-user-code mono"
							data-tip="点击复制验证码"
							aria-label="复制验证码"
							onClick={() => copy(login.userCode, "code")}
						>
							{login.userCode}
						</button>
						<button type="button" className="btn sm ghost" onClick={() => copy(login.userCode, "code")}>
							<Icon name={copied === "code" ? "check" : "copy"} size={12} /> {copied === "code" ? "已复制" : "复制"}
						</button>
					</div>
					<span className="faint git-gh-hint">{loginStatus || "等待你在浏览器里确认授权…"}（自动检测，无需刷新）</span>
					<button
						type="button"
						className="btn sm ghost"
						onClick={() => {
							stopPolling();
							setLogin(null);
						}}
					>
						取消登录
					</button>
				</div>
			) : (
				<>
					<div className="git-gh-actions">
						{(code === "gh_not_authed" || code === "gh_error") && (
							<button type="button" className="btn sm primary" disabled={loginBusy} onClick={() => void startLogin()}>
								<Icon name="git" size={12} />{" "}
								{loginBusy ? "正在请求验证码…" : code === "gh_error" ? "重新登录 GitHub" : "一键登录 GitHub"}
							</button>
						)}
						{code === "gh_missing" && ghStatus?.installCommand && (
							<button type="button" className="btn sm" onClick={() => copy(ghStatus.installCommand!, "install")}>
								<Icon name={copied === "install" ? "check" : "copy"} size={12} /> {copied === "install" ? "已复制安装命令" : "复制安装命令"}
							</button>
						)}
						<button type="button" className="btn sm" disabled={loading} onClick={onRecheck}>
							<Icon name="refresh" size={12} /> 重新检测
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
	const [replyOpen, setReplyOpen] = useState(false);
	const [replyBody, setReplyBody] = useState("");
	const reactions = useMemo(() => comment.reactions ?? [], [comment.reactions]);
	return (
		<div className="gh-comment">
			<div className="gh-comment-head">
				<span className="gh-avatar" aria-hidden="true">
					{(comment.author || "?").slice(0, 1).toUpperCase()}
				</span>
				<strong className="gh-comment-author">{comment.author || "未知"}</strong>
				<span className="faint">{relativeTime(comment.createdAt)}</span>
				<span className="spacer" />
				{comment.url && (
					<a className="icon-btn sm" href={comment.url} target="_blank" rel="noreferrer" data-tip="在 GitHub 打开" aria-label="在 GitHub 打开评论">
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
						data-tip={`${reactionLabel(r.content)}（${r.count}）`}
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
					title="添加表情反应"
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
					<button type="button" className="icon-btn sm" data-tip="回复" aria-label="回复此评论" onClick={() => setReplyOpen((v) => !v)}>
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
						placeholder="回复这条评审意见…"
					/>
					<div className="row" style={{ gap: 6 }}>
						<button type="button" className="btn sm ghost" onClick={() => setReplyOpen(false)}>
							取消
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
							{replyBusy ? "发送中…" : "回复"}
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
				notify(`已创建 PR #${created.number}`, "ok");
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
			notify(kind === "close" ? "已关闭 PR" : kind === "reopen" ? "已重新打开 PR" : "已标记为可评审", "ok");
		});

	const merge = (method: string, auto: boolean, removeBranch: boolean) => {
		if (!detail) return;
		const label = MERGE_METHOD_LABEL[method] ?? method;
		if (!auto && !window.confirm(`确定以「${label}」合并 PR #${detail.number}？`)) return;
		void act("merge", async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/pulls/${detail.number}/merge`, {
				method,
				auto,
				deleteBranch: removeBranch,
			});
			notify(auto ? "已启用自动合并" : "已合并 PR", "ok");
		});
	};

	const disableAutoMerge = () => {
		if (!detail) return;
		void act("disable-auto", async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/pulls/${detail.number}/auto-merge/disable`, {});
			notify("已取消自动合并", "ok");
		});
	};

	const submitReview = (event: "comment" | "approve" | "request_changes", text: string) => {
		if (!detail) return;
		void act("review", async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/pulls/${detail.number}/review`, { event, body: text.trim() || undefined });
			notify(event === "approve" ? "已批准 PR" : event === "request_changes" ? "已要求修改" : "已提交评审", "ok");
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
			notify("已发表评论", "ok");
		});
	};

	const replyThread = async (threadComment: GitHubComment, text: string) => {
		if (!detail || !threadComment.databaseId) return;
		await act("reply", async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/pulls/${detail.number}/replies`, {
				commentId: threadComment.databaseId,
				body: text,
			});
			notify("已回复评论", "ok");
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
		setCheckLog({ available: false, link: check.link, log: "", message: "正在读取日志…" });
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
						<a className="mono git-review-repo" href={ghStatus.repo.url} target="_blank" rel="noreferrer" data-tip="在 GitHub 打开仓库">
							{ghStatus.repo.nameWithOwner}
						</a>
					)}
					{ghStatus?.login && <span className="faint" style={{ fontSize: 11 }}>@{ghStatus.login}</span>}
					<span className="spacer" />
					<button type="button" className="icon-btn sm" data-tip="刷新 PR 列表" aria-label="刷新 PR 列表" onClick={() => setTick((t) => t + 1)}>
						<Icon name="refresh" size={12} />
					</button>
				</div>
				<div className="git-review-toolbar">
					{(["open", "closed", "all"] as const).map((s) => (
						<button key={s} type="button" className={`btn sm ${stateFilter === s ? "primary" : "ghost"}`} onClick={() => setStateFilter(s)}>
							{s === "open" ? "开放" : s === "closed" ? "已关闭" : "全部"}
						</button>
					))}
					<span className="spacer" />
					<button type="button" className="btn sm primary" data-tip="从当前分支创建 PR" onClick={() => setComposerOpen((v) => !v)}>
						<Icon name="plus" size={12} /> 新建 PR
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
						placeholder="搜索 PR（标题/编号/作者）…"
					/>
					<button type="submit" className="btn sm">搜索</button>
					{search && (
						<button
							type="button"
							className="btn sm ghost"
							onClick={() => {
								setSearchInput("");
								setSearch("");
							}}
						>
							清除
						</button>
					)}
				</form>

				{composerOpen && (
					<div className="git-pr-composer">
						<div className="git-pr-composer-row">
							<label>合并到</label>
							<select className="input" value={base} onChange={(e) => setBase(e.target.value)}>
								<option value="">选择目标分支…</option>
								{baseChoices.map((b) => (
									<option key={b} value={b}>{b}</option>
								))}
							</select>
						</div>
						<div className="git-pr-composer-row">
							<label>来源分支</label>
							<select className="input" value={head} onChange={(e) => setHead(e.target.value)}>
								<option value="">选择来源分支…</option>
								{Array.from(new Set([status.branch, ...ctx.branchNames].filter(Boolean))).map((b) => (
									<option key={b} value={b}>{b}</option>
								))}
							</select>
						</div>
						<input className="input" placeholder="PR 标题" value={title} onChange={(e) => setTitle(e.target.value)} />
						<textarea
							className="input"
							style={{ minHeight: 60, fontSize: 12 }}
							placeholder="描述（可选）"
							value={body}
							onChange={(e) => setBody(e.target.value)}
						/>
						<div className="row" style={{ gap: 8 }}>
							<label className="row" style={{ gap: 5, fontSize: 11.5 }}>
								<input type="checkbox" checked={draft} onChange={(e) => setDraft(e.target.checked)} />
								创建为草稿
							</label>
							<span className="spacer" />
							<button type="button" className="btn sm ghost" onClick={() => setComposerOpen(false)}>
								取消
							</button>
							<button
								type="button"
								className="btn sm primary"
								disabled={!base || !head || base === head || !title.trim() || busy === "create-pr"}
								onClick={createPull}
							>
								{busy === "create-pr" ? "创建中…" : draft ? "创建草稿 PR" : "创建 PR"}
							</button>
						</div>
					</div>
				)}

				<div className="git-pr-list">
					{listLoading && pulls.length === 0 ? (
						<div className="scm-empty">正在读取 Pull Request…</div>
					) : pulls.length === 0 ? (
						<div className="scm-empty">没有匹配的 Pull Request</div>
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
										{pull.checks.total > 0 ? ` · 检查 ${checkSummaryText(pull.checks)}` : ""}
									</span>
								</button>
							);
						})
					)}
				</div>
			</div>

			<div className="files-preview git-pr-detail">
				{selectedNumber === null ? (
					<div className="files-placeholder">选择左侧 Pull Request 查看详情，或点「新建 PR」</div>
				) : !detail || detail.number !== selectedNumber ? (
					<div className="git-detail-head">
						<div className="git-detail-head-main">
							<GitDetailBack label="返回评审列表" onClick={backToList} />
							<span className="git-detail-number mono">#{selectedNumber}</span>
							<strong className="git-detail-title">正在读取 PR 详情…</strong>
						</div>
					</div>
				) : (
					<>
						<div className="git-detail-head">
							<div className="git-detail-head-main">
								<GitDetailBack label="返回评审列表" onClick={backToList} />
								<span className="git-detail-number mono">#{detail.number}</span>
								<strong className="git-detail-title" title={detail.title}>
									{detail.title}
								</strong>
								{stateBadge && <span className={stateBadgeClass(stateBadge.tone)}>{stateBadge.label}</span>}
								<span className="spacer" />
								<div className="git-detail-head-actions">
									<button type="button" className="btn sm ghost" data-tip="在浏览器打开 PR 页面" onClick={() => openInBrowser(detail.url)}>
										<Icon name="external" size={12} /> GitHub
									</button>
									<Dropdown
										variant="icon"
										align="right"
										direction="down"
										title="PR 操作"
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
														void navigator.clipboard?.writeText(detail.url).then(() => notify("已复制 PR 链接", "ok")).catch(() => notify("复制失败", "error"));
													}}
												>
													<span className="di-main">复制评审链接</span>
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
														<span className="di-main">标记为可评审</span>
													</button>
												)}
												{detail.state === "OPEN" ? (
													<button
														type="button"
														className="dropdown-item"
														disabled={busy === "close"}
														onClick={() => {
															close();
															if (window.confirm(`关闭 PR #${detail.number}？`)) toggleState("close");
														}}
													>
														<span className="di-main danger-text">关闭 PR</span>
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
														<span className="di-main">重新打开 PR</span>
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
													<span className="di-main">刷新详情</span>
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
								<span className="git-detail-delta" title={`+${detail.additions} -${detail.deletions} · ${detail.changedFiles} 个文件`}>
									<span className="git-delta-add">+{detail.additions}</span>
									<span className="git-delta-del">-{detail.deletions}</span>
									<span className="faint">{detail.changedFiles} 个文件</span>
								</span>
								<span className="git-detail-pills">
									{detail.reviewDecision && <span className="badge blue">{reviewDecisionLabel(detail.reviewDecision)}</span>}
									<span
										className={`badge ${checkSummaryTone(detail.checks) === "red" ? "red" : checkSummaryTone(detail.checks) === "amber" ? "amber" : checkSummaryTone(detail.checks) === "green" ? "green" : ""}`}
									>
										{checkSummaryText(detail.checks)}
									</span>
									{detail.viewerReview && <span className="badge accent">{viewerReviewLabel(detail.viewerReview)}</span>}
									{detail.autoMerge?.enabled && <span className="badge blue">自动合并已开启</span>}
								</span>
								{blocker && <span className="git-pr-blocker">{blocker}</span>}
							</div>
						</div>

						<div className="git-pr-actions">
							<button type="button" className="btn sm" onClick={() => setReviewOpen((v) => !v)}>
								<Icon name="edit" size={12} /> 评审
							</button>
							{!detail.viewerDidAuthor && detail.state === "OPEN" && detail.viewerReview !== "APPROVED" && (
								<button
									type="button"
									className="btn sm"
									disabled={busy === "review"}
									data-tip="快速批准（可填写可选说明）"
									onClick={() => {
										setReviewEvent("approve");
										setReviewOpen(true);
									}}
								>
									<Icon name="check" size={12} /> 批准
								</button>
							)}
							{detail.autoMerge?.enabled ? (
								<button type="button" className="btn sm" disabled={busy === "disable-auto"} onClick={disableAutoMerge}>
									取消自动合并
								</button>
							) : (
								<Dropdown
									disabled={!mergeReady || methods.length === 0 || Boolean(busy)}
									title={mergeReady ? "合并 PR" : (blocker || "暂不能合并")}
									trigger={
										<>
											<Icon name="git" size={12} /> {detail.state === "MERGED" ? "已合并" : "合并"}
										</>
									}
								>
									{(close) => (
										<>
											<div className="dropdown-label">立即合并</div>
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
													<div className="dropdown-label">满足条件后自动合并</div>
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
															<span className="di-main">自动 · {MERGE_METHOD_LABEL[method] ?? method}</span>
															<span className="di-sub">检查与评审通过后自动合并（合并队列仓库会入队）</span>
														</button>
													))}
												</>
											)}
											<div className="dropdown-label">合并后</div>
											<label className="dropdown-item" style={{ cursor: "pointer" }} onClick={(e) => e.stopPropagation()}>
												<input type="checkbox" checked={mergeDeleteBranch} onChange={(e) => setMergeDeleteBranch(e.target.checked)} />
												<span className="di-main">删除分支</span>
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
											data-tip={ev !== "comment" && detail.viewerDidAuthor ? "不能评审自己的 PR" : undefined}
											onClick={() => setReviewEvent(ev)}
										>
											{ev === "approve" ? "批准" : ev === "request_changes" ? "要求修改" : "评论"}
										</button>
									))}
									<span className="spacer" />
									<button type="button" className="btn sm ghost" onClick={() => setReviewOpen(false)}>
										取消
									</button>
								</div>
								<textarea
									className="input"
									style={{ minHeight: 70, fontSize: 12 }}
									placeholder={reviewEvent === "approve" ? "批准说明（可选）" : "评审说明（必填）"}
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
										{detail.viewerDidAuthor ? "这是你自己的 PR，只能提交评论型评审。" : "Ctrl+Enter 提交"}
									</span>
									<span className="spacer" />
									<button
										type="button"
										className="btn sm primary"
										disabled={busy === "review" || (reviewEvent !== "approve" && !reviewBody.trim())}
										onClick={() => submitReview(reviewEvent, reviewBody)}
									>
										{busy === "review" ? "提交中…" : "提交评审"}
									</button>
								</div>
							</div>
						)}

						<div className="scm-tabs git-pr-tabs">
							{(
								[
									["overview", "概览"],
									["conversation", `对话 (${detail.comments.length + detail.threads.length + detail.reviews.length})`],
									["checks", `检查 (${detail.checkList.length})`],
									["files", `文件 (${detail.files.length})`],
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
									<pre className="gh-body-text">{detail.body?.trim() || "（没有描述）"}</pre>
									{sortedReviews.length > 0 && (
										<>
											<div className="git-subhead">评审</div>
											{sortedReviews.map((review, i) => (
												<div key={`${review.author}-${i}`} className="gh-review-row">
													<strong>{review.author || "未知"}</strong>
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
											placeholder="写评论（Ctrl+Enter 发送）"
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
												{busy === "comment" ? "发送中…" : "发表评论"}
											</button>
										</div>
									</div>

									{sortedThreads.length > 0 && (
										<>
											<div className="git-subhead">行内评审意见（{sortedThreads.length}）</div>
											{sortedThreads.map((thread: GitHubReviewThread) => (
												<div key={thread.id} className={`gh-thread ${thread.resolved ? "resolved" : ""}`}>
													<div className="gh-thread-head">
														<span className="mono">{thread.path}{typeof thread.line === "number" ? `:${thread.line}` : ""}</span>
														{thread.resolved && <span className="badge green">已解决</span>}
														{thread.outdated && <span className="badge">已过时</span>}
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

									<div className="git-subhead">对话评论（{conversationComments.length}）</div>
									{conversationComments.length === 0 ? (
										<div className="scm-empty">还没有评论</div>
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
											<Icon name="refresh" size={11} /> 刷新
										</button>
									</div>
									{detail.checkList.length === 0 && <div className="scm-empty">该 PR 没有检查项</div>}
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
															查看日志
														</button>
													)}
													<button type="button" className="icon-btn sm" data-tip="在 GitHub 打开" aria-label="在 GitHub 打开检查" onClick={() => openInBrowser(check.link!)}>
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
											全部 ({detail.files.length})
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
										<div className="files-placeholder">正在读取 PR 差异…</div>
									) : filesForTab.length === 0 ? (
										<div className="files-placeholder">没有可显示的差异</div>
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
					title={<span className="mono" style={{ fontSize: 12.5 }}>检查日志{checkLog.jobId ? ` · job ${checkLog.jobId}` : checkLog.runId ? ` · run ${checkLog.runId}` : ""}</span>}
					onClose={() => setCheckLog(null)}
					size="xl"
					flushBody
					footer={
						<>
							<button type="button" className="btn" onClick={() => window.open(checkLog.link ?? "", "_blank", "noopener,noreferrer")}>
								在 GitHub 打开
							</button>
							<button type="button" className="btn" onClick={() => setCheckLog(null)}>关闭</button>
						</>
					}
				>
					<div className="git-check-log">
						{checkLogLoading ? (
							<div className="files-placeholder">正在读取日志…</div>
						) : checkLog.available ? (
							<pre>{checkLog.log || "（日志为空）"}</pre>
						) : (
							<div className="files-placeholder">{checkLog.message ?? "无法读取日志"}</div>
						)}
					</div>
				</Modal>
			)}
		</div>
	);
}
