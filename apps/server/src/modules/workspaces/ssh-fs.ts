import { posix } from "node:path";
import { MAX_FILE_READ_BYTES, type FileEntry } from "@app/protocol";
import type { DirEntry, ExecOptions, ExecResult, ExecutionBackend } from "@app/engine";
import { MAX_BINARY_BYTES, type ProjectFs } from "./types.js";
import { describeError } from "../../infra/errors.js";
import { normalizeRemoteRoot, resolveRemoteAny, resolveRemoteInside, shellQuote } from "./paths.js";
import type { SshConnection } from "./ssh-client.js";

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

function looksBinary(buf: Buffer): boolean {
	const len = Math.min(buf.length, 8000);
	for (let i = 0; i < len; i++) if (buf[i] === 0) return true;
	return false;
}

export async function remoteMkdirp(sftp: any, dir: string): Promise<void> {
	const parts = dir.split("/").filter(Boolean);
	let current = dir.startsWith("/") ? "" : ".";
	for (const part of parts) {
		current = `${current}/${part}`;
		await new Promise<void>((resolvePromise, rejectPromise) => {
			sftp.mkdir(current, (err: Error | null | undefined) => {
				if (err && (err as any).code !== 4 && !/failure/i.test(err.message)) {
					// Code 4 = SSH_FX_FAILURE (usually "already exists"); verify via stat below.
					sftp.stat(current, (statErr: Error | null) => (statErr ? rejectPromise(err) : resolvePromise()));
					return;
				}
				resolvePromise();
			});
		});
	}
}

/** Read at most `length` bytes from a remote file via SFTP. */
export async function remoteReadPartial(sftp: any, abs: string, length: number): Promise<Buffer> {
	return new Promise<Buffer>((resolvePromise, rejectPromise) => {
		sftp.open(abs, "r", (openErr: Error | null | undefined, handle: Buffer) => {
			if (openErr) return rejectPromise(openErr);
			const buf = Buffer.alloc(length);
			sftp.read(handle, buf, 0, length, 0, (readErr: Error | null | undefined, bytesRead: number) => {
				sftp.close(handle, () => {});
				if (readErr) return rejectPromise(readErr);
				resolvePromise(buf.subarray(0, bytesRead));
			});
		});
	});
}

/** Project filesystem backed by SFTP on a remote SSH workspace. */
export class SshProjectFs implements ProjectFs {
	readonly kind = "ssh" as const;
	readonly root: string;

	constructor(
		root: string,
		readonly conn: SshConnection,
		private readonly allowOutsideRoot = false,
	) {
		this.root = normalizeRemoteRoot(root);
	}

	private resolve(path: string): string {
		return this.allowOutsideRoot ? resolveRemoteAny(this.root, path) : resolveRemoteInside(this.root, path);
	}

	async list(relPath: string): Promise<FileEntry[]> {
		const sftp = await this.conn.getSftp();
		const dir = this.resolve(relPath || ".");
		const list = await new Promise<any[]>((resolvePromise, rejectPromise) => {
			sftp.readdir(dir, (err, items) => (err ? rejectPromise(err) : resolvePromise(items ?? [])));
		});
		const out: FileEntry[] = [];
		for (const item of list) {
			if (item.filename === "." || item.filename === "..") continue;
			const abs = posix.join(dir, item.filename);
			const isDir = item.attrs?.isDirectory?.() ?? false;
			const prefix = this.root === "/" ? "/" : `${this.root}/`;
			const rel = abs === this.root ? "" : abs.startsWith(prefix) ? abs.slice(prefix.length) : abs;
			out.push({ name: item.filename, path: rel, kind: isDir ? "dir" : "file" });
		}
		out.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind === "dir" ? -1 : 1));
		return out;
	}

	async read(relPath: string) {
		const sftp = await this.conn.getSftp();
		const abs = this.resolve(relPath || ".");
		const info = await new Promise<any>((resolvePromise, rejectPromise) => {
			sftp.stat(abs, (err: Error | null | undefined, stats: any) => (err ? rejectPromise(err) : resolvePromise(stats)));
		});
		const size = typeof info.size === "number" ? info.size : 0;
		if (info.isDirectory?.()) throw new Error(`"${relPath}" is a directory`);
		const ext = posix.extname(abs).toLowerCase();
		const mime = IMAGE_MIME[ext];
		if (mime) {
			if (size > MAX_IMAGE_BYTES) return { kind: "binary" as const, size };
			const data = await remoteReadPartial(sftp, abs, size);
			return { kind: "image" as const, size, dataUrl: `data:${mime};base64,${data.toString("base64")}` };
		}
		if (size > MAX_IMAGE_BYTES) return { kind: "binary" as const, size };
		const want = Math.min(size, MAX_FILE_READ_BYTES);
		const data = await remoteReadPartial(sftp, abs, want);
		if (looksBinary(data)) return { kind: "binary" as const, size };
		return { kind: "text" as const, size, content: data.toString("utf8"), truncated: size > MAX_FILE_READ_BYTES };
	}

	async write(relPath: string, content: string): Promise<void> {
		const sftp = await this.conn.getSftp();
		const abs = this.resolve(relPath || ".");
		await remoteMkdirp(sftp, posix.dirname(abs));
		await new Promise<void>((resolvePromise, rejectPromise) => {
			sftp.writeFile(abs, Buffer.from(content, "utf8"), (err: Error | null | undefined) => (err ? rejectPromise(err) : resolvePromise()));
		});
	}

	async writeBinary(relPath: string, data: Buffer): Promise<void> {
		const sftp = await this.conn.getSftp();
		const abs = this.resolve(relPath || ".");
		await remoteMkdirp(sftp, posix.dirname(abs));
		await new Promise<void>((resolvePromise, rejectPromise) => {
			sftp.writeFile(abs, data, (err: Error | null | undefined) => (err ? rejectPromise(err) : resolvePromise()));
		});
	}

	async readBinary(relPath: string): Promise<Buffer> {
		const sftp = await this.conn.getSftp();
		const abs = this.resolve(relPath || ".");
		const info = await new Promise<any>((resolvePromise, rejectPromise) => {
			sftp.stat(abs, (err: Error | null | undefined, stats: any) => (err ? rejectPromise(err) : resolvePromise(stats)));
		});
		if (info.isDirectory?.()) throw new Error(`"${relPath}" is a directory`);
		const size = typeof info.size === "number" ? info.size : 0;
		if (size > MAX_BINARY_BYTES) throw new Error(`File is too large to transfer (${size} bytes)`);
		return remoteReadPartial(sftp, abs, size);
	}

	async mkdir(relPath: string): Promise<void> {
		const sftp = await this.conn.getSftp();
		const abs = this.resolve(relPath || ".");
		await remoteMkdirp(sftp, abs);
	}

	async copy(fromRel: string, toRel: string): Promise<void> {
		const from = this.resolve(fromRel);
		const to = this.resolve(toRel);
		const res = await this.conn.exec(`mkdir -p -- ${shellQuote(posix.dirname(to))} && cp -a -- ${shellQuote(from)} ${shellQuote(to)}`, this.root);
		if (res.exitCode !== 0) throw new Error(res.stderr || res.stdout || `remote copy failed (${res.exitCode})`);
	}

	async rename(fromRel: string, toRel: string): Promise<void> {
		const sftp = await this.conn.getSftp();
		const from = this.resolve(fromRel);
		const to = this.resolve(toRel);
		await remoteMkdirp(sftp, posix.dirname(to));
		await new Promise<void>((resolvePromise, rejectPromise) => {
			sftp.rename(from, to, (err: Error | null | undefined) => (err ? rejectPromise(err) : resolvePromise()));
		});
	}

	async remove(relPath: string): Promise<void> {
		const abs = this.resolve(relPath || ".");
		if (abs === this.root) throw new Error("Cannot delete the workspace root");
		const res = await this.conn.exec(`rm -rf -- ${shellQuote(abs)}`, this.root);
		if (res.exitCode !== 0) throw new Error(res.stderr || `remote rm failed (${res.exitCode})`);
	}
}

/** Engine ExecutionBackend for remote SSH workspaces (fs tools + bash run on the remote host). */
export class SshExecutionBackend implements ExecutionBackend {
	readonly kind = "ssh" as const;
	readonly cwd: string;
	private readonly fs: SshProjectFs;

	constructor(root: string, private readonly conn: SshConnection, private readonly fullAccess = false) {
		this.cwd = normalizeRemoteRoot(root);
		this.fs = new SshProjectFs(this.cwd, conn, fullAccess);
	}

	private resolve(path: string): string {
		return this.fullAccess ? resolveRemoteAny(this.cwd, path || ".") : resolveRemoteInside(this.cwd, path || ".");
	}

	async readFile(path: string): Promise<string> {
		const res = await this.fs.read(path);
		if (res.kind === "text") return res.content;
		throw new Error(`"${path}" is not a UTF-8 text file`);
	}

	async writeFile(path: string, content: string): Promise<void> {
		await this.fs.write(path, content);
	}

	async listDir(path = "."): Promise<readonly DirEntry[]> {
		const entries = await this.fs.list(path === "." ? "" : path);
		return entries.map((e) => ({ name: e.name, kind: e.kind }));
	}

	exec(command: string, opts: ExecOptions = {}): Promise<ExecResult> {
		let cwd: string;
		try {
			cwd = opts.cwd ? this.resolve(opts.cwd) : this.cwd;
		} catch (error) {
			const message = describeError(error);
			return Promise.resolve({ exitCode: -1, stdout: "", stderr: message, timedOut: false, aborted: false });
		}
		return this.conn.exec(command, cwd, opts);
	}
}
