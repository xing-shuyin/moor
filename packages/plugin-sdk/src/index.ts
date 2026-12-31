import type { PluginManifest, PluginPermission, PluginSlotName } from "@app/protocol";

/**
 * 插件开发公开契约：零运行时依赖，对 @app/protocol 仅 import type。
 * server.mjs 与 client.mjs 由插件作者打包为单文件自包含 ESM（或纯手写 JS）。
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
	/** 必须出现在 manifest.contributes.tools 中（通过 builtins 覆盖内置工具时除外） */
	name: string;
	description?: string;
	readOnly?: boolean;
	capabilities?: readonly ("fs:read" | "fs:write" | "exec" | "net" | "spawn")[];
	/** JSON Schema object */
	parameters: Record<string, unknown>;
	execute(args: Record<string, unknown>, execCtx: { signal: AbortSignal; sessionId?: string; callId?: string }): Promise<unknown>;
}

export interface PluginHttpRequest {
	method: string;
	/** 去掉挂载前缀后的相对路径 */
	path: string;
	/** 动态路由参数（`:name` / `*`） */
	params?: Record<string, string>;
	query: Record<string, string | string[]>;
	body: unknown;
	/** 非 JSON 请求体原始字节（Buffer，≤50MB） */
	rawBody?: Uint8Array;
	/** 客户端断开或超时触发 */
	signal?: AbortSignal;
	/** 仅白名单 headers */
	headers: Record<string, string>;
}

export interface PluginSseWriter {
	send(data: unknown, event?: string): void;
	comment(text: string): void;
	readonly closed: boolean;
}

export interface PluginHttpResponse {
	/** 默认 200，限制 100–599 */
	status?: number;
	/** 对象默认 JSON 序列化；string 按文本；Buffer/Uint8Array 按二进制直写 */
	body?: unknown;
	headers?: Record<string, string>;
	/** 钩子级超时覆盖（毫秒；0 表示不超时，适合长任务） */
	timeoutMs?: number;
	/** SSE 处理器：收到 writer.send 后实时推流，返回后自动结束；传入函数时不走普通 body */
	sse?: (writer: PluginSseWriter) => void | Promise<void>;
}

export interface PluginSessionHandle {
	readonly id: string;
	readonly title?: string;
	readonly workspaceId?: string;
}

export interface PluginTurnResult {
	readonly conversationId: string;
	readonly finalText: string;
	readonly error?: string;
	readonly aborted?: boolean;
	readonly durationMs?: number;
}

export interface JsonSchemaLike {
	[key: string]: unknown;
}

export interface ModelCompleteOptions {
	model?: string;
	system?: string;
	messages?: Array<{ role: "system" | "user" | "assistant"; content: string }>;
	prompt?: string;
	thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
	maxTokens?: number;
	signal?: AbortSignal;
	/** JSON Schema：约束模型输出结构化 JSON 并解析返回 json */
	jsonSchema?: JsonSchemaLike;
	timeoutMs?: number;
}

export interface ModelCompleteResult {
	readonly text: string;
	readonly json?: unknown;
	readonly model?: string;
	readonly usage?: { input?: number; output?: number; total?: number };
	readonly stopReason?: string;
}

export interface PluginJobDef {
	name: string;
	/** 三/五/六段 Cron 表达式（使用 croner） */
	cron?: string;
	timezone?: string;
	/** 固定间隔毫秒 */
	intervalMs?: number;
	/** 一次性延迟毫秒（配合 delayMs） */
	delayMs?: number;
	enabled?: boolean;
	overlap?: "skip" | "queue" | "parallel";
	timeoutMs?: number;
	retry?: { maxAttempts?: number; backoffMs?: number; factor?: number };
	/** 重启时补跑错过的任务（毫秒窗口） */
	missedGraceMs?: number;
	payload?: unknown;
}

export interface PluginJobRun {
	readonly id: string;
	readonly jobName: string;
	readonly status: "running" | "ok" | "error" | "timeout" | "skipped" | "cancelled";
	readonly startedAt: number;
	readonly finishedAt?: number;
	readonly error?: string;
	readonly result?: unknown;
	readonly attempt?: number;
	readonly trigger?: "schedule" | "manual" | "catchup";
}

export interface DataQuery {
	where?: Record<string, unknown> | { field: string; op: "eq" | "ne" | "gt" | "gte" | "lt" | "lte" | "in" | "contains"; value: unknown }[];
	orderBy?: string;
	order?: "asc" | "desc";
	limit?: number;
	offset?: number;
}

export interface PolicyRule {
	id?: string;
	effect: "allow" | "deny" | "ask";
	tools?: string[];
	/** 简易 glob（如 bash、plugin__*__write*） */
	plugins?: string[];
	/** 参数点路径匹配（如 { "command": "rm -rf*" } 或正则字符串 "/^rm\\s+-rf/"） */
	argsMatch?: Record<string, unknown>;
	reason?: string;
	priority?: number;
}

export interface MetricSnapshot {
	readonly name: string;
	readonly type: "counter" | "gauge" | "histogram";
	readonly value: number;
	readonly labels?: Record<string, string>;
	readonly count?: number;
	readonly avg?: number;
	readonly max?: number;
}

export type PluginEventSource = "chat:turn_end" | "schedules:changed" | "interaction:changed" | (string & {});

/** 全流程钩子统一上下文：可透传 signal，failClosed 控制钩子抛错时是否阻断原流程。 */
export interface PipelineHookContext {
	readonly point: string;
	readonly pluginId: string;
	readonly signal?: AbortSignal;
}

export type PipelineHandler<T = any> = (value: T, ctx: PipelineHookContext) => T | void | Promise<T | void>;
export type PipelineBailHandler<T = any, R = unknown> = (value: T, ctx: PipelineHookContext) => R | undefined | Promise<R | undefined>;
export type PipelineAroundHandler<T = any, R = any> = (value: T, next: (nextValue?: T) => Promise<R>, ctx: PipelineHookContext) => Promise<R> | R;

export interface ProfilePatchInput {
	/** 禁用的会话内置插件 id（如 "plugin-shell-tool"） */
	disable?: string[];
	/** 新增或替换会话插件定义（纯 JS 对象：{ id, requires?, provides?, apply(ctx) {} }） */
	insert?: SessionPluginDefInput[];
	replace?: Record<string, SessionPluginDefInput>;
}

export interface SessionPluginDefInput {
	id: string;
	description?: string;
	requires?: string[];
	provides?: string[];
	apply(ctx: {
		pluginId: string;
		get(key: string): any;
		tryGet(key: string): any;
		has(key: string): boolean;
		effect(fn: () => void | Promise<void>): void;
		on(event: string, fn: (payload: any) => void): () => void;
		emit(event: string, payload: any): void;
		onBail(event: string, fn: (payload: any) => any): () => void;
		onWaterfall(event: string, fn: (value: any) => any): () => void;
		waterfall(event: string, value: any): Promise<any>;
		bail(event: string, value: any): Promise<any>;
		[key: string]: any;
	}): void | Promise<void>;
}

export interface BuiltinToolInfo {
	name: string;
	description: string;
	readOnly: boolean;
	namespace?: string;
	origin: "builtin" | "plugin" | "overridden";
}

export interface ToolCallInfo {
	readonly sessionId: string;
	readonly callId: string;
	readonly name: string;
	args: Record<string, unknown>;
	readonly signal: AbortSignal;
}

export type ToolMiddlewareFn = (call: ToolCallInfo, next: (args?: Record<string, unknown>) => Promise<unknown>) => Promise<unknown> | unknown;


export interface ServerPluginI18n {
	/** 当前解析后的界面 locale（基于 settings.locale + Accept-Language / 系统环境解析） */
	resolve(): string;
	/** 从请求 Accept-Language / 显式偏好解析目标 locale */
	localeFor(req?: { headers?: Record<string, string | string[] | undefined> }): string;
	/** 同步翻译内置/插件常用键（t(key, params?, locale?)） */
	t(key: string, params?: Record<string, string | number | boolean | null>, locale?: string): string;
	/** 异步翻译完整合并目录（插件自身 locales/*.json 优先 + 宿主合并语言包 + 中英内置回退） */
	tAsync(key: string, params?: Record<string, string | number | boolean | null>, locale?: string): Promise<string>;
}

export interface PluginHost {
	readonly manifest: Readonly<PluginManifest>;
	readonly epoch: number;
	/** 实例级取消信号：插件停用或重载时触发 abort */
	readonly signal: AbortSignal;
	/** 登记清理函数，插件停用时逆序执行 */
	effect(dispose: () => void | Promise<void>): void;
	/** 服务端多语言：外部渠道文案渲染与插件可见文本翻译（同步使用需先预加载目录或用 translate） */
	readonly i18n: ServerPluginI18n;

	// 按 permissions 条件存在：
	readonly tools?: {
		/** 仅允许注册 manifest.contributes.tools 已声明的 name；自动加命名空间 plugin__<id>__<name> */
		register(def: PluginToolDef): DisposeFn;
		/** 动态注册任意短名工具（需 manifest.contributes.dynamicTools=true 或已有同名声明），适合 MCP/连接器 */
		registerDynamic(def: PluginToolDef & { exposure?: "direct" | "deferred" }): DisposeFn;
		/** 列出当前会话桥可见的全部工具名 */
		list(): string[];
	};
	readonly prompt?: {
		addSlot(
			id: string,
			render: (ctx: { sessionId: string; cwd?: string }) => string | undefined,
			opts?: { priority?: number },
		): DisposeFn;
	};
	readonly http?: {
		/** 挂载到 `/api/plugins/<id>/hooks<path>` */
		handle(method: string, path: string, fn: (req: PluginHttpRequest) => Promise<PluginHttpResponse> | PluginHttpResponse): DisposeFn;
		/** 权限 http：挂载动态子路由（支持 `:param` 与尾部 `*`），URL 为 `/api/plugins/<id>/hooks<path>` */
		route(method: string, pathPattern: string, fn: (req: PluginHttpRequest) => Promise<PluginHttpResponse> | PluginHttpResponse): DisposeFn;
		/** 权限 pipeline + http：挂载全局 Express 风格中间件（挂载在 /api 下，pathPrefix 为空或 "/xxx"） */
		middleware?(fn: (req: unknown, res: unknown, next: (err?: unknown) => void) => void | Promise<void>, opts?: { pathPrefix?: string }): DisposeFn;
		/** 插件内便捷调用本插件 HTTP hooks（含超时、取消、请求去重与统一错误） */
		fetch?(path: string, opts?: { method?: string; query?: Record<string, string>; body?: unknown; signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
	};
	readonly storage?: {
		get<T = unknown>(key: string): Promise<T | undefined>;
		set(key: string, value: unknown): Promise<void>;
		delete(key: string): Promise<void>;
	};
	readonly events?: {
		on(source: PluginEventSource, cb: (payload: unknown) => void): DisposeFn;
		/** 订阅任意宿主内部自定义事件（bus 通道） */
		subscribe?(topic: string, cb: (payload: unknown) => void): DisposeFn;
		publish?(topic: string, payload: unknown): void;
		emit(type: string, payload: unknown): void;
		/** 持久可靠事件 Outbox（SQLite 日志 + 游标 + 重试 + 死信 + 重放） */
		durable?: {
			publish(topic: string, payload: unknown, opts?: { idempotencyKey?: string }): Promise<string>;
			subscribe(topic: string, cb: (event: { id: string; topic: string; payload: unknown; offset: number }) => Promise<unknown> | unknown, opts?: { retryMs?: number; maxAttempts?: number }): DisposeFn;
			replay(fromOffset: number, opts?: { topic?: string; limit?: number }): Promise<number>;
			deadLetters(): Promise<Array<{ id: number; topic: string; payload: unknown; error: string }>>;
		};
	};

	/** 权限 pipeline：全流程覆盖（提示词/上下文/模型请求与响应/工具前后/回合/投递/压缩/WS 广播/转录） */
	readonly pipeline?: {
		/** waterfall：返回值会传给下一个插件钩子（返回 undefined 表示沿用当前值） */
		on<T = any>(point: string, handler: PipelineHandler<T>, opts?: { priority?: number; failClosed?: boolean; timeoutMs?: number }): DisposeFn;
		/** bail：首个返回非 undefined 的钩子短路后续流程 */
		bail<T = any, R = unknown>(point: string, handler: PipelineBailHandler<T, R>, opts?: { priority?: number; failClosed?: boolean; timeoutMs?: number }): DisposeFn;
		/** around：洋葱中间件，可拦截/包装任意阶段的执行与结果 */
		around<T = any, R = any>(point: string, handler: PipelineAroundHandler<T, R>, opts?: { priority?: number; timeoutMs?: number }): DisposeFn;
		/** 直接触发插件自定义命名管线，用于插件间通信 */
		emit(point: string, value: unknown): Promise<unknown>;
	};

	/** 权限 features：原系统内置工具/功能插件化热插拔 */
	readonly builtins?: {
		list(): BuiltinToolInfo[];
		/** 洋葱包装指定内置工具（或 "*" 全部工具）：可改参数、跳过原工具、改结果，多插件叠放按 priority 串联 */
		wrap(toolName: string, middleware: ToolMiddlewareFn, opts?: { priority?: number }): DisposeFn;
		/** 用插件实现完整替换内置工具（停用/重载后自动恢复内置实现） */
		overrideTool(toolName: string, def: PluginToolDef): DisposeFn;
		/** 临时禁用/恢复内置工具（运行时立即生效） */
		disable(toolNames: string[]): DisposeFn;
		/** 向当前所有会话 Profile 与后续新会话下发引擎级 ProfilePatch（disable/replace/insert PluginDef） */
		patchProfile(patch: ProfilePatchInput): DisposeFn;
		/** 热挂载一个会话引擎插件到所有活跃会话及未来会话（支持热卸载） */
		mountSessionPlugin(def: SessionPluginDefInput): DisposeFn;
	};

	/** 权限 services：跨插件命名服务总线（插件叠插件：A 提供服务，B 调用或包装增强） */
	readonly services?: {
		provide(name: string, impl: Record<string, unknown>, opts?: { replace?: boolean }): DisposeFn;
		/** 装饰/增强其他插件提供的服务：fn 收到 (serviceProxy, original)；支持延迟装饰（服务上线后自动挂载） */
		wrap(name: string, decorator: (original: Record<string, unknown>) => Record<string, unknown>): DisposeFn;
		get(name: string): Record<string, unknown> | undefined;
		has(name: string): boolean;
		list(): string[];
		call(name: string, method: string, ...args: unknown[]): Promise<unknown>;
		/** 服务上线/下线/装饰变化订阅 */
		onChange?(name: string, cb: (name: string) => void): DisposeFn;
		/** 能力契约发现与版本协商（按能力名而非插件 ID 绑定实现，带 Schema 校验与健康路由） */
		capabilities?: {
			provide(def: {
				capability: string;
				version: string;
				impl: Record<string, unknown>;
				priority?: number;
				schema?: Record<string, { params?: JsonSchemaLike; result?: JsonSchemaLike }>;
				health?: () => Promise<boolean> | boolean;
			}): DisposeFn;
			invoke<T = unknown>(capability: string, method: string, ...args: unknown[]): Promise<T>;
			list(capability?: string): Array<{ capability: string; version: string; ownerPluginId: string; priority: number }>;
			onChange(cb: () => void): DisposeFn;
		};
	};

	/** 权限 sessions：正式会话驱动 API */
	readonly sessions?: {
		create(opts?: { title?: string; workspaceId?: string; model?: string; permission?: "full" | "workspace" | "readonly"; extraSystemPrompt?: string }): Promise<PluginSessionHandle>;
		get(conversationId: string): Promise<PluginSessionHandle | undefined>;
		list(opts?: { workspaceId?: string; limit?: number }): Promise<PluginSessionHandle[]>;
		submit(conversationId: string, text: string, opts?: { model?: string; delivery?: "steer" | "queue"; timeoutMs?: number; signal?: AbortSignal; wait?: boolean }): Promise<PluginTurnResult | { accepted: true; delivery?: string }>;
		steer(conversationId: string, text: string): Promise<{ ok: boolean }>;
		cancel(conversationId: string): Promise<{ ok: boolean }>;
		wait(conversationId: string, opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<PluginTurnResult>;
		history(conversationId: string, limit?: number): Promise<unknown[]>;
		delete(conversationId: string): Promise<{ ok: boolean }>;
	};

	/** 权限 models：直接调用模型网关（不经会话循环） */
	readonly models?: {
		list(): Promise<Array<{ id: string; provider?: string; name?: string; contextWindow?: number; reasoning?: boolean }>>;
		complete(opts: ModelCompleteOptions): Promise<ModelCompleteResult>;
		completeJson<T = unknown>(opts: ModelCompleteOptions & { schema?: JsonSchemaLike }): Promise<T>;
		stream(opts: ModelCompleteOptions, onDelta: (delta: string) => void): Promise<ModelCompleteResult>;
	};

	/** 权限 jobs：持久后台任务与定时调度 */
	readonly jobs?: {
		schedule(def: PluginJobDef, handler: (ctx: { jobName: string; runId: string; attempt: number; payload: unknown; signal: AbortSignal }) => Promise<unknown> | unknown): DisposeFn;
		trigger(name: string, payload?: unknown): Promise<PluginJobRun>;
		cancel(name: string): Promise<boolean>;
		pause(name: string): Promise<void>;
		resume(name: string): Promise<void>;
		list(): Promise<Array<PluginJobDef & { nextRunAt?: number | null; lastStatus?: string | null }>>;
		history(name?: string, limit?: number): Promise<PluginJobRun[]>;
	};

	/** 权限 secrets：加密凭证存储与凭证代理 */
	readonly secrets?: {
		set(key: string, value: string | Record<string, unknown>): Promise<void>;
		get(key: string): Promise<string | Record<string, unknown> | undefined>;
		delete(key: string): Promise<void>;
		list(): Promise<string[]>;
		/** 不透明句柄：可把句柄写入普通 KV，调用时再解析 */
		handle(key: string): Promise<{ ref: string }>;
		resolve(ref: string): Promise<string | undefined>;
		/** 凭证代理请求：代注入鉴权头/OAuth 刷新并自动审计（不落 Token） */
		request(opts: {
			secretKey: string;
			url: string;
			method?: string;
			headers?: Record<string, string>;
			body?: string | Record<string, unknown>;
			allowedHosts?: string[];
			allowMethods?: string[];
			timeoutMs?: number;
			signal?: AbortSignal;
		}): Promise<{ status: number; headers: Record<string, string>; body: unknown }>;
	};

	/** 权限 blobs：内容寻址大文件/Blob 存储 */
	readonly blobs?: {
		put(data: Uint8Array | string, opts?: { filename?: string; mimeType?: string }): Promise<{ id: string; size: number; sha256: string }>;
		get(id: string): Promise<Uint8Array | undefined>;
		stat(id: string): Promise<{ size: number; mimeType: string; filename?: string } | undefined>;
		list(): Promise<Array<{ id: string; size: number; mimeType: string }>>;
		delete(id: string): Promise<void>;
	};

	/** 权限 data：SQLite 文档集合、条件查询与版本迁移 */
	readonly data?: {
		put(collection: string, doc: Record<string, unknown> & { id?: string }): Promise<Record<string, unknown> & { id: string }>;
		get<T = Record<string, unknown>>(collection: string, id: string): Promise<T | undefined>;
		delete(collection: string, id: string): Promise<boolean>;
		query<T = Record<string, unknown>>(collection: string, query?: DataQuery): Promise<T[]>;
		count(collection: string, where?: DataQuery["where"]): Promise<number>;
		clear(collection: string): Promise<void>;
		export(): Promise<Record<string, Array<Record<string, unknown>>>>;
		import(data: Record<string, Array<Record<string, unknown>>>): Promise<number>;
		migrate(toVersion: number, migrate: (fromVersion: number) => Promise<void> | void): Promise<void>;
	};

	/** 权限 policy：策略、审批与审计 */
	readonly policy?: {
		addRule(rule: PolicyRule): DisposeFn;
		check(input: { toolName: string; args: Record<string, unknown>; sessionId?: string }): Promise<{ decision: "allow" | "deny" | "ask"; reason?: string }>;
		removeRule(id: string): void;
		removeRules(): void;
		listPendingApprovals(): Array<{ id: string; pluginId: string; title: string; detail?: string }>;
		listRules(): PolicyRule[];
		audit(event: { kind: string; summary: string; data?: unknown }): Promise<void>;
		queryAudit(limit?: number): Promise<Array<{ id: number; kind: string; summary: string; data: unknown; createdAt: number }>>;
		redact(text: string): string;
		/** 创建自定义审批请求并等待批准/拒绝（供非工具场景使用） */
		requestApproval(input: { title: string; detail?: string; timeoutMs?: number }): Promise<{ approved: boolean; reason?: string }>;
		/** 开启自动策略执行：把 host.policy 规则挂进 tool:before_exec 与审计管线（需同时声明 pipeline 权限） */
		autoEnforce?(): DisposeFn;
	};

	/** 权限 telemetry：指标、Span 追踪与健康状态 */
	readonly telemetry?: {
		inc(name: string, value?: number, labels?: Record<string, string>): void;
		gauge(name: string, value: number, labels?: Record<string, string>): void;
		observe(name: string, ms: number, labels?: Record<string, string>): void;
		snapshot(): { metrics: MetricSnapshot[]; health: Array<{ name: string; ok: boolean; detail?: string }> };
		health(name: string, check: () => boolean | Promise<boolean>): DisposeFn;
		/** 开启自动策略执行：把 host.policy 规则挂进 tool:before_exec 与审计管线（需同时声明 pipeline 权限） */
		autoEnforce?(): DisposeFn;
	};

	/** 权限 fs:plugins：修改其他插件源码并触发热重载 */
	readonly pluginStudio?: {
		writeFiles(pluginId: string, files: Record<string, string>): Promise<unknown>;
	};
}


export interface ClientPluginI18n {
	readonly locale: string;
	readonly dir: "ltr" | "rtl";
	t(key: string, params?: Record<string, string | number | boolean | null>): string;
	rich(key: string, params?: Record<string, string | number | boolean | null>): string[];
	onChange(cb: (locale: string) => void): DisposeFn;
}

export interface ClientHost {
	readonly manifest: Readonly<PluginManifest>;
	readonly epoch: number;
	readonly signal: AbortSignal;
	effect(dispose: () => void | Promise<void>): void;
	/** 插件自身本地化（无需 i18n 权限）；翻译插件自身 locales/<locale>.json 文案并订阅语言切换 */
	readonly i18n: ClientPluginI18n;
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
	/** 权限 ui:commands：桥接现有 composer-registry + 插件间命令总线 */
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
		/** 注册可被其他插件调用的命名命令（插件叠插件） */
		register(name: string, fn: (args?: unknown) => unknown | Promise<unknown>): DisposeFn;
		invoke(name: string, args?: unknown): Promise<unknown>;
		list(): string[];
	};
	/** 权限 events：订阅服务端通过 host.events.emit 发来的同名事件（已按 pluginId + epoch 过滤） */
	readonly events?: {
		on(type: string, cb: (payload: unknown) => void): DisposeFn;
	};
	/** 权限 ui:notify：复用宿主 toast 与 notify.ts */
	readonly ui?: {
		notify(message: string, level?: "info" | "warn" | "error"): void;
		injectStyle(cssText: string): DisposeFn;
			/** 挂载任意全局 DOM 浮层（自动生命周期回收） */
		overlay(mount: (el: HTMLElement) => void | (() => void)): DisposeFn;
		/** 轻量模态弹窗组件工具包（原生 DOM，无框架依赖，自动按主题 token 着色） */
		modal?(opts: { title: string; body: HTMLElement | string; onClose?: () => void }): DisposeFn;
		confirm?(opts: { title: string; message: string; confirmText?: string; danger?: boolean }): Promise<boolean>;
	};
	/** 权限 ui:pipeline：前端交互全流程钩子（提交前 prompt:submit、WS 入站事件 ws:inbound） */
	readonly pipeline?: {
		on<T = any>(point: string, handler: (value: T) => T | undefined | Promise<T | undefined>, opts?: { priority?: number }): DisposeFn;
	};
	/** 权限 http：前端直接请求本插件 HTTP hooks（统一错误/超时/取消） */
	readonly http?: {
		fetch(path: string, opts?: { method?: string; body?: unknown; signal?: AbortSignal; timeoutMs?: number }): Promise<unknown>;
	};
	/** 只读环境上下文快照 + 变更订阅 */
	readonly context: {
		getSnapshot(): { activeConversationId: string | null; activeWorkspaceId: string | null; theme: string };
		subscribe(cb: () => void): DisposeFn;
	};
}
