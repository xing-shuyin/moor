import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GitHubComment, GitHubIssueDetail, GitHubIssueSummary, GitHubStatus } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import type { ScmContext } from "./context";
import { filterIssues, relativeTime } from "./git-utils";
import { GitHubConnectPanel, GitDetailBack } from "./ReviewTab";

export interface IssuesTabProps {
	ctx: ScmContext;
	ghStatus: GitHubStatus | null;
	ghLoading: boolean;
	onRecheck: () => void;
}

export function IssuesTab({ ctx, ghStatus, ghLoading, onRecheck }: IssuesTabProps) {
	const { workspaceId, notify } = ctx;
	const available = Boolean(ghStatus?.available);
	const [stateFilter, setStateFilter] = useState<"open" | "closed" | "all">("open");
	const [searchInput, setSearchInput] = useState("");
	const [search, setSearch] = useState("");
	const [issues, setIssues] = useState<GitHubIssueSummary[]>([]);
	/** List column element + its scroll offset: restored when the detail closes in the paged (narrow) layout. */
	const listRef = useRef<HTMLDivElement | null>(null);
	const listScrollRef = useRef(0);
	const [listLoading, setListLoading] = useState(false);
	const [selectedNumber, setSelectedNumber] = useState<number | null>(null);
	const [detail, setDetail] = useState<GitHubIssueDetail | null>(null);
	const [commentBody, setCommentBody] = useState("");
	const [newLabel, setNewLabel] = useState("");
	const [composerOpen, setComposerOpen] = useState(false);
	const [newTitle, setNewTitle] = useState("");
	const [newBody, setNewBody] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [tick, setTick] = useState(0);

	const loadIssues = useCallback(async () => {
		if (!workspaceId || !available) return;
		setListLoading(true);
		try {
			const params = new URLSearchParams({ state: stateFilter, limit: "30" });
			if (search.trim()) params.set("q", search.trim());
			const rows = await api.get<GitHubIssueSummary[]>(`/api/workspaces/${workspaceId}/github/issues?${params.toString()}`);
			setIssues(rows);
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
				const res = await api.get<GitHubIssueDetail>(`/api/workspaces/${workspaceId}/github/issues/${number}`);
				setDetail(res);
			} catch (err) {
				setDetail(null);
				notify(errorText(err), "error");
			}
		},
		[workspaceId, notify],
	);

	useEffect(() => {
		void loadIssues();
	}, [loadIssues, tick]);

	useEffect(() => {
		if (selectedNumber === null) {
			setDetail(null);
			return;
		}
		void loadDetail(selectedNumber);
	}, [selectedNumber, loadDetail, tick]);

	const visible = useMemo(() => filterIssues(issues, search), [issues, search]);

	const act = async (key: string, fn: () => Promise<unknown>) => {
		setBusy(key);
		try {
			await fn();
			setTick((t) => t + 1);
		} catch (err) {
			notify(errorText(err), "error");
		} finally {
			setBusy(null);
		}
	};

	const backToList = () => {
		setSelectedNumber(null);
		setDetail(null);
		setComposerOpen(false);
	};

	const saveListScroll = () => {
		listScrollRef.current = listRef.current?.scrollTop ?? 0;
	};

	// Opening an issue hides the list column in the narrow (paged) layout, which resets its scroll
	// offset — restore it when the detail closes.
	useEffect(() => {
		if (selectedNumber !== null) return;
		const el = listRef.current;
		if (el && listScrollRef.current > 0) el.scrollTop = listScrollRef.current;
	}, [selectedNumber]);

	const comment = () => {
		const text = commentBody.trim();
		if (!detail || !text) return;
		void act("comment", async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/issues/${detail.number}/comments`, { body: text });
			setCommentBody("");
			notify("已评论议题", "ok");
		});
	};

	const toggleState = () => {
		if (!detail) return;
		void act("state", async () => {
			const next = detail.state === "OPEN" ? "closed" : "open";
			await api.post(`/api/workspaces/${workspaceId}/github/issues/${detail.number}/state`, { state: next });
			notify(next === "closed" ? "已关闭议题" : "已重新打开议题", "ok");
		});
	};

	const editLabels = (add?: string[], remove?: string[]) => {
		if (!detail) return;
		void act("labels", async () => {
			await api.post(`/api/workspaces/${workspaceId}/github/issues/${detail.number}/labels`, { add, remove });
			setNewLabel("");
			notify("已更新标签", "ok");
		});
	};

	const branchFromIssue = () => {
		if (!detail) return;
		const name = window.prompt("新分支名（留空则按议题标题自动生成）", "");
		if (name === null) return;
		void act("branch", async () => {
			const res = await api.post<{ ok: boolean; message: string }>(
				`/api/workspaces/${workspaceId}/github/issues/${detail.number}/branch`,
				name.trim() ? { name: name.trim() } : {},
			);
			notify(res.message || "已创建分支", "ok");
			ctx.refresh();
		});
	};

	const createIssue = () => {
		if (!newTitle.trim()) return;
		void act("create", async () => {
			const created = await api.post<GitHubIssueDetail>(`/api/workspaces/${workspaceId}/github/issues`, {
				title: newTitle.trim(),
				body: newBody.trim() || undefined,
			});
			notify(`已创建议题 #${created.number}`, "ok");
			setComposerOpen(false);
			setNewTitle("");
			setNewBody("");
			setSelectedNumber(created.number);
		});
	};

	if (!available) {
		return <GitHubConnectPanel workspaceId={workspaceId} ghStatus={ghStatus} loading={ghLoading} onRecheck={onRecheck} />;
	}

	const comments: GitHubComment[] = [...(detail?.commentList ?? [])].sort((a, b) => (a.createdAt < b.createdAt ? -1 : 1));

	return (
		<div
			className={`files-body git-issues git-paged${selectedNumber !== null ? " has-selection" : ""}`}
			style={{ flex: 1, minHeight: 0 }}
		>
			<div className="scm-side scm-issues-side" ref={listRef}>
				<div className="git-review-head">
					<Icon name="globe" size={13} />
					{ghStatus?.repo && (
						<a className="mono git-review-repo" href={`${ghStatus.repo.url}/issues`} target="_blank" rel="noreferrer" data-tip="在 GitHub 打开议题列表">
							{ghStatus.repo.nameWithOwner} · Issues
						</a>
					)}
					<span className="spacer" />
					<button type="button" className="icon-btn sm" data-tip="刷新议题" aria-label="刷新议题" onClick={() => setTick((t) => t + 1)}>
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
					<button type="button" className="btn sm primary" onClick={() => setComposerOpen((v) => !v)}>
						<Icon name="plus" size={12} /> 新建议题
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
						placeholder="搜索议题（标题/编号/标签）…"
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
						<input className="input" placeholder="议题标题" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
						<textarea
							className="input"
							style={{ minHeight: 60, fontSize: 12 }}
							placeholder="描述（可选）"
							value={newBody}
							onChange={(e) => setNewBody(e.target.value)}
						/>
						<div className="row" style={{ gap: 6 }}>
							<span className="spacer" />
							<button type="button" className="btn sm ghost" onClick={() => setComposerOpen(false)}>
								取消
							</button>
							<button type="button" className="btn sm primary" disabled={!newTitle.trim() || busy === "create"} onClick={createIssue}>
								{busy === "create" ? "创建中…" : "创建议题"}
							</button>
						</div>
					</div>
				)}

				<div className="git-pr-list">
					{listLoading && visible.length === 0 ? (
						<div className="scm-empty">正在读取议题…</div>
					) : visible.length === 0 ? (
						<div className="scm-empty">没有匹配的议题</div>
					) : (
						visible.map((issue) => (
							<button
								key={issue.number}
								type="button"
								className={`commit-row git-pr-row ${selectedNumber === issue.number ? "selected" : ""}`}
								onClick={() => {
									saveListScroll();
									setSelectedNumber(issue.number);
								}}
							>
								<span className="git-pr-number mono">#{issue.number}</span>
								<span className="commit-subject">
									<span className={`badge ${issue.state === "OPEN" ? "green" : "red"}`}>{issue.state === "OPEN" ? "开放" : "已关闭"}</span> {issue.title}
								</span>
								<span className="commit-meta">
									{issue.author} · {relativeTime(issue.updatedAt)}
									{issue.labels.length > 0 ? ` · ${issue.labels.join(", ")}` : ""}
								</span>
							</button>
						))
					)}
				</div>
			</div>

			<div className="files-preview git-issue-detail">
				{selectedNumber === null ? (
					<div className="files-placeholder">选择左侧议题查看详情</div>
				) : !detail || detail.number !== selectedNumber ? (
					<div className="git-detail-head">
						<div className="git-detail-head-main">
							<GitDetailBack label="返回议题列表" onClick={backToList} />
							<span className="git-detail-number mono">#{selectedNumber}</span>
							<strong className="git-detail-title">正在读取议题…</strong>
						</div>
					</div>
				) : (
					<>
						<div className="git-detail-head">
							<div className="git-detail-head-main">
								<GitDetailBack label="返回议题列表" onClick={backToList} />
								<span className="git-detail-number mono">#{detail.number}</span>
								<strong className="git-detail-title" title={detail.title}>
									{detail.title}
								</strong>
								<span className={`badge ${detail.state === "OPEN" ? "green" : "red"}`}>{detail.state === "OPEN" ? "开放" : "已关闭"}</span>
								<span className="spacer" />
								<div className="git-detail-head-actions">
									<button type="button" className="btn sm" data-tip="从该议题创建本地分支并切换" onClick={branchFromIssue} disabled={busy === "branch"}>
										<Icon name="git" size={12} /> 创建分支
									</button>
									<button type="button" className="btn sm ghost" onClick={toggleState} disabled={busy === "state"}>
										{detail.state === "OPEN" ? "关闭议题" : "重新打开"}
									</button>
									<button
										type="button"
										className="icon-btn sm"
										data-tip="在 GitHub 打开议题"
										aria-label="在 GitHub 打开议题"
										onClick={() => window.open(detail.url, "_blank", "noopener,noreferrer")}
									>
										<Icon name="external" size={13} />
									</button>
								</div>
							</div>

							<div className="git-detail-meta">
								<span className="git-detail-meta-item git-detail-author-item">
									<span className="gh-avatar" aria-hidden="true">
										{(detail.author || "?").slice(0, 1).toUpperCase()}
									</span>
									<strong className="git-detail-author">{detail.author}</strong>
								</span>
								<span className="git-detail-meta-item faint">
									创建于 {relativeTime(detail.createdAt)} · 更新于 {relativeTime(detail.updatedAt)}
								</span>
								{detail.assignees.length > 0 && (
									<span className="git-detail-meta-item">
										<span className="faint">指派</span> {detail.assignees.join(", ")}
									</span>
								)}
								<span className="git-detail-labels">
									{detail.labels.map((label) => (
										<button
											key={label}
											type="button"
											className="badge blue git-label-chip"
											data-tip="移除该标签"
											disabled={busy === "labels"}
											onClick={() => editLabels(undefined, [label])}
										>
											{label} ×
										</button>
									))}
									<form
										className="git-label-add"
										onSubmit={(e) => {
											e.preventDefault();
											if (!newLabel.trim()) return;
											editLabels([newLabel.trim()], undefined);
										}}
									>
										<input
											className="input"
											style={{ height: 22, fontSize: 11, width: 96 }}
											placeholder="+ 标签"
											value={newLabel}
											onChange={(e) => setNewLabel(e.target.value)}
										/>
									</form>
								</span>
							</div>
						</div>
						<div className="diff-scroll git-issue-body" style={{ maxHeight: "none", flex: 1 }}>
							<pre className="gh-body-text">{detail.body?.trim() || "（没有描述）"}</pre>
							<div className="git-subhead">评论（{comments.length}）</div>
							{comments.length === 0 ? (
								<div className="scm-empty">还没有评论</div>
							) : (
								comments.map((c) => (
									<div key={c.id} className="gh-comment">
										<div className="gh-comment-head">
											<span className="gh-avatar" aria-hidden="true">
												{(c.author || "?").slice(0, 1).toUpperCase()}
											</span>
											<strong className="gh-comment-author">{c.author || "未知"}</strong>
											<span className="faint">{relativeTime(c.createdAt)}</span>
											{c.url && (
												<a className="icon-btn sm" href={c.url} target="_blank" rel="noreferrer" data-tip="在 GitHub 打开" aria-label="在 GitHub 打开评论">
													<Icon name="external" size={12} />
												</a>
											)}
										</div>
										<div className="gh-comment-body">{c.body}</div>
									</div>
								))
							)}
						</div>
						<div className="git-issue-composer">
							<textarea
								className="input"
								style={{ minHeight: 54, fontSize: 12 }}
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
									{busy === "comment" ? "发送中…" : "评论"}
								</button>
							</div>
						</div>
					</>
				)}
			</div>
		</div>
	);
}
