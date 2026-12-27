import type { EventBus } from "../../../infra/events.js";
import type { ServerEvent } from "@app/protocol";
import type { PluginEventSource } from "@app/plugin-sdk";
import type { PluginInstance } from "../instance.js";

/** 服务端事件源白名单 -> EventBus 订阅匹配条件。 */
export function createEventsBridge(
	pluginId: string,
	instance: PluginInstance,
	eventBus: EventBus,
	publishPluginEvent: (pluginId: string, epoch: number, type: string, payload: unknown) => void,
): NonNullable<import("@app/plugin-sdk").PluginHost["events"]> {
	return {
		on(source: PluginEventSource, cb: (payload: unknown) => void) {
			const handler = (event: ServerEvent): void => {
				if (instance.closed) return;
				if (source === "chat:turn_end") {
					if (event.channel === "chat" && (event as { type?: string }).type === "turn_end") {
						try {
							cb(event);
						} catch {
							// isolate plugin callback errors
						}
					}
				} else if (source === "interaction:changed") {
					if (event.channel === "interaction") {
						try {
							cb(event);
						} catch {
							// ignore
						}
					}
				} else if (source === "schedules:changed") {
					// 调度变化经本模块显式桥接触发或插件钩子；若未来总线发布 schedules channel 可直接扩展。
					if ((event.channel as string) === "schedules") {
						try {
							cb(event);
						} catch {
							// ignore
						}
					}
				}
			};
			const unsub = eventBus.subscribe(handler);
			return instance.guardDispose(unsub);
		},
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
