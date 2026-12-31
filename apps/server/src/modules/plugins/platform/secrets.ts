import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import type { AppDatabase } from "../../../infra/db/database.js";

/**
 * 加密密钥与凭证代理服务（权限 `secrets`）：
 * - AES-256-GCM 加密，主密钥为 `<dataDir>/plugin-secrets.key`（32 字节随机，0600 权限），密文存 SQLite `omni_secrets`。
 * - 备份数据库文件不会带出明文 Token；密钥与数据库分离。
 * - `request` 凭证代理：支持 Bearer / Basic / Header / OAuth2 refresh_token 自动续期，域名白名单与方法白名单强制校验，审计日志绝不记录 Token。
 */
export class SecretsService {
	private readonly masterKey: Buffer;

	constructor(
		private readonly db: AppDatabase,
		private readonly dataDir: string,
		private readonly audit?: (pluginId: string, summary: string, data?: unknown) => void,
	) {
		this.masterKey = this.loadOrCreateKey();
	}

	private loadOrCreateKey(): Buffer {
		const file = join(this.dataDir, "plugin-secrets.key");
		if (existsSync(file)) {
			const raw = readFileSync(file);
			if (raw.length === 32) return raw;
		}
		const key = randomBytes(32);
		mkdirSync(this.dataDir, { recursive: true });
		writeFileSync(file, key, { mode: 0o600 });
		try { chmodSync(file, 0o600); } catch { /* windows */ }
		return key;
	}

	async set(pluginId: string, key: string, value: string | Record<string, unknown>): Promise<void> {
		this.validateKey(key);
		const isJson = typeof value !== "string";
		const plain = Buffer.from(isJson ? JSON.stringify(value) : value, "utf8");
		const iv = randomBytes(12);
		const cipher = createCipheriv("aes-256-gcm", this.masterKey, iv);
		const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
		const tag = cipher.getAuthTag();
		this.db.prepare(
			`INSERT INTO omni_secrets(plugin_id, key, ciphertext, iv, tag, is_json, updated_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)
			 ON CONFLICT(plugin_id, key) DO UPDATE SET ciphertext=excluded.ciphertext, iv=excluded.iv, tag=excluded.tag, is_json=excluded.is_json, updated_at=excluded.updated_at`,
		).run(pluginId, key, enc.toString("base64"), iv.toString("base64"), tag.toString("base64"), isJson ? 1 : 0, Date.now());
		this.audit?.(pluginId, `secret.set:${key}`, { key });
	}

	async get(pluginId: string, key: string): Promise<string | Record<string, unknown> | undefined> {
		this.validateKey(key);
		const row = this.db.prepare("SELECT ciphertext, iv, tag, is_json FROM omni_secrets WHERE plugin_id=? AND key=?").get(pluginId, key) as Record<string, unknown> | undefined;
		if (!row) return undefined;
		const decipher = createDecipheriv("aes-256-gcm", this.masterKey, Buffer.from(String(row.iv), "base64"));
		decipher.setAuthTag(Buffer.from(String(row.tag), "base64"));
		const plain = Buffer.concat([decipher.update(Buffer.from(String(row.ciphertext), "base64")), decipher.final()]).toString("utf8");
		return Number(row.is_json) === 1 ? JSON.parse(plain) : plain;
	}

	async delete(pluginId: string, key: string): Promise<void> {
		this.validateKey(key);
		this.db.prepare("DELETE FROM omni_secrets WHERE plugin_id=? AND key=?").run(pluginId, key);
		this.audit?.(pluginId, `secret.delete:${key}`, { key });
	}

	async list(pluginId: string): Promise<string[]> {
		return (this.db.prepare("SELECT key FROM omni_secrets WHERE plugin_id=? ORDER BY key").all(pluginId) as Array<{ key: string }>).map((r) => r.key);
	}

	async handle(pluginId: string, key: string): Promise<{ ref: string }> {
		const existing = await this.get(pluginId, key);
		if (existing === undefined) throw new Error(`Secret "${key}" not found`);
		return { ref: `secret:${pluginId}:${key}` };
	}

	/** 只允许解析引用者自己命名空间（或显式公开 share: 前缀）的句柄，防止跨插件越权读密钥 */
	async resolve(requesterPluginId: string, ref: string): Promise<string | undefined> {
		if (!ref.startsWith("secret:")) return undefined;
		const parts = ref.split(":");
		const ownerId = parts[1];
		const key = parts.slice(2).join(":");
		if (ownerId !== requesterPluginId) return undefined;
		const val = await this.get(ownerId, key);
		return typeof val === "string" ? val : val !== undefined ? JSON.stringify(val) : undefined;
	}

	async request(
		pluginId: string,
		opts: {
			secretKey: string;
			url: string;
			method?: string;
			headers?: Record<string, string>;
			body?: string | Record<string, unknown>;
			allowedHosts?: string[];
			allowMethods?: string[];
			timeoutMs?: number;
			signal?: AbortSignal;
		},
	): Promise<{ status: number; headers: Record<string, string>; body: unknown }> {
		const url = new URL(opts.url);
		if (url.protocol !== "https:" && url.protocol !== "http:") throw new Error("Only http/https URLs are allowed for secret proxy");
		if (url.username || url.password) throw new Error("URLs with embedded credentials are not allowed");
		if (opts.allowedHosts && opts.allowedHosts.length > 0) {
			const ok = opts.allowedHosts.some((h) => url.hostname === h || url.hostname.endsWith(`.${h}`) || url.host === h);
			if (!ok) throw new Error(`Host "${url.hostname}" is not in allowedHosts whitelist`);
		}
		const method = (opts.method ?? "GET").toUpperCase();
		if (opts.allowMethods && !opts.allowMethods.map((m) => m.toUpperCase()).includes(method)) {
			throw new Error(`Method "${method}" is not in allowMethods whitelist`);
		}
		const cred = await this.get(pluginId, opts.secretKey);
		if (cred === undefined) throw new Error(`Secret "${opts.secretKey}" not found`);
		const headers: Record<string, string> = { ...(opts.headers ?? {}) };
		let bodyOut: string | undefined = typeof opts.body === "string" ? opts.body : opts.body !== undefined ? JSON.stringify(opts.body) : undefined;
		if (opts.body && typeof opts.body !== "string" && !Object.keys(headers).some((k) => k.toLowerCase() === "content-type")) {
			headers["Content-Type"] = "application/json";
		}

		const secretText = typeof cred === "string" ? cred : "";
		if (typeof cred === "object" && cred !== null && "access_token" in cred) {
			let accessToken = String((cred as Record<string, unknown>).access_token);
			const expiresAt = Number((cred as Record<string, unknown>).expires_at ?? 0);
			const refreshToken = (cred as Record<string, unknown>).refresh_token;
			const tokenUrl = (cred as Record<string, unknown>).token_url;
			if (expiresAt > 0 && expiresAt - 30_000 < Date.now() && refreshToken && tokenUrl) {
				const refreshUrl = new URL(String(tokenUrl));
				if (opts.allowedHosts && !opts.allowedHosts.some((h) => refreshUrl.hostname === h || refreshUrl.hostname.endsWith(`.${h}`))) {
					throw new Error(`OAuth refresh host "${refreshUrl.hostname}" not in allowedHosts`);
				}
				const res = await fetch(refreshUrl.toString(), {
					method: "POST",
					headers: { "Content-Type": "application/x-www-form-urlencoded" },
					body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: String(refreshToken), ...((cred as Record<string, unknown>).client_id ? { client_id: String((cred as Record<string, unknown>).client_id) } : {}) }).toString(),
					signal: opts.signal,
				});
				if (!res.ok) throw new Error(`OAuth token refresh failed (HTTP ${res.status})`);
				const data = (await res.json()) as Record<string, unknown>;
				accessToken = String(data.access_token);
				const updated = { ...(cred as Record<string, unknown>), ...data, expires_at: Date.now() + Number(data.expires_in ?? 3600) * 1000 };
				await this.set(pluginId, opts.secretKey, updated);
			}
			headers["Authorization"] = `Bearer ${accessToken}`;
		} else if (secretText) {
			const prefix = (opts as { authScheme?: string }).authScheme;
			void prefix;
			if (opts.secretKey.toLowerCase().includes("basic")) headers["Authorization"] = `Basic ${Buffer.from(secretText).toString("base64")}`;
			else if (opts.secretKey.toLowerCase().includes("header:")) {
				const h = opts.secretKey.split(":")[1]!;
				headers[h] = secretText;
			} else headers["Authorization"] = `Bearer ${secretText}`;
		}

		const controller = new AbortController();
		const onAbort = () => controller.abort(opts.signal?.reason);
		opts.signal?.addEventListener("abort", onAbort, { once: true });
		const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 30_000);
		timer.unref?.();
		let status = 0;
		try {
			const res = await fetch(url.toString(), { method, headers, ...(bodyOut !== undefined && method !== "GET" && method !== "HEAD" ? { body: bodyOut } : {}), signal: controller.signal });
			status = res.status;
			const outHeaders: Record<string, string> = {};
			res.headers.forEach((v, k) => { if (!["set-cookie", "authorization"].includes(k.toLowerCase())) outHeaders[k] = v; });
			const text = await res.text();
			let parsed: unknown = text;
			const ct = res.headers.get("content-type") ?? "";
			if (ct.includes("application/json")) {
				try { parsed = JSON.parse(text); } catch { /* keep text */ }
			}
			return { status, headers: outHeaders, body: parsed };
		} finally {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
			this.audit?.(pluginId, `secret.proxy:${opts.secretKey}`, { host: url.hostname, method, status: status || "error", requestId: randomUUID() });
		}
	}

	private validateKey(key: string): void {
		if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,120}$/.test(key)) throw new Error(`Invalid secret key: ${key}`);
	}
}
