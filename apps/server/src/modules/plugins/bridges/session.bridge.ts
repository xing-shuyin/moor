import type { PluginDef } from "@app/engine";
import type { PluginToolDef } from "@app/plugin-sdk";
import type { PluginManifest } from "@app/protocol";

export const EXTERNAL_TOOLS_NS = (pluginId: string) => `plugin__${pluginId}`;
export const externalToolFullName = (pluginId: string, name: string) => `${EXTERNAL_TOOLS_NS(pluginId)}__${name}`;

/** 与引擎 ToolRegistry / PromptComposer 对齐的最小结构化接口（便于 Vitest 直接注入假实现）。 */
export interface ToolRegistryLike {
	register(def: Record<string, unknown> & { name: string; namespace?: string }): () => void;
}

export interface PromptComposerLike {
	addSlot(slot: {
		id: string;
		priority: number;
		render(input: { sessionId: string; cwd?: string }): string | undefined;
	}): () => void;
}

interface SessionHandle {
	tools: ToolRegistryLike;
	promptComposer?: PromptComposerLike;
	unregTools: Map<string, () => void>;
	unregPrompts: Map<string, () => void>;
}

interface ManagedTool {
	def: PluginToolDef;
	signal: AbortSignal;
	isClosed: () => boolean;
	fullName: string;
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

/**
 * 会话桥：不创建平行工具框架，只把插件声明的 ToolDef 挂进每个会话 ToolRegistry，
 * 并借助每会话 PromptComposer 的 addSlot 注入提示词槽位。
 * 注销职责只返回底层 dispose，由上层 instance.guardDispose 统一收口幂等与生命周期。
 */
export class SessionBridge {
	private readonly sessions = new Set<SessionHandle>();
	private readonly tools = new Map<string, Map<string, ManagedTool>>();
	private readonly prompts = new Map<string, Map<string, ManagedPrompt>>();

	/** 作为引擎 PluginDef 在会话 toolset 中注册（供 buildSessionToolset extraPlugins 挂载）。 */
	readonly pluginDef: PluginDef = {
		id: "external-plugins-session-bridge",
		description: "Bridge external plugins tools and prompt slots into session scope",
		requires: ["tools"],
		apply: (ctx) => {
			const detach = this.attach(ctx.get("tools") as unknown as ToolRegistryLike, ctx.tryGet("promptComposer") as unknown as PromptComposerLike | undefined);
			ctx.effect(detach);
		},
	};

	attach(tools: ToolRegistryLike, promptComposer?: PromptComposerLike): () => void {
		const handle: SessionHandle = { tools, promptComposer, unregTools: new Map(), unregPrompts: new Map() };
		this.sessions.add(handle);
		for (const perPlugin of this.tools.values()) {
			for (const mt of perPlugin.values()) this.mountToolOnSession(handle, mt);
		}
		if (promptComposer) {
			for (const perPlugin of this.prompts.values()) {
				for (const [key, slot] of perPlugin) this.mountPromptOnSession(handle, key, slot);
			}
		}
		return () => this.detach(handle);
	}

	detach(handle: SessionHandle): void {
		if (!this.sessions.delete(handle)) return;
		for (const fn of handle.unregTools.values()) safeCall(fn);
		for (const fn of handle.unregPrompts.values()) safeCall(fn);
		handle.unregTools.clear();
		handle.unregPrompts.clear();
	}

	/** 返回注销句柄给调用方：供直接管理会话容器（如子代理 PluginHost）挂接。 */
	attachAndRegisterEffect(ctx: { tryGet(key: string): unknown; get(key: string): unknown; effect(fn: () => void): void }): void {
		const tools = ctx.get("tools") as ToolRegistryLike | undefined;
		if (!tools) return;
		const detach = this.attach(tools, ctx.tryGet("promptComposer") as PromptComposerLike | undefined);
		ctx.effect(detach);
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
		const fullName = externalToolFullName(pluginId, def.name);
		let perPlugin = this.tools.get(pluginId);
		if (!perPlugin) {
			perPlugin = new Map();
			this.tools.set(pluginId, perPlugin);
		}
		// 同名差量更新：先注销旧句柄再挂新声明
		perPlugin.delete(fullName);
		for (const s of this.sessions) {
			const fn = s.unregTools.get(fullName);
			if (fn) {
				s.unregTools.delete(fullName);
				safeCall(fn);
			}
		}
		const mt: ManagedTool = {
			def,
			signal: opts.signal,
			isClosed: opts.isClosed,
			fullName,
			description: def.description ?? decl.description,
			readOnly: decl.readOnly ?? def.readOnly ?? false,
			exposure: decl.exposure ?? "deferred",
		};
		perPlugin.set(fullName, mt);
		for (const s of this.sessions) this.mountToolOnSession(s, mt);
		return () => {
			if (perPlugin.get(fullName) !== mt) return;
			perPlugin.delete(fullName);
			for (const s of this.sessions) {
				const fn = s.unregTools.get(fullName);
				if (fn) {
					s.unregTools.delete(fullName);
					safeCall(fn);
				}
			}
		};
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

	disposePlugin(pluginId: string): void {
		const perPlugin = this.tools.get(pluginId);
		if (perPlugin) {
			for (const fullName of perPlugin.keys()) {
				perPlugin.delete(fullName);
				for (const s of this.sessions) {
					const fn = s.unregTools.get(fullName);
					if (fn) {
						s.unregTools.delete(fullName);
						safeCall(fn);
					}
				}
			}
			this.tools.delete(pluginId);
		}
		for (const key of [...this.prompts.get(pluginId)?.keys() ?? []]) {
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
	}

	disposeAll(): void {
		for (const pluginId of [...this.tools.keys(), ...this.prompts.keys()]) {
			this.disposePlugin(pluginId);
		}
	}

	private mountToolOnSession(handle: SessionHandle, mt: ManagedTool): void {
		if (handle.unregTools.has(mt.fullName) || mt.isClosed()) return;
		const unregister = handle.tools.register({
			name: mt.fullName,
			namespace: mt.fullName.slice(0, mt.fullName.lastIndexOf("__")),
			description: mt.description,
			parameters: mt.def.parameters,
			readOnly: mt.readOnly,
			defaultExposure: mt.exposure,
			execute: async (args: Record<string, unknown>, execCtx: { signal?: AbortSignal }) => {
				if (mt.isClosed()) {
					return { content: [{ type: "text", text: "Plugin is no longer active." }], isError: true };
				}
				const signal = mergeSignals(execCtx?.signal, mt.signal);
				try {
					const raw = await raceAbort(Promise.resolve().then(() => mt.def.execute(args, { signal })), signal);
					return normalizeToolResult(raw);
				} catch (err) {
					return { content: [{ type: "text", text: err instanceof Error ? err.message : String(err) }], isError: true };
				}
			},
		});
		handle.unregTools.set(mt.fullName, unregister);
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

function mergeSignals(a: AbortSignal | undefined, b: AbortSignal, c?: AbortSignal): AbortSignal {
	const signals = [a, b, c].filter((s): s is AbortSignal => Boolean(s));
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

/** 即使底层 execute 忽略 signal，也在 abort 时立即 reject，并吞掉原 Promise 的迟到 rejection。 */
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

function normalizeToolResult(raw: unknown): { content: Array<{ type: "text"; text: string }>; isError?: boolean } {
	if (raw && typeof raw === "object" && Array.isArray((raw as { content?: unknown }).content)) {
		const r = raw as { content: Array<{ type: string; text?: string }>; isError?: boolean };
		return {
			content: r.content.map((c) => ({ type: "text" as const, text: c.text ?? JSON.stringify(c) })),
			isError: r.isError,
		};
	}
	if (typeof raw === "string") return { content: [{ type: "text", text: raw }] };
	return { content: [{ type: "text", text: JSON.stringify(raw ?? null) }] };
}
