import type { Express, Request, Response } from "express";
import type { PluginHttpRequest, PluginHttpResponse } from "@app/plugin-sdk";
import type { PluginManager } from "../manager.js";

type HookHandler = (req: PluginHttpRequest) => Promise<PluginHttpResponse> | PluginHttpResponse;

const HOOK_SEGMENT = "/hooks";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BODY_JSON_BYTES = 10 * 1024 * 1024;
const MAX_RAW_BODY_BYTES = 50 * 1024 * 1024;

interface RegisteredHook {
	id: string;
	method: string;
	path: string;
	fn: HookHandler;
	segments?: string[] | null; // null = 通配 `*`；undefined = 精确匹配
}

/** 同源校验（带 Origin 时 host 必须一致且协议为 http/https；跨站 Sec-Fetch-Site 一律拒绝） */
export function isSameOrigin(req: Request): boolean {
	if (req.headers["sec-fetch-site"] === "cross-site") return false;
	const origin = req.headers.origin;
	if (!origin) return true;
	try {
		const url = new URL(origin);
		if (url.protocol !== "http:" && url.protocol !== "https:") return false;
		return url.host === req.headers.host;
	} catch {
		return false;
	}
}

const METHOD_PATTERN = /^[A-Z]{3,10}$/;

function safeDecode(s: string): string {
	try {
		return decodeURIComponent(s);
	} catch {
		return s;
	}
}

function normalizeMethod(method: unknown): string {
	if (typeof method !== "string") {
		throw new Error(`Plugin hook method must be a string, got ${typeof method}`);
	}
	const upper = method.toUpperCase();
	if (!METHOD_PATTERN.test(upper)) {
		throw new Error(`Invalid plugin hook method "${method}": expected 3-10 letters (e.g. GET, POST)`);
	}
	return upper;
}

/**
 * 注册路径规范化与校验：
 * - 必须以 `/` 开头且长度 >= 1；拒绝 `?`、`#`、空字节、反斜杠、重复 `//` 和 `..` 段。
 * - 去除尾部斜杠（根路径 `/` 除外）；路径大小写敏感，精确匹配（非前缀匹配）。
 * - 注意：HTTP 挂载层对 `/hooks` 与 `/hooks/` 的子路径 `/` 一律返回 404，因此根路径 `/` 不通过 HTTP 暴露。
 */
function normalizeHookPath(path: unknown, allowParams = false): string {
	if (typeof path !== "string") {
		throw new Error(`Plugin hook path must be a string, got ${typeof path}`);
	}
	if (path.length < 1 || !path.startsWith("/")) {
		throw new Error(`Plugin hook path "${path}" must start with "/"`);
	}
	if (path.includes("?") || path.includes("#")) {
		throw new Error(`Plugin hook path "${path}" must not contain "?" or "#"`);
	}
	if (path.includes("\0")) {
		throw new Error("Plugin hook path must not contain NUL bytes");
	}
	if (path.includes("\\")) {
		throw new Error(`Plugin hook path "${path}" must not contain backslashes`);
	}
	if (path.includes("//")) {
		throw new Error(`Plugin hook path "${path}" must not contain "//"`);
	}
	const normalized = path.length > 1 && path.endsWith("/") ? path.slice(0, -1) : path;
	for (const seg of normalized.split("/")) {
		if (seg === "..") throw new Error(`Plugin hook path "${path}" must not contain ".." segments`);
	}
	return normalized;
}

/**
 * 请求侧子路径规范化：originalUrl 中子路径未经 URL 解码（含 `%2e%2e`、`%2F` 等编码），
 * 这里解码（多轮检查防双重编码绕过）后拒绝 `..`、反斜杠、空字节、`//` 与畸形编码。
 */
function normalizeIncomingHookPath(rawPath: string): string | undefined {
	if (!rawPath.startsWith("/") || rawPath.includes("\0") || rawPath.includes("\\")) return undefined;
	let current = rawPath;
	for (let round = 0; round < 5; round++) {
		let decoded: string;
		try {
			decoded = decodeURIComponent(current);
		} catch {
			return undefined;
		}
		if (decoded.includes("\0") || decoded.includes("\\")) return undefined;
		for (const seg of decoded.split("/")) {
			if (seg === "..") return undefined;
		}
		if (decoded === current) break;
		current = decoded;
	}
	if (current.includes("//")) return undefined;
	return current.length > 1 && current.endsWith("/") ? current.slice(0, -1) : current;
}

export class HookRegistry {
	private hooks = new Map<string, RegisteredHook>();

	register(id: string, method: string, path: string, fn: HookHandler): () => void {
		const m = normalizeMethod(method);
		const p = normalizeHookPath(path);
		const key = `${id}\0${m}\0${p}`;
		if (this.hooks.has(key)) {
			throw new Error(`Duplicate plugin hook registration: ${id} ${m} ${p} is already registered`);
		}
		const entry: RegisteredHook = { id, method: m, path: p, fn };
		this.hooks.set(key, entry);
		return () => {
			if (this.hooks.get(key) === entry) this.hooks.delete(key);
		};
	}

	/** 动态路由注册：支持 `:param` 段与结尾 `*` 通配；返回值附带 params 匹配信息（由 findRoute 取出）。 */
	registerPattern(id: string, method: string, pattern: string, fn: HookHandler): () => void {
		const m = normalizeMethod(method);
		const p = normalizeHookPath(pattern, true);
		const segs = p === "/" ? [] : p.slice(1).split("/");
		const segments: string[] | null = segs.includes("*") ? null : segs;
		const key = `${id}\0${m}\0P:${p}`;
		if (this.hooks.has(key)) throw new Error(`Duplicate plugin route registration: ${m} ${p}`);
		const entry: RegisteredHook = { id, method: m, path: p, fn, segments };
		this.hooks.set(key, entry);
		return () => {
			if (this.hooks.get(key) === entry) this.hooks.delete(key);
		};
	}

	find(id: string, method: string, path: string): HookHandler | undefined {
		return this.findRoute(id, method, path)?.fn;
	}

	findRoute(id: string, method: string, path: string): { fn: HookHandler; params: Record<string, string> } | undefined {
		const m = normalizeMethod(method);
		const p = normalizeIncomingHookPath(path);
		if (p === undefined) return undefined;
		const exact = this.hooks.get(`${id}\0${m}\0${p}`);
		if (exact && exact.segments === undefined) return { fn: exact.fn, params: {} };
		const parts = p === "/" ? [] : p.slice(1).split("/");
		for (const entry of this.hooks.values()) {
			if (entry.id !== id || entry.method !== m || entry.segments === undefined) continue;
			if (entry.segments === null) {
				const prefixSegs = entry.path.slice(1).split("/");
				const starIdx = prefixSegs.indexOf("*");
				if (parts.length >= starIdx) {
					const params: Record<string, string> = {};
					for (let i = 0; i < starIdx; i++) {
						const seg = prefixSegs[i]!;
						if (seg.startsWith(":")) params[seg.slice(1)] = safeDecode(parts[i] ?? "");
						else if (seg !== parts[i]) { params.__mismatch = "1"; break; }
					}
					if (!params.__mismatch) {
						delete params.__mismatch;
						params["0"] = parts.slice(starIdx).map(safeDecode).join("/");
						return { fn: entry.fn, params };
					}
				}
				continue;
			}
			if (entry.segments.length !== parts.length) continue;
			const params: Record<string, string> = {};
			let ok = true;
			for (let i = 0; i < entry.segments.length; i++) {
				const seg = entry.segments[i]!;
				if (seg.startsWith(":")) params[seg.slice(1)] = safeDecode(parts[i] ?? "");
				else if (seg !== parts[i]) { ok = false; break; }
			}
			if (ok) return { fn: entry.fn, params };
		}
		return undefined;
	}

	clearPlugin(id: string): void {
		for (const [k, h] of this.hooks) if (h.id === id) this.hooks.delete(k);
	}

	disposeAll(id?: string): void {
		if (id === undefined) {
			this.hooks.clear();
		} else {
			this.clearPlugin(id);
		}
	}
}

export function createHookRegistry(): HookRegistry {
	return new HookRegistry();
}

export function mountPluginHooks(
	app: Express,
	manager: PluginManager,
	hooks: HookRegistry,
	options?: { timeoutMs?: number },
): void {
	const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	// Express 5 中挂在 `/api/plugins/:id/hooks` 的 use 会同时匹配 `/hooks` 与子路径，
	// 且 req.url 被剥离挂载前缀，这里以 originalUrl 精确还原相对路径，不做通配/参数归一化。
	app.use("/api/plugins/:id/hooks", async (req: Request, res: Response) => {
		if (!isSameOrigin(req)) {
			res.status(403).json({ error: "Cross-origin plugin hook request rejected" });
			return;
		}
		const id = String(req.params.id ?? "");
		const originalPath = (req.originalUrl.split("?")[0] ?? "");
		const marker = `/api/plugins/${id}${HOOK_SEGMENT}`;
		const subPath = originalPath.startsWith(marker) ? originalPath.slice(marker.length) || "/" : "";
		if (!manager.isActiveForHooks(id) || !subPath.startsWith("/") || subPath === "/") {
			res.status(404).json({ error: "Plugin hook not found or plugin inactive" });
			return;
		}
		const found = hooks.findRoute(id, req.method, subPath);
		if (!found) {
			res.status(404).json({ error: "Plugin hook not found" });
			return;
		}

		const startedAt = Date.now();
		const controller = new AbortController();
		let timer: ReturnType<typeof setTimeout> | undefined;
		const clearHookTimer = () => { if (timer) { clearTimeout(timer); timer = undefined; } };
		const armTimeout = (ms: number) => {
			clearHookTimer();
			if (ms > 0) {
				timer = setTimeout(() => controller.abort(), ms);
				timer.unref?.();
			}
		};
		armTimeout(timeoutMs);
		res.on("close", () => { if (!res.writableEnded) controller.abort(); });
		try {
			const ct = String(req.headers["content-type"] ?? "").toLowerCase();
			const wantsRaw = req.headers["x-plugin-raw"] === "1" || (!ct.includes("application/json") && req.method !== "GET" && req.method !== "HEAD");
			let rawBody: Uint8Array | undefined;
			if (wantsRaw) {
				rawBody = await readRawBody(req, MAX_RAW_BODY_BYTES);
			}
			const pluginReq: PluginHttpRequest = {
				method: req.method,
				path: subPath,
				params: found.params,
				query: req.query as Record<string, string | string[]>,
				body: req.body,
				...(rawBody ? { rawBody } : {}),
				signal: controller.signal,
				headers: sanitizeRequestHeaders(req.headers),
			};
			const handlerPromise = Promise.resolve().then(() => found.fn(pluginReq)) as Promise<PluginHttpResponse & { timeoutMs?: number }>;
			// 允许 handler 快速返回 timeoutMs:0 / sse 声明（或返回挂起 Promise 前用 x-plugin-timeout 头声明长任务）
			const result = (await Promise.race([
				handlerPromise,
				new Promise<never>((_, reject) => {
					controller.signal.addEventListener("abort", () => reject(Object.assign(new Error("Plugin hook timed out"), { code: "HOOK_TIMEOUT" })), { once: true });
				}),
			])) as PluginHttpResponse & { timeoutMs?: number };

			// SSE 流式响应：不限制 30s 超时与 10MB 上限，客户端断开自动 abort
			if (typeof result?.sse === "function") {
				armTimeout(result.timeoutMs ?? 0);
				if (!manager.isActiveForHooks(id)) { res.status(404).end(); return; }
				res.status(result.status ?? 200);
				const sseHeaders = { "Content-Type": "text/event-stream; charset=utf-8", "Cache-Control": "no-cache", Connection: "keep-alive", ...(result.headers ?? {}) };
				for (const [k, v] of Object.entries(sseHeaders)) {
					if (!["set-cookie", "content-security-policy", "x-frame-options", "content-length"].includes(k.toLowerCase())) res.setHeader(k, v);
				}
				res.flushHeaders();
				let closed = false;
				const writer = {
					get closed() { return closed || res.writableEnded; },
					send(data: unknown, event?: string) {
						if (closed || res.writableEnded) return;
						if (event && !/^[a-zA-Z0-9_-]+$/.test(event)) throw new Error("Invalid SSE event name");
						if (event) res.write(`event: ${event}\n`);
						const text = typeof data === "string" ? data : JSON.stringify(data);
						for (const line of text.split(/\r?\n/)) res.write(`data: ${line}\n`);
						res.write("\n");
					},
					comment(text: string) {
						if (closed || res.writableEnded) return;
						res.write(`: ${String(text).replace(/\r?\n/g, " ")}\n\n`);
					},
				};
				const onClose = () => { closed = true; controller.abort(); };
				res.on("close", onClose);
				try {
					await result.sse(writer);
				} finally {
					closed = true;
					clearHookTimer();
					if (!res.writableEnded) res.end();
				}
				manager.telemetry?.record(id, `http:${subPath}`, Date.now() - startedAt, true);
				return;
			}

			clearHookTimer();
			controller.abort();
			if (!manager.isActiveForHooks(id)) {
				res.status(404).json({ error: "Plugin became inactive during hook execution" });
				return;
			}
			const status = result?.status ?? 200;
			const safeStatus = status >= 100 && status <= 599 ? status : 200;
			const body = result?.body;
			res.status(safeStatus);
			for (const [k, v] of Object.entries(result?.headers ?? {})) {
				if (["set-cookie", "content-security-policy", "x-frame-options"].includes(k.toLowerCase())) continue;
				res.setHeader(k, v);
			}
			if (body instanceof Uint8Array || Buffer.isBuffer(body)) {
				if (!res.getHeader("content-type")) res.type("application/octet-stream");
				res.send(body);
			} else if (typeof body === "string") {
				if (!res.getHeader("content-type")) res.type("text/plain; charset=utf-8");
				res.send(body);
			} else if (body !== undefined) {
				const serialized = JSON.stringify(body);
				if (serialized !== undefined && Buffer.byteLength(serialized, "utf8") > MAX_BODY_JSON_BYTES) {
					res.status(500).json({ error: "Plugin hook response exceeds 10MB limit" });
					return;
				}
				if (!res.getHeader("content-type")) res.type("application/json");
				res.send(serialized ?? "");
			} else {
				res.end();
			}
			manager.telemetry?.record(id, `http:${subPath}`, Date.now() - startedAt, safeStatus < 500);
		} catch (err) {
			manager.telemetry?.record(id, `http:${subPath}`, Date.now() - startedAt, false, { error: err, timeout: controller.signal.aborted });
			if (res.headersSent) {
				res.end();
				return;
			}
			if (controller.signal.aborted || (err as { code?: string })?.code === "HOOK_TIMEOUT") {
				res.status(504).json({ error: `Plugin hook timed out after ${timeoutMs}ms` });
			} else {
				res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
			}
		} finally {
			clearHookTimer();
		}
	});
}

function readRawBody(req: Request, maxBytes: number): Promise<Uint8Array> {
	if (Buffer.isBuffer(req.body)) return Promise.resolve(new Uint8Array(req.body));
	if (req.readableEnded || req.complete) {
		return Promise.resolve(new Uint8Array(Buffer.from(req.body !== undefined ? JSON.stringify(req.body) : "", "utf8")));
	}
	return new Promise((resolve, reject) => {
		const chunks: Buffer[] = [];
		let size = 0;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > maxBytes) {
				reject(new Error("Raw request body exceeds 50MB limit"));
				req.destroy();
				return;
			}
			chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
		});
		req.on("end", () => resolve(new Uint8Array(Buffer.concat(chunks))));
		req.on("error", reject);
	});
}

function sanitizeRequestHeaders(headers: Request["headers"]): Record<string, string> {
	const out: Record<string, string> = {};
	const allow = new Set(["content-type", "accept", "user-agent", "x-request-id", "x-api-key", "authorization", "x-plugin-raw"]);
	for (const [k, v] of Object.entries(headers)) {
		if (!allow.has(k.toLowerCase()) || v === undefined) continue;
		out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
	}
	return out;
}
