import { createReadStream } from "node:fs";
import { lstat, mkdir, mkdtemp, open, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createGzip } from "node:zlib";
import { HttpError, badRequest } from "../../infra/errors.js";

/**
 * Zero-dependency `.tar.gz` writer for the file manager (compress + compress-and-download).
 * Deliberately narrower than a general archive tool: only regular files and folders are archived,
 * symlinks / special files are skipped (pnpm-style `node_modules` link farms must not break compression),
 * and both entry count and total input size are bounded so a stray folder cannot exhaust the host.
 */
export const MAX_ARCHIVE_ENTRIES = 20_000;
export const MAX_ARCHIVE_BYTES = 1024 * 1024 * 1024;
/** Archives created only for download are streamed from a temp dir and capped separately. */
export const MAX_DOWNLOAD_ARCHIVE_BYTES = 200 * 1024 * 1024;

interface PlannedEntry {
	abs: string;
	/** POSIX-style path inside the archive. */
	name: string;
	kind: "file" | "dir";
	size: number;
	mtimeMs: number;
}

function tooLarge(message: string): HttpError {
	return new HttpError(413, message, "archive_too_large");
}

async function planArchive(source: string): Promise<PlannedEntry[]> {
	const abs = resolve(source);
	const info = await lstat(abs).catch((err: NodeJS.ErrnoException) => {
		if (err.code === "ENOENT") throw new HttpError(404, "文件不存在", "file_not_found");
		throw err;
	});
	if (info.isSymbolicLink() || (!info.isFile() && !info.isDirectory())) {
		throw badRequest("只能压缩普通文件或文件夹");
	}
	if (dirname(abs) === abs) throw badRequest("不能压缩文件系统根目录");

	const entries: PlannedEntry[] = [];
	let bytes = 0;
	const push = (absPath: string, name: string, kind: "file" | "dir", size: number, mtimeMs: number) => {
		if (entries.length >= MAX_ARCHIVE_ENTRIES) {
			throw tooLarge(`压缩内容超过 ${MAX_ARCHIVE_ENTRIES} 个条目上限，请分目录压缩`);
		}
		if (kind === "file") {
			bytes += size;
			if (bytes > MAX_ARCHIVE_BYTES) {
				throw tooLarge(`压缩内容超过 ${Math.round(MAX_ARCHIVE_BYTES / (1024 * 1024))} MiB 上限，请分目录压缩`);
			}
		}
		entries.push({ abs: absPath, name, kind, size: kind === "file" ? size : 0, mtimeMs });
	};

	async function walk(absPath: string, name: string): Promise<void> {
		const st = await lstat(absPath);
		if (st.isSymbolicLink()) return;
		if (st.isDirectory()) {
			push(absPath, name, "dir", 0, st.mtimeMs);
			const children = (await readdir(absPath)).sort();
			for (const child of children) await walk(join(absPath, child), `${name}/${child}`);
			return;
		}
		if (st.isFile()) push(absPath, name, "file", st.size, st.mtimeMs);
	}

	await walk(abs, basename(abs));
	return entries;
}

function byteLength(text: string): number {
	return Buffer.byteLength(text, "utf8");
}

function truncateUtf8(text: string, maxBytes: number): string {
	if (byteLength(text) <= maxBytes) return text;
	let cut = text;
	while (cut.length > 0 && byteLength(cut) > maxBytes) cut = cut.slice(0, -1);
	return cut;
}

/** Split an entry name into the ustar `prefix` / `name` fields, or `null` when it needs a PAX header. */
function splitUstar(entryName: string): { name: string; prefix: string } | null {
	if (byteLength(entryName) <= 100) return { name: entryName, prefix: "" };
	for (let i = entryName.length - 1; i > 0; i -= 1) {
		if (entryName[i] !== "/") continue;
		const prefix = entryName.slice(0, i);
		const name = entryName.slice(i + 1);
		if (!name || byteLength(prefix) > 155 || byteLength(name) > 100) continue;
		return { name, prefix };
	}
	return null;
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
	const digits = Math.max(0, Math.floor(value)).toString(8).padStart(length - 1, "0").slice(-(length - 1));
	buf.write(digits, offset, "ascii");
}

function writeText(buf: Buffer, offset: number, length: number, text: string): void {
	const bytes = Buffer.from(text, "utf8");
	bytes.copy(buf, offset, 0, Math.min(bytes.length, length));
}

function buildHeader(entry: {
	name: string;
	prefix: string;
	type: "0" | "5" | "x";
	size: number;
	mtimeMs: number;
}): Buffer {
	const header = Buffer.alloc(512, 0);
	writeText(header, 0, 100, entry.name);
	writeOctal(header, 100, 8, entry.type === "5" ? 0o755 : 0o644);
	writeOctal(header, 108, 8, 0);
	writeOctal(header, 116, 8, 0);
	writeOctal(header, 124, 12, entry.size);
	writeOctal(header, 136, 12, Math.floor(entry.mtimeMs / 1000));
	// Checksum placeholder: 8 spaces, then the checksum itself is "%06o\0 ".
	header.fill(0x20, 148, 156);
	writeText(header, 156, 1, entry.type);
	writeText(header, 257, 6, "ustar");
	writeText(header, 263, 2, "00");
	writeText(header, 345, 155, entry.prefix);
	// Windows/system modes vary wildly; normalize for portable extraction.
	writeOctal(header, 329, 8, 0);
	writeOctal(header, 337, 8, 0);
	let checksum = 0;
	for (const byte of header) checksum += byte;
	// The checksum field is 6 octal digits + NUL + space (not a plain 8-byte octal field).
	writeOctal(header, 148, 7, checksum);
	header[154] = 0;
	header[155] = 0x20;
	return header;
}

/** PAX extended-header record: `<total-length> path=<value>\n` (the declared length includes its own digits). */
function paxPathRecord(value: string): Buffer {
	const body = ` path=${value}\n`;
	let length = byteLength(body) + 1;
	for (;;) {
		const actual = byteLength(`${length}${body}`);
		if (actual === length) break;
		length = actual;
	}
	return Buffer.from(`${length}${body}`, "utf8");
}

function padTo512Length(size: number): number {
	return (512 - (size % 512)) % 512;
}

async function* tarBufferStream(entries: readonly PlannedEntry[]): AsyncGenerator<Buffer> {
	for (const entry of entries) {
		const name = entry.kind === "dir" ? `${entry.name}/` : entry.name;
		let headerName = name;
		let prefix = "";
		const split = splitUstar(name);
		if (split) {
			headerName = split.name;
			prefix = split.prefix;
		} else {
			// Long name: emit a PAX header carrying the real path, then a short truncated ustar name.
			const payload = paxPathRecord(name);
			yield buildHeader({ name: "PaxHeaders.0", prefix: "", type: "x", size: payload.length, mtimeMs: entry.mtimeMs });
			yield payload;
			const pad = padTo512Length(payload.length);
			if (pad > 0) yield Buffer.alloc(pad, 0);
			headerName = truncateUtf8(name, 100);
		}
		yield buildHeader({
			name: headerName,
			prefix,
			type: entry.kind === "dir" ? "5" : "0",
			size: entry.kind === "dir" ? 0 : entry.size,
			mtimeMs: entry.mtimeMs,
		});
		if (entry.kind !== "file" || entry.size === 0) continue;
		let written = 0;
		for await (const chunk of createReadStream(entry.abs)) {
			const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
			written += buf.length;
			yield buf;
		}
		if (written !== entry.size) {
			throw badRequest(`压缩过程中文件发生变化：${entry.name}`);
		}
		const pad = padTo512Length(written);
		if (pad > 0) yield Buffer.alloc(pad, 0);
	}
	// End-of-archive: two zero blocks.
	yield Buffer.alloc(1024, 0);
}

async function openUniqueArchivePath(dir: string, base: string): Promise<{ dest: string; name: string; handle: Awaited<ReturnType<typeof open>> }> {
	const stem = base.replace(/\.tar\.gz$/i, "");
	for (let attempt = 1; attempt <= 50; attempt += 1) {
		const name = attempt === 1 ? `${stem}.tar.gz` : `${stem}-${attempt}.tar.gz`;
		const dest = join(dir, name);
		try {
			const handle = await open(dest, "wx", 0o600);
			return { dest, name, handle };
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "EEXIST") continue;
			throw err;
		}
	}
	throw badRequest(`${dir} 中同名压缩包过多，请先清理后再试`);
}

/**
 * Compress `source` (file or folder) into `<source>.tar.gz` next to it. Existing archives are never
 * overwritten: `name-2.tar.gz`, `name-3.tar.gz`, … are tried instead.
 */
export async function createTarGz(source: string, outputDir?: string): Promise<{ path: string; name: string }> {
	const entries = await planArchive(source);
	const abs = resolve(source);
	const dir = outputDir ?? dirname(abs);
	await mkdir(dir, { recursive: true });
	const { dest, name, handle } = await openUniqueArchivePath(dir, `${basename(abs)}.tar.gz`);
	try {
		await pipeline(Readable.from(tarBufferStream(entries)), createGzip({ level: 6 }), handle.createWriteStream());
		return { path: dest, name };
	} catch (err) {
		await handle.close().catch(() => {});
		await rm(dest, { force: true }).catch(() => {});
		throw err;
	}
}

/** Compress into a throwaway directory (for downloads); caller removes `cleanupDir` when done. */
export async function createTempArchive(source: string): Promise<{ path: string; name: string; cleanupDir: string }> {
	const cleanupDir = await mkdtemp(join(tmpdir(), "moor-archive-"));
	try {
		const archive = await createTarGz(source, cleanupDir);
		return { ...archive, cleanupDir };
	} catch (err) {
		await rm(cleanupDir, { recursive: true, force: true }).catch(() => {});
		throw err;
	}
}
