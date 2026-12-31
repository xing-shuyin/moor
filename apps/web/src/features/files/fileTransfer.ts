import { api } from "../../api";
import { t } from "../../i18n";

/**
 * File-manager transfers that the plain list routes cannot express:
 * **upload folder** (recursive: folders via `fs/mkdir`, files via `fs/upload`) and
 * **compress + download** (server builds a `.tar.gz` and streams it back).
 * Reference behavior: pi-web-ui `web/src/file-transfer.ts` (folder picker + archive download),
 * re-implemented on top of the app's `/api/workspaces/:id/fs/*` routes — no second transfer endpoint.
 */

/** Mirrors the server-side `MAX_ARCHIVE_SOURCE` guards so the picker fails early with a clear message. */
export const MAX_FOLDER_UPLOAD_ENTRIES = 20_000;
/** Matches `MAX_UPLOAD_BYTES` on `apps/server/src/modules/files/service.ts`. */
export const MAX_FOLDER_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;

export interface FolderEntry {
	/** POSIX path relative to the upload target, e.g. `photos/2024/a.png` (top folder name included). */
	path: string;
	/** Absent for folders (including empty ones). */
	file?: File;
}

/** Join a host directory path with a POSIX relative path (keeps Windows drive roots intact). */
export function joinHostPath(dir: string, rel: string): string {
	let base = dir.replace(/\\/g, "/");
	while (base.length > 1 && base.endsWith("/") && !/^[A-Za-z]:\/$/.test(base)) base = base.slice(0, -1);
	const clean = rel.replace(/\\/g, "/").replace(/^\/+/, "");
	if (!base) return clean;
	return base.endsWith("/") ? `${base}${clean}` : `${base}/${clean}`;
}

/** Archive filename from a `Content-Disposition` header (RFC 5987 `filename*` first, then plain). */
export function archiveNameFromDisposition(disposition: string | null | undefined, fallback: string): string {
	if (!disposition) return fallback;
	const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1];
	if (encoded) {
		try {
			return decodeURIComponent(encoded);
		} catch {
			// fall through to the plain filename
		}
	}
	const plain = /filename="([^"]+)"/i.exec(disposition)?.[1];
	return plain || fallback;
}

function pushAncestorDirs(entries: FolderEntry[], seen: Set<string>, filePath: string): void {
	const parts = filePath.split("/");
	parts.pop();
	let prefix = "";
	for (const part of parts) {
		prefix = prefix ? `${prefix}/${part}` : part;
		if (seen.has(prefix)) continue;
		seen.add(prefix);
		entries.push({ path: prefix });
	}
}

/**
 * Fallback for browsers without `showDirectoryPicker`: `<input type="file" webkitdirectory>` only yields
 * files, so folder entries (including empty ones) are derived from every file's `webkitRelativePath`.
 */
export function folderEntriesFromFileList(files: readonly File[]): FolderEntry[] {
	const dirs: FolderEntry[] = [];
	const seenDirs = new Set<string>();
	const fileEntries: FolderEntry[] = [];
	for (const file of files) {
		const rel = ((file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name)
			.replace(/\\/g, "/")
			.replace(/^\/+/, "");
		if (!rel) continue;
		fileEntries.push({ path: rel, file });
	}
	for (const entry of fileEntries) pushAncestorDirs(dirs, seenDirs, entry.path);
	if (dirs.length + fileEntries.length > MAX_FOLDER_UPLOAD_ENTRIES) {
		throw new Error(t("files.transfer.tooManyEntries", { max: MAX_FOLDER_UPLOAD_ENTRIES }));
	}
	return [...dirs, ...fileEntries];
}

interface PickedHandle {
	kind: "file" | "directory";
	name: string;
	getFile?: () => Promise<File>;
	values?: () => AsyncIterable<PickedHandle>;
}

type WindowWithDirectoryPicker = Window & { showDirectoryPicker?: () => Promise<PickedHandle> };

/**
 * Pick a folder through `showDirectoryPicker` (Chromium), which — unlike `webkitdirectory` — also reports
 * empty folders. Returns `null` when the API is unavailable so callers can fall back to a file input.
 */
export async function pickDirectoryEntries(): Promise<FolderEntry[] | null> {
	const picker = (window as WindowWithDirectoryPicker).showDirectoryPicker;
	if (!picker) return null;
	let root: PickedHandle;
	try {
		root = await picker.call(window);
	} catch (err) {
		if (err instanceof DOMException && err.name === "AbortError") return null;
		throw err;
	}
	const entries: FolderEntry[] = [];
	async function walk(handle: PickedHandle, path: string): Promise<void> {
		if (entries.length >= MAX_FOLDER_UPLOAD_ENTRIES) {
			throw new Error(t("files.transfer.tooManyEntries", { max: MAX_FOLDER_UPLOAD_ENTRIES }));
		}
		entries.push(handle.kind === "file" ? { path, file: await handle.getFile?.() } : { path });
		if (handle.kind === "directory") {
			for await (const child of handle.values?.() ?? []) await walk(child, `${path}/${child.name}`);
		}
	}
	await walk(root, root.name);
	return entries;
}

export interface FolderUploadProgress {
	done: number;
	total: number;
	/** Entry currently being transferred (relative path). */
	path: string;
}

/**
 * Upload picked folder entries under `targetDir`: folders are created first (`fs/mkdir` is recursive),
 * then each file is streamed to `/fs/upload`. Throws on the first failing entry (with its path) so the
 * caller can report exactly what did not make it.
 */
export async function uploadFolderEntries(
	workspaceId: string,
	targetDir: string,
	entries: readonly FolderEntry[],
	onProgress?: (progress: FolderUploadProgress) => void,
): Promise<{ files: number; dirs: number }> {
	const folders = entries.filter((entry) => !entry.file);
	const files = entries.filter((entry): entry is FolderEntry & { file: File } => Boolean(entry.file));
	for (const entry of files) {
		if (entry.file.size > MAX_FOLDER_UPLOAD_FILE_BYTES) {
			throw new Error(
				t("files.transfer.fileTooLarge", { path: entry.path, size: Math.round(MAX_FOLDER_UPLOAD_FILE_BYTES / (1024 * 1024)) }),
			);
		}
	}
	const total = folders.length + files.length;
	let done = 0;
	const report = (path: string) => onProgress?.({ done, total, path });
	for (const entry of folders) {
		const abs = joinHostPath(targetDir, entry.path);
		report(entry.path);
		try {
			await api.post(`/api/workspaces/${workspaceId}/fs/mkdir`, { path: abs });
		} catch (err) {
			throw new Error(`${entry.path}：${err instanceof Error ? err.message : String(err)}`);
		}
		done += 1;
	}
	for (const entry of files) {
		const abs = joinHostPath(targetDir, entry.path);
		report(entry.path);
		const res = await fetch(`/api/workspaces/${workspaceId}/fs/upload?path=${encodeURIComponent(abs)}`, {
			method: "POST",
			headers: { "Content-Type": "application/octet-stream" },
			body: entry.file,
		});
		if (!res.ok) {
			const payload = await res.json().catch(() => null);
			throw new Error(`${entry.path}：${payload?.error?.message ?? `HTTP ${res.status}`}`);
		}
		done += 1;
	}
	report("");
	return { files: files.length, dirs: folders.length };
}

function saveBlob(blob: Blob, name: string): void {
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = name;
	document.body.appendChild(a);
	a.click();
	document.body.removeChild(a);
	// Revoke on the next tick so the download has started reading the blob URL.
	window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * Compress the target server-side and save the resulting `.tar.gz` — errors from the server (size cap,
 * unreadable content) surface as thrown messages instead of a broken download.
 */
export async function compressAndDownload(workspaceId: string, path: string, fallbackName: string): Promise<string> {
	const res = await fetch(`/api/workspaces/${workspaceId}/fs/archive?path=${encodeURIComponent(path)}`);
	if (!res.ok) {
		const payload = await res.json().catch(() => null);
		throw new Error(payload?.error?.message ?? `HTTP ${res.status}`);
	}
	const name = archiveNameFromDisposition(res.headers.get("content-disposition"), `${fallbackName}.tar.gz`);
	saveBlob(await res.blob(), name);
	return name;
}
