import { storageKey } from "../../app-identity";
import { localFilePathFromHref } from "./file-links";

/** Media the chat renders inline instead of as a click-to-preview card. */
export type MediaKind = "image" | "video" | "audio";

const MEDIA_KINDS: Record<string, MediaKind> = {
	// images
	png: "image",
	jpg: "image",
	jpeg: "image",
	gif: "image",
	webp: "image",
	bmp: "image",
	ico: "image",
	avif: "image",
	svg: "image",
	// video
	mp4: "video",
	m4v: "video",
	webm: "video",
	mov: "video",
	mkv: "video",
	avi: "video",
	ogv: "video",
	// audio
	mp3: "audio",
	wav: "audio",
	ogg: "audio",
	oga: "audio",
	flac: "audio",
	m4a: "audio",
	aac: "audio",
	opus: "audio",
};

/** Media kind for a path/URL by extension, or null for everything else (code, text, binary). */
export function mediaKindOfPath(path: string): MediaKind | null {
	const clean = (path ?? "").trim().replace(/[?#].*$/, "").replace(/[\\/]+$/, "");
	const base = clean.slice(clean.lastIndexOf("/") + 1).slice(clean.lastIndexOf("\\") + 1);
	const dot = base.lastIndexOf(".");
	if (dot <= 0 || dot === base.length - 1) return null;
	return MEDIA_KINDS[base.slice(dot + 1).toLowerCase()] ?? null;
}

/** Inline media URL served by the server's range-capable media endpoint. */
export function workspaceMediaUrl(workspaceId: string, path: string): string {
	const normalized = path.replace(/\\/g, "/");
	return `/api/workspaces/${encodeURIComponent(workspaceId)}/media?path=${encodeURIComponent(normalized)}`;
}

/** Workspace the chat composer is currently bound to (mirrors FileBlockCard). */
export function currentWorkspaceId(): string | null {
	try {
		return localStorage.getItem(storageKey("workspace"));
	} catch {
		return null;
	}
}

const IMG_TAG_RE = /<img\b[^>]*>/gi;
const SRC_ATTR_RE = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/i;

/**
 * Point markdown `<img src>` values that reference local workspace files at the media endpoint so local
 * images render inline (remote URLs, `data:` and `blob:` sources are left untouched).
 */
export function rewriteLocalMediaImages(html: string, workspaceId: string): string {
	if (!workspaceId || !/<img\b/i.test(html)) return html;
	return html.replace(IMG_TAG_RE, (tag) => {
		const match = SRC_ATTR_RE.exec(tag);
		if (!match) return tag;
		const raw = (match[1] ?? match[2] ?? "").trim();
		if (!raw || raw.startsWith("/") || /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(raw)) return tag;
		const local = localFilePathFromHref(raw);
		if (!local) return tag;
		return tag.replace(match[0], `src="${workspaceMediaUrl(workspaceId, local)}"`);
	});
}
