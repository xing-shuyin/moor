import { createReadStream, type ReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import { extname } from "node:path";
import { badRequest, notFound } from "../../infra/errors.js";
import { resolveLocalInside, resolveRemoteInside } from "../workspaces/paths.js";
import type { WorkspaceService } from "../workspaces/index.js";

/**
 * Inline-playable media by file extension. Anything not listed here is served as
 * `application/octet-stream` so the browser never tries to render it inline.
 */
const MEDIA_MIME: Record<string, string> = {
	// images
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".bmp": "image/bmp",
	".ico": "image/x-icon",
	".avif": "image/avif",
	".svg": "image/svg+xml",
	// video
	".mp4": "video/mp4",
	".m4v": "video/x-m4v",
	".webm": "video/webm",
	".mov": "video/quicktime",
	".mkv": "video/x-matroska",
	".avi": "video/x-msvideo",
	".ogv": "video/ogg",
	// audio
	".mp3": "audio/mpeg",
	".wav": "audio/wav",
	".ogg": "audio/ogg",
	".oga": "audio/ogg",
	".flac": "audio/flac",
	".m4a": "audio/mp4",
	".aac": "audio/aac",
	".opus": "audio/ogg",
};

/** Largest single ranged read served over SFTP (a browser seeking issues follow-up range requests). */
const MAX_REMOTE_CHUNK = 8 * 1024 * 1024;

/** Content type for a media path (by extension); `application/octet-stream` when unknown. */
export function mediaMimeOfPath(path: string): string {
	return MEDIA_MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

export interface MediaRange {
	start: number;
	end: number;
}

/**
 * Parse a single `Range: bytes=...` header against the file size.
 * Returns `null` when the state of the range is absent / not a single byte range (serve the whole file),
 * `"unsatisfiable"` when it cannot be met (416), otherwise the inclusive byte interval to serve.
 */
export function parseRangeHeader(header: string | undefined, size: number): MediaRange | "unsatisfiable" | null {
	if (!header) return null;
	const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
	if (!match) return null;
	const [, rawStart = "", rawEnd = ""] = match;
	if (rawStart === "" && rawEnd === "") return null;
	if (size <= 0) return "unsatisfiable";
	if (rawStart === "") {
		const suffix = Number(rawEnd);
		if (!Number.isFinite(suffix) || suffix <= 0) return "unsatisfiable";
		return { start: Math.max(0, size - suffix), end: size - 1 };
	}
	const start = Number(rawStart);
	if (!Number.isFinite(start) || start >= size) return "unsatisfiable";
	const end = rawEnd === "" ? size - 1 : Math.min(Number(rawEnd), size - 1);
	if (!Number.isFinite(end) || end < start) return "unsatisfiable";
	return { start, end };
}

/** A resolved media file: how many bytes to send, which content type, and where the bytes come from. */
export interface MediaPayload {
	/** Full file size. */
	size: number;
	contentType: string;
	/** Inclusive range being served, or `null` when the whole file is served with 200. */
	range: MediaRange | null;
	/** Number of bytes in the response body. */
	bodyLength: number;
	/** Set when the client's `Range` header cannot be satisfied (respond 416). */
	unsatisfiable: boolean;
	/** Local file stream for the requested interval (absent for HEAD or remote files). */
	stream?: ReadStream;
	/** Bytes already read from a remote workspace (absent for local files). */
	buffer?: Buffer;
}

function sftpStat(sftp: any, abs: string): Promise<any> {
	return new Promise((resolvePromise, rejectPromise) =>
		sftp.stat(abs, (err: Error | null | undefined, stats: any) => (err ? rejectPromise(err) : resolvePromise(stats))),
	);
}

function sftpReadRange(sftp: any, abs: string, start: number, length: number): Promise<Buffer> {
	return new Promise<Buffer>((resolvePromise, rejectPromise) => {
		sftp.open(abs, "r", (openErr: Error | null | undefined, handle: Buffer) => {
			if (openErr) return rejectPromise(openErr);
			const buf = Buffer.alloc(length);
			sftp.read(handle, buf, 0, length, start, (readErr: Error | null | undefined, bytesRead: number) => {
				sftp.close(handle, () => {});
				if (readErr) return rejectPromise(readErr);
				resolvePromise(buf.subarray(0, bytesRead));
			});
		});
	});
}

/**
 * Range-capable read endpoint for workspace files that the browser renders inline
 * (`<img>` / `<video>` / `<audio>`). Media bytes never enter the transcript or `blobs`.
 */
export class MediaService {
	constructor(private readonly workspaces: WorkspaceService) {}

	/**
	 * Resolve `path` inside the workspace root and prepare a response body for the requested byte range.
	 * `headOnly` skips reading any bytes (HEAD requests).
	 */
	async open(workspaceId: string, path: string, rangeHeader?: string, headOnly = false): Promise<MediaPayload> {
		if (!path.trim()) throw badRequest("path is required");
		const ctx = await this.workspaces.getHostContext(workspaceId);
		const contentType = mediaMimeOfPath(path);

		if (ctx.kind === "local") {
			const abs = resolveLocalInside(ctx.root, path);
			const info = await stat(abs).catch((error: NodeJS.ErrnoException) => {
				if (error?.code === "ENOENT" || error?.code === "ENOTDIR") throw notFound(`File "${path}"`);
				throw error;
			});
			if (info.isDirectory()) throw badRequest(`"${path}" is a directory`);
			const size = info.size;
			const parsed = parseRangeHeader(rangeHeader, size);
			if (parsed === "unsatisfiable") {
				return { size, contentType, range: null, bodyLength: 0, unsatisfiable: true };
			}
			const range = parsed ?? (size > 0 ? { start: 0, end: size - 1 } : null);
			const bodyLength = range ? range.end - range.start + 1 : 0;
			const stream =
				headOnly || !range ? undefined : createReadStream(abs, { start: range.start, end: range.end });
			return { size, contentType, range: parsed, bodyLength, unsatisfiable: false, stream };
		}

		const abs = resolveRemoteInside(ctx.root, path);
		const sftp = await ctx.conn.getSftp();
		const info = await sftpStat(sftp, abs).catch((error: unknown) => {
			if (error && typeof error === "object" && (error as { code?: unknown }).code === 2) {
				throw notFound(`File "${path}"`);
			}
			throw error;
		});
		if (info?.isDirectory?.()) throw badRequest(`"${path}" is a directory`);
		const size = typeof info?.size === "number" ? info.size : 0;
		const parsed = parseRangeHeader(rangeHeader, size);
		if (parsed === "unsatisfiable") {
			return { size, contentType, range: null, bodyLength: 0, unsatisfiable: true };
		}
		if (headOnly) {
			const range = parsed ?? (size > 0 ? { start: 0, end: size - 1 } : null);
			return { size, contentType, range: parsed, bodyLength: range ? range.end - range.start + 1 : 0, unsatisfiable: false };
		}
		const wanted = parsed ?? (size > 0 ? { start: 0, end: size - 1 } : null);
		if (!wanted) return { size, contentType, range: parsed, bodyLength: 0, unsatisfiable: false, buffer: Buffer.alloc(0) };
		const length = Math.min(wanted.end - wanted.start + 1, MAX_REMOTE_CHUNK);
		const served = { start: wanted.start, end: wanted.start + length - 1 };
		const buffer = await sftpReadRange(sftp, abs, served.start, length);
		return {
			size,
			contentType,
			range: served,
			bodyLength: buffer.length,
			unsatisfiable: false,
			buffer,
		};
	}
}
