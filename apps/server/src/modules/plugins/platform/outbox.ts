import { randomUUID } from "node:crypto";
import type { AppDatabase } from "../../../infra/db/database.js";

interface DurableSub {
	pluginId: string;
	topic: string;
	cb: (event: { id: string; topic: string; payload: unknown; offset: number }) => Promise<unknown> | unknown;
	retryMs: number;
	maxAttempts: number;
	running: boolean;
}

/**
 * 持久可靠事件 Outbox（`host.events.durable`）：
 * - publish 先写 SQLite `omni_outbox` 拿到单调递增 seq（offset），再异步唤醒订阅者；
 * - 每个订阅者在 `omni_outbox_offsets` 持久化消费游标，进程重启/插件重载后从断点续投；
 * - 订阅失败指数退避重试，超过 maxAttempts 写入死信表 `omni_outbox_dead` 并推进游标（不阻塞后续事件）；
 * - 支持从指定 offset 重放（replay 不改变持久游标，仅做投递）。
 */
export class OutboxService {
	private readonly subs = new Set<DurableSub>();
	private pumpTimer: ReturnType<typeof setTimeout> | null = null;
	private disposed = false;

	constructor(private readonly db: AppDatabase) {}

	publish(topic: string, payload: unknown, idempotencyKey?: string): string {
		const t = this.validateTopic(topic);
		const id = idempotencyKey ? `out_${idempotencyKey}` : `out_${randomUUID()}`;
		try {
			this.db.prepare("INSERT INTO omni_outbox(id, topic, payload_json, created_at) VALUES (?, ?, ?, ?)")
				.run(id, t, JSON.stringify(payload ?? null), Date.now());
		} catch (err) {
			if (String(err).includes("UNIQUE constraint failed") && idempotencyKey) return id;
			throw err;
		}
		this.pumpSoon();
		return id;
	}

	subscribe(
		pluginId: string,
		topic: string,
		cb: DurableSub["cb"],
		opts?: { retryMs?: number; maxAttempts?: number },
	): () => void {
		const t = this.validateTopic(topic);
		// 新订阅从当前日志末尾或 0 开始？默认从最早未消费位点（0）消费已有积压（重载恢复语义）
		const sub: DurableSub = { pluginId, topic: t, cb, retryMs: opts?.retryMs ?? 500, maxAttempts: opts?.maxAttempts ?? 5, running: false };
		this.subs.add(sub);
		this.pumpSoon();
		return () => { this.subs.delete(sub); };
	}

	async replay(fromOffset: number, opts: { topic?: string } = {}): Promise<number> {
		const rows = this.db.prepare("SELECT seq, id, topic, payload_json FROM omni_outbox WHERE seq >= ? ORDER BY seq ASC LIMIT 5000").all(Math.max(1, fromOffset)) as Array<Record<string, unknown>>;
		let delivered = 0;
		for (const r of rows) {
			const topic = String(r.topic);
			if (opts.topic && opts.topic !== topic) continue;
			const event = { id: String(r.id), topic, payload: JSON.parse(String(r.payload_json)), offset: Number(r.seq) };
			for (const sub of [...this.subs]) {
				if (sub.topic !== topic) continue;
				try { await sub.cb(event); delivered++; } catch { /* replay best-effort */ }
			}
		}
		return delivered;
	}

	deadLetters(pluginId: string): Array<{ id: number; topic: string; payload: unknown; error: string }> {
		return (this.db.prepare("SELECT * FROM omni_outbox_dead WHERE plugin_id=? ORDER BY id DESC LIMIT 200").all(pluginId) as Array<Record<string, unknown>>)
			.map((r) => ({ id: Number(r.id), topic: String(r.topic), payload: JSON.parse(String(r.payload_json)), error: String(r.error) }));
	}

	disposePlugin(pluginId: string): void {
		for (const sub of [...this.subs]) if (sub.pluginId === pluginId) this.subs.delete(sub);
	}

	disposeAll(): void {
		this.disposed = true;
		this.subs.clear();
		if (this.pumpTimer) clearTimeout(this.pumpTimer);
	}

	private pumpSoon(): void {
		if (this.disposed || this.pumpTimer) return;
		this.pumpTimer = setTimeout(() => { this.pumpTimer = null; void this.pump(); }, 5);
		this.pumpTimer.unref?.();
	}

	private async pump(): Promise<void> {
		if (this.disposed) return;
		for (const sub of [...this.subs]) {
			if (sub.running || !this.subs.has(sub)) continue;
			sub.running = true;
			try {
				await this.drainSub(sub);
			} finally {
				sub.running = false;
			}
		}
	}

	private async drainSub(sub: DurableSub): Promise<void> {
		while (!this.disposed && this.subs.has(sub)) {
			const cursorRow = this.db.prepare("SELECT last_offset FROM omni_outbox_offsets WHERE plugin_id=? AND topic=?").get(sub.pluginId, sub.topic) as { last_offset?: number } | undefined;
			const lastOffset = Number(cursorRow?.last_offset ?? 0);
			const next = this.db.prepare("SELECT seq, id, topic, payload_json FROM omni_outbox WHERE topic=? AND seq>? ORDER BY seq ASC LIMIT 1").get(sub.topic, lastOffset) as Record<string, unknown> | undefined;
			if (!next) return;
			const offset = Number(next.seq);
			const event = { id: String(next.id), topic: sub.topic, payload: JSON.parse(String(next.payload_json)), offset };
			let attempt = 0;
			let ok = false;
			let lastErr = "";
			while (!this.disposed && this.subs.has(sub) && attempt < sub.maxAttempts) {
				attempt++;
				try {
					await sub.cb(event);
					ok = true;
					break;
				} catch (err) {
					lastErr = err instanceof Error ? err.message : String(err);
					if (attempt < sub.maxAttempts) await new Promise((r) => { const t = setTimeout(r, Math.min(10_000, sub.retryMs * Math.pow(2, attempt - 1))); t.unref?.(); });
				}
			}
			if (!ok) {
				this.db.prepare("INSERT INTO omni_outbox_dead(plugin_id, topic, payload_json, error, created_at) VALUES (?, ?, ?, ?, ?)")
					.run(sub.pluginId, sub.topic, String(next.payload_json), lastErr || "max attempts exceeded", Date.now());
			}
			this.db.prepare("INSERT INTO omni_outbox_offsets(plugin_id, topic, last_offset) VALUES (?, ?, ?) ON CONFLICT(plugin_id, topic) DO UPDATE SET last_offset=excluded.last_offset")
				.run(sub.pluginId, sub.topic, offset);
		}
	}

	private validateTopic(topic: string): string {
		const t = String(topic || "").trim();
		if (!/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,120}$/.test(t)) throw new Error(`Invalid outbox topic: ${topic}`);
		return t;
	}
}
