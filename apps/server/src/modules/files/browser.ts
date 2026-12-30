import { existsSync, statSync } from "node:fs";
import { cp, mkdir, open, readdir, readFile, rename as renamePath, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, extname, isAbsolute, join, posix, resolve } from "node:path";
import {
	MAX_FILE_READ_BYTES,
	type FileContent,
	type FsEntry,
	type FsListing,
	type FsPlace,
	type FsPlaceId,
	type FsSearchResult,
} from "@app/protocol";
import { MAX_BINARY_BYTES } from "../workspaces/types.js";
import { normalizeRemoteRoot, shellQuote } from "../workspaces/paths.js";
import { remoteMkdirp, remoteReadPartial } from "../workspaces/ssh-fs.js";
import type { SshConnection } from "../workspaces/ssh-client.js";

const IMAGE_MIME: Record<string, string> = {
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".bmp": "image/bmp",
	".ico": "image/x-icon",
	".avif": "image/avif",
};
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const SEARCH_MAX_RESULTS = 200;
const SEARCH_MAX_VISITED = 2500;
const SEARCH_MAX_DEPTH = 6;
/** Heavy VCS/dependency folders are never descended into during a quick search. */
const SEARCH_SKIP_DIRS = new Set(["node_modules", ".git"]);

function looksBinary(buf: Buffer): boolean {
	const len = Math.min(buf.length, 8000);
	for (let i = 0; i < len; i++) if (buf[i] === 0) return true;
	return false;
}

/** Read at most `length` bytes from the start of a file without loading the whole file into memory. */
async function readHead(path: string, length: number): Promise<Buffer> {
	if (length <= 0) return Buffer.alloc(0);
	const handle = await open(path, "r");
	try {
		const buf = Buffer.alloc(length);
		let offset = 0;
		while (offset < length) {
			const { bytesRead } = await handle.read(buf, offset, length - offset, offset);
			if (bytesRead <= 0) break;
			offset += bytesRead;
		}
		return offset === length ? buf : buf.subarray(0, offset);
	} finally {
		await handle.close();
	}
}

function sortEntries(entries: FsEntry[]): FsEntry[] {
	return entries.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
}

/** POSIX-style path relative to `root` when `abs` is inside it ("" for the root itself). */
function relInsideRoot(root: string, abs: string, caseInsensitive: boolean): string | undefined {
	const cmpR = caseInsensitive ? root.toLowerCase() : root;
	const cmpA = caseInsensitive ? abs.toLowerCase() : abs;
	if (cmpA === cmpR) return "";
	const origPrefix = root.endsWith("/") ? root : `${root}/`;
	const cmpPrefix = caseInsensitive ? origPrefix.toLowerCase() : origPrefix;
	if (!cmpA.startsWith(cmpPrefix)) return undefined;
	return abs.slice(origPrefix.length);
}

/** Host-level file-manager filesystem: absolute paths on the machine backing a workspace (local or SSH). */
export interface HostFs {
	readonly root: string;
	readonly platform: "win32" | "posix";
	list(dir: string): Promise<FsListing>;
	read(absPath: string): Promise<FileContent>;
	write(absPath: string, content: string): Promise<void>;
	writeBinary(absPath: string, data: Buffer): Promise<void>;
	readBinary(absPath: string): Promise<Buffer>;
	mkdir(absPath: string): Promise<void>;
	rename(fromAbs: string, toAbs: string): Promise<void>;
	copy(fromAbs: string, toAbs: string): Promise<void>;
	remove(absPath: string): Promise<void>;
	search(dir: string, query: string, includeHidden: boolean): Promise<FsSearchResult>;
	/** File/folder probe used by compress and "reveal in file explorer". */
	statKind(absPath: string): Promise<{ kind: "file" | "dir"; size: number }>;
}

function localCanonical(p: string): string {
	let s = p.replace(/\\/g, "/");
	if (s.length > 1 && s.endsWith("/") && !/^[A-Za-z]:\/$/.test(s)) s = s.replace(/\/+$/, "");
	return s || "/";
}

/** Local file manager backed by node:fs with absolute paths (canonical forward-slash paths in responses). */
export class LocalHostFs implements HostFs {
	readonly platform: "win32" | "posix";
	readonly root: string;
	private readonly rootNative: string;

	constructor(root: string) {
		this.rootNative = resolve(root);
		this.root = localCanonical(this.rootNative);
		this.platform = process.platform === "win32" ? "win32" : "posix";
	}

	private native(input: string): string {
		const cleaned = input.replace(/\\/g, "/").trim();
		if (!cleaned) return this.rootNative;
		return isAbsolute(cleaned) ? resolve(cleaned) : resolve(this.rootNative, cleaned);
	}

	private isDir(p: string): boolean {
		try {
			return statSync(p).isDirectory();
		} catch {
			return false;
		}
	}

	private getPlaces(): FsPlace[] {
		const home = localCanonical(homedir());
		const places: FsPlace[] = [];
		if (this.platform === "win32") places.push({ id: "this-pc", label: "此电脑", path: "" });
		places.push({ id: "home", label: "用户目录", path: home });
		places.push({ id: "root", label: "项目根目录", path: this.root });
		const extras: Array<[FsPlaceId, string, string]> = [
			["downloads", "下载目录", join(homedir(), "Downloads")],
			["desktop", "桌面", join(homedir(), "Desktop")],
			["documents", "文档", join(homedir(), "Documents")],
		];
		for (const [id, label, dir] of extras) {
			if (this.isDir(dir)) places.push({ id, label, path: localCanonical(dir) });
		}
		return places;
	}

	async list(input: string): Promise<FsListing> {
		const places = this.getPlaces();
		const home = localCanonical(homedir());
		const base = { places, home, root: this.root, platform: this.platform };
		if (input === "" && this.platform === "win32") {
			const entries: FsEntry[] = [];
			for (let code = 65; code <= 90; code++) {
				const letter = String.fromCharCode(code);
				const drive = `${letter}:/`;
				try {
					if (existsSync(drive)) entries.push({ name: `${letter}:`, path: drive, kind: "drive" });
				} catch {
					// Ignore unavailable drives.
				}
			}
			return { ...base, dir: "", parent: null, entries };
		}
		const dirNative = input === "" ? resolve("/") : this.native(input);
		const dir = localCanonical(dirNative);
		const dirents = await readdir(dirNative, { withFileTypes: true });
		const entries: FsEntry[] = [];
		for (const entry of dirents) {
			const childNative = join(dirNative, entry.name);
			let isDir = entry.isDirectory();
			if (entry.isSymbolicLink()) {
				try {
					isDir = (await stat(childNative)).isDirectory();
				} catch {
					isDir = false;
				}
			}
			const abs = localCanonical(childNative);
			const rel = relInsideRoot(this.root, abs, this.platform === "win32");
			entries.push({
				name: entry.name,
				path: abs,
				kind: isDir ? "dir" : "file",
				hidden: entry.name.startsWith("."),
				...(rel !== undefined ? { rel } : {}),
			});
		}
		const parentNative = dirname(dirNative);
		const parent = parentNative === dirNative ? null : localCanonical(parentNative);
		return { ...base, dir, parent, entries: sortEntries(entries) };
	}

	async read(input: string): Promise<FileContent> {
		const absNative = this.native(input);
		const abs = localCanonical(absNative);
		const info = await stat(absNative);
		if (info.isDirectory()) throw new Error(`"${abs}" is a directory`);
		const ext = extname(absNative).toLowerCase();
		const mime = IMAGE_MIME[ext];
		if (mime) {
			if (info.size > MAX_IMAGE_BYTES) return { path: abs, kind: "binary", size: info.size };
			const data = await readFile(absNative);
			return { path: abs, kind: "image", size: info.size, dataUrl: `data:${mime};base64,${data.toString("base64")}` };
		}
		const limit = MAX_FILE_READ_BYTES;
		if (info.size > limit) {
			const head = await readHead(absNative, limit);
			if (looksBinary(head)) return { path: abs, kind: "binary", size: info.size };
			return { path: abs, kind: "text", size: info.size, content: head.toString("utf8"), truncated: true };
		}
		const data = await readFile(absNative);
		if (looksBinary(data)) return { path: abs, kind: "binary", size: info.size };
		return { path: abs, kind: "text", size: info.size, content: data.toString("utf8"), truncated: false };
	}

	async write(input: string, content: string): Promise<void> {
		const absNative = this.native(input);
		await mkdir(dirname(absNative), { recursive: true });
		await writeFile(absNative, content, "utf8");
	}

	async writeBinary(input: string, data: Buffer): Promise<void> {
		const absNative = this.native(input);
		await mkdir(dirname(absNative), { recursive: true });
		await writeFile(absNative, data);
	}

	async readBinary(input: string): Promise<Buffer> {
		const absNative = this.native(input);
		const info = await stat(absNative);
		if (info.isDirectory()) throw new Error(`"${localCanonical(absNative)}" is a directory`);
		if (info.size > MAX_BINARY_BYTES) throw new Error(`File is too large to transfer (${info.size} bytes)`);
		return readFile(absNative);
	}

	async mkdir(input: string): Promise<void> {
		await mkdir(this.native(input), { recursive: true });
	}

	async statKind(input: string): Promise<{ kind: "file" | "dir"; size: number }> {
		const info = await stat(this.native(input));
		return { kind: info.isDirectory() ? "dir" : "file", size: info.isDirectory() ? 0 : info.size };
	}

	async copy(fromInput: string, toInput: string): Promise<void> {
		const fromNative = this.native(fromInput);
		const toNative = this.native(toInput);
		if (fromNative === toNative) throw new Error("Source and destination are the same path");
		await mkdir(dirname(toNative), { recursive: true });
		await cp(fromNative, toNative, { recursive: true, errorOnExist: true, force: false });
	}

	async rename(fromInput: string, toInput: string): Promise<void> {
		const fromNative = this.native(fromInput);
		const toNative = this.native(toInput);
		await mkdir(dirname(toNative), { recursive: true });
		await renamePath(fromNative, toNative);
	}

	async remove(input: string): Promise<void> {
		const absNative = this.native(input);
		const abs = localCanonical(absNative);
		const isRoot = dirname(absNative) === absNative || abs === this.root;
		if (isRoot) throw new Error("Cannot delete the root directory");
		await rm(absNative, { recursive: true, force: true });
	}

	async search(dirInput: string, query: string, includeHidden: boolean): Promise<FsSearchResult> {
		const baseNative = this.native(dirInput);
		const base = localCanonical(baseNative);
		const needle = query.trim().toLowerCase();
		if (!needle) return { base, entries: [] };
		const results: FsEntry[] = [];
		const queue: Array<{ native: string; rel: string; depth: number }> = [{ native: baseNative, rel: "", depth: 0 }];
		let visited = 0;
		let truncated = false;
		outer: while (queue.length > 0) {
			const current = queue.shift()!;
			let list;
			try {
				list = await readdir(current.native, { withFileTypes: true });
			} catch {
				continue;
			}
			for (const entry of list) {
				visited += 1;
				if (visited > SEARCH_MAX_VISITED) {
					truncated = true;
					break outer;
				}
				const name = entry.name;
				const hidden = name.startsWith(".");
				if (!includeHidden && hidden) continue;
				const childNative = join(current.native, name);
				const isDir = entry.isDirectory();
				const childRel = current.rel ? `${current.rel}/${name}` : name;
				if (name.toLowerCase().includes(needle)) {
					const abs = localCanonical(childNative);
					const rel = relInsideRoot(this.root, abs, this.platform === "win32");
					results.push({
						name,
						path: abs,
						kind: isDir ? "dir" : "file",
						hidden,
						relToDir: childRel,
						...(rel !== undefined ? { rel } : {}),
					});
					if (results.length >= SEARCH_MAX_RESULTS) {
						truncated = true;
						break outer;
					}
				}
				if (isDir && current.depth < SEARCH_MAX_DEPTH && !entry.isSymbolicLink() && !SEARCH_SKIP_DIRS.has(name)) {
					queue.push({ native: childNative, rel: childRel, depth: current.depth + 1 });
				}
			}
		}
		results.sort((a, b) =>
			a.kind === b.kind ? (a.relToDir ?? a.name).localeCompare(b.relToDir ?? b.name) : a.kind === "dir" ? -1 : 1,
		);
		return { base, entries: results, ...(truncated ? { truncated: true } : {}) };
	}
}

function remoteStat(sftp: any, p: string): Promise<any> {
	return new Promise((resolvePromise, rejectPromise) => {
		sftp.stat(p, (err: Error | null | undefined, stats: any) => (err ? rejectPromise(err) : resolvePromise(stats)));
	});
}

function remoteReaddir(sftp: any, p: string): Promise<any[]> {
	return new Promise((resolvePromise, rejectPromise) => {
		sftp.readdir(p, (err: Error | null | undefined, items: any[]) => (err ? rejectPromise(err) : resolvePromise(items ?? [])));
	});
}

function remoteRealpath(sftp: any, p: string): Promise<string> {
	return new Promise((resolvePromise, rejectPromise) => {
		sftp.realpath(p, (err: Error | null | undefined, resolved: string) => (err ? rejectPromise(err) : resolvePromise(resolved)));
	});
}

/** Remote SSH file manager backed by SFTP (POSIX absolute paths). */
export class SshHostFs implements HostFs {
	readonly platform = "posix" as const;
	readonly root: string;
	private homePromise: Promise<string> | null = null;
	private placesPromise: Promise<FsPlace[]> | null = null;

	constructor(
		root: string,
		private readonly conn: SshConnection,
	) {
		this.root = normalizeRemoteRoot(root);
	}

	private normalize(input: string): string {
		const cleaned = (input || "/").replace(/\\/g, "/");
		const combined = cleaned.startsWith("/") ? cleaned : posix.resolve(this.root, cleaned);
		const normalized = posix.normalize(combined);
		return normalized.length > 1 ? normalized.replace(/\/+$/, "") : "/";
	}

	private async home(): Promise<string> {
		if (!this.homePromise) {
			this.homePromise = (async () => {
				try {
					const sftp = await this.conn.getSftp();
					const resolved = await remoteRealpath(sftp, ".");
					return this.normalize(resolved || "/");
				} catch {
					return "/";
				}
			})();
		}
		return this.homePromise;
	}

	private async isDir(dir: string): Promise<boolean> {
		try {
			const sftp = await this.conn.getSftp();
			const info = await remoteStat(sftp, dir);
			return Boolean(info?.isDirectory?.());
		} catch {
			return false;
		}
	}

	private async places(): Promise<FsPlace[]> {
		if (!this.placesPromise) {
			this.placesPromise = (async () => {
				const home = await this.home();
				const list: FsPlace[] = [
					{ id: "home", label: "用户目录", path: home },
					{ id: "root", label: "项目根目录", path: this.root },
				];
				const extras: Array<[FsPlaceId, string, string]> = [
					["downloads", "下载目录", posix.join(home, "Downloads")],
					["desktop", "桌面", posix.join(home, "Desktop")],
					["documents", "文档", posix.join(home, "Documents")],
				];
				for (const [id, label, dir] of extras) {
					if (await this.isDir(dir)) list.push({ id, label, path: this.normalize(dir) });
				}
				return list;
			})();
		}
		return this.placesPromise;
	}

	async list(input: string): Promise<FsListing> {
		const places = await this.places();
		const home = await this.home();
		const dir = input === "" ? "/" : this.normalize(input);
		const sftp = await this.conn.getSftp();
		const items = await remoteReaddir(sftp, dir);
		const entries: FsEntry[] = [];
		for (const item of items) {
			if (item.filename === "." || item.filename === "..") continue;
			const name = String(item.filename);
			const abs = posix.join(dir, name);
			const isDir = item.attrs?.isDirectory?.() ?? false;
			const rel = relInsideRoot(this.root, abs, false);
			entries.push({
				name,
				path: abs,
				kind: isDir ? "dir" : "file",
				hidden: name.startsWith("."),
				...(rel !== undefined ? { rel } : {}),
			});
		}
		const parentRaw = posix.dirname(dir);
		const parent = parentRaw === dir ? null : parentRaw;
		return { dir, parent, entries: sortEntries(entries), places, home, root: this.root, platform: "posix" };
	}

	async read(input: string): Promise<FileContent> {
		const abs = this.normalize(input);
		const sftp = await this.conn.getSftp();
		const info = await remoteStat(sftp, abs);
		const size = typeof info.size === "number" ? info.size : 0;
		if (info.isDirectory?.()) throw new Error(`"${abs}" is a directory`);
		const ext = posix.extname(abs).toLowerCase();
		const mime = IMAGE_MIME[ext];
		if (mime) {
			if (size > MAX_IMAGE_BYTES) return { path: abs, kind: "binary", size };
			const data = await remoteReadPartial(sftp, abs, size);
			return { path: abs, kind: "image", size, dataUrl: `data:${mime};base64,${data.toString("base64")}` };
		}
		const want = Math.min(size, MAX_FILE_READ_BYTES);
		const data = await remoteReadPartial(sftp, abs, want);
		if (looksBinary(data)) return { path: abs, kind: "binary", size };
		return { path: abs, kind: "text", size, content: data.toString("utf8"), truncated: size > MAX_FILE_READ_BYTES };
	}

	async write(input: string, content: string): Promise<void> {
		const abs = this.normalize(input);
		const sftp = await this.conn.getSftp();
		await remoteMkdirp(sftp, posix.dirname(abs));
		await new Promise<void>((resolvePromise, rejectPromise) => {
			sftp.writeFile(abs, Buffer.from(content, "utf8"), (err: Error | null | undefined) => (err ? rejectPromise(err) : resolvePromise()));
		});
	}

	async writeBinary(input: string, data: Buffer): Promise<void> {
		const abs = this.normalize(input);
		const sftp = await this.conn.getSftp();
		await remoteMkdirp(sftp, posix.dirname(abs));
		await new Promise<void>((resolvePromise, rejectPromise) => {
			sftp.writeFile(abs, data, (err: Error | null | undefined) => (err ? rejectPromise(err) : resolvePromise()));
		});
	}

	async readBinary(input: string): Promise<Buffer> {
		const abs = this.normalize(input);
		const sftp = await this.conn.getSftp();
		const info = await remoteStat(sftp, abs);
		if (info.isDirectory?.()) throw new Error(`"${abs}" is a directory`);
		const size = typeof info.size === "number" ? info.size : 0;
		if (size > MAX_BINARY_BYTES) throw new Error(`File is too large to transfer (${size} bytes)`);
		return remoteReadPartial(sftp, abs, size);
	}

	async mkdir(input: string): Promise<void> {
		const sftp = await this.conn.getSftp();
		await remoteMkdirp(sftp, this.normalize(input));
	}

	async statKind(input: string): Promise<{ kind: "file" | "dir"; size: number }> {
		const sftp = await this.conn.getSftp();
		const info = await remoteStat(sftp, this.normalize(input));
		const isDir = Boolean(info.isDirectory?.());
		return { kind: isDir ? "dir" : "file", size: isDir ? 0 : (typeof info.size === "number" ? info.size : 0) };
	}

	async copy(fromInput: string, toInput: string): Promise<void> {
		const from = this.normalize(fromInput);
		const to = this.normalize(toInput);
		if (from === to) throw new Error("Source and destination are the same path");
		const sftp = await this.conn.getSftp();
		let exists = false;
		try {
			await remoteStat(sftp, to);
			exists = true;
		} catch {
			exists = false;
		}
		// Match LocalHostFs (`errorOnExist: true`): never overwrite/nest silently.
		if (exists) throw new Error(`Destination already exists: ${to}`);
		const res = await this.conn.exec(
			`mkdir -p -- ${shellQuote(posix.dirname(to))} && cp -a -- ${shellQuote(from)} ${shellQuote(to)}`,
			this.root,
		);
		if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || `remote copy failed (${res.exitCode})`);
	}

	async rename(fromInput: string, toInput: string): Promise<void> {
		const from = this.normalize(fromInput);
		const to = this.normalize(toInput);
		const sftp = await this.conn.getSftp();
		await remoteMkdirp(sftp, posix.dirname(to));
		await new Promise<void>((resolvePromise, rejectPromise) => {
			sftp.rename(from, to, (err: Error | null | undefined) => (err ? rejectPromise(err) : resolvePromise()));
		});
	}

	async remove(input: string): Promise<void> {
		const abs = this.normalize(input);
		if (abs === "/" || abs === this.root) throw new Error("Cannot delete the root directory");
		const res = await this.conn.exec(`rm -rf -- ${shellQuote(abs)}`, this.root);
		if (res.exitCode !== 0) throw new Error(res.stderr || `remote rm failed (${res.exitCode})`);
	}

	async search(dirInput: string, query: string, includeHidden: boolean): Promise<FsSearchResult> {
		const base = this.normalize(dirInput);
		const needle = query.trim().toLowerCase();
		if (!needle) return { base, entries: [] };
		const sftp = await this.conn.getSftp();
		const results: FsEntry[] = [];
		const queue: Array<{ abs: string; rel: string; depth: number }> = [{ abs: base, rel: "", depth: 0 }];
		let visited = 0;
		let truncated = false;
		outer: while (queue.length > 0) {
			const current = queue.shift()!;
			let items: any[];
			try {
				items = await remoteReaddir(sftp, current.abs);
			} catch {
				continue;
			}
			for (const item of items) {
				if (item.filename === "." || item.filename === "..") continue;
				visited += 1;
				if (visited > SEARCH_MAX_VISITED) {
					truncated = true;
					break outer;
				}
				const name = String(item.filename);
				const hidden = name.startsWith(".");
				if (!includeHidden && hidden) continue;
				const abs = posix.join(current.abs, name);
				const isDir = item.attrs?.isDirectory?.() ?? false;
				const childRel = current.rel ? `${current.rel}/${name}` : name;
				if (name.toLowerCase().includes(needle)) {
					const rel = relInsideRoot(this.root, abs, false);
					results.push({
						name,
						path: abs,
						kind: isDir ? "dir" : "file",
						hidden,
						relToDir: childRel,
						...(rel !== undefined ? { rel } : {}),
					});
					if (results.length >= SEARCH_MAX_RESULTS) {
						truncated = true;
						break outer;
					}
				}
				if (isDir && current.depth < SEARCH_MAX_DEPTH && !SEARCH_SKIP_DIRS.has(name)) {
					queue.push({ abs, rel: childRel, depth: current.depth + 1 });
				}
			}
		}
		results.sort((a, b) =>
			a.kind === b.kind ? (a.relToDir ?? a.name).localeCompare(b.relToDir ?? b.name) : a.kind === "dir" ? -1 : 1,
		);
		return { base, entries: results, ...(truncated ? { truncated: true } : {}) };
	}
}
