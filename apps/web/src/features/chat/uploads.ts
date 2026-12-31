import type { FileEntry, Workspace } from "@app/protocol";
import { APP_DIR_NAME } from "../../app-identity";
import { api, errorText } from "../../api";
import { makeComposerRef, type ComposerRef } from "./composer-refs";
import { t } from "../../i18n";

/** File name for clipboard images/files that come without a usable name. */
function pastedFileName(file: File): string {
	const ext =
		file.type === "image/png"
			? "png"
			: file.type === "image/jpeg"
				? "jpg"
				: file.type === "image/gif"
					? "gif"
					: file.type === "image/webp"
						? "webp"
						: "bin";
	return `paste-${Date.now().toString(36)}.${ext}`;
}

/** Collision-safe file name for uploads (keeps the original name when free). */
function uniqueUploadName(raw: string, taken: Set<string>): string {
	const clean = raw.replace(/[\\/]/g, "_").trim() || "file";
	if (!taken.has(clean)) return clean;
	const dot = clean.lastIndexOf(".");
	const stem = dot > 0 ? clean.slice(0, dot) : clean;
	const ext = dot > 0 ? clean.slice(dot) : "";
	let n = 1;
	let candidate = `${stem} (${n})${ext}`;
	while (taken.has(candidate)) candidate = `${stem} (${++n})${ext}`;
	return candidate;
}

export const UPLOAD_DIR = `${APP_DIR_NAME}/uploads`;

/**
 * Upload files/images into the workspace's upload directory and return them as file references
 * (`ComposerRef`), with collision-safe names. Shared by the chat composer and the message editor.
 */
export async function uploadFilesToWorkspace(
	workspace: Workspace | undefined,
	files: File[],
): Promise<{ refs: ComposerRef[]; failures: string[] }> {
	if (!workspace) return { refs: [], failures: [t("chat.uploads.noWorkspace")] };
	if (files.length === 0) return { refs: [], failures: [] };
	const dir = UPLOAD_DIR;
	let existing: FileEntry[] = [];
	try {
		// Create the upload directory first (idempotent) so listing it never 404/500s on a fresh workspace.
		await api.post(`/api/workspaces/${workspace.id}/files/mkdir`, { path: dir }).catch(() => {});
		existing = await api.get<FileEntry[]>(`/api/workspaces/${workspace.id}/files?path=${encodeURIComponent(dir)}`);
	} catch {
		existing = [];
	}
	const taken = new Set(existing.map((e) => e.name));
	const refs: ComposerRef[] = [];
	const failures: string[] = [];
	for (const file of files) {
		const sourceName = file.name && file.name.trim() ? file.name : pastedFileName(file);
		const name = uniqueUploadName(sourceName, taken);
		taken.add(name);
		const rel = `${dir}/${name}`;
		try {
			const res = await fetch(`/api/workspaces/${workspace.id}/files/upload?path=${encodeURIComponent(rel)}`, {
				method: "POST",
				headers: { "Content-Type": "application/octet-stream" },
				body: file,
			});
			if (!res.ok) {
				const payload = await res.json().catch(() => null);
				throw new Error(payload?.error?.message ?? `HTTP ${res.status}`);
			}
			refs.push(makeComposerRef(rel, "file"));
		} catch (err) {
			failures.push(`${sourceName}: ${errorText(err)}`);
		}
	}
	return { refs, failures };
}
