import { readdir, readFile, writeFile, rename, mkdir, rm, cp } from "node:fs/promises";
import { watch as fsWatch, type FSWatcher } from "node:fs";
import { join, relative, resolve, isAbsolute, basename } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginManifest, PluginInfo, PluginStatus } from "@app/protocol";
import { PLUGIN_ID_PATTERN } from "@app/protocol";
import { openMemoryDatabase } from "../../infra/db/database.js";
import type { ServerPlugin } from "@app/plugin-sdk";
import type { EventBus } from "../../infra/events.js";
import { JsonFile } from "./json-file.js";
import { PipelineBus } from "./pipeline.js";
import { ServiceBus } from "./service-bus.js";
import { MiddlewareBridge } from "./bridges/middleware.bridge.js";
import { createCustomEventHub } from "./bridges/events.bridge.js";
import { setSessionProfilePatchHook } from "../tools/session-toolset.js";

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
import { TelemetryService } from "./platform/telemetry.js";
import { OutboxService } from "./platform/outbox.js";
import { CapabilityRegistry } from "./platform/capabilities.js";
import { PolicyAuditService } from "./platform/policy.js";
import { JobService } from "./platform/jobs.js";
import { SecretsService } from "./platform/secrets.js";
import { BlobStore } from "./platform/blobs.js";
import { DocumentDataService } from "./platform/data.js";
import { ModelDirectService } from "./platform/models.js";
import { SessionDriver } from "./platform/sessions.js";
import type { AppDatabase } from "../../infra/db/database.js";
import { PluginLocaleService } from "./locales.js";
import { assessPluginTrust, checkDeclaredNodeImports, computePermissionDiff, toPluginTrustInfo } from "./platform/trust.js";

interface InstalledRecord {
	dir: string;
	manifest: PluginManifest | null;
	manifestError?: string;
	enabled: boolean;
	status: PluginStatus;
	epoch: number;
	error?: string;
	trust?: PluginInfo["trust"];
	hasServer: boolean;
	hasClient: boolean;
	instance: PluginInstance | null;
	tools: string[];
	/** 因强依赖插件被停用而级联停用（对方恢复启用时可自动恢复） */
	cascadeDisabled?: boolean;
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
	readonly pipeline: PipelineBus;
	readonly services = new ServiceBus();
	readonly locales: PluginLocaleService;
	/** 当前界面语言偏好（由 start-app 注入 settings.locale getter；默认 system） */
	getLocalePreference: (() => string) | undefined;
	readonly middleware = new MiddlewareBridge();
	readonly customHub = createCustomEventHub();
	readonly telemetry = new TelemetryService();
	readonly outbox?: OutboxService;
	readonly capabilities = new CapabilityRegistry();
	readonly policy: PolicyAuditService;
	readonly jobs: JobService;
	readonly secrets: SecretsService;
	readonly blobs: BlobStore;
	readonly data: DocumentDataService;
	readonly models?: ModelDirectService;
	sessions?: SessionDriver;
	private readonly records = new Map<string, InstalledRecord>();
	private readonly stateFile: JsonFile<{ enabled: string[] }>;
	private queue: Promise<unknown> = Promise.resolve();
	private initialized = false;
	private watchers = new Map<string, FSWatcher>();
	private watchTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private watchEnabled = true;
	/** 热补丁会话（不写入磁盘） */
	private readonly hotPatches = new Map<string, PluginInstance>();
	private hotPatchSeq = 0;

	constructor(
		private readonly opts: {
			dataDir: string;
			pluginsDir?: string;
			eventBus: EventBus;
			logger?: PluginLoggerLike;
			activateTimeoutMs?: number;
			/** 默认 true：监听已启用插件源码文件变动自动热重载 */
			watch?: boolean;
			/** Platform 2.0 组合根注入 */
			db?: AppDatabase;
			chat?: import("../chat/runtime.js").ChatRuntime;
			conversations?: import("../conversations/service.js").ConversationsService;
			workspaces?: import("../workspaces/service.js").WorkspaceService;
			magpie?: import("../magpie/service.js").MagpieService;
		},
	) {
		this.locales = new PluginLocaleService(() => [...this.records.values()].map((r) => ({ id: r.manifest?.id ?? "", dir: r.dir, enabled: r.enabled, manifest: r.manifest })));
		this.dataDir = opts.dataDir;
		this.pluginsDir = opts.pluginsDir ? resolve(opts.pluginsDir) : join(opts.dataDir, "plugins");
		this.storage = new PluginStorage(join(opts.dataDir, "plugin-data"), (p, fb) => new JsonFile(p, fb));
		this.hooks = createHookRegistry();
		this.sessionBridge = new SessionBridge();
		this.pipeline = new PipelineBus(opts.logger ?? console);
		this.pipeline.onHookExecuted = (pluginId, point, ms, ok, err, timedOut) => this.telemetry.record(pluginId, `hook:${point}`, ms, ok, { ...(err !== undefined ? { error: err } : {}), ...(timedOut !== undefined ? { timeout: timedOut } : {}) });
		this.sessionBridge.setPipelineBus(this.pipeline);
		setSessionProfilePatchHook((plugins) => this.sessionBridge.applyProfilePatches(plugins));
		this.watchEnabled = opts.watch ?? true;
		this.stateFile = new JsonFile(join(opts.dataDir, "plugins-state.json"), { enabled: [] });
		const db = opts.db ?? getSharedFallbackDb();
		this.jobs = new JobService(db);
		this.secrets = new SecretsService(db, opts.dataDir, (pid, summary, data) => { void this.policy.audit(pid, "secret", summary, data); });
		this.blobs = new BlobStore(join(opts.dataDir, "plugin-data"));
		this.data = new DocumentDataService(db);
		this.outbox = new OutboxService(db);
		this.policy = new PolicyAuditService({ db, eventBus: opts.eventBus });
		if (opts.magpie) this.models = new ModelDirectService(opts.magpie);
		if (opts.chat && opts.conversations && opts.workspaces) {
			this.sessions = new SessionDriver({ chat: opts.chat, conversations: opts.conversations, workspaces: opts.workspaces, eventBus: opts.eventBus });
		}
	}

	/** 在组合根完成 ChatRuntime 构造后注入会话驱动依赖。 */
	attachRuntime(deps: { chat: import("../chat/runtime.js").ChatRuntime; conversations: import("../conversations/service.js").ConversationsService; workspaces: import("../workspaces/service.js").WorkspaceService }): void {
		if (!this.sessions) this.sessions = new SessionDriver({ ...deps, eventBus: this.opts.eventBus });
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
		const sorted = this.topoSort([...this.records.values()].filter((r) => r.enabled && r.manifest));
		for (const rec of sorted) {
			if (rec.enabled && rec.manifest && !rec.instance) {
				await this.activateRecord(rec);
			}
		}
	}

	/** 拓扑排序：强/可选依赖与 loadAfter 先加载，loadBefore 后加载；有环时保留剩余声明顺序不抛死锁。 */
	private topoSort(list: InstalledRecord[]): InstalledRecord[] {
		const byId = new Map(list.map((r) => [r.manifest!.id, r]));
		const visited = new Set<string>();
		const out: InstalledRecord[] = [];
		const visit = (rec: InstalledRecord, stack: Set<string>) => {
			const id = rec.manifest!.id;
			if (visited.has(id)) return;
			if (stack.has(id)) return; // 环安全降级
			stack.add(id);
			const m = rec.manifest!;
			const deps = [
				...Object.keys(m.dependencies ?? {}),
				...Object.keys(m.optionalDependencies ?? {}),
				...(m.loadAfter ?? []),
			];
			for (const dep of deps) {
				const target = byId.get(dep);
				if (target) visit(target, stack);
			}
			stack.delete(id);
			visited.add(id);
			out.push(rec);
		};
		for (const rec of list) visit(rec, new Set());
		// loadBefore 提示：把排在目标后面的提前（仅在同层移动）
		for (const rec of list) {
			for (const beforeId of rec.manifest?.loadBefore ?? []) {
				const from = out.findIndex((r) => r.manifest!.id === rec.manifest!.id);
				const to = out.findIndex((r) => r.manifest!.id === beforeId);
				if (from >= 0 && to >= 0 && from > to) {
					const [item] = out.splice(from, 1);
					out.splice(to, 0, item!);
				}
			}
		}
		return out;
	}

	private computeDepth(id: string, seen = new Set<string>()): number {
		if (seen.has(id)) return 0;
		seen.add(id);
		const m = this.records.get(id)?.manifest;
		if (!m) return 0;
		let d = 0;
		for (const dep of [...Object.keys(m.dependencies ?? {}), ...(m.loadAfter ?? [])]) {
			d = Math.max(d, 1 + this.computeDepth(dep, seen));
		}
		return d;
	}

	/** 强依赖检查：缺依赖返回缺失 id 列表 */
	private missingHardDeps(manifest: PluginManifest): string[] {
		return Object.keys(manifest.dependencies ?? {}).filter((dep) => {
			const r = this.records.get(dep);
			return !(r && r.enabled && r.manifest && (r.status === "active" || !r.hasServer || r.instance));
		});
	}

	private syncWatcher(id: string): void {
		if (!this.watchEnabled) return;
		const rec = this.records.get(id);
		const shouldWatch = Boolean(rec && rec.enabled && rec.manifest);
		const existing = this.watchers.get(id);
		if (!shouldWatch) {
			if (existing) {
				try { existing.close(); } catch { /* ignore */ }
				this.watchers.delete(id);
			}
			return;
		}
		if (existing) return;
		try {
			const watcher = fsWatch(rec!.dir, { persistent: false }, (_evt, filename) => {
				const f = filename ? String(basename(String(filename))) : "";
				if (f && !["server.mjs", "client.mjs", "manifest.json"].includes(f) && !f.endsWith(".mjs")) return;
				if (this.watchTimers.has(id)) clearTimeout(this.watchTimers.get(id)!);
				this.watchTimers.set(
					id,
					setTimeout(() => {
						this.watchTimers.delete(id);
						const cur = this.records.get(id);
						if (cur?.enabled) void this.reload(id).catch((err) => this.opts.logger?.warn(`[plugins] watch reload failed ${id}`, err));
					}, 300),
				);
			});
			watcher.on("error", () => {});
			this.watchers.set(id, watcher);
		} catch {
			// 文件系统不支持 watch 时静默降级为手动重载
		}
	}

	private async reconcile(enabledIds: string[]): Promise<void> {
		const entries = (await readdir(this.pluginsDir, { withFileTypes: true })).filter(
			(e) => !e.name.startsWith(".staging-") && !e.name.startsWith(".backup-"),
		);
		const seen = new Set<string>();
		for (const entry of entries) {
			if (!entry.isDirectory() || !PLUGIN_ID_PATTERN.test(entry.name)) continue;
			seen.add(entry.name);
			const dir = join(this.pluginsDir, entry.name);
			const prev = this.records.get(entry.name);
			// 内存中已级联停用的插件（cascadeDisabled=true）不被磁盘旧 enabled 状态意外复活
			const enabled = enabledIds.includes(entry.name) && !(prev?.cascadeDisabled && !prev.enabled);
			const loaded = await this.loadRecordMeta(entry.name, dir);
			if (prev && prev.instance && prev.status === "active" && prev.enabled === enabled && JSON.stringify(prev.manifest) === JSON.stringify(loaded.manifest)) {
				// 配置未变，保持现有活跃实例
				prev.hasServer = loaded.hasServer;
				prev.hasClient = loaded.hasClient;
				continue;
			}
			if (prev?.instance) {
				await prev.instance.dispose();
				this.cleanupBridgesFor(entry.name);
			}
			const prevCascade = prev?.cascadeDisabled && !enabled;
			this.records.set(entry.name, {
				...loaded,
				enabled,
				status: loaded.manifest ? "disabled" : "error",
				epoch: prev ? prev.epoch + (prev.instance ? 1 : 0) : 0,
				instance: null,
				error: loaded.manifestError,
				...(prevCascade ? { cascadeDisabled: true } : {}),
			});
		}
		for (const id of [...this.records.keys()]) {
			if (!seen.has(id)) {
				const rec = this.records.get(id)!;
				if (rec.instance) await rec.instance.dispose();
				this.cleanupBridgesFor(id);
				this.records.delete(id);
			}
		}
	}

	private async loadRecordMeta(id: string, dir: string): Promise<Pick<InstalledRecord, "dir" | "manifest" | "manifestError" | "hasServer" | "hasClient" | "tools" | "trust">> {
		let manifest: PluginManifest | null = null;
		let manifestError: string | undefined;
		let trust: PluginInfo["trust"];
		try {
			const raw = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
			manifest = validateManifest(raw, id);
			trust = toPluginTrustInfo(assessPluginTrust(dir, manifest));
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
			...(trust ? { trust } : {}),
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
				dependents: [...this.records.entries()]
					.filter(([, other]) => other.manifest?.dependencies?.[id] !== undefined)
					.map(([otherId]) => otherId),
				...(r.cascadeDisabled ? { cascadeDisabled: true } : {}),
				...(r.trust ? { trust: r.trust } : {}),
				...(this.hotPatches.has(id) ? { runtimeHooks: this.hotPatches.get(id) ? 1 : 0 } : {}),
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
			// 若开启某插件前它依赖的上游处于 cascadeDisabled 状态，先把上游补齐启用
			const missing = this.missingHardDeps(this.records.get(id)?.manifest ?? ({} as PluginManifest));
			for (const depId of missing) {
				const depRec = this.records.get(depId);
				if (depRec?.manifest && (depRec.cascadeDisabled || !depRec.enabled)) {
					await this.enableInternal(depId);
				}
			}
			await this.enableInternal(id);
			// 级联恢复：因其他依赖被级联停用的插件，若所有强依赖现已满足则自动恢复
			for (const rec of [...this.records.values()]) {
				if (rec.cascadeDisabled && rec.manifest && this.missingHardDeps(rec.manifest).length === 0) {
					await this.enableInternal(rec.manifest.id);
				}
			}
			await this.persistEnabled();
			this.broadcastLifecycle("enabled", id);
			return this.listInfos();
		});
	}

	private async enableInternal(id: string): Promise<void> {
		const rec = this.records.get(id);
		if (!rec || !rec.manifest) throw new Error(rec?.error ?? `Plugin not found: ${id}`);
		const stillMissing = this.missingHardDeps(rec.manifest).filter((d) => d !== id);
		if (stillMissing.length > 0) {
			throw new Error(`Plugin "${id}" requires active dependencies: ${stillMissing.join(", ")}`);
		}
		rec.cascadeDisabled = false;
		if (rec.enabled && rec.status === "active") return;
		rec.enabled = true;
		rec.epoch += 1;
		await this.activateRecord(rec);
		this.syncWatcher(id);
		await this.persistEnabled();
	}

	disable(id: string): Promise<PluginInfo[]> {
		return this.enqueue(async () => {
			this.assertId(id);
			await this.scanInternal(false);
			const rec = this.records.get(id);
			if (!rec) throw new Error(`Plugin not found: ${id}`);
			await this.disableCascade(id, false);
			await this.persistEnabled();
			this.broadcastLifecycle("disabled", id);
			return this.listInfos();
		});
	}

	private async disableCascade(id: string, cascade: boolean): Promise<void> {
		const rec = this.records.get(id);
		if (!rec) return;
		// 先停掉所有强依赖本插件的已启用下游
		for (const [otherId, other] of this.records.entries()) {
			if (otherId !== id && other.enabled && other.manifest?.dependencies?.[id] !== undefined) {
				await this.disableCascade(otherId, true);
			}
		}
		rec.enabled = false;
		if (cascade) rec.cascadeDisabled = true;
		rec.epoch += 1;
		if (rec.instance) {
			await rec.instance.dispose();
			rec.instance = null;
		}
		await this.disposeHotPatches(id);
		this.pipeline.disposePlugin(id);
		this.services.disposePlugin(id);
		this.capabilities.disposePlugin(id);
		this.outbox?.disposePlugin(id);
		this.policy.disposePlugin(id);
		this.jobs.disposePlugin(id);
		this.telemetry.disposePlugin(id);
		this.middleware.disposeAll(id);
		this.hooks.disposeAll(id);
		this.sessionBridge.disposePlugin(id);
		this.syncWatcher(id);
		rec.status = rec.manifest ? "disabled" : "error";
		if (cascade) this.broadcastLifecycle("cascade-disabled", id);
	}

	reload(id: string): Promise<PluginInfo[]> {
		return this.enqueue(async () => {
			this.assertId(id);
			const wasEnabled = this.records.get(id)?.enabled ?? false;
			await this.reloadInternal(id, wasEnabled);
			return this.listInfos();
		});
	}

	/** 安装：把外部目录（含 manifest.json）复制进 pluginsDir，保持 opt-in 未启用。 */
	installFromDir(sourceDir: string, opts?: { allowPermissionChange?: boolean }): Promise<PluginInfo[]> {
		return this.enqueue(async () => {
			const raw = JSON.parse(await readFile(join(sourceDir, "manifest.json"), "utf8"));
			const manifest = validateManifest(raw, raw?.id ?? "");
			// 权限扩大审查：覆盖升级时若新增权限 / Node 模块声明且未显式确认，拒绝并抛出带 diff 的 409 错误
			const prevManifest = this.records.get(manifest.id)?.manifest ?? await this.readExistingManifestIfAny(manifest.id);
			const diff = computePermissionDiff(prevManifest, manifest);
			if (prevManifest && diff.length > 0 && opts?.allowPermissionChange !== true) {
				const err = new Error(`Plugin permission escalation requires confirmation: ${diff.join(", ")}`) as Error & { status?: number; code?: string; diff?: string[] };
				err.status = 409;
				err.code = "PERMISSION_ESCALATION";
				err.diff = diff;
				throw err;
			}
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
			// 先复制到临时目录再原子替换：若目标已存在（覆盖升级），先移到备份目录，复制失败可回滚
			const staging = resolve(this.pluginsDir, `.staging-${manifest.id}-${Date.now()}`);
			await mkdir(staging, { recursive: true });
			await cp(resolvedSource, staging, { recursive: true });
			const backupDir = resolve(this.pluginsDir, `.backup-${manifest.id}-${Date.now()}`);
			let movedOld = false;
			try {
				await rename(target, backupDir);
				movedOld = true;
			} catch {
				// target 不存在
			}
			try {
				await rename(staging, target);
			} catch (err) {
				if (movedOld) await rename(backupDir, target).catch(() => {});
				await rm(staging, { recursive: true, force: true }).catch(() => {});
				throw err;
			}
			if (movedOld) await rm(backupDir, { recursive: true, force: true }).catch(() => {});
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
			await this.disableCascade(id, false).catch(() => {});
			const rec = this.records.get(id);
			await this.disposeHotPatches(id);
			const existingWatcher = this.watchers.get(id);
			if (existingWatcher) {
				try { existingWatcher.close(); } catch { /* ignore */ }
				this.watchers.delete(id);
			}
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

	/**
	 * 在线源码热改（write_code）：写入目标插件目录中的指定文本文件（仅允许 .mjs / .json / .js / .css），
	 * 写入前备份原文件；若目标插件已启用则立即热重载，加载失败自动回滚备份并再次加载旧版本。
	 */
	writePluginFiles(pluginId: string, files: Record<string, string>): Promise<PluginInfo[]> {
		return this.enqueue(async () => {
			this.assertId(pluginId);
			if (!files || typeof files !== "object" || Object.keys(files).length === 0) {
				throw new Error("files must be a non-empty object of { relativePath: content }");
			}
			const dir = resolve(this.pluginsDir, pluginId);
			const backups: Array<{ path: string; bak: string | null }> = [];
			try {
				for (const [rel, content] of Object.entries(files)) {
					const norm = rel.replace(/\\/g, "/");
					if (norm.startsWith("/") || norm.includes("..") || norm.includes("\0")) throw new Error(`Unsafe file path: ${rel}`);
					if (!/\.(mjs|js|json|css|txt|md)$/.test(norm)) throw new Error(`Disallowed plugin file extension: ${rel}`);
					if (typeof content !== "string" || Buffer.byteLength(content, "utf8") > 2 * 1024 * 1024) {
						throw new Error(`Invalid or oversized file content for ${rel}`);
					}
					const full = resolve(dir, norm);
					if (!isPathInside(dir, full)) throw new Error(`Path escapes plugin directory: ${rel}`);
					await mkdir(resolve(full, ".."), { recursive: true });
					let bak: string | null = null;
					try {
						const existing = await readFile(full, "utf8");
						bak = `${full}.bak-${Date.now()}`;
						await writeFile(bak, existing, "utf8");
					} catch {
						bak = null;
					}
					await writeFile(full, content, "utf8");
					backups.push({ path: full, bak });
				}
				await this.scanInternal(false);
				const rec = this.records.get(pluginId);
				if (rec?.enabled) {
					const prevEnabled = rec.enabled;
					rec.enabled = false;
					await this.reloadInternal(pluginId, prevEnabled);
					const after = this.records.get(pluginId);
					if (after && after.status === "error") {
						throw new Error(after.error || "Reload failed after write");
					}
				}
			} catch (err) {
				// 回滚所有已写入文件
				for (const b of backups.reverse()) {
					if (b.bak) {
						await rename(b.bak, b.path).catch(async () => {
							const text = await readFile(b.bak!, "utf8").catch(() => "");
							await writeFile(b.path, text, "utf8").catch(() => {});
						});
					} else {
						await rm(b.path, { force: true }).catch(() => {});
					}
				}
				await this.scanInternal(false).catch(() => {});
				const rec = this.records.get(pluginId);
				if (rec?.enabled) {
					await this.reloadInternal(pluginId, true).catch(() => {});
				}
				throw err;
			} finally {
				for (const b of backups) {
					if (b.bak) await rm(b.bak, { force: true }).catch(() => {});
				}
			}
			this.broadcastLifecycle("written", pluginId);
			return this.listInfos();
		});
	}

	/** 在线热补丁（hot_patch）：编译一段 JS 钩子函数并立即挂到管线，无需落盘，dispose 时全清。 */
	applyHotPatch(
		pluginId: string,
		patches: Array<{ point: string; code: string; kind?: "waterfall" | "bail" | "around"; priority?: number }>,
	): Promise<{ applied: number }> {
		return this.enqueue(async () => {
			this.assertId(pluginId);
			if (!Array.isArray(patches) || patches.length === 0) throw new Error("patches must be a non-empty array");
			const inst = new PluginInstance(pluginId, -1 - ++this.hotPatchSeq);
			try {
				const host = createPluginHostFacade(
					{
						id: pluginId,
						name: `HotPatch:${pluginId}`,
						version: "0.0.0",
						permissions: ["pipeline"],
					},
					inst,
					this.facadeDeps(),
				);
				const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as new (...args: string[]) => (...a: unknown[]) => Promise<unknown>;
				for (const p of patches) {
					if (typeof p.code !== "string" || !p.code.trim()) throw new Error("hot_patch code must be a non-empty string");
					// AsyncFunction 原生支持函数体内使用 await，按源码原样编译（不额外包裹转义）
					const fn = new AsyncFunction("value", "next", "ctx", p.code);
					const kind = p.kind ?? "waterfall";
					if (!host.pipeline) throw new Error("pipeline unavailable");
					if (kind === "bail") host.pipeline.bail(p.point, (v: unknown, ctx: unknown) => fn(v, undefined, ctx), { priority: p.priority });
					else if (kind === "around") {
						host.pipeline.around(p.point, (value: unknown, next: (v?: unknown) => Promise<unknown>, ctx: unknown) =>
							Promise.resolve(fn(value, next, ctx)),
						{ priority: p.priority });
					} else host.pipeline.on(p.point, (v: unknown, ctx: unknown) => fn(v, undefined, ctx), { priority: p.priority });
				}
				await this.disposeHotPatches(pluginId);
				this.hotPatches.set(pluginId, inst);
				this.broadcastLifecycle("hot-patched", pluginId);
				return { applied: patches.length };
			} catch (err) {
				await inst.dispose().catch(() => {});
				throw err;
			}
		});
	}

	clearHotPatches(pluginId: string): Promise<void> {
		return this.enqueue(async () => {
			await this.disposeHotPatches(pluginId);
			this.broadcastLifecycle("hot-patch-cleared", pluginId);
		});
	}

	private async disposeHotPatches(pluginId: string): Promise<void> {
		const inst = this.hotPatches.get(pluginId);
		if (!inst) return;
		this.hotPatches.delete(pluginId);
		await inst.dispose().catch(() => {});
	}

	private async reloadInternal(id: string, enableAfter: boolean): Promise<void> {
		this.telemetry.incReload(id);
		const prev = this.records.get(id);
		if (prev?.instance) {
			await prev.instance.dispose();
			prev.instance = null;
		}
		await this.disposeHotPatches(id);
		this.jobs.disposePlugin(id);
		this.capabilities.disposePlugin(id);
		this.outbox?.disposePlugin(id);
		this.policy.disposePlugin(id);
		this.hooks.disposeAll(id);
		this.pipeline.disposePlugin(id);
		this.services.disposePlugin(id);
		this.middleware.disposeAll(id);
		this.sessionBridge.disposePlugin(id);
		if (prev) {
			prev.epoch += 1;
			prev.status = "disabled";
		}
		await this.scanInternal(false);
		const rec = this.records.get(id);
		if (!rec) throw new Error(`Plugin not found: ${id}`);
		rec.enabled = enableAfter;
		if (enableAfter) {
			await this.activateRecord(rec);
			this.broadcastLifecycle("reloaded", id);
		}
	}

	private async readExistingManifestIfAny(id: string): Promise<PluginManifest | null> {
		try {
			return validateManifest(JSON.parse(await readFile(join(this.pluginsDir, id, "manifest.json"), "utf8")), id);
		} catch {
			return null;
		}
	}

	private facadeDeps(): FacadeDeps {
		return {
			sessionBridge: this.sessionBridge,
			hooks: this.hooks,
			storage: this.storage,
			eventBus: this.opts.eventBus,
			pipeline: this.pipeline,
			services: this.services,
			middleware: this.middleware,
			customHub: this.customHub,
			getDepth: (id) => this.computeDepth(id),
			writePluginFiles: (pid, files) => this.writePluginFiles(pid, files),
			sessions: this.sessions,
			models: this.models,
			jobs: this.jobs,
			secrets: this.secrets,
			blobs: this.blobs,
			data: this.data,
			policy: this.policy,
			telemetry: this.telemetry,
			capabilities: this.capabilities,
			outbox: this.outbox,
			locales: this.locales,
			getLocalePreference: () => this.getLocalePreference?.() ?? "system",
			publishPluginEvent: (pid, epoch, type, payload) => {
				this.opts.eventBus.publish({ channel: "plugin", pluginId: pid, epoch, type, payload });
			},
		};
	}

	/** 应用退出前调用：在 MCP/WS 关闭之前逆序清理所有插件实例。 */
	async disposeAll(): Promise<void> {
		for (const w of this.watchers.values()) {
			try { w.close(); } catch { /* ignore */ }
		}
		this.watchers.clear();
		for (const t of this.watchTimers.values()) clearTimeout(t);
		this.watchTimers.clear();
		for (const id of [...this.hotPatches.keys()]) await this.disposeHotPatches(id);
		const list = [...this.records.values()];
		this.records.clear();
		this.hooks.disposeAll();
		this.sessionBridge.disposeAll();
		this.middleware.disposeAll();
		this.services.clear();
		this.capabilities.disposePlugin("__all__");
		this.outbox?.disposeAll();
		this.policy.disposeAll();
		this.jobs.disposeAll();
		this.sessions?.dispose();
		this.pipeline.clear();
		setSessionProfilePatchHook(null);
		await Promise.allSettled(list.map(async (rec) => {
			if (rec.instance) await rec.instance.dispose();
			this.pipeline.disposePlugin(rec.manifest?.id ?? "");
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

	private cleanupBridgesFor(id: string): void {
		this.hooks.disposeAll(id);
		this.pipeline.disposePlugin(id);
		this.services.disposePlugin(id);
		this.capabilities.disposePlugin(id);
		this.outbox?.disposePlugin(id);
		this.policy.disposePlugin(id);
		this.jobs.disposePlugin(id);
		this.telemetry.disposePlugin(id);
		this.middleware.disposeAll(id);
		this.sessionBridge.disposePlugin(id);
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
			checkDeclaredNodeImports(rec.dir, rec.manifest!);
			const plugin = await this.importServerModule(entryPath, rec.epoch);
			const host = createPluginHostFacade(rec.manifest!, instance, this.facadeDeps());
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
				this.cleanupBridgesFor(id);
				if (rec.instance === instance) rec.instance = null;
				return;
			}
			rec.status = "active";
			this.syncWatcher(id);
		} catch (err) {
			await instance.dispose().catch(() => {});
			this.cleanupBridgesFor(id);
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

let sharedFallbackDb: AppDatabase | null = null;
function getSharedFallbackDb(): AppDatabase {
	if (!sharedFallbackDb) sharedFallbackDb = openMemoryDatabase();
	return sharedFallbackDb;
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
