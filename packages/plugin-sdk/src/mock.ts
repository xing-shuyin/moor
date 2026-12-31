import type { PluginHost, PluginToolDef, ProfilePatchInput, PluginManifest } from "@app/plugin-sdk";

/**
 * 离线插件开发与测试工具包（`@app/plugin-sdk/mock`）：
 * 不需要启动服务器或 SQLite，即可在 Vitest / Node 脚本里测试插件 `activate` 逻辑：
 * - 捕获插件注册的工具、HTTP hooks、服务、管线钩子与定时任务；
 * - 支持手动触发工具、HTTP 请求、管线点位与任务；
 * - `dispose()` 一次性清理所有注册，验证副作用回收。
 */
export function createMockPluginHost(
	manifest: Partial<PluginManifest> = {},
): {
	host: PluginHost;
	tools: Map<string, PluginToolDef>;
	httpRoutes: Map<string, (req: unknown) => Promise<unknown> | unknown>;
	services: Map<string, Record<string, unknown>>;
	pipelineHooks: Map<string, Array<(v: unknown) => unknown>>;
	callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
	callHttp(method: string, path: string, body?: unknown): Promise<unknown>;
	dispose(): Promise<void>;
} {
	const allPermissions = [
		"tools", "prompt", "http", "events", "storage", "ui:slots", "ui:commands", "ui:notify",
		"pipeline", "features", "services", "fs:plugins", "ui:pipeline",
		"sessions", "models", "jobs", "secrets", "blobs", "data", "policy", "telemetry", "i18n",
	] as const;
	const fullManifest: PluginManifest = {
		id: manifest.id ?? "mock-plugin",
		name: manifest.name ?? "Mock Plugin",
		version: manifest.version ?? "0.1.0",
		permissions: [...(manifest.permissions ?? allPermissions)],
		...(manifest.contributes ? { contributes: manifest.contributes } : {}),
	};
	const controller = new AbortController();
	const cleanups: Array<() => void | Promise<void>> = [];
	const guard = (fn: () => void): (() => void) => {
		cleanups.push(fn);
		return fn;
	};
	const tools = new Map<string, PluginToolDef>();
	const httpRoutes = new Map<string, (req: unknown) => Promise<unknown> | unknown>();
	const services = new Map<string, Record<string, unknown>>();
	const pipelineHooks = new Map<string, Array<(v: unknown) => unknown>>();
	const kv = new Map<string, unknown>();

	const host: Record<string, unknown> = {
		manifest: fullManifest,
		i18n: {
			resolve: () => "zh-CN",
			localeFor: () => "zh-CN",
			t: (key: string) => key,
			tAsync: async (key: string) => key,
		},
		epoch: 1,
		signal: controller.signal,
		effect: (fn: () => void | Promise<void>) => { cleanups.push(fn); },
		tools: {
			register: (def: PluginToolDef) => {
				tools.set(`plugin__${fullManifest.id}__${def.name}`, def);
				return guard(() => { tools.delete(`plugin__${fullManifest.id}__${def.name}`); });
			},
			registerDynamic: (def: PluginToolDef) => {
				tools.set(`plugin__${fullManifest.id}__${def.name}`, def);
				return guard(() => { tools.delete(`plugin__${fullManifest.id}__${def.name}`); });
			},
			list: () => [...tools.keys()],
		},
		http: {
			handle: (method: string, path: string, fn: (req: unknown) => unknown) => {
				httpRoutes.set(`${method.toUpperCase()} ${path}`, fn);
				return guard(() => { httpRoutes.delete(`${method.toUpperCase()} ${path}`); });
			},
			route: (method: string, path: string, fn: (req: unknown) => unknown) => {
				httpRoutes.set(`${method.toUpperCase()} ${path}`, fn);
				return guard(() => { httpRoutes.delete(`${method.toUpperCase()} ${path}`); });
			},
		},
		storage: {
			get: async (k: string) => kv.get(k),
			set: async (k: string, v: unknown) => { kv.set(k, v); },
			delete: async (k: string) => { kv.delete(k); },
		},
		pipeline: {
			on: (point: string, handler: (v: unknown) => unknown) => {
				const list = pipelineHooks.get(point) ?? [];
				list.push(handler);
				pipelineHooks.set(point, list);
				return guard(() => { pipelineHooks.set(point, (pipelineHooks.get(point) ?? []).filter((h) => h !== handler)); });
			},
			bail: (point: string, handler: (v: unknown) => unknown) => {
				const list = pipelineHooks.get(point) ?? [];
				list.push(handler);
				pipelineHooks.set(point, list);
				return guard(() => {});
			},
			around: () => () => {},
			emit: async (point: string, value: unknown) => {
				let cur = value;
				for (const h of pipelineHooks.get(point) ?? []) {
					const out = await h(cur);
					if (out !== undefined) cur = out;
				}
				return cur;
			},
		},
		services: {
			provide: (name: string, impl: Record<string, unknown>) => {
				services.set(name, impl);
				return guard(() => { services.delete(name); });
			},
			wrap: () => () => {},
			get: (name: string) => services.get(name),
			has: (name: string) => services.has(name),
			list: () => [...services.keys()],
			call: async (name: string, method: string, ...args: unknown[]) => {
				const svc = services.get(name);
				const fn = svc?.[method] as ((...a: unknown[]) => unknown) | undefined;
				if (!fn) throw new Error(`Mock service ${name}.${method} not found`);
				return fn(...args);
			},
		},
		builtins: {
			list: () => [],
			wrap: () => () => {},
			overrideTool: () => () => {},
			disable: () => () => {},
			patchProfile: (_p: ProfilePatchInput) => () => {},
			mountSessionPlugin: () => () => {},
		},
		prompt: { addSlot: () => () => {} },
		events: {
			on: () => () => {},
			subscribe: () => () => {},
			publish: () => {},
			emit: () => {},
		},
		pluginStudio: { writeFiles: async () => ({}) },
	};

	const activeHost = host as unknown as PluginHost;
	return {
		host: activeHost,
		tools,
		httpRoutes,
		services,
		pipelineHooks,
		callTool: async (name: string, args: Record<string, unknown>) => {
			const full = name.startsWith("plugin__") ? name : `plugin__${fullManifest.id}__${name}`;
			const def = tools.get(full);
			if (!def) throw new Error(`Mock tool not found: ${full}`);
			return def.execute(args, { signal: controller.signal });
		},
		callHttp: async (method: string, path: string, body?: unknown) => {
			const fn = httpRoutes.get(`${method.toUpperCase()} ${path}`);
			if (!fn) throw new Error(`Mock HTTP route not found: ${method} ${path}`);
			return fn({ method: method.toUpperCase(), path, body, query: {}, params: {}, headers: {} });
		},
		dispose: async () => {
			controller.abort();
			for (const c of [...cleanups].reverse()) await c();
			cleanups.length = 0;
		},
	};
}
