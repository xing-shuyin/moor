import { storageKey } from "../../app-identity";
import { useI18n } from "../../i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import type { FsArchiveResult, FsEntry, FsListing, FsPlace, FsSearchResult, Workspace } from "@app/protocol";
import { api, errorText } from "../../api";
import { copyTextDetailed } from "../../clipboard";
import type { ContextMenuItem, ContextMenuState } from "../../context-menu";
import {
	compressAndDownload,
	folderEntriesFromFileList,
	pickDirectoryEntries,
	uploadFolderEntries,
	type FolderEntry,
} from "./fileTransfer";

export interface FileTarget {
	kind: FsEntry["kind"] | "list";
	path: string;
	name: string;
	rel?: string;
}

/** Canonical forward-slash absolute path (also accepts Windows backslashes). */
export function normalizeFsPath(path: string): string {
	let s = path.replace(/\\/g, "/");
	if (!s) return "";
	while (s.length > 1 && s.endsWith("/") && !/^[A-Za-z]:\/$/.test(s)) s = s.slice(0, -1);
	return s;
}

export function isAbsFsPath(path: string): boolean {
	return path.startsWith("/") || /^[A-Za-z]:[\\/]/.test(path);
}

export function joinAbs(dir: string, name: string): string {
	const d = normalizeFsPath(dir);
	if (!d) return name;
	return d.endsWith("/") ? `${d}${name}` : `${d}/${name}`;
}

export function parentAbs(path: string): string | null {
	const s = normalizeFsPath(path);
	if (!s || s === "/" || /^[A-Za-z]:\/$/.test(s)) return null;
	const idx = s.lastIndexOf("/");
	if (idx <= 0) return "/";
	if (idx === 2 && /^[A-Za-z]:\//.test(s)) return s.slice(0, 3);
	return s.slice(0, idx);
}

export function baseNameAbs(path: string): string {
	const s = normalizeFsPath(path);
	if (s === "/" || /^[A-Za-z]:\/$/.test(s)) return s;
	const idx = s.lastIndexOf("/");
	return idx < 0 ? s : s.slice(idx + 1);
}

/** Workspace-relative POSIX path when `abs` lives inside `root` ("" for the root itself). */
export function relInsideRoot(root: string, abs: string): string | undefined {
	const r = normalizeFsPath(root);
	const a = normalizeFsPath(abs);
	if (!r) return undefined;
	if (r === "/") return a.startsWith("/") ? a.slice(1) : undefined;
	const caseInsensitive = /^[A-Za-z]:/.test(r);
	const cmpR = caseInsensitive ? r.toLowerCase() : r;
	const cmpA = caseInsensitive ? a.toLowerCase() : a;
	if (cmpA === cmpR) return "";
	const prefix = cmpR.endsWith("/") ? cmpR : `${cmpR}/`;
	if (!cmpA.startsWith(prefix)) return undefined;
	return a.slice(prefix.length);
}

/** Absolute host path for a workspace-relative path. */
export function absFromRoot(root: string, rel: string): string {
	const r = normalizeFsPath(root);
	const clean = rel.replace(/^\/+/, "");
	if (!r || r === "/") return `/${clean}`;
	return r.endsWith("/") ? `${r}${clean}` : `${r}/${clean}`;
}

/** Pick the unique workspace file whose absolute path ends with the relative reference `rel`. */
export function matchRelativeFilePath(
	entries: readonly Pick<FsEntry, "kind" | "path">[],
	rel: string,
	caseInsensitive: boolean,
): string | null {
	const cleanRel = normalizeFsPath(rel).replace(/^\.\//, "").replace(/^\/+/, "");
	if (!cleanRel || isAbsFsPath(cleanRel)) return null;
	const suffix = `/${cleanRel}`;
	const needle = caseInsensitive ? suffix.toLowerCase() : suffix;
	const matches: string[] = [];
	for (const entry of entries) {
		if (entry.kind !== "file") continue;
		const abs = normalizeFsPath(entry.path);
		const cmp = caseInsensitive ? abs.toLowerCase() : abs;
		if (cmp.endsWith(needle)) matches.push(abs);
	}
	return matches.length === 1 ? matches[0] : null;
}

/**
 * Fallback for clicking a file reference written as a basename / partial relative path (e.g. `runtime.ts`
 * or `settings/service.ts`): search the current workspace root and accept only a unique suffix match.
 */
export async function resolveMissingWorkspaceFile(
	workspaceId: string,
	workspace: Workspace,
	rel: string,
	caseInsensitive: boolean,
): Promise<{ path: string; rel?: string } | null> {
	const cleanRel = normalizeFsPath(rel).replace(/^\.\//, "").replace(/^\/+/, "");
	if (!cleanRel || isAbsFsPath(cleanRel) || cleanRel.startsWith("~")) return null;
	const base = baseNameAbs(cleanRel);
	if (!base) return null;
	const res = await api.get<FsSearchResult>(
		`/api/workspaces/${workspaceId}/fs/search?path=${encodeURIComponent(normalizeFsPath(workspace.path))}&q=${encodeURIComponent(base)}&hidden=1`,
	);
	const matched = matchRelativeFilePath(res.entries, cleanRel, caseInsensitive);
	if (!matched) return null;
	const relInside = relInsideRoot(workspace.path, matched);
	return { path: matched, ...(relInside !== undefined ? { rel: relInside } : {}) };
}

export function joinRel(dir: string, name: string): string {
	return dir ? `${dir}/${name}` : name;
}

export interface UseFileTreeOptions {
	workspace: Workspace | undefined;
	refreshKey?: number;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	/** Called on file activation (single click in the list). */
	onOpenFile: (entry: FsEntry) => void;
	/** "以项目打开": open an absolute folder on the workspace host as its own project. */
	onOpenAsProject?: (absPath: string) => void | Promise<void>;
	/** "引用到对话": insert a reference token for the selected file/folder into the chat composer (workspace-relative). */
	onReferenceToChat?: (target: { path: string; kind: "file" | "dir" }) => void;
	onPathRenamed?: (from: string, to: string, toRel?: string) => void;
	onPathDeleted?: (path: string) => void;
}

/**
 * File-manager controller for the right-hand files tab: absolute-path listing on the workspace host
 * (local or SSH), navigation up via ".." beyond the project root, quick places (此电脑/用户目录/项目根目录/下载目录…),
 * recursive search, show-hidden toggle, inline create/rename, clipboard copy/cut/paste, upload, download and
 * context menus. Switching workspace resets the current directory to that project's root.
 */
export function useFileTree(options: UseFileTreeOptions) {
	const { t, locale } = useI18n();
	const { workspace, refreshKey, notify, onOpenFile, onOpenAsProject, onReferenceToChat, onPathRenamed, onPathDeleted } = options;
	const workspaceId = workspace?.id ?? "";
	const initialDir = workspace?.path ? normalizeFsPath(workspace.path) : "";
	const [dir, setDirState] = useState(initialDir);
	const [entries, setEntries] = useState<FsEntry[]>([]);
	const [places, setPlaces] = useState<FsPlace[]>([]);
	const [home, setHome] = useState("");
	const [root, setRoot] = useState(initialDir);
	const [platform, setPlatform] = useState<"win32" | "posix">("posix");
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [tick, setTick] = useState(0);
	const [menu, setMenu] = useState<ContextMenuState | null>(null);
	const [clipboard, setClipboard] = useState<{ path: string; cut: boolean } | null>(null);
	const [renamingPath, setRenamingPath] = useState<string | null>(null);
	const [renameDraft, setRenameDraft] = useState("");
	const [creating, setCreating] = useState<{ dir: string; kind: "file" | "dir" } | null>(null);
	const [createDraft, setCreateDraft] = useState("");
	const [showHidden, setShowHiddenState] = useState(() => {
		try {
			return localStorage.getItem(storageKey("filesShowHidden")) === "1";
		} catch {
			return false;
		}
	});
	const [searchOpen, setSearchOpen] = useState(false);
	const [searchQuery, setSearchQueryState] = useState("");
	const [searchResults, setSearchResults] = useState<FsEntry[]>([]);
	const [searching, setSearching] = useState(false);
	const [searchTruncated, setSearchTruncated] = useState(false);
	const [searchError, setSearchError] = useState<string | null>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const uploadDirRef = useRef("");
	/** Fallback `<input webkitdirectory>` + its target dir when `showDirectoryPicker` is unavailable. */
	const folderInputRef = useRef<HTMLInputElement>(null);
	const folderUploadDirRef = useRef("");
	const loadSeq = useRef(0);
	const searchSeq = useRef(0);

	const refresh = useCallback(() => setTick((t) => t + 1), []);

	const setDir = useCallback((next: string) => {
		setDirState(next ? normalizeFsPath(next) : "");
		setCreating(null);
		setRenamingPath(null);
	}, []);

	const clearSearch = useCallback(() => {
		searchSeq.current += 1;
		setSearchQueryState("");
		setSearchResults([]);
		setSearching(false);
		setSearchTruncated(false);
		setSearchError(null);
	}, []);

	const closeSearch = useCallback(() => {
		setSearchOpen(false);
		clearSearch();
	}, [clearSearch]);

	const toggleSearch = useCallback(() => {
		setSearchOpen((open) => {
			if (open) clearSearch();
			return !open;
		});
	}, [clearSearch]);

	const enterDir = useCallback(
		(path: string) => {
			setDir(path);
			closeSearch();
		},
		[setDir, closeSearch],
	);

	const openPlace = useCallback(
		(place: FsPlace) => {
			enterDir(place.path);
		},
		[enterDir],
	);

	// Reset to the project root whenever the workspace changes.
	useEffect(() => {
		const nextRoot = workspace?.path ? normalizeFsPath(workspace.path) : "";
		setDirState(nextRoot);
		setRoot(nextRoot);
		setEntries([]);
		setPlaces([]);
		setHome("");
		setError(null);
		setClipboard(null);
		setCreating(null);
		setRenamingPath(null);
		setSearchOpen(false);
		clearSearch();
	}, [workspaceId]); // eslint-disable-line react-hooks/exhaustive-deps

	useEffect(() => {
		try {
			localStorage.setItem(storageKey("filesShowHidden"), showHidden ? "1" : "0");
		} catch {}
	}, [showHidden]);

	useEffect(() => {
		if (!workspaceId) return;
		let cancelled = false;
		const seq = ++loadSeq.current;
		setLoading(true);
		setError(null);
		void (async () => {
			try {
				const res = await api.get<FsListing>(`/api/workspaces/${workspaceId}/fs/list?path=${encodeURIComponent(dir)}`);
				if (cancelled || seq !== loadSeq.current) return;
				setEntries(res.entries);
				setPlaces(res.places);
				setHome(res.home);
				setRoot(res.root);
				setPlatform(res.platform);
				if (normalizeFsPath(res.dir || "") !== dir) setDirState(normalizeFsPath(res.dir || ""));
			} catch (err) {
				if (cancelled || seq !== loadSeq.current) return;
				setError(errorText(err));
				setEntries([]);
			} finally {
				if (!cancelled && seq === loadSeq.current) setLoading(false);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [workspaceId, dir, refreshKey, tick]);

	const searchActive = searchOpen && searchQuery.trim().length > 0;

	// Debounced recursive search under the current directory.
	useEffect(() => {
		const query = searchQuery.trim();
		const seq = ++searchSeq.current;
		if (!searchOpen || !query || !dir || !workspaceId) {
			setSearching(false);
			setSearchResults([]);
			setSearchError(null);
			setSearchTruncated(false);
			return;
		}
		setSearching(true);
		setSearchError(null);
		const timer = window.setTimeout(() => {
			void (async () => {
				try {
					const res = await api.get<FsSearchResult>(
						`/api/workspaces/${workspaceId}/fs/search?path=${encodeURIComponent(dir)}&q=${encodeURIComponent(query)}&hidden=${showHidden ? "1" : "0"}`,
					);
					if (seq !== searchSeq.current) return;
					setSearchResults(res.entries);
					setSearchTruncated(Boolean(res.truncated));
				} catch (err) {
					if (seq !== searchSeq.current) return;
					setSearchResults([]);
					setSearchError(errorText(err));
				} finally {
					if (seq === searchSeq.current) setSearching(false);
				}
			})();
		}, 250);
		return () => window.clearTimeout(timer);
	}, [searchOpen, searchQuery, dir, showHidden, workspaceId, refreshKey, tick]);

	const visibleEntries = useMemo(
		() => (showHidden ? entries : entries.filter((entry) => !entry.hidden)),
		[entries, showHidden],
	);

	const parentDir = dir === "" ? null : parentAbs(dir);

	const labelOf = useCallback(
		(path: string): string => {
			const rel = relInsideRoot(root, path);
			return rel !== undefined && rel !== "" ? rel : path;
		},
		[root, t, locale],
	);

	const copyText = useCallback(
		async (text: string, label: string) => {
			const copied = await copyTextDetailed(text);
			if (copied.ok) notify(t("files.copy.copiedLabel", { label }), "ok");
			else notify(t("files.copy.failed", { error: copied.error ?? t("files.copy.accessDenied") }), "error");
		},
		[notify, t, locale],
	);

	const copyTargetPath = useCallback(
		(target: FileTarget) => {
			void copyText(target.path, t("files.copy.labelFilePath"));
		},
		[copyText, t, locale],
	);

	const copyTargetName = useCallback(
		(target: FileTarget) => {
			void copyText(target.name, t("files.copy.labelName"));
		},
		[copyText, t, locale],
	);

	/** "引用到对话": hand a file/folder reference to the chat composer (workspace-relative inside root, absolute otherwise). */
	const referenceTarget = useCallback(
		(target: FileTarget) => {
			if (target.kind !== "file" && target.kind !== "dir") return;
			if (!onReferenceToChat) {
				notify(t("files.reference.unavailable"), "error");
				return;
			}
			onReferenceToChat({ path: target.rel ?? target.path, kind: target.kind });
		},
		[onReferenceToChat, notify, t, locale],
	);

	const startCreate = useCallback(
		(kind: "file" | "dir", targetDir?: string) => {
			const target = targetDir ?? dir;
			if (target !== dir) setDir(target);
			setRenamingPath(null);
			setCreateDraft("");
			setCreating({ dir: target, kind });
		},
		[dir, setDir, t, locale],
	);

	const cancelCreate = useCallback(() => {
		setCreating(null);
		setCreateDraft("");
	}, [t, locale]);

	const submitCreate = useCallback(async () => {
		const current = creating;
		const name = createDraft.trim().replace(/^[\\/]+/, "");
		setCreating(null);
		setCreateDraft("");
		if (!current || !name) return;
		const abs = joinAbs(current.dir, name);
		const rel = relInsideRoot(root, abs);
		try {
			if (current.kind === "file") {
				await api.put(`/api/workspaces/${workspaceId}/fs/file`, { path: abs, content: "" });
				notify(t("files.create.fileOk", { name: labelOf(abs) }), "ok");
				refresh();
				onOpenFile({ name: baseNameAbs(abs), path: abs, kind: "file", ...(rel !== undefined ? { rel } : {}) });
			} else {
				await api.post(`/api/workspaces/${workspaceId}/fs/mkdir`, { path: abs });
				notify(t("files.create.dirOk", { name: labelOf(abs) }), "ok");
				refresh();
			}
		} catch (err) {
			notify(t("files.create.failed", { error: errorText(err) }), "error");
		}
	}, [creating, createDraft, workspaceId, root, labelOf, notify, refresh, onOpenFile, t, locale]);

	const startRename = useCallback((target: FileTarget) => {
		setCreating(null);
		setRenameDraft(target.name);
		setRenamingPath(target.path);
	}, [t, locale]);

	const cancelRename = useCallback(() => {
		setRenamingPath(null);
		setRenameDraft("");
	}, [t, locale]);

	const submitRename = useCallback(async () => {
		const from = renamingPath;
		const name = renameDraft.trim();
		setRenamingPath(null);
		setRenameDraft("");
		if (!from || !name) return;
		const parent = parentAbs(from) ?? dir;
		const to = joinAbs(parent, name);
		if (to === from) return;
		try {
			await api.post(`/api/workspaces/${workspaceId}/fs/rename`, { from, to });
			const toRel = relInsideRoot(root, to);
			notify(t("files.rename.ok", { name: labelOf(to) }), "ok");
			onPathRenamed?.(from, to, toRel);
			refresh();
		} catch (err) {
			notify(t("files.rename.failed", { error: errorText(err) }), "error");
		}
	}, [renamingPath, renameDraft, workspaceId, dir, root, labelOf, notify, refresh, onPathRenamed, t, locale]);

	const removeTarget = useCallback(
		async (target: FileTarget) => {
			if (target.kind === "list" || target.kind === "drive") return;
			if (!window.confirm(t("files.delete.confirm", { name: labelOf(target.path) }))) return;
			try {
				await api.del(`/api/workspaces/${workspaceId}/fs/entry?path=${encodeURIComponent(target.path)}`);
				notify(t("files.delete.ok", { name: labelOf(target.path) }), "info");
				if (clipboard?.path === target.path) setClipboard(null);
				if (renamingPath === target.path) setRenamingPath(null);
				onPathDeleted?.(target.path);
				refresh();
			} catch (err) {
				notify(t("files.delete.failed", { error: errorText(err) }), "error");
			}
		},
		[workspaceId, labelOf, notify, refresh, clipboard, renamingPath, onPathDeleted, t, locale],
	);

	const uniqueName = useCallback(
		(path: string): string => {
			const name = baseNameAbs(path);
			const parent = parentAbs(path) ?? dir;
			const dot = name.lastIndexOf(".");
			const stem = dot > 0 ? name.slice(0, dot) : name;
			const ext = dot > 0 ? name.slice(dot) : "";
			const taken = new Set(parent === dir ? entries.map((e) => e.name) : []);
			let candidate = t("files.duplicate.name", { stem, ext });
			let n = 2;
			while (taken.has(candidate)) {
				candidate = t("files.duplicate.nameNumbered", { stem, n, ext });
				n += 1;
			}
			return joinAbs(parent, candidate);
		},
		[dir, entries, t, locale],
	);

	const copyTarget = useCallback(
		async (target: FileTarget, destination: string, cut: boolean, source?: string) => {
			const from = source ?? target.path;
			try {
				await api.post(`/api/workspaces/${workspaceId}/fs/copy`, { from, to: destination });
				if (cut) {
					await api.del(`/api/workspaces/${workspaceId}/fs/entry?path=${encodeURIComponent(from)}`);
					onPathDeleted?.(from);
				}
				notify(t(cut ? "files.move.ok" : "files.copyTo.ok", { name: labelOf(destination) }), "ok");
				refresh();
			} catch (err) {
				notify(t("files.move.failed", { error: errorText(err) }), "error");
			}
		},
		[workspaceId, labelOf, notify, refresh, onPathDeleted, t, locale],
	);

	const duplicateTarget = useCallback(
		async (target: FileTarget) => {
			if (target.kind === "list" || target.kind === "drive") return;
			await copyTarget(target, uniqueName(target.path), false);
		},
		[copyTarget, uniqueName, t, locale],
	);

	const pasteInto = useCallback(
		async (targetDir: string) => {
			if (!clipboard) return;
			const source = clipboard.path;
			const dest = joinAbs(targetDir, baseNameAbs(source));
			if (dest === source) {
				notify(t("files.paste.samePath"), "error");
				return;
			}
			const cut = clipboard.cut;
			if (cut) setClipboard(null);
			const fake: FileTarget = { kind: "file", path: source, name: baseNameAbs(source) };
			await copyTarget(fake, dest, cut, source);
		},
		[clipboard, copyTarget, notify, t, locale],
	);

	const pickUpload = useCallback((targetDir: string) => {
		uploadDirRef.current = targetDir;
		const input = fileInputRef.current;
		if (!input) return;
		input.value = "";
		input.click();
	}, []);

	const handleUploadPicked = useCallback(
		async (event: React.ChangeEvent<HTMLInputElement>) => {
			const files = Array.from(event.target.files ?? []);
			if (files.length === 0) return;
			const targetDir = uploadDirRef.current;
			let okCount = 0;
			const failures: string[] = [];
			for (const file of files) {
				const abs = joinAbs(targetDir, file.name);
				try {
					const res = await fetch(`/api/workspaces/${workspaceId}/fs/upload?path=${encodeURIComponent(abs)}`, {
						method: "POST",
						headers: { "Content-Type": "application/octet-stream" },
						body: file,
					});
					if (!res.ok) {
						const payload = await res.json().catch(() => null);
						throw new Error(payload?.error?.message ?? `HTTP ${res.status}`);
					}
					okCount += 1;
				} catch (err) {
					failures.push(`${file.name}: ${errorText(err)}`);
				}
			}
			event.target.value = "";
			if (okCount > 0) {
				notify(t("files.upload.ok", { count: okCount, dir: labelOf(targetDir) }), "ok");
				refresh();
			}
			if (failures.length > 0) notify(t("files.upload.failed", { error: failures.join(t("files.common.listSeparator")) }), "error");
		},
		[workspaceId, labelOf, notify, refresh, t, locale],
	);

	const downloadTarget = useCallback(
		(target: FileTarget) => {
			if (target.kind !== "file") return;
			const url = `/api/workspaces/${workspaceId}/fs/download?path=${encodeURIComponent(target.path)}`;
			const a = document.createElement("a");
			a.href = url;
			a.download = target.name || baseNameAbs(target.path);
			document.body.appendChild(a);
			a.click();
			document.body.removeChild(a);
		},
		[workspaceId, t, locale],
	);

	// ---------- archives / folder upload / reveal (reference: pi-web-ui file context menu) ----------

	const compressTarget = useCallback(
		async (target: FileTarget) => {
			if (target.kind === "list" || target.kind === "drive") return;
			try {
				const res = await api.post<FsArchiveResult>(`/api/workspaces/${workspaceId}/fs/compress`, { path: target.path });
				notify(t("files.archive.compressOk", { name: res.name }), "ok");
				refresh();
			} catch (err) {
				notify(t("files.archive.compressFailed", { error: errorText(err) }), "error");
			}
		},
		[workspaceId, notify, refresh, t, locale],
	);

	const compressDownloadTarget = useCallback(
		async (target: FileTarget) => {
			if (target.kind === "list" || target.kind === "drive") return;
			notify(t("files.archive.compressDownloading", { name: labelOf(target.path) }), "info");
			try {
				const name = await compressAndDownload(workspaceId, target.path, target.name);
				notify(t("files.archive.downloadStarted", { name }), "ok");
			} catch (err) {
				notify(t("files.archive.compressDownloadFailed", { error: errorText(err) }), "error");
			}
		},
		[workspaceId, labelOf, notify, t, locale],
	);

	const revealTarget = useCallback(
		async (target: FileTarget) => {
			if (target.kind === "list" || target.kind === "drive") return;
			try {
				await api.post(`/api/workspaces/${workspaceId}/fs/reveal`, { path: target.path });
			} catch (err) {
				notify(t("files.reveal.failed", { error: errorText(err) }), "error");
			}
		},
		[workspaceId, notify, t, locale],
	);

	const runFolderUpload = useCallback(
		async (targetDir: string, entries: FolderEntry[]) => {
			if (entries.length === 0) {
				notify(t("files.folderUpload.empty"), "info");
				return;
			}
			notify(t("files.folderUpload.uploading", { dir: labelOf(targetDir), count: entries.length }), "info");
			try {
				const res = await uploadFolderEntries(workspaceId, targetDir, entries);
				notify(t("files.folderUpload.ok", { files: res.files, dirs: res.dirs, dir: labelOf(targetDir) }), "ok");
				refresh();
			} catch (err) {
				notify(t("files.folderUpload.failed", { error: errorText(err) }), "error");
				refresh();
			}
		},
		[workspaceId, labelOf, notify, refresh, t, locale],
	);

	/** Upload folder: `showDirectoryPicker` first (also reports empty folders), `webkitdirectory` input as fallback. */
	const pickUploadFolder = useCallback(
		async (targetDir: string) => {
			let entries: FolderEntry[] | null;
			try {
				entries = await pickDirectoryEntries();
			} catch (err) {
				notify(t("files.folderUpload.pickFailed", { error: errorText(err) }), "error");
				return;
			}
			if (entries === null) {
				folderUploadDirRef.current = targetDir;
				const input = folderInputRef.current;
				if (!input) return;
				input.value = "";
				input.click();
				return;
			}
			await runFolderUpload(targetDir, entries);
		},
		[notify, runFolderUpload, t, locale],
	);

	const handleUploadFolderPicked = useCallback(
		async (event: React.ChangeEvent<HTMLInputElement>) => {
			const files = Array.from(event.target.files ?? []);
			event.target.value = "";
			if (files.length === 0) return;
			let entries: FolderEntry[];
			try {
				entries = folderEntriesFromFileList(files);
			} catch (err) {
				notify(t("files.folderUpload.failed", { error: errorText(err) }), "error");
				return;
			}
			await runFolderUpload(folderUploadDirRef.current, entries);
		},
		[notify, runFolderUpload, t, locale],
	);

	const canReveal = workspace?.kind === "local";

	const openListMenu = useCallback(
		(event: ReactMouseEvent, targetDir: string = dir) => {
			event.preventDefault();
			event.stopPropagation();
			if (!targetDir) {
				setMenu({
					x: event.clientX,
					y: event.clientY,
					items: [{ id: "refresh", label: t("files.menu.refresh"), icon: "refresh", onClick: refresh }],
				});
				return;
			}
			// Groups mirror the pi-web-ui file menu: 新建 → 打开 / 定位 → 刷新.
			const items: ContextMenuItem[] = [
				{ id: "new-file", label: t("files.menu.newFile"), icon: "file-plus", onClick: () => startCreate("file", targetDir) },
				{ id: "new-dir", label: t("files.menu.newFolder"), icon: "folder-plus", onClick: () => startCreate("dir", targetDir) },
				{ id: "upload", label: t("files.menu.uploadHere"), icon: "upload", onClick: () => pickUpload(targetDir) },
				{ id: "upload-folder", label: t("files.menu.uploadFolderHere"), icon: "folder-plus", onClick: () => void pickUploadFolder(targetDir) },
			];
			if (clipboard) {
				items.push({
					id: "paste",
					label: t("files.menu.pasteItem", { action: t(clipboard.cut ? "files.menu.moveHere" : "files.menu.pasteHere"), name: baseNameAbs(clipboard.path) }),
					icon: "clipboard",
					onClick: () => void pasteInto(targetDir),
				});
			}
			const openItems: ContextMenuItem[] = [];
			if (onOpenAsProject) {
				openItems.push({
					id: "open-as-project",
					label: t("files.menu.openCurrentAsProject"),
					icon: "external",
					onClick: () => void onOpenAsProject(targetDir),
				});
			}
			if (canReveal) {
				openItems.push({
					id: "reveal",
					label: t("files.menu.revealInExplorer"),
					icon: "folder",
					onClick: () => void revealTarget({ kind: "dir", path: targetDir, name: baseNameAbs(targetDir) }),
				});
			}
			if (openItems.length > 0) items.push({ id: "sep-open", separator: true }, ...openItems);
			items.push({ id: "sep-1", separator: true });
			items.push({ id: "refresh", label: t("files.menu.refresh"), icon: "refresh", onClick: refresh });
			setMenu({ x: event.clientX, y: event.clientY, items });
		},
		[dir, clipboard, startCreate, pickUpload, pickUploadFolder, pasteInto, refresh, onOpenAsProject, canReveal, revealTarget, t, locale],
	);

	const openContextMenu = useCallback(
		(event: ReactMouseEvent, target: FileTarget) => {
			event.preventDefault();
			event.stopPropagation();
			const items: ContextMenuItem[] = [];
			const isFile = target.kind === "file";
			const isDir = target.kind === "dir";
			const isDrive = target.kind === "drive";
			const isParent = target.name === "..";

			// ── 打开 / 定位 ──
			if (isFile) {
				items.push({
					id: "open",
					label: t("files.menu.openPreview"),
					icon: "eye",
					onClick: () => onOpenFile({ name: target.name, path: target.path, kind: "file", ...(target.rel !== undefined ? { rel: target.rel } : {}) }),
				});
			}
			if (isDir || isDrive) {
				items.push({ id: "enter", label: t("files.menu.enterDir"), icon: "folder-open", onClick: () => enterDir(target.path) });
			}
			if (isDrive) {
				setMenu({ x: event.clientX, y: event.clientY, title: target.path, items });
				return;
			}
			if (isParent) {
				items.push({ id: "sep-parent", separator: true });
				items.push({ id: "refresh", label: t("files.menu.refresh"), icon: "refresh", onClick: refresh });
				setMenu({ x: event.clientX, y: event.clientY, title: target.path, items });
				return;
			}
			if (isDir && onOpenAsProject) {
				items.push({
					id: "open-as-project",
					label: t("files.menu.openAsProject"),
					icon: "external",
					onClick: () => void onOpenAsProject(target.path),
				});
			}
			if (canReveal) {
				items.push({
					id: "reveal",
					label: t("files.menu.revealInExplorer"),
					icon: "folder",
					onClick: () => void revealTarget(target),
				});
			}
			if (isFile) {
				items.push({ id: "download", label: t("files.preview.download"), icon: "download", onClick: () => downloadTarget(target) });
			}
			if ((isDir || isFile) && onReferenceToChat) {
				items.push({ id: "sep-ref", separator: true });
				items.push({ id: "reference", label: t("files.referenceToChat"), icon: "at", onClick: () => referenceTarget(target) });
			}

			// ── 压缩 ──
			items.push({ id: "sep-archive", separator: true });
			items.push({ id: "compress", label: t("files.menu.compressTarGz"), icon: "archive", onClick: () => void compressTarget(target) });
			items.push({ id: "compress-download", label: t("files.menu.compressAndDownload"), icon: "download", onClick: () => void compressDownloadTarget(target) });

			// ── 新建（仅目录）──
			if (isDir) {
				items.push({ id: "sep-new", separator: true });
				items.push({ id: "new-file", label: t("files.menu.newFile"), icon: "file-plus", onClick: () => startCreate("file", target.path) });
				items.push({ id: "new-dir", label: t("files.menu.newFolder"), icon: "folder-plus", onClick: () => startCreate("dir", target.path) });
				items.push({ id: "upload", label: t("files.menu.uploadHere"), icon: "upload", onClick: () => pickUpload(target.path) });
				items.push({ id: "upload-folder", label: t("files.menu.uploadFolderHere"), icon: "folder-plus", onClick: () => void pickUploadFolder(target.path) });
				if (clipboard) {
					items.push({
						id: "paste",
						label: t("files.menu.pasteItem", { action: t(clipboard.cut ? "files.menu.moveHere" : "files.menu.pasteHere"), name: baseNameAbs(clipboard.path) }),
						icon: "clipboard",
						onClick: () => void pasteInto(target.path),
					});
				}
			}

			// ── 编辑 ──
			items.push({ id: "sep-edit", separator: true });
			items.push({ id: "rename", label: t("files.menu.rename"), icon: "edit", onClick: () => startRename(target) });
			items.push({ id: "duplicate", label: t("files.menu.duplicate"), icon: "copy", onClick: () => void duplicateTarget(target) });
			items.push({
				id: "cut",
				label: t("files.menu.cut"),
				icon: "scissors",
				onClick: () => {
					setClipboard({ path: target.path, cut: true });
					notify(t("files.cut.okHint", { name: labelOf(target.path) }), "info");
				},
			});
			items.push({
				id: "copy",
				label: t("files.menu.copy"),
				icon: "copy",
				onClick: () => {
					setClipboard({ path: target.path, cut: false });
					notify(t("files.copy.okHint", { name: labelOf(target.path) }), "info");
				},
			});

			// ── 复制路径 ──
			items.push({ id: "sep-copy", separator: true });
			items.push({ id: "copy-path", label: t("files.tree.copyFilePath"), icon: "link", onClick: () => copyTargetPath(target) });
			if (target.rel) {
				items.push({ id: "copy-rel", label: t("files.menu.copyRelativePath"), icon: "link", onClick: () => void copyText(target.rel ?? "", t("files.copy.labelRelPath")) });
			}
			items.push({ id: "copy-name", label: t("files.menu.copyName"), icon: "file-text", onClick: () => copyTargetName(target) });

			// ── 删除 ──
			items.push({ id: "sep-delete", separator: true });
			items.push({ id: "delete", label: t("files.menu.delete"), icon: "trash", danger: true, onClick: () => void removeTarget(target) });

			setMenu({ x: event.clientX, y: event.clientY, title: labelOf(target.path), items });
		},
		[onOpenFile, onOpenAsProject, onReferenceToChat, referenceTarget, enterDir, startRename, duplicateTarget, notify, downloadTarget, startCreate, pickUpload, pickUploadFolder, clipboard, pasteInto, copyText, copyTargetPath, copyTargetName, labelOf, removeTarget, refresh, canReveal, revealTarget, compressTarget, compressDownloadTarget, t, locale],
	);

	return {
		workspaceId,
		dir,
		parentDir,
		entries: visibleEntries,
		places,
		home,
		root,
		platform,
		loading,
		error,
		refresh,
		enterDir,
		setDir,
		openPlace,
		showHidden,
		toggleShowHidden: () => setShowHiddenState((v) => !v),
		searchOpen,
		searchQuery,
		setSearchQuery: setSearchQueryState,
		toggleSearch,
		closeSearch,
		searchActive,
		searchResults,
		searching,
		searchTruncated,
		searchError,
		creating,
		createDraft,
		setCreateDraft,
		startCreate,
		cancelCreate,
		submitCreate,
		renamingPath,
		renameDraft,
		setRenameDraft,
		startRename,
		cancelRename,
		submitRename,
		clipboard,
		pasteInto,
		menu,
		closeMenu: () => setMenu(null),
		openContextMenu,
		openListMenu,
		fileInputRef,
		handleUploadPicked,
		pickUpload,
		folderInputRef,
		handleUploadFolderPicked,
		pickUploadFolder,
		compressTarget,
		compressDownloadTarget,
		revealTarget,
		canReveal,
		removeTarget,
		downloadTarget,
		copyText,
		copyTargetPath,
		copyTargetName,
		referenceTarget,
		canReference: Boolean(onReferenceToChat),
	};
}

export type FileTreeController = ReturnType<typeof useFileTree>;
