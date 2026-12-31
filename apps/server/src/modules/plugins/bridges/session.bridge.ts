import type { PluginDef, ToolMiddleware } from "@app/engine";
import type { PluginToolDef, ProfilePatchInput } from "@app/plugin-sdk";
import { PLUGIN_TOOL_NAME_PATTERN, type PluginManifest } from "@app/protocol";
import type { PipelineBus } from "../pipeline.js";

export const EXTERNAL_TOOLS_NS = (pluginId: string) => `plugin__${pluginId}`;
export const externalToolFullName = (pluginId: string, name: string) => `${EXTERNAL_TOOLS_NS(pluginId)}__${name}`;

/** 与引擎 ToolRegistry / PromptComposer 对齐的最小结构化接口（便于 Vitest 直接注入假实现）。 */
export interface ToolRegistryLike {
	register?(def: Record<string, unknown> & { name: string; namespace?: string }): () => void;
	replace?(def: Record<string, unknown> & { name: string; namespace?: string }): () => void;
	unregister?(name: string): () => void;
	use?(mw: ToolMiddleware): () => void;
	setDynamicDisabledProvider?(provider: (() => ReadonlySet<string>) | null): void;
	listAll?(): ReadonlyArray<{ name: string; description?: string; readOnly?: boolean; namespace?: string; capabilities?: readonly string[] }>;
	get?(name: string): { name: string; description?: string; readOnly?: boolean; namespace?: string; execute?: unknown } | undefined;
}

export interface PromptComposerLike {
	addSlot(slot: {
		id: string;
		priority: number;
		render(input: { sessionId: string; cwd?: string }): string | undefined;
	}): () => void;
}

interface SessionContextLike {
	get(key: string): unknown;
	tryGet(key: string): unknown;
	effect(fn: () => void | Promise<void>): void;
	on?(event: string, handler: (payload: any) => void): () => void;
	onBail?(event: string, handler: (payload: any) => unknown): () => void;
	onWaterfall?(event: string, handler: (value: any) => unknown): () => void;
	mountPlugin?(plugin: PluginDef): Promise<() => Promise<void>>;
}

interface SessionHandle {
	tools: ToolRegistryLike;
	promptComposer?: PromptComposerLike;
	ctx?: SessionContextLike;
	sessionId?: string;
	unregTools: Map<string, () => void>;
	unregPrompts: Map<string, () => void>;
	unregMiddlewares: Map<number, () => void>;
	unregPipeline: Array<() => void>;
	mountedDynamic: Map<string, Promise<() => Promise<void>>>;
}

interface ManagedTool {
	def: PluginToolDef;
	signal: AbortSignal;
	isClosed: () => boolean;
	fullName: string;
	handleKey: string;
	exposure: "direct" | "deferred";
	readOnly: boolean;
	description: string;
}

interface ManagedPrompt {
	id: string;
	isClosed: () => boolean;
	render: (c: { sessionId: string; cwd?: string }) => string | undefined;
	priority: number;
}

interface ManagedToolWrap {
	id: number;
	pluginId: string;
	pattern: string; // exact tool name or "*"
	priority: number;
	mw: ToolMiddleware;
	isClosed: () => boolean;
}

export interface DynamicProfilePatch {
	sourceId: string;
	disable: string[];
	insert: PluginDef[];
	replace: Record<string, PluginDef>;
}

/**
 * 会话桥：把插件声明的 ToolDef、PromptSlot、全流程管线钩子、工具包装器、动态禁用集与
 * Profile 热补丁挂载进每个会话 ToolRegistry / PluginContext，并随会话 dispose 自动清理。
 * 支持「插件叠插件」：多个插件的 wrap / pipeline 按 priority 组成多层链，不互相覆盖。
 */
export class SessionBridge {
	private readonly sessions = new Set<SessionHandle>();
	private readonly tools = new Map<string, Map<string, ManagedTool>>();
	private readonly prompts = new Map<string, Map<string, ManagedPrompt>>();
	private readonly wraps = new Map<number, ManagedToolWrap>();
	private nextWrapId = 1;
	private readonly disabledContributors = new Map<string, Map<string, Set<string>>>();
	private readonly dynamicPatches = new Map<string, Map<string, DynamicProfilePatch>>();
	private pipelineBus: PipelineBus | null = null;

	constructor() {
		// 默认空构造，兼容原有测试 `new SessionBridge()`。
	}

	setPipelineBus(bus: PipelineBus | null): void {
		this.pipelineBus = bus;
	}

	/** 作为引擎 PluginDef 在会话 toolset 中注册（供 buildSessionToolset extraPlugins 挂载）。 */
	readonly pluginDef: PluginDef = {
		id: "external-plugins-session-bridge",
		description: "Bridge external plugins tools, prompt slots, pipeline hooks and feature patches into session scope",
		requires: ["tools"],
		apply: (ctx) => {
			const detach = this.attach(
				ctx.get("tools") as unknown as ToolRegistryLike,
				ctx.tryGet("promptComposer") as unknown as PromptComposerLike | undefined,
				ctx as unknown as SessionContextLike,
			);
			ctx.effect(detach);
		},
	};

	attach(tools: ToolRegistryLike, promptComposer?: PromptComposerLike, ctx?: SessionContextLike): () => void {
		const handle: SessionHandle = {
			tools,
			promptComposer,
			...(ctx ? { ctx } : {}),
			unregTools: new Map(),
			unregPrompts: new Map(),
			unregMiddlewares: new Map(),
			unregPipeline: [],
			mountedDynamic: new Map(),
		};
		this.sessions.add(handle);
		for (const perPlugin of this.tools.values()) {
			for (const mt of perPlugin.values()) this.mountToolOnSession(handle, mt);
		}
		if (promptComposer) {
			for (const perPlugin of this.prompts.values()) {
				for (const [key, slot] of perPlugin) this.mountPromptOnSession(handle, key, slot);
			}
		}
		if (tools.use) {
			for (const w of this.sortedWraps()) this.mountWrapOnSession(handle, w);
		}
		tools.setDynamicDisabledProvider?.(() => this.computeDisabledSet());
		if (ctx && this.pipelineBus) this.connectPipeline(ctx, handle);
		if (ctx) this.reconcileDynamicSessionPlugins(handle);
		return () => this.detach(handle);
	}

	detach(handle: SessionHandle): void {
		if (!this.sessions.delete(handle)) return;
		for (const fn of handle.unregTools.values()) safeCall(fn);
		for (const fn of handle.unregPrompts.values()) safeCall(fn);
		for (const fn of handle.unregMiddlewares.values()) safeCall(fn);
		for (const fn of handle.unregPipeline) safeCall(fn);
		handle.unregTools.clear();
		handle.unregPrompts.clear();
		handle.unregMiddlewares.clear();
		handle.unregPipeline = [];
		for (const [, promise] of handle.mountedDynamic) {
			void promise.then((unmount) => unmount()).catch(() => {});
		}
		handle.mountedDynamic.clear();
	}

	attachAndRegisterEffect(ctx: { tryGet(key: string): unknown; get(key: string): unknown; effect(fn: () => void): void }): void {
		const tools = ctx.get("tools") as ToolRegistryLike | undefined;
		if (!tools) return;
		const detach = this.attach(tools, ctx.tryGet("promptComposer") as PromptComposerLike | undefined, ctx as unknown as SessionContextLike);
		ctx.effect(detach);
	}

	listRegisteredToolNames(): string[] {
		const out = new Set<string>(this.listTools().map((t) => t.name));
		for (const perPlugin of this.tools.values()) for (const k of perPlugin.keys()) out.add(k);
		return [...out].sort();
	}

	/** 当前桥接可见的内置/已注册工具清单（只读自省）。 */
	listTools(): Array<{ name: string; description: string; readOnly: boolean; namespace?: string; origin: "builtin" | "plugin" | "overridden" }> {
		const seen = new Map<string, { name: string; description: string; readOnly: boolean; namespace?: string; origin: "builtin" | "plugin" | "overridden" }>();
		for (const s of this.sessions) {
			for (const def of s.tools.listAll?.() ?? []) {
				if (!seen.has(def.name)) {
					seen.set(def.name, {
						name: def.name,
						description: def.description ?? "",
						readOnly: Boolean(def.readOnly) || Boolean(def.capabilities?.every((c) => c === "fs:read" || c === "net")),
						...(def.namespace ? { namespace: def.namespace } : {}),
						origin: def.name.startsWith("plugin__") ? "plugin" : "builtin",
					});
				}
			}
		}
		return [...seen.values()].sort((a, b) => a.name.localeCompare(b.name));
	}

	registerTool(
		pluginId: string,
		def: PluginToolDef,
		manifest: PluginManifest,
		opts: { signal: AbortSignal; isClosed: () => boolean },
	): () => void {
		const decl = manifest.contributes?.tools?.find((t) => t.name === def.name);
		if (!decl) {
			throw new Error(`Tool "${def.name}" is not declared in manifest.contributes.tools`);
		}
		if (decl.readOnly && def.readOnly === false) {
			throw new Error(`Tool "${def.name}" is declared readOnly in manifest and cannot be downgraded`);
		}
		return this.mountManagedTool(pluginId, def, {
			fullName: externalToolFullName(pluginId, def.name),
			description: def.description ?? decl.description,
			readOnly: decl.readOnly ?? def.readOnly ?? false,
			exposure: decl.exposure ?? "deferred",
			signal: opts.signal,
			isClosed: opts.isClosed,
		});
		}

		/** 动态工具注册（host.tools.registerDynamic）：manifest.contributes.dynamicTools=true 时免逐一预声明短名 */
	registerDynamicTool(
		pluginId: string,
		def: PluginToolDef & { exposure?: "direct" | "deferred" },
		manifest: PluginManifest,
		opts: { signal: AbortSignal; isClosed: () => boolean },
	): () => void {
		if (!PLUGIN_TOOL_NAME_PATTERN.test(def.name)) throw new Error(`Invalid tool name: ${def.name}`);
		const declared = manifest.contributes?.tools?.find((t) => t.name === def.name);
		if (declared) return this.registerTool(pluginId, def, manifest, opts);
		if (manifest.contributes?.dynamicTools !== true) {
			throw new Error(`Dynamic tool "${def.name}" is not declared in manifest.contributes.tools. Set manifest.contributes.dynamicTools=true to allow runtime tool discovery.`);
		}
		return this.mountManagedTool(pluginId, def, {
			fullName: externalToolFullName(pluginId, def.name),
			description: def.description ?? def.name,
			readOnly: def.readOnly ?? false,
			exposure: def.exposure ?? "deferred",
			signal: opts.signal,
			isClosed: opts.isClosed,
		});
	}

	/** 插件叠插件 / 内置覆盖：以任意目标全名（含内置工具原名）注册或替换工具，卸载时恢复此前定义。 */
		registerExtensionTool(
		pluginId: string,
		targetFullName: string,
		def: PluginToolDef,
		opts: { signal: AbortSignal; isClosed: () => boolean },
		): () => void {
		return this.mountManagedTool(pluginId, def, {
			fullName: targetFullName,
			description: def.description ?? `Override ${targetFullName}`,
			readOnly: def.readOnly ?? false,
			exposure: "direct",
			signal: opts.signal,
			isClosed: opts.isClosed,
		});
		}

		private mountManagedTool(pluginId: string, def: PluginToolDef, meta: Omit<ManagedTool, "def" | "handleKey"> & { fullName: string }): () => void {
			const storageKey = meta.fullName;
			const handleKey = `${pluginId}\0${storageKey}`;
			let perPlugin = this.tools.get(pluginId);
			if (!perPlugin) {
				perPlugin = new Map();
				this.tools.set(pluginId, perPlugin);
			}
			const old = perPlugin.get(storageKey);
			if (old) {
				for (const s of this.sessions) {
					const fn = s.unregTools.get(old.handleKey);
					if (fn) {
						s.unregTools.delete(old.handleKey);
						safeCall(fn);
					}
				}
				perPlugin.delete(storageKey);
			}
			const mt: ManagedTool = { def, ...meta, handleKey };
			perPlugin.set(storageKey, mt);
			for (const s of this.sessions) this.mountToolOnSession(s, mt);
			return () => {
				if (perPlugin.get(storageKey) !== mt) return;
				perPlugin.delete(storageKey);
				for (const s of this.sessions) {
					const fn = s.unregTools.get(mt.handleKey);
					if (fn) {
						s.unregTools.delete(mt.handleKey);
						safeCall(fn);
					}
				}
			};
		}

	/** 包装或覆盖任意内置/插件工具（作用于所有会话的 ToolRegistry 洋葱中间件）。 */
	registerToolMiddleware(
		pluginId: string,
		pattern: string,
		mw: ToolMiddleware,
		opts: { priority?: number; isClosed: () => boolean },
	): () => void {
		const id = this.nextWrapId++;
		const entry: ManagedToolWrap = { id, pluginId, pattern: pattern || "*", priority: opts.priority ?? 100, mw, isClosed: opts.isClosed };
		this.wraps.set(id, entry);
		for (const s of this.sessions) this.mountWrapOnSession(s, entry);
		return () => {
			if (this.wraps.get(id) !== entry) return;
			this.wraps.delete(id);
			for (const s of this.sessions) {
				const fn = s.unregMiddlewares.get(id);
				if (fn) {
					s.unregMiddlewares.delete(id);
					safeCall(fn);
				}
			}
		};
	}

	/** 动态禁用工具（同名 Set 引用计数，全部贡献者释放后才真正恢复）。 */
	registerDisabledTools(pluginId: string, names: readonly string[], key = `${Date.now()}`): () => void {
		let byKey = this.disabledContributors.get(pluginId);
		if (!byKey) {
			byKey = new Map();
			this.disabledContributors.set(pluginId, byKey);
		}
		const token = `${key}:${Math.random().toString(36).slice(2)}`;
		byKey.set(token, new Set(names));
		return () => {
			const cur = this.disabledContributors.get(pluginId);
			cur?.delete(token);
			if (cur && cur.size === 0) this.disabledContributors.delete(pluginId);
		};
	}

	/** 更新 Profile 热补丁（disable / insert / replace 引擎会话插件）。 */
	setProfilePatch(pluginId: string, key: string, patch: ProfilePatchInput, isClosed: () => boolean): () => void {
		let byKey = this.dynamicPatches.get(pluginId);
		if (!byKey) {
			byKey = new Map();
			this.dynamicPatches.set(pluginId, byKey);
		}
		const entry: DynamicProfilePatch = {
			sourceId: `${pluginId}:${key}`,
			disable: [...(patch.disable ?? [])],
			insert: (patch.insert ?? []) as unknown as PluginDef[],
			replace: Object.fromEntries(Object.entries(patch.replace ?? {}).map(([k, v]) => [k, v as unknown as PluginDef])),
		};
		// 在闭包里用 isClosed 判断实例存活，dispose 后自动失效
		(byKey as Map<string, DynamicProfilePatch & { isClosed?: () => boolean }>).set(key, Object.assign(entry, { isClosed }));
		for (const s of this.sessions) this.reconcileDynamicSessionPlugins(s);
		return () => {
			const cur = this.dynamicPatches.get(pluginId);
			cur?.delete(key);
			if (cur && cur.size === 0) this.dynamicPatches.delete(pluginId);
			for (const s of this.sessions) this.reconcileDynamicSessionPlugins(s);
		};
	}

	/**
	 * 把 Profile disable / replace / insert 热补丁应用到 `buildSessionToolset` 产出的插件数组。
	 * 由宿主在 `new PluginHost(...)` 前调用（新会话与 auto 会话同样生效）。
	 */
	applyProfilePatches(plugins: readonly PluginDef[]): PluginDef[] {
		const patches = this.activeProfilePatches();
		if (patches.length === 0) return [...plugins];
		let list = [...plugins];
		const replacedIds = new Set<string>();
		for (const patch of patches) {
			for (const id of patch.disable) list = list.filter((p) => p.id !== id);
			for (const [targetId, replacement] of Object.entries(patch.replace)) {
				const target = replacement.id === targetId ? replacement : { ...replacement, id: targetId };
				const idx = list.findIndex((p) => p.id === targetId);
				if (idx >= 0) {
					list[idx] = target;
					replacedIds.add(targetId);
				} else {
					list.push(target);
					replacedIds.add(targetId);
				}
			}
			for (const ins of patch.insert) {
				if (replacedIds.has(ins.id)) continue;
				const existing = list.findIndex((p) => p.id === ins.id);
				if (existing >= 0) list[existing] = ins;
				else list.push(ins);
			}
		}
		return list;
	}

	disposePlugin(pluginId: string): void {
		for (const mt of [...(this.tools.get(pluginId)?.values() ?? [])]) {
			for (const s of this.sessions) {
				const fn = s.unregTools.get(mt.handleKey);
				if (fn) {
					s.unregTools.delete(mt.handleKey);
					safeCall(fn);
				}
			}
		}
		this.tools.delete(pluginId);
		for (const key of [...(this.prompts.get(pluginId)?.keys() ?? [])]) {
			this.prompts.get(pluginId)!.delete(key);
			for (const s of this.sessions) {
				const fn = s.unregPrompts.get(key);
				if (fn) {
					s.unregPrompts.delete(key);
					safeCall(fn);
				}
			}
		}
		this.prompts.delete(pluginId);
		for (const w of [...this.wraps.values()]) {
			if (w.pluginId === pluginId) {
				this.wraps.delete(w.id);
				for (const s of this.sessions) {
					const fn = s.unregMiddlewares.get(w.id);
					if (fn) {
						s.unregMiddlewares.delete(w.id);
						safeCall(fn);
					}
				}
			}
		}
		this.disabledContributors.delete(pluginId);
		this.dynamicPatches.delete(pluginId);
		for (const s of this.sessions) this.reconcileDynamicSessionPlugins(s);
	}

	disposeAll(): void {
		for (const pluginId of new Set([...this.tools.keys(), ...this.prompts.keys()])) {
			this.disposePlugin(pluginId);
		}
		this.wraps.clear();
		this.disabledContributors.clear();
		this.dynamicPatches.clear();
	}

	registerPrompt(
		pluginId: string,
		slotId: string,
		render: (ctx: { sessionId: string; cwd?: string }) => string | undefined,
		priority: number,
		isClosed: () => boolean,
	): () => void {
		const key = `${pluginId}:${slotId}`;
		const fullSlotId = `plugin__${pluginId}__${slotId}`;
		let perPlugin = this.prompts.get(pluginId);
		if (!perPlugin) {
			perPlugin = new Map();
			this.prompts.set(pluginId, perPlugin);
		}
		perPlugin.delete(key);
		for (const s of this.sessions) {
			const fn = s.unregPrompts.get(key);
			if (fn) {
				s.unregPrompts.delete(key);
				safeCall(fn);
			}
		}
		const entry: ManagedPrompt = { id: fullSlotId, render, priority, isClosed };
		perPlugin.set(key, entry);
		for (const s of this.sessions) this.mountPromptOnSession(s, key, entry);
		return () => {
			if (perPlugin.get(key) !== entry) return;
			perPlugin.delete(key);
			for (const s of this.sessions) {
				const fn = s.unregPrompts.get(key);
				if (fn) {
					s.unregPrompts.delete(key);
					safeCall(fn);
				}
			}
		};
	}

	private activeProfilePatches(): Array<DynamicProfilePatch & { isClosed?: () => boolean }> {
		const out: Array<DynamicProfilePatch & { isClosed?: () => boolean }> = [];
		for (const byKey of this.dynamicPatches.values()) {
			for (const entry of byKey.values()) {
				const e = entry as DynamicProfilePatch & { isClosed?: () => boolean };
				if (!e.isClosed || !e.isClosed()) out.push(e);
			}
		}
		return out;
	}

	private reconcileDynamicSessionPlugins(handle: SessionHandle): void {
		const ctx = handle.ctx;
		if (!ctx || !ctx.mountPlugin) return;
		const wanted = new Map<string, PluginDef>();
		for (const patch of this.activeProfilePatches()) {
			for (const ins of patch.insert) wanted.set(ins.id, ins);
			for (const [, rep] of Object.entries(patch.replace)) wanted.set(rep.id, rep);
		}
		for (const [id, promise] of [...handle.mountedDynamic.entries()]) {
			if (!wanted.has(id)) {
				handle.mountedDynamic.delete(id);
				void promise.then((unmount) => unmount()).catch(() => {});
			}
		}
		for (const [id, def] of wanted) {
			if (!handle.mountedDynamic.has(id)) {
				handle.mountedDynamic.set(
					id,
					ctx.mountPlugin(def).catch(() => async () => {}),
				);
			}
		}
	}

	private computeDisabledSet(): ReadonlySet<string> {
		const set = new Set<string>();
		for (const byKey of this.disabledContributors.values()) {
			for (const names of byKey.values()) for (const n of names) set.add(n);
		}
		return set;
	}

	private sortedWraps(): ManagedToolWrap[] {
		return [...this.wraps.values()].sort((a, b) => a.priority - b.priority || a.id - b.id);
	}

	private mountWrapOnSession(handle: SessionHandle, w: ManagedToolWrap): void {
		if (!handle.tools.use || handle.unregMiddlewares.has(w.id)) return;
		const wrapped: ToolMiddleware = (call, next) => {
			if (w.isClosed() || (w.pattern !== "*" && w.pattern !== call.tool.name)) return next();
			return w.mw(call, next);
		};
		const unreg = handle.tools.use(wrapped);
		handle.unregMiddlewares.set(w.id, unreg);
	}

	/** 把宿主全流程 PipelineBus 桥接到引擎会话 ctx 的 waterfall / bail / emit 事件上。 */
	private connectPipeline(ctx: SessionContextLike, handle: SessionHandle): void {
		const bus = this.pipelineBus!;
		const off: Array<() => void> = [];
		if (ctx.onWaterfall) {
			// 引擎事件名与常用短别名（如 model:request 与 model.request）均可用
			for (const [event, alias] of [
				["prompt:compose", "prompt"],
				["context:messages", "context"],
				["turn:input", "input"],
				["model:request", "model.request"],
				["model:response", "model.response"],
				["tool:after_exec", "tool.after"],
				["compaction:before", "compaction.before"],
				["transcript:append", "transcript.append"],
			] as Array<[string, string]>) {
				off.push(ctx.onWaterfall(event, async (value) => {
					let out = await bus.waterfall<Record<string, unknown>>(event, value as Record<string, unknown>);
					if (String(alias) !== String(event)) out = await bus.waterfall<Record<string, unknown>>(alias, out);
					return out;
				}));
			}
		}
		if (ctx.onBail) {
			for (const event of ["turn:before_prompt", "tool:before_exec", "submit:before", "turn:before_step", "compaction:before_exec"] as const) {
				off.push(ctx.onBail(event, async (payload) => {
					return (await bus.bail(event, payload)) ?? undefined;
				}));
			}
		}
		if (ctx.on) {
			for (const event of ["session:submit", "session:compacted", "turn:started", "turn:ended", "session:steer_drained"] as const) {
				off.push(ctx.on(event, (payload) => {
					// 异步触发不阻塞主循环；失败隔离
					void bus.waterfall(`event:${event}`, payload).catch(() => {});
				}));
			}
		}
		handle.unregPipeline.push(...off);
	}

	private mountToolOnSession(handle: SessionHandle, mt: ManagedTool): void {
		if (handle.unregTools.has(mt.handleKey) || mt.isClosed() || !handle.tools.register) return;
		const useReplace = Boolean(handle.tools.get?.(mt.fullName));
		const reg = (useReplace && handle.tools.replace ? handle.tools.replace : handle.tools.register).bind(handle.tools);
		const unregister = reg({
			name: mt.fullName,
			namespace: mt.fullName.slice(0, mt.fullName.lastIndexOf("__")),
			description: mt.description,
			parameters: mt.def.parameters,
			readOnly: mt.readOnly,
			...(mt.def.capabilities ? { capabilities: mt.def.capabilities } : {}),
			defaultExposure: mt.exposure,
			execute: async (args: Record<string, unknown>, execCtx: { signal?: AbortSignal; sessionId?: string; callId?: string }) => {
				if (mt.isClosed()) {
					return { content: [{ type: "text", text: "Plugin is no longer active." }], isError: true };
				}
				const signal = mergeSignals(execCtx?.signal, mt.signal);
				try {
					const raw = await raceAbort(
						Promise.resolve().then(() => mt.def.execute(args, { signal, sessionId: execCtx?.sessionId, callId: execCtx?.callId })),
						signal,
					);
					return normalizeToolResult(raw);
				} catch (err) {
					return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
				}
			},
		});
		handle.unregTools.set(mt.handleKey, unregister);
	}

	private mountPromptOnSession(handle: SessionHandle, key: string, slot: ManagedPrompt): void {
		if (!handle.promptComposer || handle.unregPrompts.has(key)) return;
		const unregister = handle.promptComposer.addSlot({
			id: slot.id,
			priority: slot.priority,
			render: (input) => {
				try {
					if (slot.isClosed()) return undefined;
					return slot.render({ sessionId: input.sessionId, cwd: input.cwd });
				} catch {
					return undefined;
				}
			},
		});
		handle.unregPrompts.set(key, unregister);
	}
}

function safeCall(fn: () => void): void {
	try {
		fn();
	} catch {
		// ignore cleanup failure
	}
}

function mergeSignals(a: AbortSignal | undefined, b: AbortSignal): AbortSignal {
	const signals = [a, b].filter((s): s is AbortSignal => Boolean(s));
	if (signals.length === 1) return signals[0]!;
	if (typeof AbortSignal.any === "function") return AbortSignal.any(signals);
	const ctrl = new AbortController();
	const onAbort = () => ctrl.abort(signals.find((s) => s.aborted)?.reason);
	for (const s of signals) {
		if (s.aborted) {
			ctrl.abort(s.reason);
			break;
		}
		s.addEventListener("abort", onAbort, { once: true });
	}
	return ctrl.signal;
}

function abortReasonError(signal: AbortSignal): Error {
	return signal.reason instanceof Error ? signal.reason : new Error("Tool execution aborted");
}

function raceAbort<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	return new Promise<T>((resolve, reject) => {
		if (signal.aborted) {
			void work.catch(() => {});
			reject(abortReasonError(signal));
			return;
		}
		const onAbort = () => {
			void work.catch(() => {});
			reject(abortReasonError(signal));
		};
		signal.addEventListener("abort", onAbort, { once: true });
		work.then(
			(value) => {
				signal.removeEventListener("abort", onAbort);
				resolve(value);
			},
			(err) => {
				signal.removeEventListener("abort", onAbort);
				reject(err);
			},
		);
	});
}

function normalizeToolResult(raw: unknown): { content: Array<{ type: "text"; text: string }>; isError?: boolean; details?: unknown } {
	if (raw && typeof raw === "object" && Array.isArray((raw as { content?: unknown }).content)) {
		const r = raw as { content: Array<{ type: string; text?: string }>; isError?: boolean; details?: unknown };
		return {
			content: r.content.map((c) => ({ type: "text" as const, text: c.type === "text" ? (c.text ?? "") : JSON.stringify(c) })),
			...(r.isError !== undefined ? { isError: r.isError } : {}),
			...(r.details !== undefined ? { details: r.details } : {}),
		};
	}
	if (typeof raw === "string") return { content: [{ type: "text", text: raw }] };
	return { content: [{ type: "text", text: JSON.stringify(raw ?? null) }] };
}
