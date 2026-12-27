import type { ClientHost, ClientPlugin, DisposeFn, PluginManifest } from "@app/plugin-sdk";
import type { PluginInfo, PluginSlotName } from "@app/protocol";
import { createElement } from "react";
import { registerPluginSlot } from "./client-registry";
import { PluginErrorBoundary, PluginMountHost } from "./PluginSlotHost";
import { getPluginContextSnapshot, subscribePluginContext } from "./context";
import {
	getSlashCommand,
	listMentionProviders,
	registerMentionProvider,
	registerSlashCommand,
	normalizeSlashCommandName,
} from "../features/chat/composer-registry";

export type NotifyFn = (text: string, kind?: "ok" | "error" | "info") => void;

export interface ClientInstanceHandle {
	readonly epoch: number;
	readonly status: "active" | "error";
	readonly error?: string;
	dispose(): Promise<void>;
}

interface InstanceRecord {
	readonly pluginId: string;
	instanceId: number;
	epoch: number;
	controller: AbortController;
	closed: boolean;
	disposers: Array<() => void | Promise<void>>;
	cleaned: Promise<void> | null;
	plugin: ClientPlugin | null;
}

/**
 * 前端插件宿主运行时：
 * - 每个插件实例独立的 effect 收集器 + AbortController + epoch 守卫；
 * - activate 返回后若 epoch 已变或实例已被替换，立即逆序执行 cleanup；
 * - 事件分发表按 pluginId + epoch 过滤，严格隔离不同版本实例的事件回调。
 */
export class ClientRuntime {
	private readonly instances = new Map<string, InstanceRecord>();
	private readonly nextIds = { value: 1 };
	private readonly listeners = new Map<string, Map<string, Set<(payload: unknown) => void>>>();
	private notifyFn: NotifyFn = (text, kind) => {
		console.info(`[plugin:${kind ?? "info"}] ${text}`);
	};

	constructor(
		private readonly importer: (url: string) => Promise<unknown> = (url) => import(/* @vite-ignore */ url),
	) {}

	setNotify(fn: NotifyFn): void {
		this.notifyFn = fn;
	}

	isActive(pluginId: string, epoch: number): boolean {
		const rec = this.instances.get(pluginId);
		return Boolean(rec && rec.epoch === epoch && !rec.closed);
	}

	/** 异步激活：若期间被替换/停用/epoch 变更，自动回收迟到实例并返回 null。 */
	async activate(info: PluginInfo): Promise<ClientInstanceHandle | null> {
		const pluginId = info.id;
		const manifest = info.manifest as PluginManifest | null;
		if (!manifest || !info.hasClient) return null;
		await this.disposeInstance(pluginId);
		const instanceId = this.nextIds.value++;
		const rec: InstanceRecord = {
			pluginId,
			instanceId,
			epoch: info.epoch,
			controller: new AbortController(),
			closed: false,
			disposers: [],
			cleaned: null,
			plugin: null,
		};
		this.instances.set(pluginId, rec);

		const guard = (dispose: DisposeFn): DisposeFn => {
			let done = false;
			const run = () => {
				if (done) return;
				done = true;
				try {
					const r: unknown = dispose();
					if (r && typeof (r as Promise<void>).then === "function") {
						return (r as Promise<void>).catch(() => {});
					}
				} catch {
					// ignore
				}
				return undefined;
			};
			if (rec.closed) {
				void run();
				return () => {};
			}
			const wrapped = () => run();
			rec.disposers.push(wrapped);
			return () => {
				void run();
			};
		};

		const host = this.buildHost(manifest, rec, guard);
		try {
			const url = `/api/plugins/${encodeURIComponent(pluginId)}/client.mjs?e=${info.epoch}`;
			const mod = (await this.importer(url)) as { default?: ClientPlugin | ((h: ClientHost) => void | Promise<void>); activate?: ClientPlugin["activate"] };
			const candidate: ClientPlugin | undefined =
				typeof mod.default === "function"
					? { activate: mod.default }
					: mod.default && typeof (mod.default as ClientPlugin).activate === "function"
						? (mod.default as ClientPlugin)
						: mod.activate
							? { activate: mod.activate.bind(mod) }
							: typeof mod === "object" && typeof (mod as { activate?: unknown }).activate === "function"
								? (mod as unknown as ClientPlugin)
								: undefined;
			if (!candidate) throw new Error("client.mjs must export default { activate(host) }");
			rec.plugin = candidate;
			await candidate.activate(host);
			// 异步 activate 返回后核对 epoch / closed：不一致立即清理迟到副作用
			if (rec.closed || this.instances.get(pluginId) !== rec || rec.epoch !== info.epoch) {
				await this.cleanupRecord(rec);
				return null;
			}
			return {
				epoch: info.epoch,
				status: "active",
				dispose: () => this.disposeInstance(pluginId, instanceId),
			};
		} catch (err) {
			await this.cleanupRecord(rec);
			if (this.instances.get(pluginId) === rec) this.instances.delete(pluginId);
			const message = err instanceof Error ? err.message : String(err);
			this.notifyFn(`插件 ${manifest.name} 加载失败：${message}`, "error");
			return { epoch: info.epoch, status: "error", error: message, dispose: async () => {} };
		}
	}

	/** 前端域事件分发：仅派发给当前活跃且 epoch 匹配的实例。 */
	dispatchEvent(pluginId: string, epoch: number, type: string, payload: unknown): void {
		const rec = this.instances.get(pluginId);
		if (!rec || rec.closed || rec.epoch !== epoch) return;
		const map = this.listeners.get(pluginId);
		for (const cb of [...(map?.get(type) ?? [])]) {
			try {
				cb(payload);
			} catch (err) {
				console.warn(`[plugin] event handler failed (${pluginId}:${type})`, err);
			}
		}
	}

	/** 生命周期失效信号触发：回收指定插件（或全部）的前端实例。 */
	async deactivate(pluginId: string): Promise<void> {
		await this.disposeInstance(pluginId);
	}

	async disposeAll(): Promise<void> {
		for (const id of [...this.instances.keys()]) {
			await this.disposeInstance(id);
		}
	}

	private async disposeInstance(pluginId: string, expectedInstanceId?: number): Promise<void> {
		const rec = this.instances.get(pluginId);
		if (!rec) return;
		if (expectedInstanceId !== undefined && rec.instanceId !== expectedInstanceId) return;
		this.instances.delete(pluginId);
		await this.cleanupRecord(rec);
	}

	private async cleanupRecord(rec: InstanceRecord): Promise<void> {
		if (rec.cleaned) return rec.cleaned;
		rec.closed = true;
		rec.controller.abort();
		this.listeners.delete(rec.pluginId);
		rec.cleaned = (async () => {
			for (const d of [...rec.disposers].reverse()) {
				try {
					await d();
				} catch {
					// ignore cleanup error
				}
			}
			rec.disposers.length = 0;
		})();
		return rec.cleaned;
	}

	private buildHost(
		manifest: PluginManifest,
		rec: InstanceRecord,
		guard: (fn: DisposeFn) => DisposeFn,
	): ClientHost {
		const perms = new Set(manifest.permissions);
		const host: {
			- readonly [K in keyof ClientHost]: ClientHost[K];
		} = {
			manifest,
			epoch: rec.epoch,
			signal: rec.controller.signal,
			effect: (fn) => {
				guard(fn);
			},
			context: {
				getSnapshot: () => getPluginContextSnapshot(),
				subscribe: (cb) => guard(subscribePluginContext(cb)),
			},
		};

		if (perms.has("ui:slots")) {
			host.slots = {
				mount: (m) => {
					if (!manifest.contributes?.slots?.some((s) => s.slot === m.slot)) {
						throw new Error(`Slot "${m.slot}" is not declared in manifest.contributes.slots`);
					}
					const id = `ext:${manifest.id}:${m.id}`;
					const unregister = registerPluginSlot({
						id,
						slot: m.slot as PluginSlotName,
						order: m.order ?? 100,
						align: (m.align as "start" | "center" | "end" | undefined) ?? "start",
						hidden: false,
						render: () =>
							createElement(
								PluginErrorBoundary,
								{ pluginId: manifest.id },
								createElement(PluginMountHost, {
									mount: (el) => m.mount(el),
								}),
							),
					});
					return guard(unregister);
				},
			};
		}

		if (perms.has("ui:commands")) {
			host.commands = {
				registerSlash: (def) => {
					const normalized = normalizeSlashCommandName(def.name);
					if (!manifest.contributes?.commands?.some((c) => normalizeSlashCommandName(c.name) === normalized)) {
						throw new Error(`Command "${def.name}" is not declared in manifest.contributes.commands`);
					}
					// 拒绝覆盖内置命令
					if (getSlashCommand(normalized)) {
						console.warn(`[plugin] slash command "${normalized}" already exists; skip overriding`);
						return () => {};
					}
					const unregister = registerSlashCommand({
						name: normalized,
						description: def.description,
						argumentHint: def.hint,
						source: "plugin",
						run: async (ctx) => {
							const out = await def.run({ args: ctx.args });
							if (typeof out === "string" && out.length > 0) {
								ctx.notify(out, "info");
							}
							return true;
						},
					});
					return guard(unregister);
				},
				registerMention: (provider) => {
					const shortId = provider.id.trim();
					if (!shortId) throw new Error("Mention provider id is required");
					const id = `${manifest.id}:${shortId}`;
					if (listMentionProviders().some((p) => p.id === id)) {
						console.warn(`[plugin] mention provider "${id}" already exists; skip overriding`);
						return () => {};
					}
					const label = provider.label ?? shortId;
					const unregister = registerMentionProvider({
						id,
						label,
						search: async (query) => {
							const items = await provider.search(query);
							return items.map((it) => ({
								id: it.id,
								providerId: id,
								providerLabel: label,
								title: it.title,
								subtitle: it.subtitle,
								text: it.text ?? it.title,
							}));
						},
					});
					return guard(unregister);
				},
			};
		}

		if (perms.has("events")) {
			host.events = {
				on: (type, cb) => {
					let byType = this.listeners.get(manifest.id);
					if (!byType) {
						byType = new Map();
						this.listeners.set(manifest.id, byType);
					}
					let set = byType.get(type);
					if (!set) {
						set = new Set();
						byType.set(type, set);
					}
					set.add(cb);
					return guard(() => {
						set.delete(cb);
						if (byType.size === 0) this.listeners.delete(manifest.id);
					});
				},
			};
		}

		if (perms.has("ui:notify")) {
			host.ui = {
				notify: (message, level = "info") => {
					// SDK level 为 "info" | "warn" | "error"；宿主 ToastKind 为 "ok" | "error" | "info"，warn 暂归为 info。
					const kind: "error" | "info" = level === "error" ? "error" : "info";
					this.notifyFn(message, kind);
				},
				injectStyle: (cssText) => {
					const style = document.createElement("style");
					style.setAttribute("data-plugin", manifest.id);
					style.textContent = cssText;
					document.head.appendChild(style);
					return guard(() => {
						style.remove();
					});
				},
			};
		}

		return host as ClientHost;
	}
}


