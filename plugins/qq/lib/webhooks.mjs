import { createHmac, randomBytes } from "node:crypto";
import { MESSAGE_KINDS, stripRaw } from "./envelope.mjs";

export function normalizeWebhookInput(input, existing = null) {
	const src = input && typeof input === "object" ? input : {};
	const url = String(src.url ?? existing?.url ?? "").trim();
	if (!url) throw new Error("Webhook url 不能为空");
	let parsed;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`无效的 Webhook url：${url}`);
	}
	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("Webhook url 只支持 http/https");
	const rawKinds = Array.isArray(src.kinds) ? src.kinds : existing?.kinds ?? [];
	const kinds = [...new Set(rawKinds.map((k) => String(k).trim()).filter((k) => MESSAGE_KINDS.includes(k)))];
	let secret = existing?.secret ?? "";
	if (src.secret === null) secret = "";
	else if (typeof src.secret === "string" && src.secret.trim()) secret = src.secret.trim();
	const id =
		existing?.id ||
		(typeof src.id === "string" && /^[A-Za-z0-9_-]{3,40}$/.test(src.id) ? src.id : `wh_${randomBytes(6).toString("hex")}`);
	return {
		id,
		url,
		secret,
		kinds,
		includeRaw: src.includeRaw !== undefined ? Boolean(src.includeRaw) : Boolean(existing?.includeRaw),
		enabled: src.enabled !== undefined ? Boolean(src.enabled) : existing ? Boolean(existing.enabled) : true,
	};
}

export function publicWebhook(wh, stats = {}) {
	return {
		id: wh.id,
		url: wh.url,
		kinds: wh.kinds,
		includeRaw: wh.includeRaw,
		enabled: wh.enabled,
		hasSecret: Boolean(wh.secret),
		secretPreview: wh.secret ? `${wh.secret.slice(0, 2)}${"*".repeat(6)}${wh.secret.slice(-2)}` : "",
		stats: {
			delivered: stats.delivered || 0,
			failed: stats.failed || 0,
			lastDeliveryAt: stats.lastDeliveryAt || null,
			lastSuccessAt: stats.lastSuccessAt || null,
			lastError: stats.lastError || null,
		},
	};
}

function sleep(ms) {
	return new Promise((resolve) => {
		const t = setTimeout(resolve, ms);
		t.unref?.();
	});
}

/**
 * Webhook 转发器：注册表 CRUD + 持久化回调；forward() 按 kinds 过滤并入队，
 * 每个目标一条串行链保序投递，失败按 webhookRetries 指数退避重试。
 */
export class WebhookDispatcher {
	constructor({
		list = [],
		persist = async () => {},
		fetchImpl = globalThis.fetch,
		getConfig = () => ({ webhookTimeoutMs: 10000, webhookRetries: 2 }),
		log = () => {},
		getLocale = () => "zh-CN",
	} = {}) {
		this.getLocale = getLocale;
		this.persist = persist;
		this.fetchImpl = fetchImpl;
		this.getConfig = getConfig;
		this.log = log;
		this.webhooks = [];
		for (const raw of Array.isArray(list) ? list : []) {
			try {
				const wh = normalizeWebhookInput(raw);
				if (!this.webhooks.some((w) => w.id === wh.id)) this.webhooks.push(wh);
			} catch {
				/* 忽略坏记录 */
			}
		}
		this.stats = new Map();
		this.chains = new Map();
		this.stopped = false;
		this.deliveredCount = 0;
		this.failedCount = 0;
		this.lastDeliveryAt = null;
		this.lastError = null;
	}

	statsFor(id) {
		if (!this.stats.has(id)) {
			this.stats.set(id, { delivered: 0, failed: 0, lastDeliveryAt: null, lastSuccessAt: null, lastError: null });
		}
		return this.stats.get(id);
	}

	rawList() {
		return this.webhooks.map((w) => ({ ...w }));
	}

	listPublic() {
		return this.webhooks.map((w) => publicWebhook(w, this.stats.get(w.id)));
	}

	summary() {
		return {
			total: this.webhooks.length,
			enabled: this.webhooks.filter((w) => w.enabled).length,
			delivered: this.deliveredCount,
			failed: this.failedCount,
			lastDeliveryAt: this.lastDeliveryAt,
			lastError: this.lastError,
		};
	}

	async save() {
		try {
			await this.persist(this.rawList());
		} catch (err) {
			this.log("warn", `保存 Webhook 注册表失败：${err?.message || err}`);
		}
	}

	async upsert(input) {
		const id = typeof input?.id === "string" ? input.id.trim() : "";
		const idx = id ? this.webhooks.findIndex((w) => w.id === id) : -1;
		const existing = idx >= 0 ? this.webhooks[idx] : null;
		if (id && !existing) throw new Error(`Webhook 不存在：${id}`);
		const wh = normalizeWebhookInput(input, existing);
		if (idx >= 0) this.webhooks[idx] = wh;
		else this.webhooks.push(wh);
		this.statsFor(wh.id);
		await this.save();
		return publicWebhook(wh, this.stats.get(wh.id));
	}

	async remove(id) {
		const key = String(id ?? "").trim();
		const before = this.webhooks.length;
		this.webhooks = this.webhooks.filter((w) => w.id !== key);
		if (this.webhooks.length === before) return false;
		this.stats.delete(key);
		await this.save();
		return true;
	}

	targetsFor(envelope) {
		return this.webhooks.filter((w) => w.enabled && (!w.kinds.length || w.kinds.includes(envelope.kind)));
	}

	/** 非阻塞：按目标入队投递；顺序在同一目标上保持。 */
	forward(envelope) {
		if (this.stopped) return;
		for (const wh of this.targetsFor(envelope)) this.enqueue(wh, envelope, "message");
	}

	enqueue(webhook, envelope, event) {
		const prev = this.chains.get(webhook.id) || Promise.resolve();
		const next = prev
			.catch(() => {})
			.then(() => this.deliver(webhook, envelope, event))
			.catch((err) => {
				this.log("warn", `Webhook ${webhook.id} 转发异常：${err?.message || err}`);
			});
		this.chains.set(webhook.id, next);
		next.finally(() => {
			if (this.chains.get(webhook.id) === next) this.chains.delete(webhook.id);
		});
	}

	buildPayload(webhook, envelope, event) {
		return {
			event,
			deliveryId: `dl_${randomBytes(6).toString("hex")}`,
			sentAt: Date.now(),
			message: webhook.includeRaw ? envelope : stripRaw(envelope),
		};
	}

	async deliver(webhook, envelope, event) {
		const cfg = this.getConfig() || {};
		const timeoutMs = Math.max(1000, Math.min(60000, Number(cfg.webhookTimeoutMs) || 10000));
		const retries = Math.max(0, Math.min(5, Number(cfg.webhookRetries) || 0));
		const attempts = retries + 1;
		const st = this.statsFor(webhook.id);
		let lastError = "";
		let lastStatus = 0;
		for (let attempt = 0; attempt < attempts; attempt++) {
			if (this.stopped) return { delivered: false, error: "dispatcher stopped", httpStatus: lastStatus || undefined };
			const payload = this.buildPayload(webhook, envelope, event);
			const body = JSON.stringify(payload);
			const headers = {
				"content-type": "application/json",
				"x-qq-event": event,
				"x-qq-delivery": payload.deliveryId,
				"x-qq-seq": String(envelope?.seq ?? ""),
				"x-qq-timestamp": String(payload.sentAt),
			};
			if (webhook.secret) {
				headers["x-qq-signature"] = `sha256=${createHmac("sha256", webhook.secret).update(body).digest("hex")}`;
			}
			try {
				const res = await this.fetchImpl(webhook.url, {
					method: "POST",
					headers,
					body,
					signal: AbortSignal.timeout(timeoutMs),
				});
				lastStatus = Number(res?.status) || 0;
				if (res?.ok) {
					const now = Date.now();
					st.delivered += 1;
					st.lastDeliveryAt = now;
					st.lastSuccessAt = now;
					st.lastError = null;
					this.deliveredCount += 1;
					this.lastDeliveryAt = now;
					return { delivered: true, httpStatus: lastStatus, deliveryId: payload.deliveryId };
				}
				const text = await res?.text?.().catch(() => "");
				lastError = `HTTP ${lastStatus}${text ? ` ${String(text).slice(0, 200)}` : ""}`;
			} catch (err) {
				lastError = err?.message || String(err);
			}
			if (attempt < attempts - 1) await sleep(500 * 2 ** attempt);
		}
		const now = Date.now();
		st.failed += 1;
		st.lastDeliveryAt = now;
		st.lastError = lastError || "投递失败";
		this.failedCount += 1;
		this.lastDeliveryAt = now;
		this.lastError = `Webhook ${webhook.url}：${st.lastError}`;
		this.log("warn", `Webhook ${webhook.id} 转发失败（已重试 ${retries} 次）：${st.lastError}`);
		return { delivered: false, httpStatus: lastStatus || undefined, error: st.lastError };
	}

	/** 向指定 Webhook 发一条合成测试消息（不进入收件箱、不计入转发统计之外的任何状态）。 */
	async test(id) {
		const webhook = this.webhooks.find((w) => w.id === String(id ?? "").trim());
		if (!webhook) throw new Error(`Webhook 不存在：${id}`);
		const envelope = {
			seq: 0,
			id: `test_${Date.now()}`,
			type: "TEST",
			kind: "c2c",
			text: translateTestMessage(this.getLocale()),
			at: Date.now(),
			author: { userOpenid: "test", isBot: false },
			target: { kind: "c2c", targetKey: "c2c:test", msgId: "", userOpenid: "test" },
			attachments: [],
			raw: null,
		};
		return this.deliver(webhook, envelope, "test");
	}

	dispose() {
		this.stopped = true;
		this.chains.clear();
	}
}

import { createQqTranslator } from "./i18n.mjs";
function translateTestMessage(locale) {
  return createQqTranslator(locale || "zh-CN").t("qq.webhook.testMessage");
}
