import { useCallback, useEffect, useMemo, useState } from "react";
import type { ScmCommitDetail, ScmDiffResult, ScmLogEntry, ScmSyncResult } from "@app/protocol";
import { api, errorText } from "../../api";
import { Dropdown } from "../../components/Dropdown";
import { Icon } from "../../components/Icon";
import type { ScmContext } from "./context";
import { computeGraph, type GraphRow } from "./diff-utils";
import { DiffView } from "./DiffView";

const PAGE_SIZE = 30;

export interface HistoryTabProps {
	ctx: ScmContext;
	refreshKey: number;
	/** Optional path filter (set from the Changes tab "file history" action). */
	pathFilter: string;
	onPathFilterChange: (path: string) => void;
}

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

type CommitSelection = { hash: string; subject: string; filePath?: string };

export function HistoryTab({ ctx, refreshKey, pathFilter, onPathFilterChange }: HistoryTabProps) {
	const { workspaceId, notify, post, refresh } = ctx;
	const [entries, setEntries] = useState<ScmLogEntry[]>([]);
	const [hasMore, setHasMore] = useState(false);
	const [loading, setLoading] = useState(false);
	const [loadingMore, setLoadingMore] = useState(false);
	const [queryInput, setQueryInput] = useState("");
	const [query, setQuery] = useState("");
	const [selection, setSelection] = useState<CommitSelection | null>(null);
	const [detail, setDetail] = useState<ScmCommitDetail | null>(null);
	const [fileDiff, setFileDiff] = useState("");
	const [loadingDetail, setLoadingDetail] = useState(false);

	const graphRows = useMemo(() => computeGraph(entries), [entries]);

	const load = useCallback(
		async (reset: boolean) => {
			if (!workspaceId) return;
			if (reset) setLoading(true);
			else setLoadingMore(true);
			try {
				const skip = reset ? 0 : entries.length;
				const params = new URLSearchParams({ limit: String(PAGE_SIZE), skip: String(skip) });
				if (query.trim()) params.set("q", query.trim());
				if (pathFilter) params.set("path", pathFilter);
				const page = await api.get<{ entries: ScmLogEntry[]; hasMore: boolean }>(
					`/api/workspaces/${workspaceId}/scm/log?${params.toString()}`,
				);
				setEntries((prev) => (reset ? page.entries : [...prev, ...page.entries]));
				setHasMore(page.hasMore);
			} catch (err) {
				notify(errorText(err), "error");
			} finally {
				setLoading(false);
				setLoadingMore(false);
			}
		},
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[workspaceId, query, pathFilter, notify],
	);

	useEffect(() => {
		void load(true);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [load, refreshKey]);

	useEffect(() => {
		if (!selection || !workspaceId) {
			setDetail(null);
			setFileDiff("");
			return;
		}
		let cancelled = false;
		setLoadingDetail(true);
		void (async () => {
			try {
				if (detail?.hash !== selection.hash) {
					const res = await api.get<ScmCommitDetail>(
						`/api/workspaces/${workspaceId}/scm/commit?hash=${encodeURIComponent(selection.hash)}`,
					);
					if (cancelled) return;
					setDetail(res);
				}
				if (selection.filePath) {
					const res = await api.get<ScmDiffResult>(
						`/api/workspaces/${workspaceId}/scm/commit/file?hash=${encodeURIComponent(selection.hash)}&path=${encodeURIComponent(selection.filePath)}`,
					);
					if (!cancelled) setFileDiff(res.diff);
				} else {
					setFileDiff("");
				}
			} catch (err) {
				if (!cancelled) notify(errorText(err), "error");
			} finally {
				if (!cancelled) setLoadingDetail(false);
			}
		})();
		return () => {
			cancelled = true;
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [selection, workspaceId]);

	const copyHash = async (hash: string) => {
		try {
			await navigator.clipboard.writeText(hash);
			notify("已复制提交哈希", "ok");
		} catch {
			notify("复制失败，请手动复制", "error");
		}
	};

	const createBranchFromCommit = async (hash: string) => {
		const name = window.prompt("新分支名（将从该提交创建并切换）", `from-${hash.slice(0, 7)}`);
		if (!name?.trim()) return;
		await ctx.runAction("branch-from-commit", "从提交创建分支", async () => {
			const res = await post("branch", { branch: name.trim() });
			return res;
		});
	};

	const cherryPick = (hash: string) => {
		void ctx.runAction("cherry-pick", "Cherry-pick", async () => {
			const res = await api.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/cherry-pick`, { hash });
			refresh();
			notify(res.status.operation ? "Cherry-pick 出现冲突，请解决后继续" : res.output || "已 Cherry-pick", res.status.operation ? "info" : "ok");
			return { message: "" };
		});
	};

	const revert = (hash: string) => {
		if (!window.confirm("回滚此提交（生成一个新的反向提交）？")) return;
		void ctx.runAction("revert", "回滚提交", async () => {
			const res = await api.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/revert`, { hash });
			refresh();
			notify(res.status.operation ? "回滚出现冲突，请解决后继续" : res.output || "已生成回滚提交", res.status.operation ? "info" : "ok");
			return { message: "" };
		});
	};

	const visibleDiff = selection?.filePath ? fileDiff : (detail?.diff ?? "");
	const selectedFile = selection?.filePath ? detail?.files.find((f) => f.path === selection?.filePath) : undefined;

	return (
		<div className="files-body scm-history" style={{ flex: 1, minHeight: 0 }}>
			<div className="scm-side scm-history-side">
				<form
					className="scm-log-search"
					onSubmit={(e) => {
						e.preventDefault();
						setQuery(queryInput);
					}}
				>
					<input
						className="input"
						style={{ height: 26, fontSize: 12 }}
						value={queryInput}
						onChange={(e) => setQueryInput(e.target.value)}
						placeholder="按提交说明搜索…"
					/>
					<button type="submit" className="btn sm">
						搜索
					</button>
					{(query || pathFilter) && (
						<button
							type="button"
							className="btn sm ghost"
							onClick={() => {
								setQueryInput("");
								setQuery("");
								onPathFilterChange("");
							}}
						>
							清除
						</button>
					)}
				</form>
				{pathFilter && (
					<div className="git-filter-chip">
						<Icon name="file" size={11} />
						<span className="mono">{pathFilter}</span>
						<button type="button" className="icon-btn sm" data-tip="清除文件过滤" aria-label="清除文件过滤" onClick={() => onPathFilterChange("")}>
							<Icon name="x" size={11} />
						</button>
					</div>
				)}
				{loading ? (
					<div className="scm-empty">正在加载提交历史…</div>
				) : entries.length === 0 ? (
					<div className="scm-empty">{query || pathFilter ? "没有匹配的提交" : "还没有任何提交"}</div>
				) : (
					<>
						{entries.map((entry, idx) => (
							<button
								key={entry.hash}
								type="button"
								className={`commit-row ${selection?.hash === entry.hash ? "selected" : ""}`}
								title={`${entry.hash}\n${entry.subject}`}
								onClick={() => setSelection({ hash: entry.hash, subject: entry.subject })}
							>
								<GraphCell row={graphRows[idx] ?? { lane: 0, width: 1 }} />
								<span className="commit-hash mono">{entry.shortHash}</span>
								<span className="commit-subject">
									{entry.refs
										.split(",")
										.map((r) => r.trim())
										.filter(Boolean)
										.map((ref) => (
											<span key={ref} className={`commit-ref ${ref.startsWith("HEAD") ? "head" : ref.startsWith("tag:") ? "tag" : "branch"}`}>
												{ref.replace(/^tag: /, "tag ")}
											</span>
										))}
									{entry.subject}
								</span>
								<span className="commit-meta">
									{entry.author} · {entry.date}
								</span>
							</button>
						))}
						{hasMore && (
							<div style={{ padding: 10, textAlign: "center" }}>
								<button type="button" className="btn sm" disabled={loadingMore} onClick={() => void load(false)}>
									{loadingMore ? "加载中…" : "加载更多"}
								</button>
							</div>
						)}
					</>
				)}
			</div>

			<div className="files-preview" style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
				{selection ? (
					<>
						<div className="scm-commit-meta-bar">
							<div className="row" style={{ gap: 8, minWidth: 0 }}>
								<strong style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{selection.subject}</strong>
								<button
									type="button"
									className="commit-hash mono"
									data-tip="复制完整哈希"
									onClick={() => void copyHash(selection.hash)}
								>
									{selection.hash.slice(0, 8)}
								</button>
							</div>
							<span className="spacer" />
							{detail && (
								<span className="faint" style={{ fontSize: 11, whiteSpace: "nowrap" }}>
									{detail.author} · {detail.date}
								</span>
							)}
							<Dropdown
								variant="icon"
								align="right"
								direction="down"
								title="提交操作"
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
												void copyHash(selection.hash);
											}}
										>
											<span className="di-main">复制完整哈希</span>
										</button>
										<button
											type="button"
											className="dropdown-item"
											onClick={() => {
												close();
												void createBranchFromCommit(selection.hash);
											}}
										>
											<span className="di-main">从该提交创建分支</span>
										</button>
										<button
											type="button"
											className="dropdown-item"
											onClick={() => {
												close();
												cherryPick(selection.hash);
											}}
										>
											<span className="di-main">Cherry-pick 到当前分支</span>
										</button>
										<button
											type="button"
											className="dropdown-item"
											onClick={() => {
												close();
												revert(selection.hash);
											}}
										>
											<span className="di-main">回滚此提交</span>
										</button>
									</>
								)}
							</Dropdown>
						</div>
						{detail && detail.files.length > 0 && (
							<div className="scm-commit-file-chips">
								<button
									type="button"
									className={`scm-file-chip ${!selection.filePath ? "active" : ""}`}
									onClick={() => setSelection({ hash: selection.hash, subject: selection.subject })}
								>
									全部 ({detail.files.length})
								</button>
								{detail.files.map((f) => (
									<button
										key={f.path}
										type="button"
										title={f.oldPath ? `${f.oldPath} → ${f.path}` : f.path}
										className={`scm-file-chip mono ${selection.filePath === f.path ? "active" : ""}`}
										onClick={() => setSelection({ hash: selection.hash, subject: selection.subject, filePath: f.path })}
									>
										{f.status} {f.path}
									</button>
								))}
							</div>
						)}
						{detail && detail.body && <pre className="scm-commit-body">{detail.body}</pre>}
						<div className="diff-scroll" style={{ maxHeight: "none", flex: 1 }}>
							{loadingDetail ? (
								<div className="files-placeholder">正在读取提交…</div>
							) : (
								<>
									{selectedFile && (
										<div className="scm-commit-file-head">
											<span className="mono">{selectedFile.path}</span>
											<button
												type="button"
												className="btn sm ghost"
												onClick={() => onPathFilterChange(selectedFile.path)}
												data-tip="只看该文件的提交历史"
											>
												该文件的历史
											</button>
										</div>
									)}
									<DiffView text={visibleDiff} emptyText="此文件没有文本差异（可能是二进制或空提交）" />
								</>
							)}
						</div>
					</>
				) : (
					<div className="files-placeholder">选择左侧提交查看详情（可按单个文件筛选差异）</div>
				)}
			</div>
		</div>
	);
}
