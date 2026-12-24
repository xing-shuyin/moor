import type { FileContent, FileEntry, FsListing, FsSearchResult } from "@app/protocol";
import { badRequest, HttpError } from "../../infra/errors.js";
import type { WorkspaceService } from "../workspaces/index.js";
import { LocalHostFs, SshHostFs, type HostFs } from "./browser.js";

/** Max single upload size accepted by file/attachment upload routes. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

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

	// ---------- workspace-relative file access (tools, chat references, agents) ----------

	async list(workspaceId: string, path: string): Promise<FileEntry[]> {
		const fs = await this.workspaces.getFs(workspaceId);
		return fs.list(path);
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
