import { basename } from "node:path";

const IMAGE_EXT_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".bmp": "image/bmp",
	".ico": "image/x-icon",
	".avif": "image/avif",
	".svg": "image/svg+xml",
};

const TEXT_EXTS = new Set([
	"txt",
	"md",
	"markdown",
	"json",
	"jsonl",
	"ts",
	"tsx",
	"js",
	"jsx",
	"mjs",
	"cjs",
	"css",
	"html",
	"htm",
	"xml",
	"yaml",
	"yml",
	"toml",
	"ini",
	"csv",
	"log",
	"py",
	"sh",
	"bash",
	"ps1",
	"sql",
]);

function extOf(name: string): string {
	const base = basename(name);
	const dot = base.lastIndexOf(".");
	return dot >= 0 ? base.slice(dot).toLowerCase() : "";
}

/** Known image MIME by extension (without sniffing), or null. */
export function imageMimeOfName(nameOrPath: string): string | null {
	return IMAGE_EXT_MIME[extOf(nameOrPath)] ?? null;
}

/** Fallback MIME by extension for non-image files. */
export function mimeOfName(nameOrPath: string): string {
	const ext = extOf(nameOrPath);
	if (IMAGE_EXT_MIME[ext]) return IMAGE_EXT_MIME[ext]!;
	if (ext === ".pdf") return "application/pdf";
	if (ext === ".zip") return "application/zip";
	if (ext === ".gz") return "application/gzip";
	if (ext === ".json") return "application/json";
	if (TEXT_EXTS.has(ext.replace(/^\./, ""))) return "text/plain";
	return "application/octet-stream";
}

/**
 * Sniff a file's MIME from its magic bytes first, then its extension.
 * Images are matched by bytes so renamed uploads still classify correctly.
 */
export function sniffMime(buf: Buffer, nameOrPath = ""): string {
	if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return "image/png";
	if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
	const head = buf.length >= 6 ? buf.subarray(0, 6).toString("ascii") : "";
	if (head === "GIF87a" || head === "GIF89a") return "image/gif";
	if (
		buf.length >= 12 &&
		buf.subarray(0, 4).toString("ascii") === "RIFF" &&
		buf.subarray(8, 12).toString("ascii") === "WEBP"
	) {
		return "image/webp";
	}
	if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) return "image/bmp";
	if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "%PDF") return "application/pdf";
	if (nameOrPath) return mimeOfName(nameOrPath);
	return "application/octet-stream";
}

/** Raster image types that can be sent inline to a vision model (SVG is treated as text). */
export function isInlineImageMime(mime: string): boolean {
	return mime === "image/png" || mime === "image/jpeg" || mime === "image/gif" || mime === "image/webp" || mime === "image/bmp";
}

export function isImageMime(mime: string): boolean {
	return mime.startsWith("image/");
}
