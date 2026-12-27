import { readdir, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { JsonFile } from "./json-file.js";

const KEY_RE = /^[a-zA-Z0-9_.-]{1,128}$/;
/** 单值 JSON 序列化后最大字节数（256KB）。 */
export const MAX_VALUE_BYTES = 256 * 1024;
/** 单个插件命名空间最大 key 数。 */
export const MAX_NAMESPACE_KEYS = 1000;

export function validateStorageKey(key: string): void {
	if (!KEY_RE.test(key)) throw new Error(`Invalid storage key: ${JSON.stringify(key)}`);
}

/** 插件 KV 存储：plugin-data/<pluginId>/store.json，key 白名单防路径穿越。 */
export class PluginStorage {
	private readonly files = new Map<string, JsonFile<Record<string, unknown>>>();

	constructor(
		private readonly rootDir: string,
		private readonly fileFactory: (path: string, fallback: Record<string, unknown>) => JsonFile<Record<string, unknown>>,
	) {}

	async get(pluginId: string, key: string): Promise<unknown> {
		validateStorageKey(key);
		const all = await this.file(pluginId).read();
		return all[key];
	}

	async set(pluginId: string, key: string, value: unknown): Promise<void> {
		validateStorageKey(key);
		let serialized: string | undefined;
		try {
			serialized = JSON.stringify(value);
		} catch (err) {
			throw new Error(`Storage value for key "${key}" is not JSON-serializable: ${err instanceof Error ? err.message : String(err)}`);
		}
		if (serialized === undefined) {
			throw new Error(`Storage value for key "${key}" must be JSON-serializable (got undefined/function/symbol)`);
		}
		const bytes = Buffer.byteLength(serialized, "utf8");
		if (bytes > MAX_VALUE_BYTES) {
			throw new Error(`Storage value for key "${key}" exceeds size limit (${bytes} bytes > ${MAX_VALUE_BYTES} bytes)`);
		}
		await this.file(pluginId).update((prev) => {
			if (!(key in prev) && Object.keys(prev).length >= MAX_NAMESPACE_KEYS) {
				throw new Error(`Storage key limit exceeded for plugin "${pluginId}" (max ${MAX_NAMESPACE_KEYS} keys)`);
			}
			return { ...prev, [key]: value };
		});
	}

	async delete(pluginId: string, key: string): Promise<void> {
		validateStorageKey(key);
		await this.file(pluginId).update((prev) => {
			if (!(key in prev)) return prev;
			const next = { ...prev };
			delete next[key];
			return next;
		});
	}

	private file(pluginId: string): JsonFile<Record<string, unknown>> {
		const path = join(this.rootDir, pluginId, "store.json");
		const cacheKey = resolve(path);
		let f = this.files.get(cacheKey);
		if (!f) {
			f = this.fileFactory(path, {});
			this.files.set(cacheKey, f);
		}
		return f;
	}

	/**
	 * 清空插件全部持久化 KV：删除 store.json 及残留 .tmp 临时文件，并从缓存移除对应 JsonFile 实例，
	 * 保证后续 get 返回 undefined、set/update 不会读到旧缓存。
	 */
	async clear(pluginId: string): Promise<void> {
		if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(pluginId)) {
			throw new Error(`Invalid plugin id for storage clear: ${pluginId}`);
		}
		const dir = join(this.rootDir, pluginId);
		const storePath = join(dir, "store.json");
		this.files.delete(resolve(storePath));
		await rm(storePath, { force: true });
		const entries = await readdir(dir).catch(() => [] as string[]);
		await Promise.all(
			entries
				.filter((name) => name.startsWith("store.json.") && name.endsWith(".tmp"))
				.map((name) => rm(join(dir, name), { force: true }).catch(() => {})),
		);
	}
}
