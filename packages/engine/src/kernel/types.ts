import type { CoreAssistantMessage, CoreMessage, ModelRef, ModelTransport, ThinkingLevel, ToolSchema } from "../transport/types.js";
import type { ToolResult } from "../runtime/tool-registry.js";
import type { ExecutionBackend } from "../backends/types.js";
import type { ToolRegistry } from "../runtime/tool-registry.js";
import type { PromptComposer } from "../runtime/prompt-composer.js";
import type { CompactionTrigger, Compactor } from "../runtime/compactor.js";

/**
 * 微内核服务表：各层通过 `ctx.provide(key, svc)` 注入、通过 `ctx.get(key)` 消费。
 * 新增服务时只需在此扩展（或通过 TypeScript 模块合并扩展），无隐式全局单例。
 */
export interface ServiceMap {
	transport: ModelTransport;
	execBackend: ExecutionBackend;
	tools: ToolRegistry;
	promptComposer: PromptComposer;
	compactor: Compactor;
	[key: string]: unknown;
}

export type ServiceKey = keyof ServiceMap & string;

/** 广播事件表（emit / on）：强类型定义，支持模块合并扩展。 */
export interface CoreEventMap {
	"service:provided": { readonly key: ServiceKey; readonly scopeId: string };
	"service:disposed": { readonly key: ServiceKey; readonly scopeId: string };
	"session:restored": { readonly sessionId: string; readonly messageCount: number };
	"session:compacted": {
		readonly sessionId: string;
		readonly keptCount: number;
		readonly trigger: CompactionTrigger;
		readonly tokensBefore?: number;
		readonly tokensAfter?: number;
	};
	"session:usage_updated": {
		readonly sessionId: string;
		readonly contextTokens: number | null;
		readonly contextWindow?: number;
	};
	/** 插话队列被回合循环排空（即将写入消息历史与转录）时触发。 */
	"session:steer_drained": {
		readonly sessionId: string;
		readonly messages: readonly CoreMessage[];
	};
	/** 会话投递入口（prompt / steer / follow_up）广播，供全流程插件观测 */
	"session:submit": {
		readonly sessionId: string;
		readonly mode: string;
		readonly content: string | readonly import("../transport/types.js").CoreContentBlock[];
	};
	"turn:started": { readonly sessionId: string };
	"turn:ended": { readonly sessionId: string; readonly steps: number; readonly aborted: boolean };
}

/**
 * 短路拦截事件表（bail）：首个返回非 undefined 的监听器立即终止后续执行并返回该值。
 * 值类型固定为 `[payload, result]` 元组。
 */
export interface BailEventMap {
	"turn:before_prompt": [
		payload: { readonly sessionId: string; readonly text: string },
		result: { readonly blocked: true; readonly reason: string },
	];
	"tool:before_exec": [
		payload: { readonly sessionId: string; readonly toolName: string; readonly args: Record<string, unknown> },
		result: { readonly allow: false; readonly reason: string },
	];
	"submit:before": [
		payload: {
			readonly sessionId: string;
			readonly content: string | readonly import("../transport/types.js").CoreContentBlock[];
			readonly mode: string;
		},
		result: { readonly reject: true; readonly reason: string },
	];
	"turn:before_step": [
		payload: { readonly sessionId: string; readonly step: number },
		result: { readonly stop: true; readonly reason: string },
	];
	"compaction:before_exec": [
		payload: { readonly sessionId: string; readonly trigger: CompactionTrigger },
		result: { readonly cancel: true },
	];
}

/**
 * 管线变换事件表（waterfall）：按注册顺序串联执行，上一个监听器的返回值作为下一个的输入。
 */
export interface WaterfallEventMap {
	"prompt:compose": { readonly sessionId: string; readonly systemPrompt: string };
	"context:messages": { readonly sessionId: string; readonly messages: readonly CoreMessage[] };
	"turn:input": { readonly sessionId: string; readonly text: string };
	"model:request": {
		readonly sessionId: string;
		readonly model: ModelRef;
		readonly systemPrompt: string;
		readonly messages: readonly CoreMessage[];
		readonly tools: readonly ToolSchema[];
		readonly thinkingLevel?: ThinkingLevel;
	};
	"model:response": { readonly sessionId: string; readonly message: CoreAssistantMessage };
	"tool:after_exec": {
		readonly sessionId: string;
		readonly toolName: string;
		readonly callId: string;
		readonly args: Record<string, unknown>;
		readonly result: ToolResult;
	};
	"compaction:before": {
		readonly sessionId: string;
		readonly trigger: CompactionTrigger;
		readonly summary: string;
		readonly keptMessages: readonly CoreMessage[];
	};
	/** 消息写入 Transcript 前（可脱敏/改写；message 置空则跳过本条落盘） */
	"transcript:append": { readonly sessionId: string; readonly message: CoreMessage | null };
}

export type CleanupFn = () => void | Promise<void>;

export interface PluginContext {
	readonly pluginId: string;
	readonly scopeId: string;
	readonly disposed: boolean;
	provide<K extends ServiceKey>(key: K, service: ServiceMap[K]): void;
	get<K extends ServiceKey>(key: K): ServiceMap[K];
	tryGet<K extends ServiceKey>(key: K): ServiceMap[K] | undefined;
	has(key: ServiceKey): boolean;
	effect(cleanup: CleanupFn): void;
	/** 派生子作用域：继承父级服务查找，拥有独立的 cleanup 栈与局部覆盖，随父级自动级联释放。 */
	fork(scopeId?: string): PluginContext;
	/** 释放当前作用域及其所有子作用域的副作用与局部服务。 */
	dispose(): Promise<void>;
	/**
	 * 在当前会话作用域上运行时热挂载一个 `PluginDef`（子作用域隔离，不影响兄弟插件），
	 * 返回幂等卸载函数；父作用域 dispose 时自动级联释放。
	 */
	mountPlugin(plugin: PluginDef): Promise<() => Promise<void>>;
	/**
	 * 响应式依赖注入：当 `deps` 全部就绪时在独立子作用域中执行 `apply`；
	 * 任一依赖替换或撤下时自动释放旧子作用域并按新依赖重挂。
	 */
	inject<const Deps extends readonly ServiceKey[]>(
		deps: Deps,
		apply: (ctx: PluginContext) => void | Promise<void>,
	): () => void;
	on<E extends keyof CoreEventMap & string>(event: E, handler: (payload: CoreEventMap[E]) => void): () => void;
	emit<E extends keyof CoreEventMap & string>(event: E, payload: CoreEventMap[E]): void;
	onBail<E extends keyof BailEventMap & string>(
		event: E,
		handler: (payload: BailEventMap[E][0]) => BailEventMap[E][1] | undefined | Promise<BailEventMap[E][1] | undefined>,
	): () => void;
	bail<E extends keyof BailEventMap & string>(
		event: E,
		payload: BailEventMap[E][0],
	): Promise<BailEventMap[E][1] | undefined>;
	onWaterfall<E extends keyof WaterfallEventMap & string>(
		event: E,
		handler: (value: WaterfallEventMap[E]) => WaterfallEventMap[E] | Promise<WaterfallEventMap[E]>,
	): () => void;
	waterfall<E extends keyof WaterfallEventMap & string>(
		event: E,
		initial: WaterfallEventMap[E],
	): Promise<WaterfallEventMap[E]>;
}

export interface PluginDef {
	readonly id: string;
	readonly description?: string;
	readonly requires?: readonly ServiceKey[];
	readonly provides?: readonly ServiceKey[];
	apply(ctx: PluginContext): void | Promise<void>;
}

export interface ProfilePatch {
	readonly source?: string;
	readonly insert?: readonly PluginDef[];
	readonly replace?: Readonly<Record<string, PluginDef>>;
	readonly disable?: readonly string[];
}

export interface ProfileRowDump {
	readonly id: string;
	readonly enabled: boolean;
	readonly source: string;
	readonly replacedBy?: string;
	readonly disabledBy?: string;
	readonly requires: readonly ServiceKey[];
	readonly provides: readonly ServiceKey[];
}

export interface HostDump {
	readonly plugins: readonly ProfileRowDump[];
	readonly services: readonly string[];
}
