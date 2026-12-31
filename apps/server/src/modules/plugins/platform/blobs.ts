import { mkdir, readFile, writeFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";

/**
 * 内容寻址 Blob 存储（权限 `blobs`）：
 * 文件落在 `<dataDir>/plugin-data/<pluginId>/blobs/<id>/data`，元数据在 meta.json。
 * id 为 `b_<sha256前16>_<短随机>`，避免不同扩展名/元数据冲突，且可安全用于文件名。
 */
export class BlobStore {
	constructor(private readonly rootDir: string) {}

	async put(pluginId: string, data: Uint8Array | string, opts?: { filename?: string; mimeType?: string }): Promise<{ id: string; size: number; sha256: string }> {
		const buf = typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data);
		if (buf.byteLength > 50 * 1024 * 1024) throw new Error("Blob exceeds 50MB limit");
		const sha256 = createHash("sha256").update(buf).digest("hex");
		const id = `b_${sha256.slice(0, 16)}_${randomUUID().slice(0, 8)}`;
		const dir = this.dir(pluginId, id);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "data"), buf);
		const mimeType = opts?.mimeType ?? "application/octet-stream";
		const meta = { id, size: buf.byteLength, sha256, mimeType, ...(opts?.filename ? { filename: opts.filename.replace(/[\\/]/g, "_") } : {}), createdAt: Date.now() };
		await writeFile(join(dir, "meta.json"), JSON.stringify(meta, null, 2), "utf8");
		return { id, size: meta.size, sha256 };
	}

	async get(pluginId: string, id: string): Promise<Uint8Array | undefined> {
		if (!isBlobId(id)) return undefined;
		try { return new Uint8Array(await readFile(join(this.dir(pluginId, id), "data"))); } catch { return undefined; }
	}

	async stat(pluginId: string, id: string): Promise<{ size: number; mimeType: string; filename?: string } | undefined> {
		if (!isBlobId(id)) return undefined;
		try {
			const meta = JSON.parse(await readFile(join(this.dir(pluginId, id), "meta.json"), "utf8")) as { size: number; mimeType: string; filename?: string };
			await stat(join(this.dir(pluginId, id), "data"));
			return { size: meta.size, mimeType: meta.mimeType, ...(meta.filename ? { filename: meta.filename } : {}) };
		} catch { return undefined; }
	}

	async list(pluginId: string): Promise<Array<{ id: string; size: number; mimeType: string }>> {
		const { readdir } = await import("node:fs/promises");
		const root = join(this.rootDir, pluginId, "blobs");
		const entries = await readdir(root, { withFileTypes: true }).catch(() => [] as import("node:fs").Dirent[]);
		const out: Array<{ id: string; size: number; mimeType: string }> = [];
		for (const e of entries) {
			if (!e.isDirectory() || !isBlobId(e.name)) continue;
			const s = await this.stat(pluginId, e.name);
			if (s) out.push({ id: e.name, size: s.size, mimeType: s.mimeType });
		}
		return out;
	}

	async delete(pluginId: string, id: string): Promise<void> {
		if (!isBlobId(id)) return;
		await rm(this.dir(pluginId, id), { recursive: true, force: true });
	}

	private dir(pluginId: string, id: string): string {
		if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(pluginId)) throw new Error(`Invalid plugin id: ${pluginId}`);
		return join(this.rootDir, pluginId, "blobs", id);
	}
}

function isBlobId(id: string): boolean {
	return /^b_[0-9a-f]{16}_[0-9a-f-]{8}$/.test(id);
}
