import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { inboundFileName } from "./media.mjs";

function normalizeDownloadUrl(url) {
	const s = String(url || "").trim();
	if (!s) return "";
	if (s.startsWith("https://")) return s;
	if (s.startsWith("http://")) return `https://${s.slice(7)}`;
	return `https://${s.replace(/^\/+/, "")}`;
}

/**
 * 将 QQ 入站事件投递到本机 Keel 会话，并订阅 Keel /ws 获取回合完成事件后回传回复。
 * 严格对齐 Keel 协议：
 * - POST /api/conversations（必须带 workspaceId）
 * - POST /api/conversations/:id/turns  body: { text }
 * - WS /ws 订阅 { type: "subscribe", conversationId }；事件帧为 { channel: "chat", conversationId, type, ... }
 */
export class KeelBridge {
	constructor({ getConfig, storage, fetchImpl = globalThis.fetch, WebSocketImpl = globalThis.WebSocket, log = () => {} }) {
		this.getConfig = getConfig;
		this.storage = storage;
		this.fetchImpl = fetchImpl;
		this.WebSocketImpl = WebSocketImpl;
		this.log = log;
		this.conversations = new Map();
		this.originContexts = new Map();
		this.pending = new Map(); // key -> { conversationId, turnId, resolve, reject, timer }
		this.busyScopes = new Map();
		this.ws = null;
		this.wsReconnectTimer = null;
		this.stopped = false;
		this.loaded = false;
	}

	async init() {
		if (this.loaded) return;
		this.loaded = true;
		try {
			const saved = await this.storage?.get("conversation-map");
			if (saved && typeof saved === "object" && !Array.isArray(saved)) {
				for (const [k, v] of Object.entries(saved)) if (typeof v === "string") this.conversations.set(k, v);
			}
		} catch { /* ignore */ }
		this.stopped = false;
		this.connectWs();
	}

	async saveMap() {
		try {
			await this.storage?.set("conversation-map", Object.fromEntries(this.conversations.entries()));
		} catch (err) {
			this.log("warn", `保存 QQ 会话映射失败：${err?.message || err}`);
		}
	}

	async dispose() {
		this.stopped = true;
		clearTimeout(this.wsReconnectTimer);
		this.wsReconnectTimer = null;
		const ws = this.ws;
		this.ws = null;
		if (ws) { try { ws.close(); } catch { /* ignore */ } }
		for (const [key, p] of this.pending.entries()) {
			this.finishPending(key, p, { finalText: "", error: "QQ 插件已停用" });
		}
	}

	connectWs() {
		if (this.stopped) return;
		const cfg = this.getConfig();
		let url;
		try {
			const u = new URL(cfg.httpBaseUrl);
			u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
			u.pathname = "/ws";
			u.search = "";
			url = u.toString();
		} catch {
			url = "ws://127.0.0.1:8787/ws";
		}
		let ws;
		try {
			ws = new this.WebSocketImpl(url);
		} catch {
			this.scheduleWsReconnect();
			return;
		}
		this.ws = ws;
		ws.onopen = () => {
			for (const conversationId of this.conversations.values()) this.subscribeConversation(conversationId);
		};
		ws.onmessage = (ev) => {
			let frame = null;
			try { frame = JSON.parse(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data).toString("utf8")); } catch { return; }
			this.handleKeelWsFrame(frame);
		};
		ws.onclose = () => {
			if (this.ws === ws) this.ws = null;
			this.scheduleWsReconnect();
		};
		ws.onerror = () => { /* close follows */ };
	}

	scheduleWsReconnect() {
		if (this.stopped || this.wsReconnectTimer) return;
		this.wsReconnectTimer = setTimeout(() => {
			this.wsReconnectTimer = null;
			this.connectWs();
		}, 3000);
		this.wsReconnectTimer.unref?.();
	}

	subscribeConversation(conversationId) {
		const ws = this.ws;
		if (!ws || ws.readyState !== 1) return;
		try { ws.send(JSON.stringify({ type: "subscribe", conversationId })); } catch { /* ignore */ }
	}

	messageTextOf(msg) {
		if (!msg || msg.role !== "assistant" || !Array.isArray(msg.content)) return "";
		return msg.content.filter((b) => b?.type === "text" && typeof b.text === "string").map((b) => b.text).join(String.fromCharCode(10)).trim();
	}

	handleKeelWsFrame(frame) {
		if (frame?.channel !== "chat" || typeof frame.conversationId !== "string") return;
		const conversationId = frame.conversationId;
		if (frame.type === "assistant_message") {
			const text = this.messageTextOf(frame.message);
			for (const p of this.pending.values()) {
				if (p.conversationId !== conversationId) continue;
				if (p.startedAtFrameSeq !== undefined && typeof frame.seq === "number" && frame.seq < p.startedAtFrameSeq) continue;
				p.wsTexts.push(text || p.wsTexts.slice(-1)[0] || "");
				p.lastAssistantText = text || p.lastAssistantText;
			}
			return;
		}
		if (frame.type !== "turn_end") return;
		for (const [key, p] of [...this.pending.entries()]) {
			if (p.conversationId !== conversationId) continue;
			void this.completeFromTranscript(key, p, frame.error).then(() => {});
		}
	}

	async completeFromTranscript(key, p, wsError) {
		if (this.pending.get(key) !== p) return;
		// 拉取转录：从基线 lastAssistantEntryId 之后找本次新增的 assistant 文本
		let finalText = "";
		for (let attempt = 0; attempt < 3; attempt++) {
			try {
				const page = await this.keelFetch("GET", `/api/conversations/${encodeURIComponent(p.conversationId)}?includeEntries=1&limit=50`);
				const entries = Array.isArray(page?.entries) ? page.entries : [];
				let baseIdx = -1;
				for (let i = 0; i < entries.length; i++) {
					if (entries[i]?.id && entries[i].id === p.baselineAssistantId) baseIdx = i;
				}
				const tail = entries.slice(baseIdx + 1);
				const texts = [];
				for (const item of tail) {
					const e = item?.entry ?? item;
					const t = this.messageTextOf(e?.message);
					if (t) texts.push(t);
				}
				// 合并本回合所有非空助手文本（多步工具调用时也可能产生多段文本，取最后一条作为最终回复）
				if (texts.length) finalText = texts[texts.length - 1];
				else if (p.lastAssistantText) finalText = p.lastAssistantText;
				if (finalText || page?.running === false || attempt === 2) break;
			} catch { /* 下重试 */ }
			await new Promise((r) => setTimeout(r, 300));
		}
		if (!finalText && wsError) this.finishPending(key, p, { finalText: "", error: String(wsError) });
		else this.finishPending(key, p, { finalText, error: wsError || null });
	}

	finishPending(key, p, result) {
		if (!p || this.pending.get(key) !== p) return;
		this.pending.delete(key);
		clearTimeout(p.timer);
		p.resolve(result);
	}

	async keelFetch(method, path, body, timeoutMs = 30_000) {
		const base = this.getConfig().httpBaseUrl.replace(/\/+$/, "");
		const res = await this.fetchImpl(`${base}${path}`, {
			method,
			headers: body !== undefined ? { "content-type": "application/json" } : undefined,
			body: body !== undefined ? JSON.stringify(body) : undefined,
			signal: AbortSignal.timeout(timeoutMs),
		});
		const text = await res.text();
		let data = null;
		try { data = text ? JSON.parse(text) : null; } catch { data = { raw: text }; }
		if (!res.ok) {
			const errObj = data?.error;
			const msg = data?.message || (typeof errObj === "string" ? errObj : errObj?.message) || text || `HTTP ${res.status}`;
			const err = new Error(`Keel API ${method} ${path} 失败：${msg}`);
			err.status = res.status;
			throw err;
		}
		return data;
	}

	scopeKeyFor(event) {
		const cfg = this.getConfig();
		const t = event.target;
		if (cfg.sessionScope === "sender" && t.userOpenid) return `${t.kind}:${t.userOpenid}`;
		if (cfg.sessionScope === "channel" && (t.groupOpenid || t.channelId)) return `channel:${t.groupOpenid || t.channelId}`;
		return t.targetKey;
	}

	async resolveWorkspaceId() {
		const cfg = this.getConfig();
		const list = await this.keelFetch("GET", "/api/workspaces");
		const items = Array.isArray(list) ? list : [];
		if (!items.length) throw new Error("Keel 中没有可用工作区，请先打开一个工作区");
		if (!cfg.workspacePath) {
			return items.find((w) => w.isDefault || w.default)?.id || items[0].id;
		}
		const targetPath = resolve(cfg.workspacePath);
		const found = items.find((w) => w.path && resolve(String(w.path)) === targetPath);
		if (found) return found.id;
		const ws = await this.keelFetch("POST", "/api/workspaces", { kind: "local", path: targetPath });
		if (!ws?.id) throw new Error(`创建/打开工作区失败：${cfg.workspacePath}`);
		return ws.id;
	}

	async ensureConversation(scopeKey, originContext) {
		const existing = this.conversations.get(scopeKey);
		if (existing) {
			if (originContext) await this.syncExtraSystemPrompt(existing, originContext);
			return existing;
		}
		const workspaceId = await this.resolveWorkspaceId();
		const label = scopeKey.length > 40 ? `${scopeKey.slice(0, 37)}…` : scopeKey;
		const conv = await this.keelFetch("POST", "/api/conversations", {
			workspaceId,
			title: `QQ ${label}`,
			...(originContext ? { extraSystemPrompt: originContext } : {}),
		});
		if (!conv?.id) throw new Error("创建 Keel 会话失败：未返回 id");
		this.conversations.set(scopeKey, conv.id);
		await this.saveMap();
		this.subscribeConversation(conv.id);
		return conv.id;
	}

	async syncExtraSystemPrompt(conversationId, originContext) {
		this.originContexts = this.originContexts || new Map();
		if (this.originContexts.get(conversationId) === originContext) return;
		try {
			const detail = await this.keelFetch("GET", `/api/conversations/${encodeURIComponent(conversationId)}`);
			if (detail?.extraSystemPrompt !== originContext) {
				await this.keelFetch("PATCH", `/api/conversations/${encodeURIComponent(conversationId)}`, { extraSystemPrompt: originContext });
			}
			this.originContexts.set(conversationId, originContext);
		} catch { /* 系统提示词同步失败时不阻塞消息投递 */ }
	}

	async waitUntilIdle(conversationId, timeoutMs = 60_000) {
		const start = Date.now();
		while (Date.now() - start < timeoutMs) {
			const list = await this.keelFetch("GET", `/api/conversations?workspaceId=&limit=200`);
			const items = Array.isArray(list) ? list : [];
			const row = items.find((c) => c?.id === conversationId);
			if (!row || row.running !== true) return;
			await new Promise((r) => setTimeout(r, 1000));
		}
		throw new Error("Keel 会话正忙，请稍后再试");
	}

	/** 下载入站附件到本地临时目录，将路径写入提示词供 Agent 读取。 */
	async downloadAttachments(event, cfg) {
		const notes = [];
		if (!cfg.inboundMedia || !event.attachments.length) return notes;
		const baseDir = join(tmpdir(), "keel-qq-inbound");
		await mkdir(baseDir, { recursive: true });
		for (const att of event.attachments.slice(0, 4)) {
			const url = normalizeDownloadUrl(att?.url || "");
			if (!url) continue;
			const name = inboundFileName({
				contentType: att.content_type || att.contentType || "",
				filename: att.filename || att.file_name || "",
				url,
				index: 0,
				peer: event.target.openid || event.target.channelId || "",
			});
			try {
				const res = await this.fetchImpl(url, { signal: AbortSignal.timeout(25_000) });
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const buf = Buffer.from(await res.arrayBuffer());
				if (buf.length > cfg.inboundMediaMaxBytes) {
					notes.push(`（附件 ${name} 超过大小限制，已跳过）`);
					continue;
				}
				const filePath = join(baseDir, `${Date.now()}-${name.replace(/[\\/]/g, "_")}`);
				await writeFile(filePath, buf);
				notes.push(`[QQ 附件已保存到本机路径：${filePath}，可用文件/图片工具读取]`);
			} catch (err) {
				notes.push(`[QQ 附件 ${name} 下载失败：${err?.message || err}]`);
			}
		}
		return notes;
	}

	async dispatch(event, promptText, originContext) {
		const scopeKey = this.scopeKeyFor(event);
		const prev = this.busyScopes.get(scopeKey) || Promise.resolve();
		let release;
		const current = new Promise((r) => { release = r; });
		this.busyScopes.set(scopeKey, current);
		await prev.catch(() => {});
		try {
			return await this.dispatchInner(event, scopeKey, promptText, originContext);
		} finally {
			release();
			if (this.busyScopes.get(scopeKey) === current) this.busyScopes.delete(scopeKey);
		}
	}

	async dispatchInner(event, scopeKey, promptText, originContext) {
		const cfg = this.getConfig();
		const conversationId = await this.ensureConversation(scopeKey, originContext);
		await this.waitUntilIdle(conversationId, 60_000);
		const notes = await this.downloadAttachments(event, cfg);
		const fullPrompt = notes.length ? `${promptText}\n\n${notes.join("\n")}` : promptText;

		// 取当前最后一条 assistant 条目 id 作为基线，确保只回传本次新产生的回复
		let baselineAssistantId = null;
		try {
			const before = await this.keelFetch("GET", `/api/conversations/${encodeURIComponent(conversationId)}?includeEntries=1&limit=10`);
			const entries = Array.isArray(before?.entries) ? before.entries : [];
			for (const item of entries) {
				const e = item?.entry ?? item;
				if (e?.message?.role === "assistant" && e.id) baselineAssistantId = e.id;
			}
		} catch { /* ignore */ }

		let pendingKey = "";
		const pendingPromise = new Promise((resolve) => {
			const key = `${conversationId}:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
			pendingKey = key;
			const timer = setTimeout(() => {
				this.finishPending(key, this.pending.get(key), { finalText: "", error: "等待 Keel 回复超时（5 分钟）" });
			}, 5 * 60_000);
			timer.unref?.();
			this.pending.set(key, {
				conversationId,
				baselineAssistantId,
				lastAssistantText: "",
				wsTexts: [],
				resolve,
				timer,
			});
		});

		const startResult = await this.keelFetch("POST", `/api/conversations/${encodeURIComponent(conversationId)}/turns`, {
			text: fullPrompt,
		}, 30_000);
		if (startResult?.ok === false) {
			const entry = this.pending.get(pendingKey);
			if (entry) this.finishPending(pendingKey, entry, { finalText: "", error: "Keel 拒绝启动回合" });
		}

		// HTTP 轮询兜底：若 WebSocket 未连接或漏收事件，检测到新 assistant 文本且会话空闲时完成。
		const pollTimer = setInterval(async () => {
			const entry = this.pending.get(pendingKey);
			if (!entry) { clearInterval(pollTimer); return; }
			try {
				const page = await this.keelFetch("GET", `/api/conversations/${encodeURIComponent(conversationId)}?includeEntries=1&limit=30`);
				if (!page || page.running !== false) return;
				const entries = Array.isArray(page.entries) ? page.entries : [];
				let baseIdx = -1;
				for (let i = 0; i < entries.length; i++) {
					if (entries[i]?.id && entries[i].id === baselineAssistantId) baseIdx = i;
				}
				const texts = [];
				for (const item of entries.slice(baseIdx + 1)) {
					const e = item?.entry ?? item;
					const t = this.messageTextOf(e?.message);
					if (t) texts.push(t);
				}
				if (texts.length) {
					clearInterval(pollTimer);
					this.finishPending(pendingKey, entry, { finalText: texts[texts.length - 1] });
				}
			} catch { /* ignore */ }
		}, 2500);
		pollTimer.unref?.();
		pendingPromise.finally(() => clearInterval(pollTimer));
		return pendingPromise;
	}

	resetConversation(scopeKey) {
		this.conversations.delete(scopeKey);
		return this.saveMap();
	}

	listMappings() {
		return Object.fromEntries(this.conversations.entries());
	}
}
