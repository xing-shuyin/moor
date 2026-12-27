import type { Express, Request, Response } from "express";
import type { PluginHttpRequest, PluginHttpResponse } from "@app/plugin-sdk";
import type { PluginManager } from "../manager.js";

type HookHandler = (req: PluginHttpRequest) => Promise<PluginHttpResponse> | PluginHttpResponse;

const HOOK_SEGMENT = "/hooks";
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_BODY_JSON_BYTES = 10 * 1024 * 1024;

interface RegisteredHook {
	id: string;
	method: string;
	path: string;
	fn: HookHandler;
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
function normalizeHookPath(path: unknown): string {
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

	find(id: string, method: string, path: string): HookHandler | undefined {
		// 与 register 一致：method 统一大写，路径精确匹配且大小写敏感（尾部斜杠已归一化）。
		const m = normalizeMethod(method);
		const p = normalizeIncomingHookPath(path);
		if (p === undefined) return undefined;
		return this.hooks.get(`${id}\0${m}\0${p}`)?.fn;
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
		const handler = hooks.find(id, req.method, subPath);
		if (!handler) {
			res.status(404).json({ error: "Plugin hook not found" });
			return;
		}

		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), timeoutMs);
		try {
			const pluginReq: PluginHttpRequest = {
				method: req.method,
				path: subPath,
				query: req.query as Record<string, string | string[]>,
				body: req.body,
				headers: sanitizeRequestHeaders(req.headers),
			};
			const result = (await Promise.race([
				Promise.resolve(handler(pluginReq)),
				new Promise<never>((_, reject) => {
					controller.signal.addEventListener(
						"abort",
						() => reject(Object.assign(new Error("Plugin hook timed out"), { code: "HOOK_TIMEOUT" })),
						{ once: true },
					);
				}),
			])) as PluginHttpResponse;

			if (!manager.isActiveForHooks(id)) {
				res.status(404).json({ error: "Plugin became inactive during hook execution" });
				return;
			}
			const status = result?.status ?? 200;
			const safeStatus = status >= 100 && status <= 599 ? status : 200;
			const body = result?.body;
			let serialized: string | undefined;
			if (body !== undefined) {
				serialized = JSON.stringify(body);
				if (serialized !== undefined && Buffer.byteLength(serialized, "utf8") > MAX_BODY_JSON_BYTES) {
					res.status(500).json({ error: "Plugin hook response exceeds 10MB limit" });
					return;
				}
			}
			res.status(safeStatus);
			for (const [k, v] of Object.entries(result?.headers ?? {})) {
				if (["set-cookie", "content-security-policy", "x-frame-options"].includes(k.toLowerCase())) continue;
				res.setHeader(k, v);
			}
			if (serialized !== undefined) {
				res.type("application/json").send(serialized);
			} else {
				res.end();
			}
		} catch (err) {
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
			clearTimeout(timer);
			controller.abort();
		}
	});
}

function sanitizeRequestHeaders(headers: Request["headers"]): Record<string, string> {
	const out: Record<string, string> = {};
	const allow = new Set(["content-type", "accept", "user-agent", "x-request-id"]);
	for (const [k, v] of Object.entries(headers)) {
		if (!allow.has(k.toLowerCase()) || v === undefined) continue;
		out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
	}
	return out;
}
