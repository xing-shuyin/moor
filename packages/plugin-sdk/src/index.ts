import type { PluginManifest, PluginPermission, PluginSlotName } from "@app/protocol";

/**
 * 插件开发公开契约：零运行时依赖，对 @app/protocol 仅 import type。
 * server.mjs 与 client.mjs 由插件作者打包为单文件自包含 ESM（bundle 内联 defineServerPlugin/defineClientPlugin identity）。
 */
export type { PluginManifest, PluginPermission, PluginSlotName };

export type DisposeFn = () => void;

export interface ServerPlugin {
	activate(host: PluginHost): void | Promise<void>;
}

export interface ClientPlugin {
	activate(host: ClientHost): void | Promise<void>;
}

export function defineServerPlugin(def: ServerPlugin): ServerPlugin;
export function defineServerPlugin(def: (host: PluginHost) => void | Promise<void>): ServerPlugin;
export function defineServerPlugin(def: ServerPlugin | ((host: PluginHost) => void | Promise<void>)): ServerPlugin {
	return typeof def === "function" ? { activate: def } : def;
}

export function defineClientPlugin(def: ClientPlugin): ClientPlugin;
export function defineClientPlugin(def: (host: ClientHost) => void | Promise<void>): ClientPlugin;
export function defineClientPlugin(def: ClientPlugin | ((host: ClientHost) => void | Promise<void>)): ClientPlugin {
	return typeof def === "function" ? { activate: def } : def;
}

export interface PluginToolDef {
	/** 必须出现在 manifest.contributes.tools 中 */
	name: string;
	/** 可选覆盖；缺省用 manifest 声明的 description */
	description?: string;
	/** 若提供，必须与 manifest 一致或为 false（禁止把声明为只读的工具改成写工具） */
	readOnly?: boolean;
	/** JSON Schema object */
	parameters: Record<string, unknown>;
	execute(args: Record<string, unknown>, execCtx: { signal: AbortSignal }): Promise<unknown>;
}

export interface PluginHttpRequest {
	method: string;
	/** 去掉 /api/plugins/<id>/hooks 前缀后的相对精确路径，如 "/ping" */
	path: string;
	query: Record<string, string | string[]>;
	body: unknown;
	/** 仅白名单 headers（不透传 cookie 等敏感头） */
	headers: Record<string, string>;
}

export interface PluginHttpResponse {
	/** 默认 200，限制 100–599 */
	status?: number;
	/** 对象默认 JSON 序列化 */
	body?: unknown;
	/** 黑名单过滤 set-cookie、content-security-policy 等敏感响应头 */
	headers?: Record<string, string>;
}

export type PluginEventSource = "chat:turn_end" | "schedules:changed" | "interaction:changed";

export interface PluginHost {
	readonly manifest: Readonly<PluginManifest>;
	readonly epoch: number;
	/** 实例级取消信号：插件停用或重载时触发 abort */
	readonly signal: AbortSignal;
	/** 登记清理函数，插件停用时逆序执行 */
	effect(dispose: () => void | Promise<void>): void;

	// 按 permissions 条件存在：
	readonly tools?: {
		/** 仅允许注册 manifest.contributes.tools 已声明的 name；自动加命名空间 plugin__<id>__<name> */
		register(def: PluginToolDef): DisposeFn;
	};
	readonly prompt?: {
		addSlot(
			id: string,
			render: (ctx: { sessionId: string; cwd?: string }) => string | undefined,
			opts?: { priority?: number },
		): DisposeFn;
	};
	readonly http?: {
		handle(method: string, path: string, fn: (req: PluginHttpRequest) => Promise<PluginHttpResponse> | PluginHttpResponse): DisposeFn;
	};
	readonly storage?: {
		get<T = unknown>(key: string): Promise<T | undefined>;
		set(key: string, value: unknown): Promise<void>;
		delete(key: string): Promise<void>;
	};
	readonly events?: {
		on(source: PluginEventSource, cb: (payload: unknown) => void): DisposeFn;
		emit(type: string, payload: unknown): void;
	};
}

export interface ClientHost {
	readonly manifest: Readonly<PluginManifest>;
	readonly epoch: number;
	readonly signal: AbortSignal;
	effect(dispose: () => void | Promise<void>): void;
	readonly slots?: {
		mount(m: {
			slot: PluginSlotName;
			id: string;
			align?: "start" | "center" | "end";
			order?: number;
			/** 元数据：用于清单展示与图标提示；rightpanel.tabs 图标按钮由插件 mount 自绘 */
			title?: string;
			icon?: string;
			mount(el: HTMLElement): void | (() => void);
		}): DisposeFn;
	};
	/** 权限 ui:commands：桥接现有 composer-registry，拒绝覆盖内置命令 */
	readonly commands?: {
		registerSlash(def: {
			name: string;
			description: string;
			hint?: string;
			run(ctx: { args: string }): string | void | Promise<string | void>;
		}): DisposeFn;
		registerMention(provider: {
			id: string;
			label?: string;
			search(
				query: string,
			): Array<{ id: string; title: string; subtitle?: string; text?: string }> | Promise<Array<{ id: string; title: string; subtitle?: string; text?: string }>>;
		}): DisposeFn;
	};
	/** 权限 events：订阅服务端通过 host.events.emit 发来的同名事件（已按 pluginId + epoch 过滤） */
	readonly events?: {
		on(type: string, cb: (payload: unknown) => void): DisposeFn;
	};
	/** 权限 ui:notify：复用宿主 toast 与 notify.ts */
	readonly ui?: {
		notify(message: string, level?: "info" | "warn" | "error"): void;
		injectStyle(cssText: string): DisposeFn;
	};
	/** 只读环境上下文快照 + 变更订阅 */
	readonly context: {
		getSnapshot(): { activeConversationId: string | null; activeWorkspaceId: string | null; theme: string };
		subscribe(cb: () => void): DisposeFn;
	};
}
