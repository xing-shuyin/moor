import type { ClientHost, ClientPlugin, DisposeFn, PluginManifest } from "@app/plugin-sdk";
import type { PluginInfo, PluginSlotName } from "@app/protocol";
import { createElement } from "react";
import { registerPluginSlot } from "./client-registry";
import { createClientPluginI18n, invalidatePluginOwnCatalog } from "../i18n/plugin-i18n";
import { PluginErrorBoundary, PluginMountHost } from "./PluginSlotHost";
import { getPluginContextSnapshot, subscribePluginContext } from "./context";
import { clientCommandBus, clientPipeline } from "./pipeline";
import { t } from "../i18n";

const activeOverlays = new Set<HTMLElement>();

/** 挂载脱离 React 树的独立 overlay 容器（cleanup 时自动卸载并移除 DOM）。 */
export function registerOverlayMount(
	mount: (el: HTMLElement) => void | (() => void),
	rec: { readonly closed: boolean; readonly controller: AbortController },
): DisposeFn {
	if (rec.closed || rec.controller.signal.aborted) return () => {};
	const container = document.createElement("div");
	container.setAttribute("data-plugin-overlay", "1");
	container.style.position = "fixed";
	container.style.inset = "0";
	container.style.pointerEvents = "none";
	container.style.zIndex = "9999";
	document.body.appendChild(container);
	activeOverlays.add(container);
	let cleanup: (() => void) | undefined;
	let disposed = false;
	try {
		const r = mount(container);
		if (typeof r === "function") cleanup = r;
	} catch (err) {
		console.warn("[plugin] overlay mount failed", err);
	}
	return () => {
		if (disposed) return;
		disposed = true;
		try { cleanup?.(); } catch { /* ignore */ }
		activeOverlays.delete(container);
		container.remove();
	};
}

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
			this.notifyFn(t("plugins.ui.loadFailed", { name: manifest.name, message }), "error");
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
		invalidatePluginOwnCatalog(rec.pluginId);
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
			i18n: createClientPluginI18n(manifest.id),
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
			const declaredSlots = new Set<string>(manifest.contributes?.slots?.map((s) => s.slot) ?? []);
			// 通用全局浮层插槽：声明了 ui:slots 且清单含 global.overlay 或 modal.overlay 时可用
			host.slots = {
				mount: (m) => {
					if (!declaredSlots.has(m.slot)) {
						throw new Error(`Slot "${m.slot}" is not declared in manifest.contributes.slots`);
					}
					const id = `ext:${manifest.id}:${m.id}`;
					if (m.slot === "global.overlay" || m.slot === "modal.overlay") {
						return guard(registerOverlayMount((el) => {
							const cleanup = m.mount(el);
							return cleanup ?? undefined;
						}, rec));
					}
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
				register: (name, fn) => {
					const full = `${manifest.id}:${name}`;
					return guard(clientCommandBus.register(full, fn));
				},
				invoke: async (name, args) => {
					try {
						return await clientCommandBus.invoke(name.includes(":") ? name : `${manifest.id}:${name}`, args);
					} catch {
						return clientCommandBus.invoke(name, args);
					}
				},
				list: () => clientCommandBus.list(),
			};
		}

		if (perms.has("ui:pipeline")) {
			host.pipeline = {
				on: (point, handler, opts) => {
					if (typeof handler !== "function") throw new Error("pipeline.on requires a function");
					return guard(clientPipeline.on(point, handler as (value: unknown) => unknown, opts));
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

		if (perms.has("http")) {
			const inflight = new Map<string, Promise<unknown>>();
			host.http = {
				fetch: async (path, opts = {}) => {
					const method = (opts.method ?? "GET").toUpperCase();
					const url = `/api/plugins/${encodeURIComponent(manifest.id)}/hooks${path.startsWith("/") ? path : `/${path}`}`;
					const key = `${method}:${url}:${opts.body ? JSON.stringify(opts.body) : ""}`;
					if (method === "GET" && inflight.has(key)) return inflight.get(key);
					const work = (async () => {
						const ctrl = new AbortController();
						const onAbort = () => ctrl.abort(opts.signal?.reason);
						if (opts.signal?.aborted) onAbort();
						else opts.signal?.addEventListener("abort", onAbort, { once: true });
						const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? 30_000);
						try {
							const res = await fetch(url, {
								method,
								headers: opts.body !== undefined ? { "Content-Type": "application/json" } : undefined,
								...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
								signal: AbortSignal.any([ctrl.signal, rec.controller.signal]),
							});
							const ct = res.headers.get("content-type") ?? "";
							const data = ct.includes("json") ? await res.json() : await res.text();
							if (!res.ok) throw new Error(typeof data?.error === "string" ? data.error : `Plugin HTTP ${res.status}`);
							return data;
						} finally {
							clearTimeout(timer);
							opts.signal?.removeEventListener("abort", onAbort);
							inflight.delete(key);
						}
					})();
					if (method === "GET") inflight.set(key, work);
					return work;
				},
			};
		}

		if (perms.has("ui:notify")) {
			host.ui = {
				overlay: (mount) => guard(registerOverlayMount(mount, rec)),
				modal: (opts) => {
					const mountModal = (el: HTMLElement) => {
						const backdrop = document.createElement("div");
						backdrop.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:10000;pointer-events:auto";
						const card = document.createElement("div");
						card.style.cssText = "background:var(--bg-elev,#1e1e24);color:var(--text,#eee);border:1px solid var(--border,#333);border-radius:12px;padding:20px;max-width:min(560px,92vw);max-height:85vh;overflow:auto;box-shadow:0 20px 50px rgba(0,0,0,.35)";
						const head = document.createElement("div");
						head.style.cssText = "display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;font-weight:600";
						head.textContent = opts.title;
						const closeBtn = document.createElement("button");
						closeBtn.className = "btn small";
						closeBtn.textContent = "✕";
						head.appendChild(closeBtn);
						const body = document.createElement("div");
						if (typeof opts.body === "string") body.textContent = opts.body;
						else body.appendChild(opts.body);
						card.append(head, body);
						backdrop.appendChild(card);
						const cleanup = () => {
							backdrop.remove();
							opts.onClose?.();
						};
						const off = guard(cleanup);
						closeBtn.onclick = () => off();
						backdrop.onclick = (e) => { if (e.target === backdrop) off(); };
						el.appendChild(backdrop);
						return () => { off(); };
					};
					return guard(registerOverlayMount(mountModal, rec));
				},
				confirm: (opts) => new Promise<boolean>((resolve) => {
					let done = false;
					const finish = (val: boolean) => { if (!done) { done = true; resolve(val); } };
					const body = document.createElement("div");
					const p = document.createElement("p");
					p.textContent = opts.message;
					const row = document.createElement("div");
					row.style.cssText = "display:flex;gap:8px;justify-content:flex-end;margin-top:16px";
					const cancel = document.createElement("button");
					cancel.className = "btn small";
					cancel.textContent = t("plugins.ui.confirm.cancel");
					const ok = document.createElement("button");
					ok.className = opts.danger ? "btn small danger" : "btn small primary";
					ok.textContent = opts.confirmText ?? t("plugins.ui.confirm.ok");
					const container = document.createElement("div");
					container.style.cssText = "position:fixed;inset:0;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;z-index:10001;pointer-events:auto";
					row.append(cancel, ok);
					body.append(p, row);
					const cleanup = () => { container.remove(); finish(false); };
					const off = guard(cleanup);
					cancel.onclick = () => { finish(false); off(); };
					ok.onclick = () => { finish(true); off(); };
					body.addEventListener("keydown", (e) => { if (e.key === "Escape") { finish(false); off(); } });
					// 挂载后立即把 body 放进去：用 microtask 避免同步引用未赋值
					container.appendChild(Object.assign(document.createElement("div"), { style: "background:var(--bg-elev,#1e1e24);color:var(--text,#eee);border:1px solid var(--border,#333);border-radius:12px;padding:20px;max-width:420px" }));
					container.firstElementChild!.appendChild(Object.assign(document.createElement("div"), { textContent: opts.title, style: "font-weight:600;margin-bottom:8px" }));
					container.firstElementChild!.appendChild(body);
					document.body.appendChild(container);
					ok.focus();
				}),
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


