import type { PluginInfo } from "@app/protocol";
import type { ClientRuntime } from "./runtime";
import { refreshPluginLocales } from "../i18n";

/**
 * 前端插件加载协调器：服务端 GET /api/plugins 快照是唯一真源。
 * - reconcile 只按 (id, enabled, status, hasClient, epoch) diff 启停前端实例；
 * - WS lifecycle 事件仅作防抖失效信号触发重新拉快照；
 * - requestSeq 单调递增防止慢响应乱序覆盖新快照。
 */
export class PluginLoader {
	private requestSeq = 0;
	private timer: ReturnType<typeof setTimeout> | null = null;
	private applied = new Map<string, string>();
	private failed = new Map<string, string>();
	private stopped = false;

	constructor(
		private readonly runtime: ClientRuntime,
		private readonly fetchSnapshot: () => Promise<PluginInfo[]> = async () => {
			const res = await fetch("/api/plugins", { cache: "no-store" });
			if (!res.ok) throw new Error(`GET /api/plugins failed: ${res.status}`);
			return (await res.json()) as PluginInfo[];
		},
	) {}

	/** 立即拉快照并 reconcile；返回是否已应用（被新请求抢占时返回 false）。 */
	async reconcileNow(): Promise<boolean> {
		const seq = ++this.requestSeq;
		const infos = await this.fetchSnapshot();
		if (this.stopped || seq !== this.requestSeq) return false;
		void refreshPluginLocales().catch(() => {});
		await this.apply(infos);
		return !this.stopped && seq === this.requestSeq;
	}

	/** WS lifecycle 信号：防抖 120ms 合并连续多次广播后重新拉快照。 */
	scheduleReconcile(): void {
		if (this.stopped) return;
		if (this.timer) clearTimeout(this.timer);
		this.timer = setTimeout(() => {
			this.timer = null;
			void this.reconcileNow().catch((err) => console.warn("[plugins] reconcile failed", err));
		}, 120);
	}

	/** 立即快照应用（也暴露给测试同步调用）。 */
	async apply(infos: PluginInfo[]): Promise<void> {
		void refreshPluginLocales().catch(() => {});
		const desired = new Map<string, PluginInfo>();
		for (const info of infos) {
			if (info.enabled && info.status === "active" && info.hasClient && info.manifest) {
				desired.set(info.id, info);
			}
		}
		for (const info of infos) {
			if (!info.hasClient) {
				this.applied.delete(info.id);
				this.failed.delete(info.id);
				await this.runtime.deactivate(info.id);
			}
		}
		for (const id of [...this.applied.keys()]) {
			if (!desired.has(id)) {
				this.applied.delete(id);
				this.failed.delete(id);
				await this.runtime.deactivate(id);
			}
		}
		for (const [id, info] of desired) {
			const key = `${info.epoch}:${info.status}:${info.hasClient}`;
			if (this.applied.get(id) === key && this.runtime.isActive(id, info.epoch)) continue;
			if (this.failed.get(id) === key) continue;
			if (this.failed.has(id)) this.failed.delete(id);
			this.applied.set(id, key);
			await this.runtime.activate(info);
			if (!this.runtime.isActive(id, info.epoch)) {
				this.failed.set(id, key);
			}
		}
	}

	stop(): void {
		this.stopped = true;
		if (this.timer) clearTimeout(this.timer);
		this.timer = null;
	}
}
