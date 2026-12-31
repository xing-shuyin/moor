import { useCallback, useEffect, useMemo, useState } from "react";
import type { ScmDiffResult, ScmFileChange, ScmStashDiff, ScmStashEntry, ScmStatus, ScmSyncResult } from "@app/protocol";
import { api, errorText } from "../../api";
import { Dropdown } from "../../components/Dropdown";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import type { ScmContext } from "./context";
import { DiffView } from "./DiffView";
import { groupStatusFiles, lineDeltaLabel, statusBadge, statusColor } from "./git-utils";

export interface ChangesTabProps {
	ctx: ScmContext;
	status: ScmStatus;
	stashes: ScmStashEntry[];
	/** Called when the user asks to see the history of the selected file. */
	onFileHistory: (path: string) => void;
}

type DiffOptions = { ignoreWhitespace: boolean; context: number };

const CONTEXT_OPTIONS = [
	{ value: 0, hint: "只看改动的行" },
	{ value: 1, hint: "最少上下文" },
	{ value: 3, hint: "默认（git 默认 3 行）" },
	{ value: 6, hint: "更多上下文" },
];

export function ChangesTab({ ctx, status, stashes, onFileHistory }: ChangesTabProps) {
	const { workspaceId, notify, busy, post, runAction } = ctx;
	const [selected, setSelected] = useState<{ path: string; staged: boolean } | null>(null);
	const [diff, setDiff] = useState("");
	const [diffLoading, setDiffLoading] = useState(false);
	const [options, setOptions] = useState<DiffOptions>({ ignoreWhitespace: false, context: 3 });
	const [viewed, setViewed] = useState<Set<string>>(new Set());
	const [message, setMessage] = useState("");
	const [amend, setAmend] = useState(false);
	const [stashMessage, setStashMessage] = useState("");
	const [stashUntracked, setStashUntracked] = useState(false);
	const [showStashForm, setShowStashForm] = useState(false);
	const [stashPreview, setStashPreview] = useState<ScmStashDiff | null>(null);
	const [stashPreviewLoading, setStashPreviewLoading] = useState(false);

	const groups = useMemo(() => groupStatusFiles(status), [status]);
	const allFiles = useMemo(() => [...groups.conflicted, ...groups.staged, ...groups.unstaged], [groups]);

	// Drop viewed marks for files that are no longer changed.
	useEffect(() => {
		setViewed((prev) => {
			if (prev.size === 0) return prev;
			const alive = new Set(allFiles.map((f) => f.path));
			const next = new Set([...prev].filter((p) => alive.has(p)));
			return next.size === prev.size ? prev : next;
		});
	}, [allFiles]);

	// Keep a sensible selection: first unviewed file, preferring conflicts then unstaged then staged.
	useEffect(() => {
		if (selected && allFiles.some((f) => f.path === selected.path)) return;
		const next = groups.conflicted[0] ?? groups.unstaged.find((f) => !viewed.has(f.path)) ?? groups.unstaged[0] ?? groups.staged[0];
		if (next) {
			setSelected({ path: next.path, staged: groups.staged.includes(next) });
		} else {
			setSelected(null);
			setDiff("");
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [status, selected]);

	const loadDiff = useCallback(async () => {
		if (!selected || !workspaceId) {
			setDiff("");
			return;
		}
		setDiffLoading(true);
		try {
			const params = new URLSearchParams({
				path: selected.path,
				staged: selected.staged ? "1" : "0",
				context: String(options.context),
				...(options.ignoreWhitespace ? { ignoreWhitespace: "1" } : {}),
			});
			const res = await api.get<ScmDiffResult>(`/api/workspaces/${workspaceId}/scm/diff?${params.toString()}`);
			setDiff(res.diff);
		} catch (err) {
			setDiff("");
			notify(errorText(err), "error");
		} finally {
			setDiffLoading(false);
		}
	}, [selected, workspaceId, options, notify]);

	useEffect(() => {
		void loadDiff();
	}, [loadDiff, status]);

	const toggleViewed = (path: string) => {
		setViewed((prev) => {
			const next = new Set(prev);
			if (next.has(path)) next.delete(path);
			else next.add(path);
			return next;
		});
	};

	const commit = (pushAfter = false) => {
		const text = message.trim();
		if (!text) return;
		void runAction("commit", pushAfter ? "提交并推送" : "提交", async () => {
			const res = await post("commit", { message: text, amend });
			setMessage("");
			setAmend(false);
			setSelected(null);
			if (pushAfter) {
				const pushed = await api.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/push`, {});
				notify(pushed.output || "已推送", "ok");
			}
			return res;
		});
	};

	const undoLastCommit = () => {
		if (!window.confirm("撤销上次提交？\n提交内容会保留在暂存区，可以重新提交。")) return;
		void runAction("undo-commit", "撤销上次提交", async () => {
			const res = await api.post<{ ok: boolean; message: string }>(`/api/workspaces/${workspaceId}/scm/undo-commit`, {});
			setSelected(null);
			return res;
		});
	};

	const discard = (paths: string[]) => {
		const tip =
			paths.length > 0
				? `确定丢弃「${paths[0]}」的更改？\n未跟踪文件将从磁盘删除，此操作不可恢复。`
				: "确定丢弃所有未暂存更改并清理未跟踪文件？此操作不可恢复。";
		if (!window.confirm(tip)) return;
		void runAction("discard", "丢弃更改", async () => {
			const res = await post("discard", { paths });
			if (paths.length === 0 || paths.includes(selected?.path ?? "")) setSelected(null);
			return res;
		});
	};

	const hunkAction = (hunkIndex: number, action: "stage" | "unstage" | "discard") => {
		if (!selected) return;
		if (action === "discard" && !window.confirm(`确定丢弃第 ${hunkIndex + 1} 个差异块？此操作不可恢复。`)) return;
		void runAction(`hunk-${action}`, action === "stage" ? "暂存差异块" : action === "unstage" ? "取消暂存差异块" : "丢弃差异块", async () => {
			const res = await post("hunk", { path: selected.path, staged: selected.staged, hunkIndex, action });
			return res;
		});
	};

	const openStashPreview = async (ref: string) => {
		setStashPreviewLoading(true);
		try {
			const res = await api.get<ScmStashDiff>(`/api/workspaces/${workspaceId}/scm/stash/show?ref=${encodeURIComponent(ref)}`);
			setStashPreview(res);
		} catch (err) {
			notify(errorText(err), "error");
		} finally {
			setStashPreviewLoading(false);
		}
	};

	const stashPush = () => {
		void runAction("stash-push", "保存 stash", async () => {
			const res = await post("stash", { message: stashMessage.trim() || undefined, includeUntracked: stashUntracked });
			setStashMessage("");
			setShowStashForm(false);
			return res;
		});
	};

	const stashAction = (action: "pop" | "apply" | "drop", ref: string) => {
		if (action === "drop" && !window.confirm(`确定删除 ${ref}？此操作不可恢复。`)) return;
		void runAction(`stash-${action}`, `stash ${action}`, () => post(`stash/${action}`, { ref }));
	};

	const renderFile = (file: ScmFileChange, stagedSide: boolean) => {
		const isSelected = selected?.path === file.path;
		const delta = lineDeltaLabel(file.additions, file.deletions);
		const isViewed = viewed.has(file.path);
		return (
			<div
				key={`${stagedSide ? "s" : "u"}-${file.path}`}
				role="button"
				tabIndex={0}
				className={`file-row git-file-row ${isSelected ? "active" : ""} ${isViewed ? "git-viewed" : ""}`}
				style={isSelected ? { background: "var(--glow-08)" } : undefined}
				title={file.origPath ? `${file.origPath} → ${file.path}` : file.path}
				onClick={() => setSelected({ path: file.path, staged: stagedSide })}
				onKeyDown={(e) => {
					if (e.key === "Enter" || e.key === " ") {
						e.preventDefault();
						setSelected({ path: file.path, staged: stagedSide });
					}
				}}
			>
				<span className="ico mono" style={{ fontSize: 11, fontWeight: 700, width: 18, flexShrink: 0, color: statusColor(file) }}>
					{statusBadge(file)}
				</span>
				<span className="fname mono">
					{file.origPath ? `${file.origPath} → ` : ""}
					{file.path}
				</span>
				{delta && <span className="git-delta mono">{delta}</span>}
				<button
					type="button"
					className="icon-btn sm"
					data-tip={isViewed ? "标记为未查看" : "标记为已查看"}
					aria-label={`切换已查看 ${file.path}`}
					onClick={(e) => {
						e.stopPropagation();
						toggleViewed(file.path);
					}}
				>
					<Icon name={isViewed ? "check" : "eye"} size={12} />
				</button>
				{!stagedSide && (
					<button
						type="button"
						className="icon-btn sm"
						data-tip="丢弃更改"
						aria-label={`丢弃 ${file.path}`}
						disabled={Boolean(busy)}
						onClick={(e) => {
							e.stopPropagation();
							discard([file.path]);
						}}
					>
						<Icon name="rotate-ccw" size={12} />
					</button>
				)}
				<button
					type="button"
					className="icon-btn sm"
					data-tip={stagedSide ? "取消暂存" : "暂存"}
					aria-label={stagedSide ? `取消暂存 ${file.path}` : `暂存 ${file.path}`}
					disabled={Boolean(busy)}
					onClick={(e) => {
						e.stopPropagation();
						void runAction(stagedSide ? "unstage" : "stage", stagedSide ? "取消暂存" : "暂存", () =>
							post(stagedSide ? "unstage" : "stage", { paths: [file.path] }),
						);
					}}
				>
					<Icon name={stagedSide ? "minus" : "plus"} size={12} />
				</button>
			</div>
		);
	};

	return (
		<div className="files-body scm-changes" style={{ flex: 1, minHeight: 0 }}>
			<div className="scm-side">
				<div className="scm-commit-box">
					<textarea
						className="input"
						value={message}
						onChange={(e) => setMessage(e.target.value)}
						placeholder={amend ? "修正上次提交的提交信息（Ctrl+Enter 提交）" : "提交信息（Ctrl+Enter 提交已暂存更改）"}
						style={{ minHeight: 64, fontSize: 12 }}
						onKeyDown={(e) => {
							if (e.key === "Enter" && (e.ctrlKey || e.metaKey) && message.trim() && (groups.staged.length > 0 || amend)) {
								e.preventDefault();
								commit(false);
							}
						}}
					/>
					<div className="row git-commit-actions" style={{ gap: 6, flexWrap: "wrap" }}>
						<button
							type="button"
							className="btn sm primary"
							disabled={Boolean(busy) || !message.trim() || (groups.staged.length === 0 && !amend)}
							onClick={() => commit(false)}
						>
							<Icon name="check" size={12} /> {amend ? "修正上次提交" : `提交 (${groups.staged.length})`}
						</button>
						<button
							type="button"
							className="btn sm"
							disabled={Boolean(busy) || !message.trim() || groups.staged.length === 0 || amend}
							data-tip="提交后立即推送当前分支"
							onClick={() => commit(true)}
						>
							<Icon name="upload" size={12} /> 提交并推送
						</button>
						<span className="spacer" />
						<button
							type="button"
							className={`btn sm ${amend ? "primary" : "ghost"}`}
							data-tip="把暂存更改并入上次提交"
							disabled={Boolean(busy) || !status.hasCommits}
							onClick={() => {
								setAmend((v) => !v);
								if (!amend && !message.trim() && status.headSubject) setMessage(status.headSubject);
							}}
						>
							Amend
						</button>
						<button
							type="button"
							className="btn sm ghost"
							data-tip="软撤销上次提交（保留更改在暂存区）"
							disabled={Boolean(busy) || !status.hasCommits}
							onClick={undoLastCommit}
						>
							<Icon name="undo" size={12} /> 撤销提交
						</button>
					</div>
				</div>

				{groups.conflicted.length > 0 && (
					<div className="scm-section scm-conflict-section">
						<div className="scm-section-head">
							<span className="danger-text">冲突文件</span>
							<span className="badge red">{groups.conflicted.length}</span>
						</div>
						{groups.conflicted.map((f) => (
							<div
								key={`c-${f.path}`}
								className={`file-row git-file-row ${selected?.path === f.path ? "active" : ""}`}
								style={selected?.path === f.path ? { background: "var(--glow-08)" } : undefined}
								onClick={() => setSelected({ path: f.path, staged: false })}
							>
								<span className="ico mono" style={{ fontSize: 11, fontWeight: 700, color: "var(--red)" }}>
									U
								</span>
								<span className="fname mono" title={f.path}>
									{f.path}
								</span>
								<button
									type="button"
									className="btn sm ghost"
									data-tip="采用当前分支版本 (ours)"
									disabled={Boolean(busy)}
									onClick={(e) => {
										e.stopPropagation();
										void runAction("resolve-ours", "解决冲突", () => post("resolve", { path: f.path, resolution: "ours" }));
									}}
								>
									当前
								</button>
								<button
									type="button"
									className="btn sm ghost"
									data-tip="采用传入分支版本 (theirs)"
									disabled={Boolean(busy)}
									onClick={(e) => {
										e.stopPropagation();
										void runAction("resolve-theirs", "解决冲突", () => post("resolve", { path: f.path, resolution: "theirs" }));
									}}
								>
									传入
								</button>
								<button
									type="button"
									className="btn sm ghost"
									data-tip="两边都保留（union 合并）"
									disabled={Boolean(busy)}
									onClick={(e) => {
										e.stopPropagation();
										void runAction("resolve-both", "解决冲突", () => post("resolve", { path: f.path, resolution: "both" }));
									}}
								>
									两者
								</button>
								<button
									type="button"
									className="btn sm ghost"
									data-tip="手工改完后标记为已解决 (git add)"
									disabled={Boolean(busy)}
									onClick={(e) => {
										e.stopPropagation();
										void runAction("resolve-mark", "解决冲突", () => post("resolve", { path: f.path, resolution: "mark" }));
									}}
								>
									已解决
								</button>
							</div>
						))}
					</div>
				)}

				<div className="scm-section">
					<div className="scm-section-head">
						<span>暂存的更改</span>
						<span className="badge">{groups.staged.length}</span>
						<span className="spacer" />
						<button
							type="button"
							className="icon-btn sm"
							data-tip="全部取消暂存"
							aria-label="全部取消暂存"
							disabled={groups.staged.length === 0 || Boolean(busy)}
							onClick={() => void runAction("unstage-all", "取消暂存", () => post("unstage", { paths: [] }))}
						>
							<Icon name="minus" size={12} />
						</button>
					</div>
					{groups.staged.map((f) => renderFile(f, true))}
					{groups.staged.length === 0 && <div className="scm-empty">没有已暂存的更改</div>}
				</div>

				<div className="scm-section">
					<div className="scm-section-head">
						<span>更改</span>
						<span className="badge">{groups.unstaged.length}</span>
						<span className="spacer" />
						{groups.unstaged.length > 0 && (
							<>
								<button
									type="button"
									className="icon-btn sm"
									data-tip="全部丢弃"
									aria-label="全部丢弃更改"
									disabled={Boolean(busy)}
									onClick={() => discard([])}
								>
									<Icon name="rotate-ccw" size={12} />
								</button>
								<button
									type="button"
									className="icon-btn sm"
									data-tip="全部暂存"
									aria-label="全部暂存"
									disabled={Boolean(busy)}
									onClick={() => void runAction("stage-all", "暂存全部", () => post("stage", { paths: [] }))}
								>
									<Icon name="plus" size={12} />
								</button>
							</>
						)}
					</div>
					{groups.unstaged.map((f) => renderFile(f, false))}
					{status.files.length === 0 && <div className="scm-empty">工作区干净，没有更改</div>}
				</div>

				<div className="scm-section">
					<div className="scm-section-head">
						<span>Stash</span>
						<span className="badge">{stashes.length}</span>
						<span className="spacer" />
						<button
							type="button"
							className="btn sm ghost"
							data-tip="把当前未提交的更改存进 stash"
							disabled={Boolean(busy) || status.files.length === 0}
							onClick={() => setShowStashForm((v) => !v)}
						>
							<Icon name="plus" size={11} /> 新建
						</button>
					</div>
					{showStashForm && (
						<div className="scm-stash-form">
							<input
								className="input"
								style={{ height: 26, fontSize: 12 }}
								value={stashMessage}
								onChange={(e) => setStashMessage(e.target.value)}
								placeholder="stash 说明（可选）"
							/>
							<label className="row" style={{ gap: 5, fontSize: 11.5 }}>
								<input type="checkbox" checked={stashUntracked} onChange={(e) => setStashUntracked(e.target.checked)} />
								包含未跟踪文件
							</label>
							<button type="button" className="btn sm primary" disabled={Boolean(busy)} onClick={stashPush}>
								保存到 stash
							</button>
						</div>
					)}
					{stashes.map((entry) => (
						<div key={entry.ref} className="file-row git-stash-row">
							<span className="ico mono" style={{ fontSize: 10.5, color: "var(--purple)", flexShrink: 0 }}>
								{entry.ref.replace("stash@{", "").replace("}", "")}
							</span>
							<span className="fname" title={entry.subject}>
								{entry.subject}
							</span>
							<button type="button" className="icon-btn sm" data-tip="查看内容" aria-label={`查看 ${entry.ref}`} onClick={() => void openStashPreview(entry.ref)}>
								<Icon name="eye" size={12} />
							</button>
							<button type="button" className="icon-btn sm" data-tip="应用 (apply)" aria-label={`应用 ${entry.ref}`} disabled={Boolean(busy)} onClick={() => stashAction("apply", entry.ref)}>
								<Icon name="download" size={12} />
							</button>
							<button type="button" className="icon-btn sm" data-tip="弹出 (pop)" aria-label={`弹出 ${entry.ref}`} disabled={Boolean(busy)} onClick={() => stashAction("pop", entry.ref)}>
								<Icon name="upload" size={12} />
							</button>
							<button type="button" className="icon-btn sm" data-tip="删除" aria-label={`删除 ${entry.ref}`} disabled={Boolean(busy)} onClick={() => stashAction("drop", entry.ref)}>
								<Icon name="trash" size={12} />
							</button>
						</div>
					))}
					{stashes.length === 0 && !showStashForm && <div className="scm-empty">没有 stash 记录</div>}
				</div>
			</div>

			<div className="files-preview" style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
				<div className="scm-diff-head">
					{selected ? (
						<>
							<span className="mono scm-diff-path" title={selected.path}>
								{selected.path}
							</span>
							{selected.staged && <span className="badge green">已暂存</span>}
							<button
								type="button"
								className="icon-btn sm"
								data-tip="查看该文件历史"
								aria-label="查看该文件历史"
								onClick={() => onFileHistory(selected.path)}
							>
								<Icon name="clock" size={12} />
							</button>
						</>
					) : (
						<span className="faint" style={{ fontSize: 12 }}>
							没有选中的文件
						</span>
					)}
					<span className="spacer" />
					<span className="scm-diff-options">
						<label className="scm-diff-toggle" data-tip="忽略空白差异（git diff -w）">
							<input
								type="checkbox"
								checked={options.ignoreWhitespace}
								onChange={(e) => setOptions((o) => ({ ...o, ignoreWhitespace: e.target.checked }))}
							/>
							<span>忽略空白</span>
						</label>
						<Dropdown
							className="scm-context-select"
							title="diff 上下文行数"
							tipAlign="end"
							align="right"
							direction="down"
							trigger={<span className="mono">上下文 {options.context} 行</span>}
						>
							{(close) => (
								<>
									<div className="dropdown-label">上下文行数</div>
									{CONTEXT_OPTIONS.map((o) => (
										<button
											key={o.value}
											type="button"
											className="dropdown-item"
											onClick={() => {
												close();
												setOptions((prev) => ({ ...prev, context: o.value }));
											}}
										>
											<span className="di-main">{o.value} 行</span>
											<span className="di-sub">{o.hint}</span>
											{o.value === options.context && (
												<span className="di-check">
													<Icon name="check" size={12} />
												</span>
											)}
										</button>
									))}
								</>
							)}
						</Dropdown>
					</span>
				</div>
				<div className="diff-scroll" style={{ maxHeight: "none", flex: 1 }}>
					{diffLoading ? (
						<div className="files-placeholder">正在读取差异…</div>
					) : (
						<DiffView
							text={diff}
							emptyText="选择左侧文件查看差异"
							hunkActions={
								selected
									? {
											staged: selected.staged,
											onAction: hunkAction,
											disabled: Boolean(busy),
										}
									: undefined
							}
						/>
					)}
				</div>
			</div>

			{(stashPreview || stashPreviewLoading) && (
				<Modal
					title={<span className="mono" style={{ fontSize: 12.5 }}>{stashPreview?.ref ?? "stash"} 内容</span>}
					onClose={() => setStashPreview(null)}
					size="xl"
					flushBody
				>
					<div className="diff-scroll">
						{stashPreviewLoading ? <div className="files-placeholder">正在读取 stash…</div> : <DiffView text={stashPreview?.diff ?? ""} />}
					</div>
				</Modal>
			)}
		</div>
	);
}
