import type { MessageKey } from "./../../i18n";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ScmDiffResult, ScmFileChange, ScmStashDiff, ScmStashEntry, ScmStatus, ScmSyncResult } from "@app/protocol";
import { api, errorText } from "../../api";
import { Dropdown } from "../../components/Dropdown";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { useI18n } from "../../i18n";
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
	{ value: 0, hintKey: "scm.changes.ctxChangedLines" },
	{ value: 1, hintKey: "scm.changes.ctxMinimal" },
	{ value: 3, hintKey: "scm.changes.ctxDefault" },
	{ value: 6, hintKey: "scm.changes.ctxMore" },
];

export function ChangesTab({ ctx, status, stashes, onFileHistory }: ChangesTabProps) {
	const { t } = useI18n();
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
		void runAction("commit", pushAfter ? t("scm.changes.commitAndPush") : t("scm.changes.commit"), async () => {
			const res = await post("commit", { message: text, amend });
			setMessage("");
			setAmend(false);
			setSelected(null);
			if (pushAfter) {
				const pushed = await api.post<ScmSyncResult>(`/api/workspaces/${workspaceId}/scm/push`, {});
				notify(pushed.output || t("scm.changes.pushed"), "ok");
			}
			return res;
		});
	};

	const undoLastCommit = () => {
		if (!window.confirm(t("scm.changes.confirmUndo"))) return;
		void runAction("undo-commit", t("scm.changes.undoCommitLabel"), async () => {
			const res = await api.post<{ ok: boolean; message: string }>(`/api/workspaces/${workspaceId}/scm/undo-commit`, {});
			setSelected(null);
			return res;
		});
	};

	const discard = (paths: string[]) => {
		const tip =
			paths.length > 0
				? t("scm.changes.confirmDiscardFile", { path: paths[0] })
				: t("scm.changes.confirmDiscardAll");
		if (!window.confirm(tip)) return;
		void runAction("discard", t("scm.changes.discardChangesLabel"), async () => {
			const res = await post("discard", { paths });
			if (paths.length === 0 || paths.includes(selected?.path ?? "")) setSelected(null);
			return res;
		});
	};

	const hunkAction = (hunkIndex: number, action: "stage" | "unstage" | "discard") => {
		if (!selected) return;
		if (action === "discard" && !window.confirm(t("scm.changes.confirmDiscardHunk", { index: hunkIndex + 1 }))) return;
		void runAction(`hunk-${action}`, action === "stage" ? t("scm.changes.stageHunkLabel") : action === "unstage" ? t("scm.changes.unstageHunkLabel") : t("scm.changes.discardHunkLabel"), async () => {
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
		void runAction("stash-push", t("scm.changes.stashSaveLabel"), async () => {
			const res = await post("stash", { message: stashMessage.trim() || undefined, includeUntracked: stashUntracked });
			setStashMessage("");
			setShowStashForm(false);
			return res;
		});
	};

	const stashAction = (action: "pop" | "apply" | "drop", ref: string) => {
		if (action === "drop" && !window.confirm(t("scm.changes.confirmDropStash", { ref }))) return;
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
					data-tip={isViewed ? t("scm.changes.markUnviewed") : t("scm.changes.markViewed")}
					aria-label={t("scm.changes.toggleViewedAria", { path: file.path })}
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
						data-tip={t("scm.changes.discardChangesLabel")}
						aria-label={t("scm.changes.discardFileAria", { path: file.path })}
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
					data-tip={stagedSide ? t("scm.changes.unstage") : t("scm.changes.stage")}
					aria-label={stagedSide ? t("scm.changes.unstageFileAria", { path: file.path }) : t("scm.changes.stageFileAria", { path: file.path })}
					disabled={Boolean(busy)}
					onClick={(e) => {
						e.stopPropagation();
						void runAction(stagedSide ? "unstage" : "stage", stagedSide ? t("scm.changes.unstage") : t("scm.changes.stage"), () =>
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
						placeholder={amend ? t("scm.changes.amendPlaceholder") : t("scm.changes.messagePlaceholder")}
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
							<Icon name="check" size={12} /> {amend ? t("scm.changes.amendLast") : t("scm.changes.commitCount", { count: groups.staged.length })}
						</button>
						<button
							type="button"
							className="btn sm"
							disabled={Boolean(busy) || !message.trim() || groups.staged.length === 0 || amend}
							data-tip={t("scm.changes.pushAfterCommitTip")}
							onClick={() => commit(true)}
						>
							<Icon name="upload" size={12} /> {t("scm.changes.commitAndPush")}
						</button>
						<span className="spacer" />
						<button
							type="button"
							className={`btn sm ${amend ? "primary" : "ghost"}`}
							data-tip={t("scm.changes.amendTip")}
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
							data-tip={t("scm.changes.undoSoftTip")}
							disabled={Boolean(busy) || !status.hasCommits}
							onClick={undoLastCommit}
						>
							<Icon name="undo" size={12} /> {t("scm.changes.undoCommitBtn")}
						</button>
					</div>
				</div>

				{groups.conflicted.length > 0 && (
					<div className="scm-section scm-conflict-section">
						<div className="scm-section-head">
							<span className="danger-text">{t("scm.changes.conflictFiles")}</span>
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
									data-tip={t("scm.changes.oursTip")}
									disabled={Boolean(busy)}
									onClick={(e) => {
										e.stopPropagation();
										void runAction("resolve-ours", t("scm.changes.resolveLabel"), () => post("resolve", { path: f.path, resolution: "ours" }));
									}}
								>
									{t("scm.changes.ours")}
								</button>
								<button
									type="button"
									className="btn sm ghost"
									data-tip={t("scm.changes.theirsTip")}
									disabled={Boolean(busy)}
									onClick={(e) => {
										e.stopPropagation();
										void runAction("resolve-theirs", t("scm.changes.resolveLabel"), () => post("resolve", { path: f.path, resolution: "theirs" }));
									}}
								>
									{t("scm.changes.theirs")}
								</button>
								<button
									type="button"
									className="btn sm ghost"
									data-tip={t("scm.changes.bothTip")}
									disabled={Boolean(busy)}
									onClick={(e) => {
										e.stopPropagation();
										void runAction("resolve-both", t("scm.changes.resolveLabel"), () => post("resolve", { path: f.path, resolution: "both" }));
									}}
								>
									{t("scm.changes.both")}
								</button>
								<button
									type="button"
									className="btn sm ghost"
									data-tip={t("scm.changes.markResolvedTip")}
									disabled={Boolean(busy)}
									onClick={(e) => {
										e.stopPropagation();
										void runAction("resolve-mark", t("scm.changes.resolveLabel"), () => post("resolve", { path: f.path, resolution: "mark" }));
									}}
								>
									{t("scm.changes.markResolved")}
								</button>
							</div>
						))}
					</div>
				)}

				<div className="scm-section">
					<div className="scm-section-head">
						<span>{t("scm.changes.stagedChanges")}</span>
						<span className="badge">{groups.staged.length}</span>
						<span className="spacer" />
						<button
							type="button"
							className="icon-btn sm"
							data-tip={t("scm.changes.unstageAll")}
							aria-label={t("scm.changes.unstageAll")}
							disabled={groups.staged.length === 0 || Boolean(busy)}
							onClick={() => void runAction("unstage-all", t("scm.changes.unstage"), () => post("unstage", { paths: [] }))}
						>
							<Icon name="minus" size={12} />
						</button>
					</div>
					{groups.staged.map((f) => renderFile(f, true))}
					{groups.staged.length === 0 && <div className="scm-empty">{t("scm.changes.noStagedChanges")}</div>}
				</div>

				<div className="scm-section">
					<div className="scm-section-head">
						<span>{t("scm.changes.changesHeader")}</span>
						<span className="badge">{groups.unstaged.length}</span>
						<span className="spacer" />
						{groups.unstaged.length > 0 && (
							<>
								<button
									type="button"
									className="icon-btn sm"
									data-tip={t("scm.changes.discardAllTip")}
									aria-label={t("scm.changes.discardAllAria")}
									disabled={Boolean(busy)}
									onClick={() => discard([])}
								>
									<Icon name="rotate-ccw" size={12} />
								</button>
								<button
									type="button"
									className="icon-btn sm"
									data-tip={t("scm.changes.stageAll")}
									aria-label={t("scm.changes.stageAll")}
									disabled={Boolean(busy)}
									onClick={() => void runAction("stage-all", t("scm.changes.stageAllLabel"), () => post("stage", { paths: [] }))}
								>
									<Icon name="plus" size={12} />
								</button>
							</>
						)}
					</div>
					{groups.unstaged.map((f) => renderFile(f, false))}
					{status.files.length === 0 && <div className="scm-empty">{t("scm.changes.cleanTree")}</div>}
				</div>

				<div className="scm-section">
					<div className="scm-section-head">
						<span>Stash</span>
						<span className="badge">{stashes.length}</span>
						<span className="spacer" />
						<button
							type="button"
							className="btn sm ghost"
							data-tip={t("scm.changes.stashTip")}
							disabled={Boolean(busy) || status.files.length === 0}
							onClick={() => setShowStashForm((v) => !v)}
						>
							<Icon name="plus" size={11} /> {t("scm.changes.new")}
						</button>
					</div>
					{showStashForm && (
						<div className="scm-stash-form">
							<input
								className="input"
								style={{ height: 26, fontSize: 12 }}
								value={stashMessage}
								onChange={(e) => setStashMessage(e.target.value)}
								placeholder={t("scm.changes.stashPlaceholder")}
							/>
							<label className="row" style={{ gap: 5, fontSize: 11.5 }}>
								<input type="checkbox" checked={stashUntracked} onChange={(e) => setStashUntracked(e.target.checked)} />
								{t("scm.changes.includeUntracked")}
							</label>
							<button type="button" className="btn sm primary" disabled={Boolean(busy)} onClick={stashPush}>
								{t("scm.changes.saveToStash")}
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
							<button type="button" className="icon-btn sm" data-tip={t("scm.changes.viewContent")} aria-label={t("scm.changes.viewRefAria", { ref: entry.ref })} onClick={() => void openStashPreview(entry.ref)}>
								<Icon name="eye" size={12} />
							</button>
							<button type="button" className="icon-btn sm" data-tip={t("scm.changes.applyTip")} aria-label={t("scm.changes.applyAria", { ref: entry.ref })} disabled={Boolean(busy)} onClick={() => stashAction("apply", entry.ref)}>
								<Icon name="download" size={12} />
							</button>
							<button type="button" className="icon-btn sm" data-tip={t("scm.changes.popTip")} aria-label={t("scm.changes.popAria", { ref: entry.ref })} disabled={Boolean(busy)} onClick={() => stashAction("pop", entry.ref)}>
								<Icon name="upload" size={12} />
							</button>
							<button type="button" className="icon-btn sm" data-tip={t("scm.changes.deleteTip")} aria-label={t("scm.changes.deleteRefAria", { ref: entry.ref })} disabled={Boolean(busy)} onClick={() => stashAction("drop", entry.ref)}>
								<Icon name="trash" size={12} />
							</button>
						</div>
					))}
					{stashes.length === 0 && !showStashForm && <div className="scm-empty">{t("scm.changes.noStashes")}</div>}
				</div>
			</div>

			<div className="files-preview" style={{ display: "flex", flexDirection: "column", minHeight: 0 }}>
				<div className="scm-diff-head">
					{selected ? (
						<>
							<span className="mono scm-diff-path" title={selected.path}>
								{selected.path}
							</span>
							{selected.staged && <span className="badge green">{t("scm.changes.stagedBadge")}</span>}
							<button
								type="button"
								className="icon-btn sm"
								data-tip={t("scm.changes.fileHistoryTip")}
								aria-label={t("scm.changes.fileHistoryTip")}
								onClick={() => onFileHistory(selected.path)}
							>
								<Icon name="clock" size={12} />
							</button>
						</>
					) : (
						<span className="faint" style={{ fontSize: 12 }}>
							{t("scm.changes.noSelectedFile")}
						</span>
					)}
					<span className="spacer" />
					<span className="scm-diff-options">
						<label className="scm-diff-toggle" data-tip={t("scm.changes.ignoreWhitespaceTip")}>
							<input
								type="checkbox"
								checked={options.ignoreWhitespace}
								onChange={(e) => setOptions((o) => ({ ...o, ignoreWhitespace: e.target.checked }))}
							/>
							<span>{t("scm.changes.ignoreWhitespace")}</span>
						</label>
						<Dropdown
							className="scm-context-select"
							title={t("scm.changes.contextTitle")}
							tipAlign="end"
							align="right"
							direction="down"
							trigger={<span className="mono">{t("scm.changes.contextTrigger", { count: options.context })}</span>}
						>
							{(close) => (
								<>
									<div className="dropdown-label">{t("scm.changes.contextLines")}</div>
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
											<span className="di-main">{t("scm.changes.linesCount", { count: o.value })}</span>
											<span className="di-sub">{t((o.hintKey) as MessageKey)}</span>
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
						<div className="files-placeholder">{t("scm.changes.readingDiff")}</div>
					) : (
						<DiffView
							text={diff}
							emptyText={t("scm.changes.selectFileToView")}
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
					title={<span className="mono" style={{ fontSize: 12.5 }}>{t("scm.changes.stashContentTitle", { ref: stashPreview?.ref ?? "stash" })}</span>}
					onClose={() => setStashPreview(null)}
					size="xl"
					flushBody
				>
					<div className="diff-scroll">
						{stashPreviewLoading ? <div className="files-placeholder">{t("scm.changes.readingStash")}</div> : <DiffView text={stashPreview?.diff ?? ""} />}
					</div>
				</Modal>
			)}
		</div>
	);
}
