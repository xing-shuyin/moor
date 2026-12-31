import type { MetricSnapshot } from "@app/plugin-sdk";

export interface PluginRuntimeStats {
	calls: number;
	errors: number;
	timeouts: number;
	totalMs: number;
	maxMs: number;
	lastError?: string;
	lastErrorAt?: number;
}

/**
 * 观测、指标与健康检查中心：
 * - 宿主自动采集每个插件的管线钩子 / HTTP hook / 工具执行 / 服务调用 / 重载次数；
 * - 插件可通过 `host.telemetry` 自定义 counter/gauge/histogram 与命名健康检查；
 * - 支持导出脱敏诊断报告。
 */
export class TelemetryService {
	private readonly auto = new Map<string, Map<string, PluginRuntimeStats>>();
	private readonly metrics = new Map<string, Map<string, { name: string; type: "counter" | "gauge" | "histogram"; value: number; labels?: Record<string, string>; count: number; totalMs: number; max: number }>>();
	private readonly healthChecks = new Map<string, Map<string, () => boolean | Promise<boolean>>>();
	private readonly lastHealth = new Map<string, Map<string, { ok: boolean; detail?: string }>>();
	private readonly reloads = new Map<string, number>();

	record(pluginId: string, bucket: string, ms: number, ok: boolean, opts?: { timeout?: boolean; error?: unknown }): void {
		let byBucket = this.auto.get(pluginId);
		if (!byBucket) { byBucket = new Map(); this.auto.set(pluginId, byBucket); }
		let s = byBucket.get(bucket);
		if (!s) { s = { calls: 0, errors: 0, timeouts: 0, totalMs: 0, maxMs: 0 }; byBucket.set(bucket, s); }
		s.calls++;
		s.totalMs += ms;
		if (ms > s.maxMs) s.maxMs = ms;
		if (!ok) {
			s.errors++;
			if (opts?.timeout) s.timeouts++;
			s.lastError = opts?.error instanceof Error ? opts.error.message : String(opts?.error ?? "error");
			s.lastErrorAt = Date.now();
		}
	}

	incReload(pluginId: string): void {
		this.reloads.set(pluginId, (this.reloads.get(pluginId) ?? 0) + 1);
	}

	inc(pluginId: string, name: string, value = 1, labels?: Record<string, string>): void {
		const key = metricKey(name, labels);
		let map = this.metrics.get(pluginId);
		if (!map) { map = new Map(); this.metrics.set(pluginId, map); }
		const m = map.get(key) ?? { name, type: "counter" as const, value: 0, ...(labels ? { labels } : {}), count: 0, totalMs: 0, max: 0 };
		m.value += value;
		m.count++;
		map.set(key, m);
	}

	gauge(pluginId: string, name: string, value: number, labels?: Record<string, string>): void {
		const key = metricKey(name, labels);
		let map = this.metrics.get(pluginId);
		if (!map) { map = new Map(); this.metrics.set(pluginId, map); }
		map.set(key, { name, type: "gauge", value, ...(labels ? { labels } : {}), count: 1, totalMs: 0, max: value });
	}

	observe(pluginId: string, name: string, ms: number, labels?: Record<string, string>): void {
		const key = metricKey(name, labels);
		let map = this.metrics.get(pluginId);
		if (!map) { map = new Map(); this.metrics.set(pluginId, map); }
		const m = map.get(key) ?? { name, type: "histogram" as const, value: 0, ...(labels ? { labels } : {}), count: 0, totalMs: 0, max: 0 };
		m.count++;
		m.totalMs += ms;
		m.max = Math.max(m.max, ms);
		m.value = m.totalMs / m.count;
		map.set(key, m);
	}

	health(pluginId: string, name: string, check: () => boolean | Promise<boolean>): () => void {
		let map = this.healthChecks.get(pluginId);
		if (!map) { map = new Map(); this.healthChecks.set(pluginId, map); }
		map.set(name, check);
		void this.runHealth(pluginId);
		return () => { this.healthChecks.get(pluginId)?.delete(name); };
	}

	snapshotFor(pluginId: string): { metrics: MetricSnapshot[]; health: Array<{ name: string; ok: boolean; detail?: string }>; runtime: Record<string, PluginRuntimeStats>; reloads: number } {
		const list: MetricSnapshot[] = [];
		for (const m of this.metrics.get(pluginId)?.values() ?? []) {
			list.push({ name: m.name, type: m.type, value: m.value, ...(m.labels ? { labels: m.labels } : {}), ...(m.type === "histogram" ? { count: m.count, avg: m.totalMs / Math.max(1, m.count), max: m.max } : {}) });
		}
		const healthList: Array<{ name: string; ok: boolean; detail?: string }> = [];
		for (const [hName, hRes] of this.lastHealth.get(pluginId) ?? []) healthList.push({ name: hName, ...hRes });
		return {
			metrics: list,
			health: healthList,
			runtime: Object.fromEntries(this.auto.get(pluginId) ?? []),
			reloads: this.reloads.get(pluginId) ?? 0,
		};
	}

	async runHealth(pluginId: string): Promise<Array<{ name: string; ok: boolean; detail?: string }>> {
		const out: Array<{ name: string; ok: boolean; detail?: string }> = [];
		for (const [name, check] of this.healthChecks.get(pluginId) ?? []) {
			try {
				const ok = await Promise.race([Promise.resolve().then(check), new Promise<boolean>((r) => { const t = setTimeout(() => r(false), 3000); t.unref?.(); })]);
				out.push({ name, ok });
			} catch (err) {
				out.push({ name, ok: false, detail: err instanceof Error ? err.message : String(err) });
			}
		}
		this.lastHealth.set(pluginId, new Map(out.map((o) => [o.name, { ok: o.ok, ...(o.detail ? { detail: o.detail } : {}) }])));
		return out;
	}

	async globalSnapshot(): Promise<{
		plugins: Record<string, { runtime: Record<string, PluginRuntimeStats>; metrics: MetricSnapshot[]; health: Array<{ name: string; ok: boolean; detail?: string }>; reloads: number }>;
	}> {
		const pluginIds = new Set([...this.auto.keys(), ...this.metrics.keys(), ...this.healthChecks.keys(), ...this.reloads.keys()]);
		const plugins: Record<string, { runtime: Record<string, PluginRuntimeStats>; metrics: MetricSnapshot[]; health: Array<{ name: string; ok: boolean; detail?: string }>; reloads: number }> = {};
		for (const id of pluginIds) {
			const s = this.snapshotFor(id);
			s.health = await this.runHealth(id);
			plugins[id] = { runtime: s.runtime, metrics: s.metrics, health: s.health, reloads: s.reloads };
		}
		return { plugins };
	}

	disposePlugin(pluginId: string): void {
		this.healthChecks.delete(pluginId);
	}
}

function metricKey(name: string, labels?: Record<string, string>): string {
	return labels ? `${name}|${JSON.stringify(Object.fromEntries(Object.entries(labels).sort()))}` : name;
}
