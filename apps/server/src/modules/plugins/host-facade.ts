import type { PluginHost, PluginHttpRequest, PluginHttpResponse } from "@app/plugin-sdk";
import { PLUGIN_TOOL_NAME_PATTERN, type PluginManifest } from "@app/protocol";
import type { PluginInstance } from "./instance.js";
import type { SessionBridge } from "./bridges/session.bridge.js";
import type { HookRegistry } from "./bridges/http.bridge.js";
import type { PluginStorage } from "./storage.js";
import type { EventBus } from "../../infra/events.js";
import { createEventsBridge } from "./bridges/events.bridge.js";

export interface FacadeDeps {
	readonly sessionBridge: SessionBridge;
	readonly hooks: HookRegistry;
	readonly storage: PluginStorage;
	readonly eventBus: EventBus;
	readonly publishPluginEvent: (pluginId: string, epoch: number, type: string, payload: unknown) => void;
}

/**
 * 门面层：纯 permissions -> 域对象映射表 + 声明式白名单断言。
 * 生命周期 if 不写在这里，全部由 instance.guardDispose 收口。
 */
export function createPluginHostFacade(
	manifest: PluginManifest,
	instance: PluginInstance,
	deps: FacadeDeps,
): PluginHost {
	const perms = new Set(manifest.permissions);
	const host: {
		- readonly [K in keyof PluginHost]: PluginHost[K];
	} = {
		manifest,
		epoch: instance.epoch,
		signal: instance.closedSignal,
		effect: (fn) => instance.effect(fn),
	};

	if (perms.has("tools")) {
		host.tools = {
			register: (def) => {
				if (!PLUGIN_TOOL_NAME_PATTERN.test(def.name)) throw new Error(`Invalid tool name: ${def.name}`);
				const unregister = deps.sessionBridge.registerTool(manifest.id, def, manifest, {
					signal: instance.closedSignal,
					isClosed: () => instance.closed,
				});
				return instance.guardDispose(unregister);
			},
		};
	}

	if (perms.has("prompt")) {
		host.prompt = {
			addSlot: (id, render, opts) => {
				const unregister = deps.sessionBridge.registerPrompt(manifest.id, id, render, opts?.priority ?? 100, () => instance.closed);
				return instance.guardDispose(unregister);
			},
		};
	}

	if (perms.has("http")) {
		host.http = {
			handle: (method, path, fn) => {
				const unregister = deps.hooks.register(manifest.id, method, path, fn as (req: PluginHttpRequest) => Promise<PluginHttpResponse> | PluginHttpResponse);
				return instance.guardDispose(unregister);
			},
		};
	}

	if (perms.has("storage")) {
		const assertActive = (): void => {
			if (instance.closed) {
				throw new Error(`Plugin "${manifest.id}" instance is disposed (stale storage access)`);
			}
		};
		host.storage = {
			get: async <T = unknown>(key: string): Promise<T | undefined> => {
				assertActive();
				return (await deps.storage.get(manifest.id, key)) as T | undefined;
			},
			set: async (key, value) => {
				assertActive();
				return deps.storage.set(manifest.id, key, value);
			},
			delete: async (key) => {
				assertActive();
				return deps.storage.delete(manifest.id, key);
			},
		};
	}

	if (perms.has("events")) {
		host.events = createEventsBridge(manifest.id, instance, deps.eventBus, deps.publishPluginEvent);
	}

	return host as PluginHost;
}
