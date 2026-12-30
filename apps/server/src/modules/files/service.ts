import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import { isAbsolute, posix, resolve } from "node:path";
import type { Readable } from "node:stream";
import type { FileContent, FileEntry, FsArchiveResult, FsListing, FsSearchResult } from "@app/protocol";
import { badRequest, HttpError } from "../../infra/errors.js";
import { shellQuote } from "../workspaces/paths.js";
import type { SshConnection } from "../workspaces/ssh-client.js";
import type { WorkspaceService } from "../workspaces/index.js";
import { MAX_DOWNLOAD_ARCHIVE_BYTES, createTarGz, createTempArchive } from "./archives.js";
import { LocalHostFs, SshHostFs, type HostFs } from "./browser.js";

/** Max single upload size accepted by file/attachment upload routes. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

/** Archive download handle: a streamed temp archive plus the cleanup that removes it. */
export interface ArchiveDownload {
	name: string;
	size: number;
	stream: Readable;
	cleanup: () => Promise<void>;
}

function sftpStat(sftp: any, path: string): Promise<any> {
	return new Promise((resolvePromise, rejectPromise) => {
		sftp.stat(path, (err: Error | null | undefined, stats: any) => (err ? rejectPromise(err) : resolvePromise(stats)));
	});
}

/** Launch a detached system process (reveal / open) without blocking or surfacing errors to the caller. */
function launchDetached(cmd: string, args: string[]): void {
	const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
	child.on("error", () => {});
	child.unref();
}

export class FilesService {
	private readonly hostFs = new Map<string, HostFs>();

	constructor(private readonly workspaces: WorkspaceService) {}

	private assertUploadSize(data: Buffer): void {
		if (data.length > MAX_UPLOAD_BYTES) {
			throw new HttpError(
				413,
				`File is too large (${data.length} bytes > ${MAX_UPLOAD_BYTES} bytes)`,
				"upload_too_large",
			);
		}
	}

	private async host(workspaceId: string): Promise<HostFs> {
		const cached = this.hostFs.get(workspaceId);
		if (cached) return cached;
		const ctx = await this.workspaces.getHostContext(workspaceId);
		const host: HostFs = ctx.kind === "local" ? new LocalHostFs(ctx.root) : new SshHostFs(ctx.root, ctx.conn);
		this.hostFs.set(workspaceId, host);
		return host;
	}

	// ---------- file manager browsing (absolute paths on the workspace host) ----------

	async listHost(workspaceId: string, path?: string): Promise<FsListing> {
		const host = await this.host(workspaceId);
		return host.list(path === undefined ? host.root : path);
	}

	async readHost(workspaceId: string, path: string): Promise<FileContent> {
		if (!path.trim()) throw badRequest("path is required");
		return (await this.host(workspaceId)).read(path);
	}

	async writeHost(workspaceId: string, path: string, content: string): Promise<{ ok: true }> {
		await (await this.host(workspaceId)).write(path, content);
		return { ok: true };
	}

	async mkdirHost(workspaceId: string, path: string): Promise<{ ok: true }> {
		await (await this.host(workspaceId)).mkdir(path);
		return { ok: true };
	}

	async renameHost(workspaceId: string, from: string, to: string): Promise<{ ok: true }> {
		await (await this.host(workspaceId)).rename(from, to);
		return { ok: true };
	}

	async removeHost(workspaceId: string, path: string): Promise<{ ok: true }> {
		if (!path.trim()) throw badRequest("path is required");
		await (await this.host(workspaceId)).remove(path);
		return { ok: true };
	}

	async copyHost(workspaceId: string, from: string, to: string): Promise<{ ok: true }> {
		if (from === to) throw badRequest("Source and destination are the same path");
		await (await this.host(workspaceId)).copy(from, to);
		return { ok: true };
	}

	async uploadHost(workspaceId: string, path: string, data: Buffer): Promise<{ ok: true; size: number }> {
		if (!path.trim()) throw badRequest("path is required");
		this.assertUploadSize(data);
		await (await this.host(workspaceId)).writeBinary(path, data);
		return { ok: true, size: data.length };
	}

	async downloadHost(workspaceId: string, path: string): Promise<{ data: Buffer; name: string }> {
		if (!path.trim()) throw badRequest("path is required");
		const data = await (await this.host(workspaceId)).readBinary(path);
		const name = path.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "download";
		return { data, name };
	}

	async searchHost(workspaceId: string, path: string, query: string, includeHidden: boolean): Promise<FsSearchResult> {
		const host = await this.host(workspaceId);
		return host.search(path || host.root, query, includeHidden);
	}

	// ---------- archives (compress in place / compress + download) ----------

	/** Compress a file or folder into `<name>.tar.gz` next to it (never overwrites an existing archive). */
	async compressHost(workspaceId: string, path: string): Promise<FsArchiveResult> {
		if (!path.trim()) throw badRequest("path is required");
		const ctx = await this.workspaces.getHostContext(workspaceId);
		if (ctx.kind === "local") {
			const archive = await createTarGz(path);
			// Responses use the canonical forward-slash form (same as `/fs/list` paths).
			return { name: archive.name, path: archive.path.replace(/\\/g, "/") };
		}
		return compressRemote(ctx.conn, ctx.root, path);
	}

	/** Build the archive in a temp location and stream it back; caller must run `cleanup` when done. */
	async downloadArchiveHost(workspaceId: string, path: string): Promise<ArchiveDownload> {
		if (!path.trim()) throw badRequest("path is required");
		const ctx = await this.workspaces.getHostContext(workspaceId);
		if (ctx.kind !== "local") return downloadArchiveRemote(ctx.conn, ctx.root, path);
		const { path: file, name, cleanupDir } = await createTempArchive(path);
		const size = (await stat(file)).size;
		if (size > MAX_DOWNLOAD_ARCHIVE_BYTES) {
			await rm(cleanupDir, { recursive: true, force: true }).catch(() => {});
			throw new HttpError(
				413,
				`压缩包 ${Math.round(size / (1024 * 1024))} MiB 超过直接下载上限（${Math.round(MAX_DOWNLOAD_ARCHIVE_BYTES / (1024 * 1024))} MiB），请改用「压缩」后在文件列表下载`,
				"archive_too_large",
			);
		}
		return {
			name,
			size,
			stream: createReadStream(file),
			cleanup: () => rm(cleanupDir, { recursive: true, force: true }).catch(() => {}),
		};
	}

	// ---------- workspace-relative file access (tools, chat references, agents) ----------

	async list(workspaceId: string, path: string): Promise<FileEntry[]> {
		const fs = await this.workspaces.getFs(workspaceId);
		return fs.list(path);
	}

	/** Lightweight file size for chat file cards. */
	async statFile(workspaceId: string, path: string): Promise<{ size: number | null }> {
		if (!path.trim()) throw badRequest("path is required");
		const record = await this.workspaces.getRecord(workspaceId);
		if (record.kind === "local") {
			try {
				const abs = isAbsolute(path) ? path : resolve(record.path, path);
				const s = await stat(abs);
				return { size: s.isFile() ? s.size : null };
			} catch {
				return { size: null };
			}
		}
		try {
			const result = await (await this.workspaces.getFs(workspaceId)).read(path);
			return { size: result.size };
		} catch {
			return { size: null };
		}
	}

	/** Open a local workspace file with the system default application. */
	async openLocal(workspaceId: string, path: string): Promise<{ ok: true }> {
		if (!path.trim()) throw badRequest("path is required");
		const record = await this.workspaces.getRecord(workspaceId);
		if (record.kind !== "local") throw badRequest("SSH 工作区文件无法在本机直接打开");
		const abs = isAbsolute(path) ? resolve(path) : resolve(record.path, path);
		const s = await stat(abs).catch(() => null);
		if (!s) throw new HttpError(404, "文件不存在", "file_not_found");
		const cmd = process.platform === "win32" ? "cmd" : process.platform === "darwin" ? "open" : "xdg-open";
		const args = process.platform === "win32" ? ["/c", "start", "", abs] : [abs];
		launchDetached(cmd, args);
		return { ok: true };
	}

	/**
	 * Reveal an absolute host path in the local file manager (Explorer / Finder / xdg-open).
	 * SSH workspaces live on the remote machine, so nothing can be revealed locally.
	 */
	async revealHost(workspaceId: string, path: string): Promise<{ ok: true }> {
		if (!path.trim()) throw badRequest("path is required");
		const ctx = await this.workspaces.getHostContext(workspaceId);
		if (ctx.kind !== "local") throw badRequest("SSH 工作区文件无法在本机文件资源管理器中显示");
		if (!isAbsolute(path) && !path.startsWith("/")) throw badRequest("path must be absolute");
		const abs = resolve(path);
		const { kind } = await (await this.host(workspaceId)).statKind(abs).catch(() => {
			throw new HttpError(404, "文件不存在", "file_not_found");
		});
		if (process.platform === "win32") {
			launchDetached("explorer.exe", [kind === "dir" ? `/n,${abs}` : `/select,${abs}`]);
		} else if (process.platform === "darwin") {
			launchDetached("open", kind === "dir" ? [abs] : ["-R", abs]);
		} else {
			launchDetached("xdg-open", [kind === "dir" ? abs : resolve(abs, "..")]);
		}
		return { ok: true };
	}

	async read(workspaceId: string, path: string): Promise<FileContent> {
		if (!path.trim()) throw badRequest("path is required");
		const fs = await this.workspaces.getFs(workspaceId);
		const result = await fs.read(path);
		return { path, ...result };
	}

	async write(workspaceId: string, path: string, content: string): Promise<{ ok: true }> {
		const fs = await this.workspaces.getFs(workspaceId);
		await fs.write(path, content);
		return { ok: true };
	}

	async mkdir(workspaceId: string, path: string): Promise<{ ok: true }> {
		const fs = await this.workspaces.getFs(workspaceId);
		await fs.mkdir(path);
		return { ok: true };
	}

	async rename(workspaceId: string, from: string, to: string): Promise<{ ok: true }> {
		const fs = await this.workspaces.getFs(workspaceId);
		await fs.rename(from, to);
		return { ok: true };
	}

	async remove(workspaceId: string, path: string): Promise<{ ok: true }> {
		const fs = await this.workspaces.getFs(workspaceId);
		await fs.remove(path);
		return { ok: true };
	}

	async copy(workspaceId: string, from: string, to: string): Promise<{ ok: true }> {
		if (from === to) throw badRequest("Source and destination are the same path");
		const fs = await this.workspaces.getFs(workspaceId);
		await fs.copy(from, to);
		return { ok: true };
	}

	async upload(workspaceId: string, path: string, data: Buffer): Promise<{ ok: true; size: number }> {
		if (!path.trim()) throw badRequest("path is required");
		this.assertUploadSize(data);
		const fs = await this.workspaces.getFs(workspaceId);
		await fs.writeBinary(path, data);
		return { ok: true, size: data.length };
	}

	async download(workspaceId: string, path: string): Promise<{ data: Buffer; name: string }> {
		if (!path.trim()) throw badRequest("path is required");
		const fs = await this.workspaces.getFs(workspaceId);
		const data = await fs.readBinary(path);
		const name = path.split("/").pop() || "download";
		return { data, name };
	}
}

/** POSIX absolute source path on the remote host, split into parent folder + base name. */
function remoteSourceParts(rawPath: string): { abs: string; parent: string; base: string } {
	const cleaned = rawPath.replace(/\\/g, "/").trim();
	if (!cleaned.startsWith("/")) throw badRequest("远端路径必须为绝对路径");
	const abs = posix.normalize(cleaned);
	if (abs === "/") throw badRequest("不能压缩远端根目录");
	const parent = posix.dirname(abs);
	if (parent === abs) throw badRequest("不能压缩远端根目录");
	return { abs, parent, base: posix.basename(abs) };
}

/** Remote compress: `tar -czf` next to the source, picking a free `name-N.tar.gz` when needed. */
async function compressRemote(conn: SshConnection, cwd: string, rawPath: string): Promise<FsArchiveResult> {
	const { parent, base } = remoteSourceParts(rawPath);
	const qParent = shellQuote(parent);
	const qBase = shellQuote(base);
	const cmd =
		`out=${qParent}/${qBase}.tar.gz; n=1; while [ -e "$out" ]; do n=$((n+1)); out=${qParent}/${qBase}-$n.tar.gz; done; ` +
		`tar -czf "$out" -C ${qParent} ${qBase} && printf '%s' "$out"`;
	const res = await conn.exec(cmd, cwd, { timeoutMs: 600_000 });
	if (res.exitCode !== 0) throw badRequest(res.stderr.trim() || res.stdout.trim() || "远端压缩失败");
	const dest = res.stdout.trim().split("\n").pop()?.trim() ?? "";
	if (!dest.startsWith("/")) throw badRequest(res.stderr.trim() || "远端压缩失败");
	return { path: dest, name: posix.basename(dest) };
}

/** Remote compress-and-download: archive into a remote temp file, then stream it over SFTP. */
async function downloadArchiveRemote(conn: SshConnection, cwd: string, rawPath: string): Promise<ArchiveDownload> {
	const { parent, base } = remoteSourceParts(rawPath);
	const qParent = shellQuote(parent);
	const qBase = shellQuote(base);
	const remoteTmp = `/tmp/moor-dl-${randomUUID()}.tar.gz`;
	const res = await conn.exec(`tar -czf ${shellQuote(remoteTmp)} -C ${qParent} ${qBase}`, cwd, { timeoutMs: 600_000 });
	const cleanup = async () => {
		await conn.exec(`rm -f ${shellQuote(remoteTmp)}`, cwd).catch(() => {});
	};
	if (res.exitCode !== 0) {
		await cleanup();
		throw badRequest(res.stderr.trim() || res.stdout.trim() || "远端压缩失败");
	}
	try {
		const sftp = await conn.getSftp();
		const info = await sftpStat(sftp, remoteTmp);
		const size = typeof info.size === "number" ? info.size : 0;
		if (size > MAX_DOWNLOAD_ARCHIVE_BYTES) {
			await cleanup();
			throw new HttpError(
				413,
				`压缩包 ${Math.round(size / (1024 * 1024))} MiB 超过直接下载上限（${Math.round(MAX_DOWNLOAD_ARCHIVE_BYTES / (1024 * 1024))} MiB），请改用「压缩」后下载`,
				"archive_too_large",
			);
		}
		return { name: `${base}.tar.gz`, size, stream: sftp.createReadStream(remoteTmp) as Readable, cleanup };
	} catch (err) {
		if (!(err instanceof HttpError)) await cleanup();
		throw err;
	}
}
