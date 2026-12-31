import { Cron } from "croner";
import type { AppDatabase } from "../../../infra/db/database.js";
import { newId } from "../../../infra/ids.js";
import type { PluginJobDef, PluginJobRun } from "@app/plugin-sdk";

interface RegisteredHandler {
	pluginId: string;
	def: PluginJobDef;
	fn: (ctx: { jobName: string; runId: string; attempt: number; payload: unknown; signal: AbortSignal }) => Promise<unknown> | unknown;
	cronJob?: Cron;
	timer?: ReturnType<typeof setTimeout>;
	running: Set<AbortController>;
	paused: boolean;
	active?: Promise<void>;
	queueDepth: number;
}

/**
 * 持久后台任务与定时调度（权限 `jobs`）：
 * - 定义持久化在 SQLite `omni_jobs`；运行历史在 `omni_job_runs`（保留最近 500 条/任务）。
 * - 支持 Cron（croner，含 timezone）、固定间隔 intervalMs、一次性延迟 delayMs。
 * - 超时（AbortController 主动 abort）、重试（指数退避）、overlap 策略（skip/queue/parallel）。
 * - 插件停用/重载时仅摘除本插件的定时器与运行注册（进行中的 promise 监听 signal 自行退出）。
 * - 崩溃恢复：启动时把上次遗留的 `running` 记录标为 `error`（interrupted）。
 */
export class JobService {
	private readonly handlers = new Map<string, Map<string, RegisteredHandler>>();
	private disposed = false;

	constructor(private readonly db: AppDatabase) {
		this.db.prepare("UPDATE omni_job_runs SET status='error', error='Interrupted by server restart', finished_at=? WHERE status='running'").run(Date.now());
	}

	schedule(
		pluginId: string,
		def: PluginJobDef,
		fn: RegisteredHandler["fn"],
	): () => void {
		const name = this.validateName(def.name);
		if (!def.cron && !def.intervalMs && !def.delayMs) throw new Error(`Job "${name}" requires one of cron, intervalMs or delayMs`);
		const normalized: PluginJobDef = {
			...def,
			name,
			overlap: def.overlap ?? "skip",
			timeoutMs: def.timeoutMs && def.timeoutMs > 0 ? def.timeoutMs : 60_000,
			retry: def.retry ? { maxAttempts: Math.max(1, Math.min(def.retry.maxAttempts ?? 1, 20)), backoffMs: def.retry.backoffMs ?? 1000, factor: def.retry.factor ?? 2 } : { maxAttempts: 1, backoffMs: 1000, factor: 2 },
		};
		if (normalized.cron) {
			try {
				const probe = new Cron(normalized.cron, { paused: true, ...(normalized.timezone ? { timezone: normalized.timezone } : {}) });
				probe.stop();
			} catch (err) {
				throw new Error(`Invalid cron for job "${name}": ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		const old = this.handlers.get(pluginId)?.get(name);
		if (old) this.disposeEntry(pluginId, name, old);

		const entry: RegisteredHandler = { pluginId, def: normalized, fn, running: new Set(), paused: normalized.enabled === false, queueDepth: 0 };
		let byName = this.handlers.get(pluginId);
		if (!byName) { byName = new Map(); this.handlers.set(pluginId, byName); }
		byName.set(name, entry);

		const now = Date.now();
		this.db.prepare(
			`INSERT INTO omni_jobs(plugin_id, name, spec_json, enabled, next_run_at, created_at, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(plugin_id, name) DO UPDATE SET spec_json=excluded.spec_json, enabled=excluded.enabled, updated_at=excluded.updated_at`,
		).run(pluginId, name, JSON.stringify(normalized), normalized.enabled === false ? 0 : 1, now, now, now);

		if (normalized.enabled !== false) this.arm(entry);
		// 若存在上次未完成遗留的 queued/立即任务或 delayMs 已过期的恢复逻辑：delayMs 持久化按 next_run_at 计算
		return () => this.disposeEntry(pluginId, name, entry);
	}

	private arm(entry: RegisteredHandler): void {
		this.clearTimers(entry);
		if (this.disposed || entry.paused) return;
		const def = entry.def;
		const now = Date.now();
		if (def.cron) {
			entry.cronJob = new Cron(def.cron, { ...(def.timezone ? { timezone: def.timezone } : {}), protect: false }, () => {
				this.triggerInternal(entry, undefined, "schedule").catch(() => {});
			});
			const next = entry.cronJob.nextRun()?.getTime() ?? null;
			this.updateJobRow(entry.pluginId, def.name, { nextRunAt: next });
		} else if (def.intervalMs) {
			const tick = () => {
				if (this.disposed || entry.paused) return;
				this.triggerInternal(entry, undefined, "schedule").catch(() => {}).finally(() => {
					if (!entry.paused && !this.disposed) {
						entry.timer = setTimeout(tick, def.intervalMs!);
						entry.timer.unref?.();
					}
				});
			};
			entry.timer = setTimeout(tick, Math.max(50, def.intervalMs));
			entry.timer.unref?.();
			this.updateJobRow(entry.pluginId, def.name, { nextRunAt: now + Math.max(50, def.intervalMs) });
		} else if (def.delayMs) {
			// 一次性延迟任务：重启恢复时若 last_run_at 为空且已过期则补跑（最多补跑一次）
			const row = this.getJobRow(entry.pluginId, def.name);
			const alreadyFired = row && row.last_run_at !== null && row.last_run_at !== undefined;
			if (!alreadyFired) {
				entry.timer = setTimeout(() => {
					this.triggerInternal(entry, undefined, "schedule").then(() => {
						this.updateJobRow(entry.pluginId, def.name, { enabled: false });
					}).catch(() => {});
				}, Math.max(10, def.delayMs));
				entry.timer.unref?.();
				this.updateJobRow(entry.pluginId, def.name, { nextRunAt: now + def.delayMs });
			}
		}
	}

	private clearTimers(entry: RegisteredHandler): void {
		if (entry.cronJob) { try { entry.cronJob.stop(); } catch {} entry.cronJob = undefined; }
		if (entry.timer) { clearTimeout(entry.timer); entry.timer = undefined; }
	}

	private async triggerInternal(entry: RegisteredHandler, payload: unknown, trigger: PluginJobRun["trigger"]): Promise<PluginJobRun> {
		const mode = entry.def.overlap ?? "skip";
		if (entry.running.size > 0 && mode !== "parallel") {
			if (mode === "skip") {
				const id = newId("jrun");
				this.insertRun(entry.pluginId, entry.def.name, id, "skipped", 0, trigger ?? "schedule", 1);
				return { id, jobName: entry.def.name, status: "skipped", startedAt: Date.now(), attempt: 1, trigger: trigger ?? "schedule" };
			}
			// queue：串行链式排在其后
			const prev = entry.active ?? Promise.resolve();
			let result!: PluginJobRun;
			const nextP = prev.then(() => this.executeWithRetries(entry, payload, trigger ?? "manual")).then((r) => { result = r; });
			entry.active = nextP;
			await nextP;
			return result;
		}
		const p = this.executeWithRetries(entry, payload, trigger ?? "manual");
		entry.active = p.then(() => undefined);
		return p;
	}

	private async executeWithRetries(entry: RegisteredHandler, payload: unknown, trigger: NonNullable<PluginJobRun["trigger"]>): Promise<PluginJobRun> {
		const maxAttempts = entry.def.retry?.maxAttempts ?? 1;
		let lastRun: PluginJobRun | undefined;
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			lastRun = await this.runOnce(entry, payload, attempt, trigger);
			if (lastRun.status === "ok" || lastRun.status === "cancelled" || entry.paused || this.disposed) return lastRun;
			if (attempt < maxAttempts) {
				const delay = Math.min(30_000, (entry.def.retry?.backoffMs ?? 1000) * Math.pow(entry.def.retry?.factor ?? 2, attempt - 1));
				await new Promise((r) => { const t = setTimeout(r, delay); t.unref?.(); });
			}
		}
		return lastRun!;
	}

	private async runOnce(entry: RegisteredHandler, payload: unknown, attempt: number, trigger: NonNullable<PluginJobRun["trigger"]>): Promise<PluginJobRun> {
		const id = newId("jrun");
		const startedAt = Date.now();
		const controller = new AbortController();
		entry.running.add(controller);
		this.insertRun(entry.pluginId, entry.def.name, id, "running", startedAt, trigger, attempt);
		this.updateJobRow(entry.pluginId, entry.def.name, { lastRunAt: startedAt, lastStatus: "running" });
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeoutMs = entry.def.timeoutMs ?? 60_000;
		const timeoutPromise = new Promise<never>((_, reject) => {
			timer = setTimeout(() => {
				controller.abort(new Error("Job timed out"));
				reject(Object.assign(new Error(`Job timed out after ${timeoutMs}ms`), { code: "JOB_TIMEOUT" }));
			}, timeoutMs);
			timer.unref?.();
		});
		try {
			const result = await Promise.race([
				Promise.resolve().then(() => entry.fn({
					jobName: entry.def.name,
					runId: id,
					attempt,
					payload: payload !== undefined ? payload : entry.def.payload,
					signal: controller.signal,
				})),
				timeoutPromise,
			]);
			const finishedAt = Date.now();
			this.finishRun(id, "ok", result, undefined, finishedAt);
			this.updateJobRow(entry.pluginId, entry.def.name, { lastStatus: "ok" });
			return { id, jobName: entry.def.name, status: "ok", startedAt, finishedAt, attempt, trigger, ...(result !== undefined ? { result } : {}) };
		} catch (err) {
			const isTimeout = (err as { code?: string })?.code === "JOB_TIMEOUT";
			const status: PluginJobRun["status"] = isTimeout ? "timeout" : controller.signal.aborted ? "cancelled" : "error";
			const message = err instanceof Error ? err.message : String(err);
			const finishedAt = Date.now();
			this.finishRun(id, status, undefined, message, finishedAt);
			this.updateJobRow(entry.pluginId, entry.def.name, { lastStatus: status });
			return { id, jobName: entry.def.name, status, startedAt, finishedAt, error: message, attempt, trigger };
		} finally {
			if (timer) clearTimeout(timer);
			entry.running.delete(controller);
		}
	}

	async trigger(pluginId: string, name: string, payload?: unknown): Promise<PluginJobRun> {
		const entry = this.handlers.get(pluginId)?.get(name);
		if (!entry) throw new Error(`Job "${name}" is not registered by plugin "${pluginId}"`);
		return this.triggerInternal(entry, payload, "manual");
	}

	async cancel(pluginId: string, name: string): Promise<boolean> {
		const entry = this.handlers.get(pluginId)?.get(name);
		if (!entry) return false;
		for (const ctrl of entry.running) ctrl.abort(new Error("Cancelled by caller"));
		return entry.running.size > 0;
	}

	async pause(pluginId: string, name: string): Promise<void> {
		const entry = this.handlers.get(pluginId)?.get(name);
		if (entry) { entry.paused = true; this.clearTimers(entry); }
		this.updateJobRow(pluginId, name, { enabled: false });
	}

	async resume(pluginId: string, name: string): Promise<void> {
		const entry = this.handlers.get(pluginId)?.get(name);
		if (entry) { entry.paused = false; this.arm(entry); }
		this.updateJobRow(pluginId, name, { enabled: true });
	}

	async list(pluginId: string): Promise<Array<PluginJobDef & { nextRunAt?: number | null; lastStatus?: string | null }>> {
		const rows = this.db.prepare("SELECT * FROM omni_jobs WHERE plugin_id = ? ORDER BY name").all(pluginId) as Array<Record<string, unknown>>;
		const out: Array<PluginJobDef & { nextRunAt?: number | null; lastStatus?: string | null }> = [];
		for (const r of rows) {
			const local = this.handlers.get(pluginId)?.get(String(r.name));
			const def: PluginJobDef = local ? local.def : JSON.parse(String(r.spec_json));
			out.push({ ...def, enabled: Number(r.enabled) === 1, nextRunAt: r.next_run_at as number | null, lastStatus: r.last_status as string | null });
		}
		return out;
	}

	async history(pluginId: string, name?: string, limit = 30): Promise<PluginJobRun[]> {
		const rows = (name
			? this.db.prepare("SELECT * FROM omni_job_runs WHERE plugin_id=? AND job_name=? ORDER BY started_at DESC LIMIT ?").all(pluginId, name, Math.min(200, limit))
			: this.db.prepare("SELECT * FROM omni_job_runs WHERE plugin_id=? ORDER BY started_at DESC LIMIT ?").all(pluginId, Math.min(200, limit))) as Array<Record<string, unknown>>;
		return rows.map((r) => ({
			id: String(r.id),
			jobName: String(r.job_name),
			status: r.status as PluginJobRun["status"],
			startedAt: Number(r.started_at),
			...(r.finished_at !== null ? { finishedAt: Number(r.finished_at) } : {}),
			...(r.error ? { error: String(r.error) } : {}),
			...(r.result_json ? { result: JSON.parse(String(r.result_json)) } : {}),
			attempt: Number(r.attempt ?? 1),
			trigger: (r.trigger_kind as PluginJobRun["trigger"]) ?? "schedule",
		}));
	}

	/** 管理面板跨插件只读概览（供诊断与仪表盘使用） */
	overviewAll(): Array<{ pluginId: string; name: string; enabled: boolean; lastStatus: string | null; nextRunAt: number | null }> {
		const rows = this.db.prepare("SELECT plugin_id, name, enabled, last_status, next_run_at FROM omni_jobs ORDER BY plugin_id, name").all() as Array<Record<string, unknown>>;
		return rows.map((r) => ({ pluginId: String(r.plugin_id), name: String(r.name), enabled: Number(r.enabled) === 1, lastStatus: r.last_status as string | null, nextRunAt: r.next_run_at as number | null }));
	}

	disposePlugin(pluginId: string): void {
		const byName = this.handlers.get(pluginId);
		if (!byName) return;
		for (const [name, entry] of byName) this.disposeEntry(pluginId, name, entry);
		this.handlers.delete(pluginId);
	}

	private disposeEntry(pluginId: string, name: string, entry: RegisteredHandler): void {
		this.clearTimers(entry);
		for (const ctrl of entry.running) ctrl.abort(new Error("Plugin disposed"));
		this.handlers.get(pluginId)?.delete(name);
	}

	disposeAll(): void {
		this.disposed = true;
		for (const pluginId of [...this.handlers.keys()]) this.disposePlugin(pluginId);
	}

	private insertRun(pluginId: string, jobName: string, id: string, status: string, startedAt: number, trigger: string, attempt: number): void {
		this.db.prepare("INSERT INTO omni_job_runs(id, plugin_id, job_name, status, attempt, trigger_kind, started_at, finished_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
			.run(id, pluginId, jobName, status, attempt, trigger, startedAt, status === "running" ? null : Date.now());
	}

	private finishRun(id: string, status: string, result: unknown, error: string | undefined, finishedAt: number): void {
		this.db.prepare("UPDATE omni_job_runs SET status=?, result_json=?, error=?, finished_at=? WHERE id=?")
			.run(status, result !== undefined ? safeJson(result) : null, error ?? null, finishedAt, id);
		// 清理旧历史（每个任务最多 500 条）
		this.db.prepare("DELETE FROM omni_job_runs WHERE job_name IN (SELECT job_name FROM omni_job_runs GROUP BY job_name HAVING COUNT(*) > 500) AND id NOT IN (SELECT id FROM omni_job_runs r2 WHERE r2.job_name = omni_job_runs.job_name ORDER BY started_at DESC LIMIT 500)").run();
	}

	private getJobRow(pluginId: string, name: string): Record<string, unknown> | undefined {
		return this.db.prepare("SELECT * FROM omni_jobs WHERE plugin_id=? AND name=?").get(pluginId, name) as Record<string, unknown> | undefined;
	}

	private updateJobRow(pluginId: string, name: string, patch: { enabled?: boolean; nextRunAt?: number | null; lastRunAt?: number; lastStatus?: string }): void {
		if (patch.enabled !== undefined) this.db.prepare("UPDATE omni_jobs SET enabled=?, updated_at=? WHERE plugin_id=? AND name=?").run(patch.enabled ? 1 : 0, Date.now(), pluginId, name);
		if (patch.nextRunAt !== undefined) this.db.prepare("UPDATE omni_jobs SET next_run_at=?, updated_at=? WHERE plugin_id=? AND name=?").run(patch.nextRunAt, Date.now(), pluginId, name);
		if (patch.lastRunAt !== undefined) this.db.prepare("UPDATE omni_jobs SET last_run_at=?, updated_at=? WHERE plugin_id=? AND name=?").run(patch.lastRunAt, Date.now(), pluginId, name);
		if (patch.lastStatus !== undefined) this.db.prepare("UPDATE omni_jobs SET last_status=?, updated_at=? WHERE plugin_id=? AND name=?").run(patch.lastStatus, Date.now(), pluginId, name);
	}

	private validateName(name: string): string {
		const n = String(name || "").trim();
		if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/.test(n)) throw new Error(`Invalid job name: ${name}`);
		return n;
	}
}

function safeJson(v: unknown): string {
	try { return JSON.stringify(v); } catch { return JSON.stringify(String(v)); }
}
