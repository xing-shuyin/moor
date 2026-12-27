import { randomInt } from "node:crypto";
import { DEFAULT_QQ_INTENTS } from "./config.mjs";

export const QQ_TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
export const QQ_API_PROD = "https://api.sgroup.qq.com";
export const QQ_API_SANDBOX = "https://sandbox.api.sgroup.qq.com";

export class QqApiError extends Error {
	constructor(message, status, body) {
		super(message);
		this.name = "QqApiError";
		this.status = status;
		this.body = body;
		this.code = body && typeof body === "object" ? (body.code ?? body.err_code ?? null) : null;
	}
}

export function createQqApiClient({ appId, appSecret, sandbox = false, fetchImpl = globalThis.fetch }) {
	let cachedToken = "";
	let tokenExpiresAt = 0;
	let tokenPromise = null;

	const apiBase = () => (sandbox ? QQ_API_SANDBOX : QQ_API_PROD);

	async function getAccessToken(forceRefresh = false) {
		if (!forceRefresh && cachedToken && Date.now() < tokenExpiresAt - 60_000) return cachedToken;
		if (tokenPromise && !forceRefresh) return tokenPromise;
		tokenPromise = (async () => {
			try {
				const res = await fetchImpl(QQ_TOKEN_URL, {
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({ appId, clientSecret: appSecret }),
					signal: AbortSignal.timeout(15_000),
				});
				const data = await res.json().catch(() => ({}));
				if (!res.ok || !data?.access_token) {
					throw new QqApiError(data?.message || `QQ 获取 access_token 失败（HTTP ${res.status}）`, res.status, data);
				}
				cachedToken = String(data.access_token);
				const ttlSec = Math.max(120, Number(data.expires_in) || 7200);
				tokenExpiresAt = Date.now() + ttlSec * 1000;
				return cachedToken;
			} finally {
				tokenPromise = null;
			}
		})();
		return tokenPromise;
	}

	async function api(method, path, body = undefined, { timeoutMs = 20_000, retryAuth = true } = {}) {
		const token = await getAccessToken();
		const headers = { authorization: `QQBot ${token}` };
		if (body !== undefined) headers["content-type"] = "application/json";
		const res = await fetchImpl(`${apiBase()}${path}`, {
			method,
			headers,
			body: body !== undefined ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(timeoutMs),
		});
		const text = await res.text();
		let data = null;
		try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
		if (res.status === 401 && retryAuth) {
			await getAccessToken(true);
			return api(method, path, body, { timeoutMs, retryAuth: false });
		}
		if (!res.ok) {
			throw new QqApiError(data?.message || `QQ API ${method} ${path} 失败（HTTP ${res.status}）`, res.status, data);
		}
		return data;
	}

	function clearToken() {
		cachedToken = "";
		tokenExpiresAt = 0;
	}

	return { api, getAccessToken, clearToken, apiBase };
}

/** 事件 → 标准回复目标（channel / group / c2c） */
export function targetFromEvent(type, d = {}) {
	if (!d || typeof d !== "object") return null;
	const msgId = String(d.id ?? "").trim();
	if (type === "C2C_MESSAGE_CREATE") {
		const userOpenid = String(d.author?.user_openid ?? d.author?.union_openid ?? "").trim();
		return userOpenid ? { kind: "c2c", userOpenid, openid: userOpenid, msgId, targetKey: `c2c:${userOpenid}` } : null;
	}
	if (type === "GROUP_AT_MESSAGE_CREATE" || type === "GROUP_MESSAGE_CREATE") {
		const groupOpenid = String(d.group_openid ?? "").trim();
		const userOpenid = String(d.author?.member_openid ?? "").trim();
		return groupOpenid ? { kind: "group", groupOpenid, openid: groupOpenid, userOpenid, msgId, targetKey: `group:${groupOpenid}` } : null;
	}
	if (type === "AT_MESSAGE_CREATE" || type === "MESSAGE_CREATE" || type === "DIRECT_MESSAGE_CREATE") {
		const channelId = String(d.channel_id ?? "").trim();
		if (!channelId) return null;
		return {
			kind: type === "DIRECT_MESSAGE_CREATE" ? "dm-guild" : "channel",
			channelId,
			guildId: String(d.guild_id ?? "").trim(),
			userOpenid: String(d.author?.id ?? "").trim(),
			msgId,
			targetKey: `${type === "DIRECT_MESSAGE_CREATE" ? "dm" : "channel"}:${channelId}`,
		};
	}
	return null;
}

export function stripBotMention(content, mentions = []) {
	let text = String(content ?? "").replace(/\u200B/g, "").trim();
	for (const m of Array.isArray(mentions) ? mentions : []) {
		if (!m?.id) continue;
		text = text.split(`<@${m.id}>`).join("").split(`<@!${m.id}>`).join("");
	}
	return text.replace(/\s+/g, " ").trim();
}

const GROUP_CMDS = new Set(["GROUP_AT_MESSAGE_CREATE", "GROUP_MESSAGE_CREATE"]);
const C2C_TYPES = new Set(["C2C_MESSAGE_CREATE"]);

export class QqGateway {
	constructor({ client, getConfig, onMessage, onStatus, log = () => {}, WebSocketImpl = globalThis.WebSocket, fetchImpl = globalThis.fetch }) {
		this.client = client;
		this.getConfig = getConfig;
		this.onMessage = onMessage;
		this.onStatusCb = onStatus;
		this.log = log;
		this.WebSocketImpl = WebSocketImpl;
		this.fetchImpl = fetchImpl;
		this.ws = null;
		this.stopped = true;
		this.running = false;
		this.ready = false;
		this.sessionId = "";
		this.seq = null;
		this.resumeGatewayUrl = "";
		this.heartbeatTimer = null;
		this.reconnectTimer = null;
		this.heartbeatAck = true;
		this.reconnectAttempts = 0;
		this.lastError = null;
		this.lastEventAt = null;
		this.connectedAt = null;
		this.bot = null;
		this.generation = 0;
		this.statusTicker = null;
		this.seenEventIds = new Map();
		this.inboundChain = Promise.resolve();
	}

	status() {
		return {
			running: this.running,
			ready: this.ready,
			connected: this.ws?.readyState === 1 && this.ready,
			sessionId: this.sessionId,
			seq: this.seq,
			reconnectAttempts: this.reconnectAttempts,
			lastError: this.lastError,
			lastEventAt: this.lastEventAt,
			connectedAt: this.connectedAt,
			bot: this.bot,
		};
	}

	emitStatus() {
		try { this.onStatusCb?.(this.status()); } catch { /* ignore */ }
	}

	start() {
		if (this.running) return this.status();
		const cfg = this.getConfig();
		if (!cfg.appId || !cfg.appSecret) throw new Error("请先配置 AppID 与 AppSecret");
		this.stopped = false;
		this.running = true;
		this.lastError = null;
		const gen = ++this.generation;
		this.loop(gen).catch((err) => {
			if (this.running && gen === this.generation) {
				this.lastError = err?.message || String(err);
				this.log("error", `QQ 网关主循环异常退出：${this.lastError}`);
			}
		});
		this.emitStatus();
		return this.status();
	}

	async stop() {
		this.stopped = true;
		this.running = false;
		this.ready = false;
		this.generation += 1;
		clearTimeout(this.reconnectTimer);
		this.reconnectTimer = null;
		this.clearHeartbeat();
		const ws = this.ws;
		this.ws = null;
		if (ws) {
			try { ws.close(1000, "plugin stop"); } catch { /* ignore */ }
		}
		this.emitStatus();
	}

	async loop(gen) {
		while (!this.stopped && gen === this.generation) {
			const attempt = this.reconnectAttempts;
			if (attempt > 0) {
				const base = Math.min(30_000, 1000 * 2 ** Math.min(attempt - 1, 5));
				const delay = Math.round(base * (0.8 + Math.random() * 0.4));
				this.log("info", `QQ 网关 ${Math.round(delay / 1000)}s 后重连（第 ${attempt} 次）`);
				this.emitStatus();
				await this.sleep(delay, gen);
				if (this.stopped || gen !== this.generation) break;
			}
			try {
				await this.connectOnce(gen);
			} catch (err) {
				this.lastError = err?.message || String(err);
				this.log("warn", `QQ 网关连接失败：${this.lastError}`);
			}
			if (this.stopped || gen !== this.generation) break;
			this.ready = false;
			this.emitStatus();
			if (this.fatalClose) {
				this.reconnectAttempts = 0;
				break;
			}
			this.reconnectAttempts += 1;
			if (this.reconnectAttempts >= 20) {
				// 防重连风暴：20 次连续失败后长休眠重置窗口
				this.log("warn", "QQ 网关连续重连失败过多，冷却 5 分钟");
				await this.sleep(300_000, gen);
				this.reconnectAttempts = 1;
			}
		}
		if (gen === this.generation) this.running = false;
		this.emitStatus();
	}

	sleep(ms, gen) {
		return new Promise((resolve) => {
			const timer = setTimeout(done, ms);
			timer.unref?.();
			const started = Date.now();
			function done() { clearTimeout(timer); resolve(); }
			void started;
		});
	}

	async connectOnce(gen) {
		this.fatalClose = false;
		this.cachedToken = await this.client.getAccessToken();
		let wssUrl = this.resumeGatewayUrl && this.sessionId ? this.resumeGatewayUrl : "";
		// /gateway 在有效期内复用，避免重连风暴打爆 /gateway 限流（错误码 100017）
		if (!wssUrl && this.gatewayUrl && Date.now() - this.gatewayUrlAt < 60 * 60_000) {
			wssUrl = this.gatewayUrl;
		}
		if (!wssUrl) {
			try {
				const gw = await this.client.api("GET", "/gateway");
				wssUrl = String(gw?.url ?? "").trim();
				if (wssUrl) {
					this.gatewayUrl = wssUrl;
					this.gatewayUrlAt = Date.now();
				}
			} catch (err) {
				const msg = err?.message || String(err);
				if (msg.includes("100017")) {
					this.log("warn", "QQ /gateway 命中限流（100017），冷却 60 秒");
					await this.sleep(60_000);
				}
				throw new Error(`获取 QQ Gateway URL 失败：${msg}`);
			}
			if (!wssUrl) throw new Error("QQ /gateway 返回空 URL");
		}
		const bot = await this.client.api("GET", "/users/@me").catch(() => null);
		if (bot?.username) this.bot = { id: bot.id, username: bot.username };
		if (this.stopped || gen !== this.generation) return;

		await new Promise((resolve, reject) => {
			let settled = false;
			let opened = false;
			const timer = setTimeout(() => { try { ws.close(4002, "connect timeout"); } catch {} finish(new Error("QQ WebSocket 连接超时（30s）")); }, 30_000);
			let identifyTimer = null;
			const finish = (err) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				if (err) reject(err); else resolve();
			};
			const ws = new this.WebSocketImpl(wssUrl);
			this.ws = ws;
			ws.onopen = () => {
				opened = true;
				this.connectedAt = Date.now();
				this.log("info", "QQ WebSocket 已连接，等待 HELLO");
			};
			ws.onerror = () => {
				if (!opened) finish(new Error("QQ WebSocket 握手失败"));
			};
			ws.onmessage = (ev) => {
				if (this.stopped || gen !== this.generation || this.ws !== ws) return;
				let packet = null;
				try {
					packet = typeof ev.data === "string" ? JSON.parse(ev.data) : JSON.parse(Buffer.from(ev.data).toString("utf8"));
				} catch { return; }
				if (packet.op === 10) {
					clearTimeout(timer);
					identifyTimer = setTimeout(() => {
						if (!this.ready) { try { ws.close(4002, "identify timeout"); } catch {} finish(new Error("QQ Identify 超时（45s）")); }
					}, 45_000);
					identifyTimer.unref?.();
				}
				this.handlePacket(packet, ws).catch((err) => {
					this.log("error", "处理 QQ 网关帧失败：" + (err?.message || err));
					if (!this.ready) finish(err instanceof Error ? err : new Error(String(err)));
				});
			};
			ws.onclose = (ev) => {
				clearTimeout(timer);
				if (identifyTimer) clearTimeout(identifyTimer);
				const isCurrent = this.ws === ws && gen === this.generation;
				if (this.ws === ws) this.ws = null;
				if (isCurrent) this.clearHeartbeat();
				const wasReady = this.ready;
				if (isCurrent) this.ready = false;
				const code = ev?.code;
				const reason = String(ev?.reason || "");
				if (isCurrent && [4004, 4010, 4011, 4012, 4013, 4014].includes(code)) {
					this.fatalClose = true;
					this.lastError = "QQ 网关拒绝连接（code=" + code + " " + reason + "）：请检查凭证或 Intents 权限";
					this.log("error", this.lastError);
				} else if (isCurrent && (code === 4006 || code === 4007 || code === 4009)) {
					this.sessionId = "";
					this.seq = null;
				}
				if (isCurrent) this.emitStatus();
				if (isCurrent && this.fatalClose) finish(new Error(this.lastError));
				else if (!settled || wasReady || opened) finish(new Error("QQ WebSocket 已断开（" + code + "）"));
				else finish(new Error("QQ WebSocket 提前关闭（" + code + " " + reason + "）"));
			};
		});
	}

	async handlePacket(packet, ws) {
		if (packet.s !== undefined && packet.s !== null) this.seq = packet.s;
		switch (packet.op) {
			case 10: { // HELLO
				const interval = Number(packet.d?.heartbeat_interval) || 40_000;
				this.heartbeatAck = true;
				this.startHeartbeat(interval, ws);
				const accessToken = await this.client.getAccessToken();
				const gatewayToken = accessToken.startsWith("QQBot ") ? accessToken : "QQBot " + accessToken;
				if (this.sessionId && this.seq !== null) {
					this.sendOp(ws, 6, { token: gatewayToken, session_id: this.sessionId, seq: this.seq });
				} else {
					this.sendOp(ws, 2, {
						token: gatewayToken,
						intents: this.getConfig().intents || DEFAULT_QQ_INTENTS,
						shard: [0, 1],
						properties: { $os: process.platform, $browser: "keel-qq", $device: "keel-qq" },
					});
				}
				return;
			}
			case 11: // HEARTBEAT_ACK
				this.heartbeatAck = true;
				return;
			case 7: // RECONNECT
				try { ws.close(4000, "server reconnect"); } catch { /* ignore */ }
				return;
			case 9: // INVALID SESSION
				if (!packet.d) { this.sessionId = ""; this.seq = null; }
				try { ws.close(4001, "invalid session"); } catch { /* ignore */ }
				return;
			case 0:
				try { await this.handleDispatch(packet.t, packet.d); } catch (err) { this.log("error", "QQ 事件处理失败（" + packet.t + "）：" + (err?.message || err)); } return;
			default:
				return;
		}
	}

	sendOp(ws, op, d) {
		if (ws.readyState !== 1) return;
		ws.send(JSON.stringify({ op, d }));
	}

	startHeartbeat(intervalMs, ws) {
		this.clearHeartbeat();
		const beat = () => {
			if (this.ws !== ws || ws.readyState !== 1) return;
			if (!this.heartbeatAck) {
				this.log("warn", "QQ 心跳未确认，重连网关");
				try { ws.close(4500, "heartbeat timeout"); } catch { /* ignore */ }
				return;
			}
			this.heartbeatAck = false;
			this.sendOp(ws, 1, this.seq);
		};
		// 首次随机抖动后发心跳
		this.heartbeatTimer = setTimeout(() => {
			beat();
			this.heartbeatTimer = setInterval(beat, intervalMs);
			this.heartbeatTimer.unref?.();
		}, randomInt(0, Math.max(100, intervalMs)));
		this.heartbeatTimer.unref?.();
	}

	clearHeartbeat() {
		if (this.heartbeatTimer) {
			clearTimeout(this.heartbeatTimer);
			clearInterval(this.heartbeatTimer);
			this.heartbeatTimer = null;
		}
	}

	rememberEvent(id) {
		if (!id) return true;
		if (this.seenEventIds.has(id)) return false;
		this.seenEventIds.set(id, Date.now());
		while (this.seenEventIds.size > 2000) {
			this.seenEventIds.delete(this.seenEventIds.keys().next().value);
		}
		return true;
	}

	async handleDispatch(type, d) {
		this.lastEventAt = Date.now();
		if (type === "READY") {
			this.sessionId = String(d?.session_id ?? "");
			if (d?.resume_gateway_url) this.resumeGatewayUrl = String(d.resume_gateway_url);
			this.ready = true;
			this.reconnectAttempts = 0;
			this.lastError = null;
			if (d?.user?.username) this.bot = { id: d.user.id, username: d.user.username };
			try {
				this.cachedToken = await this.client.getAccessToken();
			} catch { /* token 在 api 调用时再取 */ }
			this.log("info", `QQ 机器人已上线：${this.bot?.username || this.sessionId}`);
			this.emitStatus();
			return;
		}
		if (type === "RESUMED") {
			this.ready = true;
			this.reconnectAttempts = 0;
			this.lastError = null;
			this.log("info", "QQ 网关会话恢复（RESUMED）成功");
			this.emitStatus();
			return;
		}
		const msgTypes = ["C2C_MESSAGE_CREATE", "GROUP_AT_MESSAGE_CREATE", "GROUP_MESSAGE_CREATE", "AT_MESSAGE_CREATE", "MESSAGE_CREATE", "DIRECT_MESSAGE_CREATE"];
		if (!msgTypes.includes(type)) return;
		const msgId = String(d?.id ?? "");
		if (!this.rememberEvent(msgId)) return;
		const target = targetFromEvent(type, d);
		if (!target) return;
		const text = stripBotMention(d.content ?? "", d.mentions);
		const content = type === "GROUP_MESSAGE_CREATE" ? stripBotMention(text.replace(/^@?[^\s]*\s+/, (m) => m.startsWith("<") ? "" : ""), d.mentions) : text;
		const event = {
			type,
			id: msgId,
			raw: d,
			content: text,
			text: (content || text || "").trim(),
			author: {
				userOpenid: target.userOpenid || "",
				isBot: Boolean(d.author?.bot),
			},
			attachments: Array.isArray(d.attachments) ? d.attachments : [],
			timestamp: d.timestamp ? Date.parse(d.timestamp) || Date.now() : Date.now(),
			target,
		};
		// 串行投递避免同一群消息乱序，但不同事件仍由上层会话锁保护
		this.inboundChain = this.inboundChain.then(() => this.onMessage(event)).catch((err) => {
			this.log("error", `QQ 消息分发异常：${err?.message || err}`);
		});
		await this.inboundChain;
	}
}
