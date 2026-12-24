import type { AttachmentMeta, AttachmentOcrResult } from "@app/protocol";
import { LEGACY_APP_NAMES } from "@app/protocol";
import { APP_DIR_NAME } from "../../app-identity";
import { api } from "../../api";

/** Workspace-relative upload directory shared with `features/chat/uploads.ts`. */
export const UPLOAD_DIR = `${APP_DIR_NAME}/uploads`;
const LEGACY_UPLOAD_DIRS = LEGACY_APP_NAMES.map((name) => `.${name}/uploads`);

const IMAGE_PATH_RE = /\.(png|jpe?g|gif|webp|bmp)$/i;

/** Slash-normalized workspace-relative path. */
export function normalizeAttachmentPath(path: string): string {
	return path.trim().replace(/\\/g, "/").replace(/^\.\//, "");
}

/** Whether a workspace-relative path points at an uploaded attachment (current or earlier release). */
export function isUploadPath(path: string): boolean {
	const normalized = normalizeAttachmentPath(path);
	return [UPLOAD_DIR, ...LEGACY_UPLOAD_DIRS].some(
		(dir) => normalized === dir || normalized.startsWith(`${dir}/`),
	);
}

/** Uploaded raster image (previewable / annotatable / OCR-able in the attachment preview modal). */
export function isImageAttachmentPath(path: string): boolean {
	return isUploadPath(path) && IMAGE_PATH_RE.test(normalizeAttachmentPath(path));
}

/** Inline raw URL for an uploaded attachment (uses the workspace `attachments/raw` route). */
export function attachmentRawUrl(workspaceId: string, path: string): string {
	return `/api/workspaces/${encodeURIComponent(workspaceId)}/attachments/raw?path=${encodeURIComponent(path)}`;
}

export function listAttachments(workspaceId: string): Promise<AttachmentMeta[]> {
	return api.get<AttachmentMeta[]>(`/api/workspaces/${encodeURIComponent(workspaceId)}/attachments`);
}

export function attachmentMeta(workspaceId: string, path: string): Promise<AttachmentMeta> {
	return api.get<AttachmentMeta>(
		`/api/workspaces/${encodeURIComponent(workspaceId)}/attachments/meta?path=${encodeURIComponent(path)}`,
	);
}

/** Trigger OCR / vision transcription for an uploaded image (host-side model call). */
export function transcribeAttachment(
	workspaceId: string,
	path: string,
	options: { model?: string; prompt?: string } = {},
): Promise<AttachmentOcrResult> {
	return api.post<AttachmentOcrResult>(`/api/workspaces/${encodeURIComponent(workspaceId)}/attachments/ocr`, {
		path,
		...(options.model ? { model: options.model } : {}),
		...(options.prompt ? { prompt: options.prompt } : {}),
	});
}

/** Convert a PNG data URL into a File so the existing upload chain can store it in `.app/uploads/`. */
export async function dataUrlToFile(dataUrl: string, name: string): Promise<File> {
	const response = await fetch(dataUrl);
	const blob = await response.blob();
	return new File([blob], name, { type: blob.type || "image/png" });
}
