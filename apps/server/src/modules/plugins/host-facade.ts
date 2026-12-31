import { BUILTIN_CATALOGS, formatMessage } from "@app/i18n";
import type {
	PipelineAroundHandler,
	PipelineBailHandler,
	PipelineHandler,
	PluginHost,
	PluginHttpRequest,
	PluginHttpResponse,
	PluginToolDef,
	ToolMiddlewareFn,
	ProfilePatchInput,
} from "@app/plugin-sdk";
import { PLUGIN_ID_PATTERN, PLUGIN_TOOL_NAME_PATTERN, type PluginManifest } from "@app/protocol";
import type { ToolMiddleware } from "@app/engine";
import type { PluginInstance } from "./instance.js";
import type { SessionBridge } from "./bridges/session.bridge.js";
import type { HookRegistry } from "./bridges/http.bridge.js";
import type { MiddlewareBridge } from "./bridges/middleware.bridge.js";
import type { PipelineBus } from "./pipeline.js";
import type { ServiceBus } from "./service-bus.js";
import type { PluginStorage } from "./storage.js";
import type { EventBus } from "../../infra/events.js";
import { createEventsBridge, type CustomEventHub } from "./bridges/events.bridge.js";

export interface FacadeDeps {
	readonly sessionBridge: SessionBridge;
	readonly hooks: HookRegistry;
	readonly storage: PluginStorage;
	readonly eventBus: EventBus;
	readonly publishPluginEvent: (pluginId: string, epoch: number, type: string, payload: unknown) => void;
	readonly pipeline?: PipelineBus;
	readonly services?: ServiceBus;
	readonly middleware?: MiddlewareBridge;
	readonly customHub?: CustomEventHub;
	readonly getDepth?: (pluginId: string) => number;
	readonly writePluginFiles?: (pluginId: string, files: Record<string, string>) => Promise<unknown>;
	readonly sessions?: import("./platform/sessions.js").SessionDriver;
	readonly models?: import("./platform/models.js").ModelDirectService;
	readonly jobs?: import("./platform/jobs.js").JobService;
	readonly secrets?: import("./platform/secrets.js").SecretsService;
	readonly blobs?: import("./platform/blobs.js").BlobStore;
	readonly data?: import("./platform/data.js").DocumentDataService;
	readonly policy?: import("./platform/policy.js").PolicyAuditService;
	readonly telemetry?: import("./platform/telemetry.js").TelemetryService;
	readonly capabilities?: import("./platform/capabilities.js").CapabilityRegistry;
	readonly outbox?: import("./platform/outbox.js").OutboxService;
	readonly locales?: import("./locales.js").PluginLocaleService;
	readonly getLocalePreference?: () => string;
}

/** 常用全流程点位参考（未列出的自定义点位名同样允许挂载）。 */
const KNOWN_POINTS = new Set([
	"prompt:compose", "prompt", "context:messages", "context", "turn:input", "input",
	"model:request", "model.request", "model:response", "model.response",
	"tool:before_exec", "tool:after_exec", "tool.after",
	"submit:before", "turn:before_prompt", "turn:before_step",
	"compaction:before", "compaction.before", "compaction:before_exec",
	"event:session:submit", "event:session:compacted", "event:turn:started", "event:turn:ended", "event:session:steer_drained",
	"ws:publish", "http:before", "transcript:append",
]);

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
	const depth = deps.getDepth?.(manifest.id) ?? 0;
	const host: {
		- readonly [K in keyof PluginHost]: PluginHost[K];
	} = {
		manifest,
		epoch: instance.epoch,
		signal: instance.closedSignal,
		effect: (fn) => instance.effect(fn),
		i18n: {} as PluginHost["i18n"],
	};

	const prefLocale = () => deps.getLocalePreference?.() ?? "system";
	const envBuiltin = () => /^zh/i.test(process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || "") ? "zh-CN" : "en";
	host.i18n = {
		resolve: () => {
			const pref = prefLocale();
			return pref !== "system" ? pref : envBuiltin();
		},
		localeFor: (req) => {
			const pref = prefLocale();
			if (pref !== "system") return pref;
			const raw = req?.headers?.["accept-language"];
			const accept = Array.isArray(raw) ? raw.join(",") : typeof raw === "string" ? raw : undefined;
			if (accept) {
				const tags = accept.split(",").map((p) => p.trim().split(";")[0]!).filter(Boolean);
				return tags.some((t) => /^zh(-|_|$)/i.test(t)) ? "zh-CN" : "en";
			}
			return envBuiltin();
		},
		t: (key, params, locale) => {
			const loc = locale || host.i18n!.resolve();
			return syncTranslateBuiltin(loc, key, params);
		},
		tAsync: async (key, params, locale) => {
			const loc = locale || host.i18n!.resolve();
			if (deps.locales) {
				return deps.locales.translateForPlugin(manifest.id, key, params as Record<string, unknown> | undefined, loc);
			}
			return syncTranslateBuiltin(loc, key, params);
		},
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
			registerDynamic: (def) => {
				const unregister = deps.sessionBridge.registerDynamicTool(manifest.id, def, manifest, {
					signal: instance.closedSignal,
					isClosed: () => instance.closed,
				});
				return instance.guardDispose(unregister);
			},
			list: () => deps.sessionBridge.listRegisteredToolNames(),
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
			route: (method, pathPattern, fn) => {
				const unregister = deps.hooks.registerPattern(manifest.id, method, pathPattern, fn as (req: PluginHttpRequest) => Promise<PluginHttpResponse> | PluginHttpResponse);
				return instance.guardDispose(unregister);
			},
		};
		const httpDomain = host.http as NonNullable<PluginHost["http"]>;
		if (deps.middleware && (perms.has("pipeline") || perms.has("features"))) {
			httpDomain.middleware = (fn, opts) => {
				const unregister = deps.middleware!.register(manifest.id, fn, opts);
				return instance.guardDispose(unregister);
			};
		}
		httpDomain.fetch = async (path, opts = {}) => {
			const method = (opts.method ?? "GET").toUpperCase();
			const qs = opts.query ? `?${new URLSearchParams(opts.query).toString()}` : "";
			const normalizedPath = path.startsWith("/") ? path : `/${path}`;
			const found = deps.hooks.findRoute(manifest.id, method, normalizedPath);
			if (!found) throw new Error(`No plugin HTTP route ${method} ${normalizedPath}`);
			const res = await found.fn({ method, path: normalizedPath, params: found.params, query: opts.query ?? {}, body: opts.body, headers: {} });
			if (res.status && res.status >= 400) throw new Error(`Plugin hook ${method} ${normalizedPath} failed with status ${res.status}: ${JSON.stringify(res.body)}`);
			void qs;
			return res.body;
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
		host.events = createEventsBridge(manifest.id, instance, deps.eventBus, deps.publishPluginEvent, deps.customHub);
		if (deps.outbox && host.events) {
			const outbox = deps.outbox;
			host.events.durable = {
				publish: async (topic, payload, opts) => outbox.publish(topic, payload, opts?.idempotencyKey),
				subscribe: (topic, cb, opts) => instance.guardDispose(outbox.subscribe(manifest.id, topic, cb, opts)),
				replay: async (fromOffset, opts) => outbox.replay(fromOffset, opts),
				deadLetters: async () => outbox.deadLetters(manifest.id),
			};
		}
	}

	if (perms.has("pipeline") && deps.pipeline) {
		const bus = deps.pipeline;
		const wrapOpts = (opts?: { priority?: number; failClosed?: boolean; timeoutMs?: number }) => ({
			priority: opts?.priority ?? 100,
			depth,
			pluginId: manifest.id,
			failClosed: opts?.failClosed ?? false,
			...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
		});
		host.pipeline = {
			on: <T,>(point: string, handler: PipelineHandler<T>, opts?: { priority?: number; failClosed?: boolean; timeoutMs?: number }) => {
				assertPointName(point);
				const off = bus.onWaterfall<T>(point, handler, wrapOpts(opts));
				return instance.guardDispose(off);
			},
			bail: <T, R = unknown>(point: string, handler: PipelineBailHandler<T, R>, opts?: { priority?: number; failClosed?: boolean; timeoutMs?: number }) => {
				assertPointName(point);
				const off = bus.onBail<T, R>(point, handler, wrapOpts(opts));
				return instance.guardDispose(off);
			},
			around: <T, R = unknown>(point: string, handler: PipelineAroundHandler<T, R>, opts?: { priority?: number; timeoutMs?: number }) => {
				assertPointName(point);
				const off = bus.onAround<T, R>(point, handler, wrapOpts(opts));
				return instance.guardDispose(off);
			},
			emit: async (point: string, value: unknown) => bus.waterfall(point, value),
		};

		// 把 `ws:publish` waterfall 桥接到宿主 EventBus 出站广播（只有第一个挂接者负责设置 interceptor）
		if (perms.has("pipeline")) {
			ensureWsBridge(deps.eventBus, bus);
		}
	}

	if (perms.has("features")) {
		const sb = deps.sessionBridge;
		host.builtins = {
			list: () => sb.listTools(),
			wrap: (toolName, middleware: ToolMiddlewareFn, opts) => {
				const mw: ToolMiddleware = async (call, next) => {
					if (instance.closed) return next();
					return middleware(
						{ sessionId: call.sessionId, callId: call.callId, name: call.tool.name, args: call.args, signal: call.signal },
						(nextArgs?: Record<string, unknown>) => {
							if (nextArgs && nextArgs !== call.args) call.args = nextArgs;
							return next();
						},
					) as ReturnType<ToolMiddleware>;
				};
				const off = sb.registerToolMiddleware(manifest.id, toolName, mw, { priority: opts?.priority ?? 100, isClosed: () => instance.closed });
				return instance.guardDispose(off);
			},
			overrideTool: (toolName, def: PluginToolDef) => {
				if (!toolName.trim()) throw new Error("overrideTool requires a non-empty tool name");
				const off = sb.registerExtensionTool(manifest.id, toolName, def, { signal: instance.closedSignal, isClosed: () => instance.closed });
				return instance.guardDispose(off);
			},
			disable: (toolNames) => {
				const off = sb.registerDisabledTools(manifest.id, toolNames);
				return instance.guardDispose(off);
			},
			patchProfile: (patch: ProfilePatchInput) => {
				const key = `profile:${instance.epoch}:${Math.random().toString(36).slice(2, 10)}`;
				const off = sb.setProfilePatch(manifest.id, key, patch, () => instance.closed);
				return instance.guardDispose(off);
			},
			mountSessionPlugin: (def) => {
				const key = `mount:${def.id}`;
				const off = sb.setProfilePatch(manifest.id, key, { insert: [def] }, () => instance.closed);
				return instance.guardDispose(off);
			},
		};
	}

	if ((perms.has("services") || perms.has("features")) && deps.services) {
		const bus = deps.services;
		const tel = deps.telemetry;
		host.services = {
			provide: (name, impl, opts) => instance.guardDispose(bus.provide(manifest.id, name, impl, opts)),
			wrap: (name, decorator) => instance.guardDispose(bus.wrap(manifest.id, name, decorator)),
			get: (name) => bus.get(name),
			has: (name) => bus.has(name),
			list: () => bus.list(),
			call: async (name, method, ...args) => {
				const t0 = Date.now();
				try {
					const out = await bus.call(name, method, ...args);
					tel?.record(manifest.id, `service:${name}.${method}`, Date.now() - t0, true);
					return out;
				} catch (err) {
					tel?.record(manifest.id, `service:${name}.${method}`, Date.now() - t0, false, { error: err });
					throw err;
				}
			},
			onChange: (name, cb) => instance.guardDispose(bus.onChange((changed) => { if (changed === name) cb(changed); })),
			...(deps.capabilities
				? {
						capabilities: {
							provide: (def) => instance.guardDispose(deps.capabilities!.provide(manifest.id, def)),
							invoke: <T = unknown>(capability: string, method: string, ...args: unknown[]): Promise<T> => {
								const t0 = Date.now();
								return deps.capabilities!.invoke<T>(capability, method, ...args).then(
									(v: T) => { tel?.record(manifest.id, `cap:${capability}.${method}`, Date.now() - t0, true); return v; },
									(err: unknown) => { tel?.record(manifest.id, `cap:${capability}.${method}`, Date.now() - t0, false, { error: err }); throw err; },
								);
							},
							list: (capability?: string) => deps.capabilities!.list(capability),
							onChange: (cb: () => void) => instance.guardDispose(deps.capabilities!.onChange(cb)),
						},
					}
				: {}),
		};
	}

	if (perms.has("sessions") && deps.sessions) {
		const s = deps.sessions;
		host.sessions = {
			create: (opts) => s.create(manifest.id, opts),
			get: (id) => s.get(id),
			list: (opts) => s.list(opts),
			submit: (id, text, opts) => s.submit(id, text, { ...opts, signal: opts?.signal ?? instance.closedSignal }),
			steer: (id, text) => s.steer(id, text),
			cancel: (id) => s.cancel(id),
			wait: (id, opts) => s.wait(id, { ...opts, signal: opts?.signal ?? instance.closedSignal }),
			history: (id, limit) => s.history(id, limit),
			delete: (id) => s.delete(id),
		};
	}

	if (perms.has("models") && deps.models) {
		const m = deps.models;
		host.models = {
			list: () => m.list(),
			complete: (opts) => m.complete({ ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, instance.closedSignal]) : instance.closedSignal }),
			completeJson: (opts) => m.completeJson({ ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, instance.closedSignal]) : instance.closedSignal }),
			stream: (opts, onDelta) => m.stream({ ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, instance.closedSignal]) : instance.closedSignal }, onDelta),
		};
	}

	if (perms.has("jobs") && deps.jobs) {
		const j = deps.jobs;
		host.jobs = {
			schedule: (def, fn) => instance.guardDispose(j.schedule(manifest.id, def, fn)),
			trigger: (name, payload) => j.trigger(manifest.id, name, payload),
			cancel: (name) => j.cancel(manifest.id, name),
			pause: (name) => j.pause(manifest.id, name),
			resume: (name) => j.resume(manifest.id, name),
			list: () => j.list(manifest.id),
			history: (name, limit) => j.history(manifest.id, name, limit),
		};
	}

	if (perms.has("secrets") && deps.secrets) {
		const sec = deps.secrets;
		const assertOpen = () => { if (instance.closed) throw new Error("Plugin instance is disposed"); };
		host.secrets = {
			set: (key, value) => { assertOpen(); return sec.set(manifest.id, key, value); },
			get: (key) => { assertOpen(); return sec.get(manifest.id, key); },
			delete: (key) => { assertOpen(); return sec.delete(manifest.id, key); },
			list: () => sec.list(manifest.id),
			handle: (key) => sec.handle(manifest.id, key),
			resolve: (ref) => sec.resolve(manifest.id, ref),
			request: (opts) => { assertOpen(); return sec.request(manifest.id, { ...opts, signal: opts.signal ?? instance.closedSignal }); },
		};
	}

	if (perms.has("blobs") && deps.blobs) {
		const b = deps.blobs;
		host.blobs = {
			put: (data, opts) => b.put(manifest.id, data, opts),
			get: (id) => b.get(manifest.id, id),
			stat: (id) => b.stat(manifest.id, id),
			list: () => b.list(manifest.id),
			delete: (id) => b.delete(manifest.id, id),
		};
	}

	if (perms.has("data") && deps.data) {
		const d = deps.data;
		host.data = {
			put: async (c, doc) => d.put(manifest.id, c, doc),
			get: (c, id) => Promise.resolve(d.get(manifest.id, c, id)),
			delete: async (c, id) => d.delete(manifest.id, c, id),
			query: async (c, q) => d.query(manifest.id, c, q),
			count: async (c, where) => d.count(manifest.id, c, where),
			clear: async (c) => d.clear(manifest.id, c),
			export: async () => d.export(manifest.id),
			import: async (data) => d.import(manifest.id, data),
			migrate: (toVersion, migrate) => d.migrate(manifest.id, toVersion, migrate),
		};
	}

	if (perms.has("policy") && deps.policy) {
		const pol = deps.policy;
		host.policy = {
			addRule: (rule) => instance.guardDispose(pol.addRule(manifest.id, rule)),
			removeRule: (id) => pol.removeRule(manifest.id, id),
			removeRules: () => { for (const r of pol.listRules(manifest.id)) if (r.id) pol.removeRule(manifest.id, r.id); },
			listPendingApprovals: () => pol.listPendingApprovals().filter((p) => p.pluginId === manifest.id),
			listRules: () => pol.listRules(manifest.id),
			check: async (input) => pol.check(manifest.id, input),
			audit: (event) => pol.audit(manifest.id, event.kind, event.summary, event.data),
			queryAudit: async (limit) => pol.queryAudit(manifest.id, limit),
			redact: (text) => pol.redact(text),
			requestApproval: (input) => pol.requestApproval(manifest.id, input),
			autoEnforce: () => {
				if (!deps.pipeline) throw new Error("autoEnforce requires the pipeline permission as well");
				const off1 = deps.pipeline.onBail<{ toolName: string; args: Record<string, unknown>; sessionId?: string }, { allow: false; reason: string }>(
					"tool:before_exec",
					async (val) => {
						const res = pol.check(manifest.id, val);
						if (res.decision === "allow") return undefined;
						if (res.decision === "deny") {
							void pol.audit(manifest.id, "policy.deny", `Denied ${val.toolName}`, { tool: val.toolName, reason: res.reason });
							return { allow: false, reason: res.reason || `Denied by policy plugin "${manifest.id}"` };
						}
						const approval = await pol.requestApproval(manifest.id, {
							title: `Policy approval: ${val.toolName}`,
							detail: pol.redact(JSON.stringify(val.args ?? {})),
							meta: { toolName: val.toolName, sessionId: val.sessionId, ruleId: res.matchedRuleId },
						});
						if (!approval.approved) return { allow: false, reason: approval.reason || "Denied by policy approval" };
						return undefined;
					},
					{ priority: 20, pluginId: manifest.id, depth, failClosed: true },
				);
				const off2 = deps.pipeline.onWaterfall<{ toolName?: string; result?: unknown; sessionId?: string }>(
					"tool:after_exec",
					async (val) => {
						if (val?.toolName) void pol.audit(manifest.id, "policy.tool_exec", `Executed ${val.toolName}`, { tool: val.toolName, sessionId: val.sessionId, isError: Boolean((val.result as { isError?: boolean })?.isError) });
						return val;
					},
					{ priority: 900, pluginId: manifest.id, depth },
				);
				return instance.guardDispose(() => { off1(); off2(); });
			},
		};
	}

	if (perms.has("telemetry") && deps.telemetry) {
		const t = deps.telemetry;
		host.telemetry = {
			inc: (name, value, labels) => t.inc(manifest.id, name, value, labels),
			gauge: (name, value, labels) => t.gauge(manifest.id, name, value, labels),
			observe: (name, ms, labels) => t.observe(manifest.id, name, ms, labels),
			snapshot: () => {
				const s = t.snapshotFor(manifest.id);
				return { metrics: s.metrics, health: s.health };
			},
			health: (name, check) => instance.guardDispose(t.health(manifest.id, name, check)),
		};
	}

	if (perms.has("fs:plugins") && deps.writePluginFiles) {
		const writeFn = deps.writePluginFiles;
		host.pluginStudio = {
			writeFiles: async (pluginId: string, files: Record<string, string>) => {
				if (!PLUGIN_ID_PATTERN.test(pluginId)) throw new Error(`Invalid plugin id: ${pluginId}`);
				return writeFn(pluginId, files);
			},
		};
	}

	return host as PluginHost;
}

function assertPointName(point: string): void {
	if (typeof point !== "string" || point.trim().length === 0 || point.length > 120) {
		throw new Error(`Invalid pipeline point name: ${point}`);
	}
	void KNOWN_POINTS;
}

function ensureWsBridge(eventBus: EventBus, bus: PipelineBus): void {
	if (wsBusByEvent.get(eventBus) === bus) return;
	wsBusByEvent.set(eventBus, bus);
	eventBus.setInterceptor((event) => {
		const currentBus = wsBusByEvent.get(eventBus);
		if (!currentBus || currentBus.count("ws:publish") === 0) return event;
		return currentBus.waterfallSync("ws:publish", event);
	});
}
const wsBusByEvent = new WeakMap<EventBus, PipelineBus>();

function syncTranslateBuiltin(
	locale: string,
	key: string,
	params: Record<string, unknown> | undefined,
): string {
	const primary = /^zh/i.test(locale) ? BUILTIN_CATALOGS["zh-CN"] : BUILTIN_CATALOGS.en;
	const fallback = locale === "zh-CN" ? BUILTIN_CATALOGS.en : BUILTIN_CATALOGS["zh-CN"];
	const msg = primary[key] ?? fallback[key];
	return msg ? formatMessage(locale, msg, params) : key;
}
