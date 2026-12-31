import type { EventBus } from "../../../infra/events.js";
import type { ServerEvent } from "@app/protocol";
import type { PluginEventSource } from "@app/plugin-sdk";
import type { PluginInstance } from "../instance.js";

/** 服务端事件源白名单 -> EventBus 订阅匹配条件。 */
export interface CustomEventHub {
	publish(topic: string, payload: unknown): void;
	subscribe(topic: string, cb: (payload: unknown) => void): () => void;
}

export function createCustomEventHub(): CustomEventHub {
	const topics = new Map<string, Set<(payload: unknown) => void>>();
	return {
		publish(topic, payload) {
			for (const fn of [...(topics.get(topic) ?? [])]) {
				try {
					fn(payload);
				} catch {
					// isolate
				}
			}
		},
		subscribe(topic, cb) {
			let set = topics.get(topic);
			if (!set) {
				set = new Set();
				topics.set(topic, set);
			}
			set.add(cb);
			return () => {
				set.delete(cb);
				if (set.size === 0) topics.delete(topic);
			};
		},
	};
}

export function createEventsBridge(
	pluginId: string,
	instance: PluginInstance,
	eventBus: EventBus,
	publishPluginEvent: (pluginId: string, epoch: number, type: string, payload: unknown) => void,
	customHub?: CustomEventHub,
): NonNullable<import("@app/plugin-sdk").PluginHost["events"]> {
	const channels = new Set(["chat", "interaction", "schedules", "links", "subagent", "auto", "todos", "mcp", "plugin", "scm", "github", "auto-runs"]);
	return {
		on(source: PluginEventSource, cb: (payload: unknown) => void) {
			const handler = (event: ServerEvent): void => {
				if (instance.closed) return;
				const ch = event.channel as string;
				let match = false;
				if (source === "chat:turn_end") match = ch === "chat" && (event as { type?: string }).type === "turn_end";
				else if (source === "interaction:changed") match = ch === "interaction";
				else if (source === "schedules:changed") match = ch === "schedules";
				else if (source === "all" || source === "*") match = true;
				else if (channels.has(source) || source.includes(":")) {
					// 支持 "channel" 或 "channel:type"（如 "chat:turn_start"）
					const [wantCh, wantType] = source.split(":");
					match = ch === wantCh && (!wantType || (event as { type?: string }).type === wantType);
				}
				if (!match) return;
				try {
					cb(event);
				} catch {
					// isolate plugin callback errors
				}
			};
			const unsub = eventBus.subscribe(handler);
			return instance.guardDispose(unsub);
		},
		...(customHub
			? {
					subscribe: (topic: string, cb: (payload: unknown) => void) => {
						if (instance.closed) return () => {};
						return instance.guardDispose(customHub.subscribe(topic, (p) => {
							if (!instance.closed) cb(p);
						}));
					},
					publish: (topic: string, payload: unknown) => {
						if (!instance.closed) customHub.publish(topic, payload);
					},
				}
			: {}),
		emit(type: string, payload: unknown) {
			if (instance.closed) return;
			if (type === "lifecycle" || !type || type.length > 80) throw new Error(`Invalid plugin event type: ${type}`);
			// 推送前做 JSON round-trip：循环引用 / BigInt 立即抛清晰错误，避免下游 WS JSON.stringify 崩溃。
			let safePayload: unknown;
			try {
				const serialized = JSON.stringify(payload);
				safePayload = serialized === undefined ? null : JSON.parse(serialized);
			} catch (err) {
				throw new Error(
					`Plugin event payload must be JSON-serializable (no circular references or BigInt): ${err instanceof Error ? err.message : String(err)}`,
				);
			}
			publishPluginEvent(pluginId, instance.epoch, type, safePayload);
		},
	};
}
