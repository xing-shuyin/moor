import { readdir, readFile, mkdir, rm, cp } from "node:fs/promises";
import { join, relative, resolve, isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginManifest, PluginInfo, PluginStatus } from "@app/protocol";
import { PLUGIN_ID_PATTERN } from "@app/protocol";
import type { ServerPlugin } from "@app/plugin-sdk";
import type { EventBus } from "../../infra/events.js";
import { JsonFile } from "./json-file.js";

export interface PluginLoggerLike {
	info(message: string, ...args: unknown[]): void;
	warn(message: string, ...args: unknown[]): void;
	error(message: string, ...args: unknown[]): void;
}
import { PluginStorage } from "./storage.js";
import { PluginInstance } from "./instance.js";
import { createPluginHostFacade, type FacadeDeps } from "./host-facade.js";
import { SessionBridge } from "./bridges/session.bridge.js";
import { createHookRegistry, type HookRegistry } from "./bridges/http.bridge.js";
import { validateManifest, resolvePluginEntry } from "./manifest.js";

interface InstalledRecord {
	dir: string;
	manifest: PluginManifest | null;
	manifestError?: string;
	enabled: boolean;
	status: PluginStatus;
	epoch: number;
	error?: string;
	hasServer: boolean;
	hasClient: boolean;
	instance: PluginInstance | null;
	tools: string[];
}

/**
 * 外部插件管理器（高内聚：只管发现 -> 校验 -> 激活 -> 副作用登记 -> 回收）。
 * 本机用户显式安装模型：不做沙箱，permissions 只决定 facade 上是否存在对应域。
 */
export class PluginManager {
	readonly pluginsDir: string;
	readonly dataDir: string;
	readonly storage: PluginStorage;
	readonly hooks: HookRegistry;
	readonly sessionBridge: SessionBridge;
	private readonly records = new Map<string, InstalledRecord>();
	private readonly stateFile: JsonFile<{ enabled: string[] }>;
	private queue: Promise<unknown> = Promise.resolve();
	private initialized = false;

	constructor(
		private readonly opts: {
			dataDir: string;
			pluginsDir?: string;
			eventBus: EventBus;
			logger?: PluginLoggerLike;
			activateTimeoutMs?: number;
		},
	) {
		this.dataDir = opts.dataDir;
		this.pluginsDir = opts.pluginsDir ? resolve(opts.pluginsDir) : join(opts.dataDir, "plugins");
		this.storage = new PluginStorage(join(opts.dataDir, "plugin-data"), (p, fb) => new JsonFile(p, fb));
		this.hooks = createHookRegistry();
		this.sessionBridge = new SessionBridge();
		this.stateFile = new JsonFile(join(opts.dataDir, "plugins-state.json"), { enabled: [] });
	}

	/** 在 main.ts 组合根调用：确保插件代码目录存在并做初次发现，默认 opt-in 不自动启用。 */
	async init(): Promise<void> {
		if (this.initialized) return;
		await mkdir(this.pluginsDir, { recursive: true });
		const state = await this.stateFile.read();
		await this.reconcile(state.enabled);
		await this.activateEnabledRecords();
		this.initialized = true;
	}

	private enqueue<T>(fn: () => Promise<T>): Promise<T> {
		const task = this.queue.then(fn, fn);
		this.queue = task.catch(() => {});
		return task;
	}

	/** 扫描 pluginsDir，更新记录；不隐式改变已有插件的 enabled 偏好（除非目录已消失），并恢复已启用插件。 */
	async scan(): Promise<void> {
		await this.scanInternal(true);
	}

	private async scanInternal(activateEnabled: boolean): Promise<void> {
		await mkdir(this.pluginsDir, { recursive: true });
		const state = await this.stateFile.read();
		await this.reconcile(state.enabled);
		if (activateEnabled) await this.activateEnabledRecords();
	}

	private async activateEnabledRecords(): Promise<void> {
		for (const rec of this.records.values()) {
			if (rec.enabled && rec.manifest && !rec.instance) {
				await this.activateRecord(rec);
			}
		}
	}

	private async reconcile(enabledIds: string[]): Promise<void> {
		const entries = await readdir(this.pluginsDir, { withFileTypes: true });
		const seen = new Set<string>();
		for (const entry of entries) {
			if (!entry.isDirectory() || !PLUGIN_ID_PATTERN.test(entry.name)) continue;
			seen.add(entry.name);
			const dir = join(this.pluginsDir, entry.name);
			const prev = this.records.get(entry.name);
			const enabled = enabledIds.includes(entry.name);
			const loaded = await this.loadRecordMeta(entry.name, dir);
			if (prev && prev.instance && prev.status === "active" && prev.enabled === enabled && JSON.stringify(prev.manifest) === JSON.stringify(loaded.manifest)) {
				// 配置未变，保持现有活跃实例
				prev.hasServer = loaded.hasServer;
				prev.hasClient = loaded.hasClient;
				continue;
			}
			if (prev?.instance) {
				await prev.instance.dispose();
				this.hooks.disposeAll(entry.name);
			}
			this.sessionBridge.disposePlugin(entry.name);
			this.records.set(entry.name, {
				...loaded,
				enabled,
				status: loaded.manifest ? "disabled" : "error",
				epoch: prev ? prev.epoch + (prev.instance ? 1 : 0) : 0,
				instance: null,
				error: loaded.manifestError,
			});
		}
		for (const id of [...this.records.keys()]) {
			if (!seen.has(id)) {
				const rec = this.records.get(id)!;
				if (rec.instance) await rec.instance.dispose();
				this.hooks.disposeAll(id);
				this.sessionBridge.disposePlugin(id);
				this.records.delete(id);
			}
		}
	}

	private async loadRecordMeta(id: string, dir: string): Promise<Pick<InstalledRecord, "dir" | "manifest" | "manifestError" | "hasServer" | "hasClient" | "tools">> {
		let manifest: PluginManifest | null = null;
		let manifestError: string | undefined;
		try {
			const raw = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
			manifest = validateManifest(raw, id);
		} catch (err) {
			manifestError = err instanceof Error ? err.message : String(err);
		}
		const hasServer = manifest ? await fileExistsInside(dir, "server.mjs") : false;
		const hasClient = manifest ? await fileExistsInside(dir, "client.mjs") : false;
		return {
			dir,
			manifest,
			manifestError,
			hasServer,
			hasClient,
			tools: manifest?.contributes?.tools?.map((t) => `plugin__${id}__${t.name}`) ?? [],
		};
	}

	list(): PluginInfo[] {
		return this.listInfos();
	}

	listInfos(): PluginInfo[] {
		return [...this.records.entries()]
			.map(([id, r]) => ({
				id,
				manifest: r.manifest,
				enabled: r.enabled,
				status: r.status,
				epoch: r.epoch,
				hasServer: r.hasServer,
				hasClient: r.hasClient,
				error: r.error,
				tools: r.tools,
			}))
			.sort((a, b) => a.id.localeCompare(b.id));
	}

	getEpoch(id: string): number | undefined {
		return this.records.get(id)?.epoch;
	}

	isActiveForHooks(id: string): boolean {
		const rec = this.records.get(id);
		return Boolean(rec && rec.status === "active" && rec.instance && !rec.instance.closed && rec.manifest?.permissions.includes("http"));
	}

	enable(id: string): Promise<PluginInfo[]> {
		return this.enqueue(async () => {
			this.assertId(id);
			await this.scanInternal(false);
			const rec = this.records.get(id);
			if (!rec || !rec.manifest) throw new Error(rec?.error ?? `Plugin not found: ${id}`);
			if (rec.enabled && rec.status === "active") return this.listInfos();
			rec.enabled = true;
			rec.epoch += 1;
			await this.activateRecord(rec);
			await this.persistEnabled();
			this.broadcastLifecycle("enabled", id);
			return this.listInfos();
		});
	}

	disable(id: string): Promise<PluginInfo[]> {
		return this.enqueue(async () => {
			this.assertId(id);
			await this.scanInternal(false);
			const rec = this.records.get(id);
			if (!rec) throw new Error(`Plugin not found: ${id}`);
			rec.enabled = false;
			rec.epoch += 1;
			if (rec.instance) {
				await rec.instance.dispose();
				rec.instance = null;
			}
			this.hooks.disposeAll(id);
			rec.status = rec.manifest ? "disabled" : "error";
			await this.persistEnabled();
			this.broadcastLifecycle("disabled", id);
			return this.listInfos();
		});
	}

	reload(id: string): Promise<PluginInfo[]> {
		return this.enqueue(async () => {
			this.assertId(id);
			const prev = this.records.get(id);
			if (prev?.instance) {
				await prev.instance.dispose();
				prev.instance = null;
			}
			this.hooks.disposeAll(id);
			if (prev) {
				prev.epoch += 1;
				prev.status = "disabled";
			}
			// 清缓存后重扫，再以递增后的 epoch 激活
			const wasEnabled = prev?.enabled ?? false;
			await this.scanInternal(false);
			const rec = this.records.get(id);
			if (!rec) throw new Error(`Plugin not found: ${id}`);
			rec.enabled = wasEnabled;
			if (wasEnabled) {
				await this.activateRecord(rec);
				this.broadcastLifecycle("reloaded", id);
			}
			return this.listInfos();
		});
	}

	/** 安装：把外部目录（含 manifest.json）复制进 pluginsDir，保持 opt-in 未启用。 */
	installFromDir(sourceDir: string): Promise<PluginInfo[]> {
		return this.enqueue(async () => {
			const raw = JSON.parse(await readFile(join(sourceDir, "manifest.json"), "utf8"));
			const manifest = validateManifest(raw, raw?.id ?? "");
			const target = resolve(join(this.pluginsDir, manifest.id));
			const resolvedSource = resolve(sourceDir);
			const rel = relative(resolvedSource, target);
			if (resolvedSource === target || (!rel.startsWith("..") && !isAbsolute(rel))) {
				throw new Error(`Cannot install plugin from overlapping directory: ${resolvedSource}`);
			}
			const relReverse = relative(target, resolvedSource);
			if (relReverse === "" || (!relReverse.startsWith("..") && !isAbsolute(relReverse))) {
				throw new Error(`Install source must not be inside install target: ${resolvedSource}`);
			}
			const relPluginsDir = relative(resolve(this.pluginsDir), resolvedSource);
			if (relPluginsDir === "" || (!relPluginsDir.startsWith("..") && !isAbsolute(relPluginsDir))) {
				throw new Error("Install source must be outside pluginsDir");
			}
			if (this.records.get(manifest.id)?.instance) {
				throw new Error(`Plugin "${manifest.id}" is active; disable it before reinstalling`);
			}
			await mkdir(target, { recursive: true });
			await cp(resolvedSource, target, { recursive: true });
			await this.scanInternal(false);
			this.broadcastLifecycle("installed", manifest.id);
			return this.listInfos();
		});
	}

	/** 清除插件持久化 KV 数据；运行中（active）插件拒绝清除，需先 disable。 */
	clearPluginData(id: string): Promise<void> {
		return this.enqueue(async () => {
			this.assertId(id);
			const rec = this.records.get(id);
			if (rec?.status === "active" || rec?.instance) {
				throw new Error("Disable the plugin before clearing its data");
			}
			await this.storage.clear(id);
		});
	}

	remove(id: string): Promise<PluginInfo[]> {
		return this.enqueue(async () => {
			this.assertId(id);
			const rec = this.records.get(id);
			if (rec) rec.enabled = false;
			if (rec?.instance) {
				await rec.instance.dispose();
				rec.instance = null;
			}
			this.hooks.disposeAll(id);
			this.sessionBridge.disposePlugin(id);
			this.records.delete(id);
			await rm(join(this.pluginsDir, id), { recursive: true, force: true });
			// 注意：保留 plugin-data/<id> 业务数据，符合设计
			await this.persistEnabled();
			this.broadcastLifecycle("removed", id);
			return this.listInfos();
		});
	}

	/** 应用退出前调用：在 MCP/WS 关闭之前逆序清理所有插件实例。 */
	async disposeAll(): Promise<void> {
		const list = [...this.records.values()];
		this.records.clear();
		this.hooks.disposeAll();
		this.sessionBridge.disposeAll();
		await Promise.allSettled(list.map(async (rec) => {
			if (rec.instance) await rec.instance.dispose();
		}));
	}

	async getClientModulePath(id: string): Promise<{ path: string; epoch: number } | null> {
		if (!PLUGIN_ID_PATTERN.test(id)) return null;
		const rec = this.records.get(id);
		if (!rec || !rec.enabled || rec.status !== "active" || !rec.hasClient) return null;
		try {
			const real = await resolvePluginEntry(rec.dir, "client.mjs");
			return { path: real, epoch: rec.epoch };
		} catch {
			return null;
		}
	}

	/** 供 Vitest 注入假 server 激活模块或测试会话桥。 */
	protected async importServerModule(entryPath: string, epoch: number): Promise<ServerPlugin> {
		const url = `${pathToFileURL(entryPath).href}?e=${epoch}`;
		const mod = await import(url);
		const candidate = mod.default ?? mod.plugin ?? mod;
		if (typeof candidate === "function") return { activate: candidate };
		if (candidate && typeof candidate.activate === "function") return candidate as ServerPlugin;
		throw new Error("Plugin server entry must export a ServerPlugin (default export { activate } or function)");
	}

	private async activateRecord(rec: PluginRecordType): Promise<void> {
		const id = rec.manifest!.id;
		if (rec.instance && !rec.instance.closed) return;
		rec.error = undefined;
		if (!rec.hasServer) {
			// 纯前端插件：服务端无 server.mjs，标记 active 供 client.mjs 加载
			rec.status = "active";
			return;
		}
		rec.status = "loading";
		const instance = new PluginInstance(id, rec.epoch);
		rec.instance = instance;
		try {
			const entryPath = await resolvePluginEntry(rec.dir, "server.mjs");
			const plugin = await this.importServerModule(entryPath, rec.epoch);
			const deps: FacadeDeps = {
				sessionBridge: this.sessionBridge,
				hooks: this.hooks,
				storage: this.storage,
				eventBus: this.opts.eventBus,
				publishPluginEvent: (pid, epoch, type, payload) => {
					this.opts.eventBus.publish({ channel: "plugin", pluginId: pid, epoch, type, payload });
				},
			};
			const host = createPluginHostFacade(rec.manifest!, instance, deps);
			const timeoutMs = this.opts.activateTimeoutMs ?? 15000;
			let timer: ReturnType<typeof setTimeout> | undefined;
			try {
				await Promise.race([
					Promise.resolve(plugin.activate(host)),
					new Promise<never>((_, reject) => {
						timer = setTimeout(() => reject(new Error(`Plugin activate timed out after ${timeoutMs}ms`)), timeoutMs);
					}),
				]);
			} finally {
				if (timer) clearTimeout(timer);
			}
			if (instance.closed) {
				await instance.dispose().catch(() => {});
				this.hooks.disposeAll(id);
				if (rec.instance === instance) rec.instance = null;
				return;
			}
			rec.status = "active";
		} catch (err) {
			await instance.dispose().catch(() => {});
			this.hooks.disposeAll(id);
			if (rec.instance === instance) rec.instance = null;
			rec.status = "error";
			rec.error = err instanceof Error ? err.message : String(err);
			(this.opts.logger ?? console).warn(`[plugins] failed to activate ${id}: ${rec.error}`);
		}
	}

	private async persistEnabled(): Promise<void> {
		const enabled = [...this.records.entries()].filter(([, r]) => r.enabled).map(([id]) => id);
		await this.stateFile.write({ enabled });
	}

	private broadcastLifecycle(action: string, _id: string): void {
		this.opts.eventBus.publish({
			channel: "plugin",
			pluginId: "*",
			epoch: 0,
			type: "lifecycle",
			payload: { action },
		});
	}

	private assertId(id: string): void {
		if (!PLUGIN_ID_PATTERN.test(id)) throw new Error(`Invalid plugin id: ${id}`);
	}
}

type PluginRecordType = InstalledRecord;

async function fileExistsInside(dir: string, relPath: string): Promise<boolean> {
	try {
		await resolvePluginEntry(dir, relPath);
		return true;
	} catch {
		return false;
	}
}

/** 防目录遍历工具：校验子路径解析后仍在 root 内。 */
export function isPathInside(root: string, target: string): boolean {
	const rel = relative(resolve(root), resolve(target));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}
