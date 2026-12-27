import { ClientRuntime } from "./runtime";
import { PluginLoader } from "./loader";
import { socket } from "../ws";

export const clientPluginRuntime = new ClientRuntime();
export const clientPluginLoader = new PluginLoader(clientPluginRuntime);

type NotifyFn = (text: string, kind?: "ok" | "error" | "info") => void;

let started = false;
let stopCurrent: (() => void) | null = null;

export function startPluginHost(notify?: NotifyFn): () => void {
	if (notify) clientPluginRuntime.setNotify(notify);
	if (started) return stopCurrent ?? (() => {});
	started = true;
	const offEvent = socket.onEvent((event) => {
		if (event.channel === "plugin") {
			// 插件域实时事件直接分发；生命周期类信号由 reconcile 收敛实例状态。
			clientPluginRuntime.dispatchEvent(event.pluginId, event.epoch, event.type, event.payload);
		}
		clientPluginLoader.scheduleReconcile();
	});
	void clientPluginLoader.reconcileNow().catch((err) => console.warn("[plugins] initial reconcile failed", err));
	const stop = () => {
		if (stopCurrent !== stop) return;
		offEvent();
		clientPluginLoader.stop();
		stopCurrent = null;
		started = false;
	};
	stopCurrent = stop;
	return stop;
}

export function __resetPluginHostForTests(): void {
	stopCurrent?.();
	started = false;
	stopCurrent = null;
}
