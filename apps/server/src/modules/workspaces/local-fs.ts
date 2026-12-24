import { existsSync, readFileSync, realpathSync } from "node:fs";
import { cp, mkdir, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, delimiter, dirname, extname, join, resolve } from "node:path";
import { MAX_FILE_READ_BYTES, type FileEntry } from "@app/protocol";
import type { ShellResolver } from "@app/engine";
import { MAX_BINARY_BYTES, type ProjectFs } from "./types.js";
import { resolveLocalInside } from "./paths.js";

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

function relPosix(root: string, abs: string): string {
	const rel = abs.slice(root.length).replace(/^[\\/]+/, "").replace(/\\/g, "/");
	return rel;
}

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

export class LocalProjectFs implements ProjectFs {
	readonly kind = "local" as const;
	readonly root: string;

	constructor(root: string) {
		this.root = resolve(root);
	}

	private resolve(rel: string): string {
		return resolveLocalInside(this.root, rel || ".");
	}

	async list(relPath: string): Promise<FileEntry[]> {
		const dir = this.resolve(relPath);
		const entries = await readdir(dir, { withFileTypes: true });
		const out: FileEntry[] = [];
		for (const entry of entries) {
			const abs = join(dir, entry.name);
			let isDir = entry.isDirectory();
			if (entry.isSymbolicLink()) {
				try {
					isDir = (await stat(abs)).isDirectory();
				} catch {
					isDir = false;
				}
			}
			out.push({ name: entry.name, path: relPosix(this.root, abs), kind: isDir ? "dir" : "file" });
		}
		out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
		return out;
	}

	async read(relPath: string) {
		const abs = this.resolve(relPath);
		const info = await stat(abs);
		if (info.isDirectory()) throw new Error(`"${relPath}" is a directory`);
		const ext = extname(abs).toLowerCase();
		const mime = IMAGE_MIME[ext];
		if (mime) {
			if (info.size > MAX_IMAGE_BYTES) return { kind: "binary" as const, size: info.size };
			const data = await readFile(abs);
			return { kind: "image" as const, size: info.size, dataUrl: `data:${mime};base64,${data.toString("base64")}` };
		}
		const limit = MAX_FILE_READ_BYTES;
		if (info.size > limit) {
			const head = await readHead(abs, limit);
			if (looksBinary(head)) return { kind: "binary" as const, size: info.size };
			return { kind: "text" as const, size: info.size, content: head.toString("utf8"), truncated: true };
		}
		const data = await readFile(abs);
		if (looksBinary(data)) return { kind: "binary" as const, size: info.size };
		return { kind: "text" as const, size: info.size, content: data.toString("utf8"), truncated: false };
	}

	async write(relPath: string, content: string): Promise<void> {
		const abs = this.resolve(relPath);
		await mkdir(dirname(abs), { recursive: true });
		await writeFile(abs, content, "utf8");
	}

	async writeBinary(relPath: string, data: Buffer): Promise<void> {
		const abs = this.resolve(relPath);
		await mkdir(dirname(abs), { recursive: true });
		await writeFile(abs, data);
	}

	async readBinary(relPath: string): Promise<Buffer> {
		const abs = this.resolve(relPath);
		const info = await stat(abs);
		if (info.isDirectory()) throw new Error(`"${relPath}" is a directory`);
		if (info.size > MAX_BINARY_BYTES) throw new Error(`File is too large to transfer (${info.size} bytes)`);
		return readFile(abs);
	}

	async mkdir(relPath: string): Promise<void> {
		await mkdir(this.resolve(relPath), { recursive: true });
	}

	async copy(fromRel: string, toRel: string): Promise<void> {
		const from = this.resolve(fromRel);
		const to = this.resolve(toRel);
		await mkdir(dirname(to), { recursive: true });
		await cp(from, to, { recursive: true, errorOnExist: true, force: false });
	}

	async rename(fromRel: string, toRel: string): Promise<void> {
		const from = this.resolve(fromRel);
		const to = this.resolve(toRel);
		await mkdir(dirname(to), { recursive: true });
		await rename(from, to);
	}

	async remove(relPath: string): Promise<void> {
		const abs = this.resolve(relPath);
		if (abs === this.root) throw new Error("Cannot delete the workspace root");
		await rm(abs, { recursive: true, force: true });
	}
}

/** Find a POSIX-capable shell for the local execution backend (Git Bash on Windows). */
export function resolveLocalShell(env: NodeJS.ProcessEnv = process.env): ShellResolver | undefined {
	if (process.platform !== "win32") {
		const sh = existsSync("/bin/bash") ? "/bin/bash" : existsSync("/bin/sh") ? "/bin/sh" : null;
		return sh ? (command) => ({ file: sh, args: ["-lc", command] }) : undefined;
	}
	const candidates: string[] = [];
	const override = env.APP_SHELL?.trim();
	if (override) candidates.push(override);
	candidates.push(
		"C:\\Program Files\\Git\\bin\\bash.exe",
		"C:\\Program Files\\Git\\usr\\bin\\bash.exe",
		join(env.ProgramFiles || "C:\\Program Files", "Git", "bin", "bash.exe"),
	);
	const pathVar = env.PATH || env.Path || "";
	for (const dir of pathVar.split(delimiter)) {
		if (dir) candidates.push(join(dir, "bash.exe"));
	}
	const bash = candidates.find((c) => existsSync(c));
	if (!bash) return undefined;
	return (command) => ({ file: bash, args: ["-lc", command] });
}

export { basename, readFileSync, realpathSync };
