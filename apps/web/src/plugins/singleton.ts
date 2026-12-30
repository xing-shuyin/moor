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
	// 兜底收敛：WS 重连、页面回到前台与低频轮询都重新对账插件快照。
	// 移动端标签页在后台/弱网时可能错过 lifecycle 广播（或 WS 根本不可用），
	// 只靠事件驱动会永远看不到已启用的插件。
	const offStatus = socket.onStatus((connected) => {
		if (connected) clientPluginLoader.scheduleReconcile();
	});
	const onVisible = (): void => {
		if (document.visibilityState === "visible") clientPluginLoader.scheduleReconcile();
	};
	document.addEventListener("visibilitychange", onVisible);
	const pollTimer = window.setInterval(() => {
		if (document.visibilityState === "visible") clientPluginLoader.scheduleReconcile();
	}, 30_000);
	void clientPluginLoader.reconcileNow().catch((err) => console.warn("[plugins] initial reconcile failed", err));
	const stop = () => {
		if (stopCurrent !== stop) return;
		offEvent();
		offStatus();
		document.removeEventListener("visibilitychange", onVisible);
		window.clearInterval(pollTimer);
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
