import { useCallback, useEffect, useMemo, useState } from "react";
import type { FileEntry, FsSearchResult } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";

export interface DocPickerProps {
	workspaceId: string;
	workspaceName: string;
	/** Already-selected reference docs (workspace-relative paths); shown pre-checked so reopening the picker can add or remove. */
	initial: readonly string[];
	onCancel: () => void;
	onConfirm: (paths: string[]) => void;
}

interface PickerRow {
	path: string;
	name: string;
	kind: "file" | "dir";
	/** Shown under the name in search results (folder of the hit). */
	where?: string;
}

/**
 * Workspace file picker for reference docs: browse folders, multi-select files (selection survives folder
 * changes and searches, so several picks can be accumulated), recursive filename search, then confirm.
 */
export function DocPicker({ workspaceId, workspaceName, initial, onCancel, onConfirm }: DocPickerProps) {
	const [dir, setDir] = useState("");
	const [entries, setEntries] = useState<FileEntry[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [selected, setSelected] = useState<string[]>(() => [...new Set(initial)]);
	const [query, setQuery] = useState("");
	const [searching, setSearching] = useState(false);
	const [searchResults, setSearchResults] = useState<FsSearchResult | null>(null);
	const [searchError, setSearchError] = useState("");
	const selectedSet = useMemo(() => new Set(selected), [selected]);

	// Escape closes only this picker (capture phase stops the parent auto-task modal from closing too).
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.stopPropagation();
			event.preventDefault();
			onCancel();
		};
		document.addEventListener("keydown", onKey, true);
		return () => document.removeEventListener("keydown", onKey, true);
	}, [onCancel]);

	const loadDir = useCallback(
		async (path: string) => {
			setLoading(true);
			setError("");
			try {
				const list = await api.get<FileEntry[]>(
					`/api/workspaces/${encodeURIComponent(workspaceId)}/files?path=${encodeURIComponent(path)}`,
				);
				const sorted = [...list].sort((a, b) =>
					a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1,
				);
				setEntries(sorted);
			} catch (err) {
				setError(errorText(err));
				setEntries([]);
			} finally {
				setLoading(false);
			}
		},
		[workspaceId],
	);

	useEffect(() => {
		void loadDir(dir);
	}, [dir, loadDir]);

	// Debounced recursive filename search inside the workspace.
	const trimmedQuery = query.trim();
	useEffect(() => {
		if (!trimmedQuery) {
			setSearchResults(null);
			setSearching(false);
			setSearchError("");
			return;
		}
		let cancelled = false;
		setSearching(true);
		setSearchError("");
		const timer = window.setTimeout(() => {
			void api
				.get<FsSearchResult>(`/api/workspaces/${encodeURIComponent(workspaceId)}/fs/search?q=${encodeURIComponent(trimmedQuery)}`)
				.then((res) => {
					if (!cancelled) setSearchResults(res);
				})
				.catch((err) => {
					if (!cancelled) {
						setSearchError(errorText(err));
						setSearchResults(null);
					}
				})
				.finally(() => {
					if (!cancelled) setSearching(false);
				});
		}, 280);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [trimmedQuery, workspaceId]);

	const toggle = (path: string) => {
		setSelected((cur) => (cur.includes(path) ? cur.filter((p) => p !== path) : [...cur, path]));
	};

	const parts = dir ? dir.split("/") : [];
	const crumbs: { label: string; path: string }[] = [
		{ label: "根目录", path: "" },
		...parts.map((name, i) => ({ label: name, path: parts.slice(0, i + 1).join("/") })),
	];

	const searchRows = useMemo<PickerRow[]>(() => {
		if (!searchResults) return [];
		const rows: PickerRow[] = [];
		const seen = new Set<string>();
		for (const entry of searchResults.entries) {
			const rel = entry.rel ?? (entry.kind === "file" ? entry.relToDir : undefined);
			if (!rel || seen.has(`${entry.kind}:${rel}`)) continue;
			seen.add(`${entry.kind}:${rel}`);
			if (entry.kind === "dir") {
				rows.push({ path: rel, name: entry.name, kind: "dir" });
			} else if (entry.kind === "file") {
				const slash = rel.lastIndexOf("/");
				rows.push({
					path: rel,
					name: entry.name,
					kind: "file",
					...(slash > 0 ? { where: rel.slice(0, slash) } : {}),
				});
			}
		}
		return rows.sort((a, b) =>
			a.kind === b.kind ? a.path.localeCompare(b.path) : a.kind === "dir" ? -1 : 1,
		);
	}, [searchResults]);

	const browsing = trimmedQuery.length === 0;
	const listRows: PickerRow[] = useMemo(() => {
		if (!browsing) return searchRows;
		return entries.map((entry) => ({ path: entry.path, name: entry.name, kind: entry.kind }));
	}, [browsing, entries, searchRows]);

	const goUp = () => {
		if (!dir) return;
		setDir(parts.slice(0, -1).join("/"));
	};

	return (
		<Modal
			title={
				<span className="row" style={{ gap: 6 }}>
					<Icon name="file-text" size={14} /> 选择参考文档
				</span>
			}
			meta={workspaceName}
			onClose={onCancel}
			size="lg"
			flushBody
			className="docpicker-modal"
		>
			<div className="docpicker">
				<div className="docpicker-bar">
					<div className="docpicker-searchbox">
						<Icon name="search" size={13} />
						<input
							className="input"
							placeholder="在当前工作区递归搜索文件名…"
							value={query}
							onChange={(e) => setQuery(e.target.value)}
						/>
						{query ? (
							<button type="button" className="btn sm ghost" onClick={() => setQuery("")}>
								清除
							</button>
						) : null}
					</div>
					{browsing ? (
						<div className="docpicker-crumbs">
							<button type="button" className="btn sm ghost" disabled={!dir} onClick={goUp} title="上一级">
								<Icon name="chevron-left" size={12} /> 上一级
							</button>
							{crumbs.map((crumb, i) => (
								<span key={crumb.path} className="docpicker-crumb">
									{i > 0 ? <span className="muted">/</span> : null}
									<button
										type="button"
										className={`docpicker-crumb-btn${i === crumbs.length - 1 ? " current" : ""}`}
										onClick={() => setDir(crumb.path)}
									>
										{crumb.label}
									</button>
								</span>
							))}
						</div>
					) : (
						<div className="docpicker-crumbs">
							<span className="muted auto-small">
								搜索「{trimmedQuery}」{searching ? "中…" : ` · ${searchRows.length} 个结果（点击文件夹进入目录，点击文件勾选）`}
							</span>
						</div>
					)}
				</div>

				<div className="docpicker-list">
					{browsing && loading && listRows.length === 0 ? <div className="sidebar-empty">正在读取目录…</div> : null}
					{browsing && error ? <div className="error-banner">{error}</div> : null}
					{!browsing && searchError ? <div className="error-banner">{searchError}</div> : null}
					{!browsing && !searchError && searching && !searchResults ? <div className="sidebar-empty">正在搜索…</div> : null}
					{!browsing && !searchError && !searching && listRows.length === 0 ? (
						<div className="sidebar-empty">没有匹配的文件或文件夹</div>
					) : null}
					{browsing && !loading && !error && listRows.length === 0 ? <div className="sidebar-empty">这个目录是空的</div> : null}
					{listRows.map((row) =>
						row.kind === "dir" ? (
							<button
								key={`dir:${row.path}`}
								type="button"
								className="docpicker-row dir"
								onClick={() => {
									setDir(row.path);
									setQuery("");
								}}
							>
								<Icon name="folder" size={13} />
								<span className="docpicker-name">{row.name}</span>
								{row.where ? <span className="docpicker-path">{row.where}</span> : null}
								<Icon name="chevron-right" size={12} />
							</button>
						) : (
							<button
								key={`file:${row.path}`}
								type="button"
								className={`docpicker-row file${selectedSet.has(row.path) ? " selected" : ""}`}
								onClick={() => toggle(row.path)}
							>
								<span className={`docpicker-check${selectedSet.has(row.path) ? " on" : ""}`}>
									{selectedSet.has(row.path) ? <Icon name="check" size={11} /> : null}
								</span>
								<Icon name="file-text" size={13} />
								<span className="docpicker-name">{row.name}</span>
								<span className="docpicker-path">{row.where ?? (browsing && dir ? dir : "")}</span>
							</button>
						),
					)}
				</div>

				<div className="docpicker-foot">
					<div className="docpicker-selected">
						<span className="muted auto-small">已选 {selected.length} 个：</span>
						{selected.length === 0 ? (
							<span className="muted auto-small">点击文件即可勾选；切换目录或搜索后继续勾选，多次选择会累加</span>
						) : (
							selected.map((path) => (
								<span key={path} className="docpicker-chip" title={path}>
									{path}
									<button type="button" aria-label={`移除 ${path}`} onClick={() => toggle(path)}>
										<Icon name="x" size={10} />
									</button>
								</span>
							))
						)}
					</div>
					<div className="row docpicker-actions">
						<button type="button" className="btn sm ghost" onClick={onCancel}>
							取消
						</button>
						<button type="button" className="btn sm primary" onClick={() => onConfirm(selected)}>
							<Icon name="check" size={12} /> 确定（{selected.length}）
						</button>
					</div>
				</div>
			</div>
		</Modal>
	);
}
