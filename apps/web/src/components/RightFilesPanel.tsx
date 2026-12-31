import { useCallback, useEffect, useState } from "react";
import type { FsEntry, FsPlace, Workspace } from "@app/protocol";
import { Icon } from "./Icon";
import { Slot } from "../slots";
import { useFileTree, absFromRoot, isAbsFsPath, joinAbs, normalizeFsPath, relInsideRoot, resolveMissingWorkspaceFile } from "../features/files/useFileTree";
import { FileTreeList } from "../features/files/FileTreeList";
import { FilePreviewPane } from "../features/files/FilePreviewPane";
import { RightGitPanel } from "../features/scm/RightGitPanel";
import { TerminalPanel } from "../features/terminal/TerminalPanel";
import type { ComposerRefRange } from "../features/chat/composer-refs";
import { useI18n } from "../i18n";

export type RightTab = "files" | "git" | "terminal";

/** External request to preview a file in the inline right-sidebar preview pane (e.g. clicking a composer reference). */
export interface FilePreviewRequest {
	path: string;
	nonce: number;
}

export interface RightFilesPanelProps {
	workspace: Workspace | undefined;
	/** All known workspaces so terminal tabs can display cross-project labels. */
	workspaces?: Workspace[];
	collapsed: boolean;
	/** Active sidebar tab; lifted to App so the topbar terminal button can switch to `terminal` and expand the sidebar. */
	tab: RightTab;
	onTabChange: (tab: RightTab) => void;
	theme: string;
	refreshKey: number;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	/** Open the full-screen Git/SCM view (maximize button in the git tab). */
	onOpenScm?: () => void;
	/** "以项目打开": open an absolute folder on the workspace host as its own project. */
	onOpenAsProject?: (absPath: string) => void | Promise<void>;
	/** "引用到对话": insert a reference token (file, folder, or selected line ranges) into the chat composer. */
	onReferenceToChat?: (target: { path: string; kind: "file" | "dir" | "lines"; ranges?: ComposerRefRange[] }) => void;
	/** Incremental request to show a file in the inline preview (clicking a file reference in the composer). */
	previewRequest?: FilePreviewRequest | null;
	onPreviewRequestConsumed?: () => void;
}

const PLACE_ICONS: Record<FsPlace["id"], string> = {
	"this-pc": "monitor",
	home: "home",
	root: "folder",
	downloads: "download",
	desktop: "monitor",
	documents: "file-text",
};

function parentRelOf(entry: FsEntry): string {
	const full = entry.relToDir ?? entry.name;
	if (full === entry.name) return "";
	return full.slice(0, Math.max(0, full.length - entry.name.length - 1));
}

/**
 * Right-hand sidebar with three icon tabs: Files (file manager with absolute-path browsing, quick places,
 * search, hidden-file toggle, context menu and inline preview/editor — no modal), Git (the full SCM
 * workbench inline: changes / history / branches / GitHub review / issues — the maximize button only
 * enlarges the same surface into a modal) and Terminal (persistent sidebar terminal that widens the
 * sidebar while active). The panel stays mounted when collapsed so terminal sessions survive.
 */
export function RightFilesPanel({
	workspace,
	workspaces,
	collapsed,
	tab,
	onTabChange,
	theme,
	refreshKey,
	notify,
	onOpenScm,
	onOpenAsProject,
	onReferenceToChat,
	previewRequest,
	onPreviewRequestConsumed,
}: RightFilesPanelProps) {

	const { t } = useI18n();
	const [tick, setTick] = useState(0);
	const [preview, setPreview] = useState<{ path: string; rel?: string } | null>(null);
	const token = refreshKey + tick;

	// Reset preview when switching projects.
	useEffect(() => {
		setPreview(null);
	}, [workspace?.id]);

	const tree = useFileTree({
		workspace,
		refreshKey: token,
		notify,
		onOpenFile: (entry: FsEntry) => setPreview({ path: entry.path, ...(entry.rel !== undefined ? { rel: entry.rel } : {}) }),
		...(onOpenAsProject ? { onOpenAsProject } : {}),
		...(onReferenceToChat ? { onReferenceToChat } : {}),
		onPathDeleted: (path: string) => {
			setPreview((cur) => (cur && (cur.path === path || cur.path.startsWith(`${path}/`)) ? null : cur));
		},
		onPathRenamed: (from: string, to: string, toRel?: string) => {
			setPreview((cur) => {
				if (!cur) return cur;
				if (cur.path === from) return { path: to, ...(toRel !== undefined ? { rel: toRel } : {}) };
				if (cur.path.startsWith(`${from}/`)) {
					const nextPath = `${to}${cur.path.slice(from.length)}`;
					const nextRel = relInsideRoot(workspace?.path ?? "", nextPath);
					return { path: nextPath, ...(nextRel !== undefined ? { rel: nextRel } : {}) };
				}
				return cur;
			});
		},
	});

	// External preview request (clicking a referenced file in the composer / message body) — uses the same inline pane.
	useEffect(() => {
		if (!previewRequest || !workspace) return;
		const raw = previewRequest.path.trim();
		if (!raw) {
			onPreviewRequestConsumed?.();
			return;
		}
		if (raw === "~" || raw.startsWith("~/") || raw.startsWith("~\\")) {
			// Home-relative references (`~/.claude/settings.json`): wait for the workspace listing to report home.
			if (!tree.home) return;
			const home = normalizeFsPath(tree.home);
			const rest = raw.replace(/^~[\\/]?/, "");
			setPreview({ path: rest ? joinAbs(home, rest) : home });
			onPreviewRequestConsumed?.();
			return;
		}
		if (isAbsFsPath(raw)) {
			const abs = normalizeFsPath(raw);
			const rel = relInsideRoot(workspace.path, abs);
			setPreview({ path: abs, ...(rel !== undefined ? { rel } : {}) });
		} else {
			const rel = normalizeFsPath(raw).replace(/^\.\//, "");
			setPreview({ path: absFromRoot(workspace.path, rel), rel });
		}
		onPreviewRequestConsumed?.();
	}, [previewRequest, workspace, tree.home, onPreviewRequestConsumed]);

	const resolveMissingPreview = useCallback(
		async (_missingPath: string) => {
			const rel = preview?.rel;
			if (!workspace || rel === undefined) return null;
			try {
				return await resolveMissingWorkspaceFile(workspace.id, workspace, rel, tree.platform === "win32");
			} catch {
				return null;
			}
		},
		[workspace, preview?.rel, tree.platform],
	);

	const previewResolved = useCallback((target: { path: string; rel?: string }) => {
		setPreview({ path: target.path, ...(target.rel !== undefined ? { rel: target.rel } : {}) });
	}, []);

	const closePreview = useCallback(() => setPreview(null), []);
	const openSearchResult = useCallback(
		(entry: FsEntry) => {
			if (entry.kind !== "file") {
				tree.enterDir(entry.path);
				return;
			}
			setPreview({ path: entry.path, ...(entry.rel !== undefined ? { rel: entry.rel } : {}) });
		},
		[tree],
	);

	const fileHeader = (
		<>
			<div className="fm-bar">
				<Icon name={tree.dir ? "folder-open" : "monitor"} size={13} />
				<span className="fm-path mono" title={tree.dir || t("shell.files.thisPc")}>
					{tree.dir || t("shell.files.thisPc")}
				</span>
			</div>
			<div className="fm-tools">
				{tree.places.map((place) => {
					const active = place.path === "" ? tree.dir === "" : tree.dir === normalizeFsPath(place.path);
					return (
						<button
							key={place.id}
							type="button"
							className={`icon-btn sm fm-place${active ? " active" : ""}`}
							data-tip={place.path ? `${place.label} · ${place.path}` : place.label}
							aria-label={place.label}
							aria-pressed={active}
							onClick={() => tree.openPlace(place)}
						>
							<Icon name={PLACE_ICONS[place.id] ?? "folder"} size={13} />
						</button>
					);
				})}
				<span className="spacer" />
				<button
					type="button"
					className={`icon-btn sm${tree.searchOpen ? " active" : ""}`}
					data-tip={t("shell.files.find")}
					aria-label={t("shell.files.findInDir")}
					aria-pressed={tree.searchOpen}
					disabled={!tree.dir}
					onClick={tree.toggleSearch}
				>
					<Icon name="search" size={13} />
				</button>
				<button
					type="button"
					className={`icon-btn sm${tree.showHidden ? " active" : ""}`}
					data-tip={tree.showHidden ? t("shell.files.hideHidden") : t("shell.files.showHidden")}
					aria-label={t("shell.files.showHidden")}
					aria-pressed={tree.showHidden}
					onClick={tree.toggleShowHidden}
				>
					<Icon name={tree.showHidden ? "eye" : "eye-off"} size={13} />
				</button>
			</div>
			{tree.searchOpen && (
				<div className="fm-search-row">
					<Icon name="search" size={12} />
					<input
						className="fm-search-input"
						placeholder={tree.dir ? t("shell.files.searchPlaceholder") : t("shell.files.enterDirFirst")}
						value={tree.searchQuery}
						spellCheck={false}
						data-search-input
						autoFocus
						disabled={!tree.dir}
						onChange={(e) => tree.setSearchQuery(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Escape") {
								e.preventDefault();
								tree.closeSearch();
							}
						}}
					/>
					{tree.searching && <Icon name="spinner" size={12} className="spin" />}
					<button type="button" className="icon-btn sm" data-tip={t("shell.files.closeFind")} aria-label={t("shell.files.closeFind")} onClick={tree.closeSearch}>
						<Icon name="x" size={11} />
					</button>
				</div>
			)}
		</>
	);

	return (
		<aside className={`right-panel${tab === "terminal" ? " terminal-active" : ""}${tab === "git" ? " git-active" : ""}${collapsed ? " collapsed" : ""}`}>
			<div className="right-tabs">
				<button
					type="button"
					className={`icon-btn sm${tab === "files" ? " active" : ""}`}
					data-tip={t("shell.tabFiles")}
					aria-label={t("shell.files.fileList")}
					aria-pressed={tab === "files"}
					onClick={() => onTabChange("files")}
				>
					<Icon name="file-text" size={14} />
				</button>
				<button
					type="button"
					className={`icon-btn sm${tab === "git" ? " active" : ""}`}
					data-tip="Git"
					aria-label={t("shell.files.gitStatus")}
					aria-pressed={tab === "git"}
					onClick={() => onTabChange("git")}
				>
					<Icon name="git" size={14} />
				</button>
				<button
					type="button"
					className={`icon-btn sm${tab === "terminal" ? " active" : ""}`}
					data-tip={t("shell.tabTerminal")}
					aria-label={t("shell.tabTerminal")}
					aria-pressed={tab === "terminal"}
					onClick={() => onTabChange("terminal")}
				>
					<Icon name="terminal" size={14} />
				</button>
				<Slot slot="rightpanel.tabs" />
				<span className="spacer" />
				{tab !== "terminal" && (
					<button
						type="button"
						className="icon-btn sm"
						data-tip={t("common.refresh")}
						aria-label={t("common.refresh")}
						onClick={() => setTick((t) => t + 1)}
					>
						<Icon name="refresh" size={13} />
					</button>
				)}
			</div>

			{tab === "files" && (
				<div className="right-body right-files">
					{!workspace && <div className="sidebar-empty">{t("shell.files.noWorkspace")}</div>}
					{workspace && preview && (
						<FilePreviewPane
							workspaceId={workspace.id}
							path={preview.path}
							onClose={closePreview}
							onSaved={tree.refresh}
							onResolveMissing={resolveMissingPreview}
							onPathResolved={previewResolved}
							{...(onReferenceToChat
								? {
										onReferenceLines: (_path: string, ranges: ComposerRefRange[]) => {
											onReferenceToChat({ path: preview.rel ?? preview.path, kind: "lines", ranges });
										},
									}
								: {})}
						/>
					)}
					{workspace && !preview && (
						<>
							{fileHeader}
							{tree.searchActive ? (
								<div className="file-tree-list fm-search-results">
									{tree.searchError && (
										<div className="error-banner" style={{ fontSize: 11.5, margin: 4 }}>
											{tree.searchError}
										</div>
									)}
									{tree.searching && tree.searchResults.length === 0 && <div className="sidebar-empty">{t("shell.files.searching")}</div>}
									{!tree.searching && !tree.searchError && tree.searchResults.length === 0 && <div className="sidebar-empty">{t("shell.files.noMatches")}</div>}
									{tree.searchResults.map((entry) => {
										const relDir = parentRelOf(entry);
										return (
											<div
												key={entry.path}
												role="button"
												tabIndex={0}
												className="file-row"
												title={entry.path}
												onClick={() => openSearchResult(entry)}
												onKeyDown={(e) => {
													if (e.key === "Enter") {
														e.preventDefault();
														openSearchResult(entry);
													}
												}}
											>
												<span className={`ico ${entry.kind === "dir" ? "dir" : ""}`}>
													<Icon name={entry.kind === "dir" ? "folder" : "file-text"} size={14} />
												</span>
												<span className="fname">{entry.name}</span>
												{relDir && <span className="fmeta">{relDir}</span>}
											</div>
										);
									})}
									{tree.searchTruncated && !tree.searching && <div className="fm-search-note">{t("shell.files.truncated")}</div>}
								</div>
							) : (
								<FileTreeList
									tree={tree}
									selectedPath={null}
									onActivateFile={(entry: FsEntry) => setPreview({ path: entry.path, ...(entry.rel !== undefined ? { rel: entry.rel } : {}) })}
									showParent
								/>
							)}
						</>
					)}
				</div>
			)}

			{tab === "git" && (
				<div className="right-body right-git-body">
					<RightGitPanel workspace={workspace} refreshToken={token} notify={notify} {...(onOpenScm ? { onOpenScm } : {})} />
				</div>
			)}

			{/* Always mounted once started: hides itself when another tab is active or the sidebar is collapsed. */}
			<TerminalPanel workspace={workspace} workspaces={workspaces} visible={!collapsed && tab === "terminal"} theme={theme} />
		</aside>
	);
}
