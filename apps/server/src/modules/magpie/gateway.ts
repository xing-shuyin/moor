import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { MagpieModel, MagpieQuotaCard } from "@app/protocol";
import { describeError } from "../../infra/errors.js";
import { parseGatewayModels, parseQuotaCards } from "./parse.js";

export const DEFAULT_GATEWAY_PORT = 3425;
export const MAGPIE_CLIENT_KEY = "magpie-app";

/** Where magpie keeps its files: `$XDG_CONFIG_HOME/magpie` or `~/.config/magpie`. */
export function magpieConfigDir(env: NodeJS.ProcessEnv = process.env): string {
	const xdg = env.XDG_CONFIG_HOME?.trim();
	if (xdg) return join(xdg, "magpie");
	const home = env.USERPROFILE || env.HOME || homedir();
	return join(home, ".config", "magpie");
}

/** Where magpie keeps cached catalogs and provider state: `$XDG_CACHE_HOME/magpie` or `~/.cache/magpie`. */
export function magpieCacheDir(env: NodeJS.ProcessEnv = process.env): string {
	const xdg = env.XDG_CACHE_HOME?.trim();
	if (xdg) return join(xdg, "magpie");
	const home = env.USERPROFILE || env.HOME || homedir();
	return join(home, ".cache", "magpie");
}

/** Resolve the gateway address: gateway.json written by the running app, else settings.port, else default. */
export function resolveGatewayUrl(env: NodeJS.ProcessEnv = process.env): string {
	const dir = magpieConfigDir(env);
	try {
		const raw = JSON.parse(readFileSync(join(dir, "gateway.json"), "utf8")) as { addr?: string };
		if (raw.addr && /^[\w.:\-\[\]]+$/.test(raw.addr)) return `http://${raw.addr}`;
	} catch {}
	try {
		const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8")) as { port?: number };
		if (typeof settings.port === "number" && settings.port > 0) return `http://127.0.0.1:${settings.port}`;
	} catch {}
	return `http://127.0.0.1:${DEFAULT_GATEWAY_PORT}`;
}

export interface GatewayHello {
	name: string;
	version: string;
}

export async function probeGateway(baseUrl: string, timeoutMs = 1500): Promise<GatewayHello | null> {
	try {
		const res = await fetch(`${baseUrl}/api/hello`, { signal: AbortSignal.timeout(timeoutMs) });
		if (!res.ok) return null;
		const body = (await res.json()) as { name?: string; version?: string };
		if (body?.name !== "magpie") return null;
		return { name: body.name, version: typeof body.version === "string" ? body.version : "" };
	} catch {
		return null;
	}
}

export async function fetchGatewayModels(baseUrl: string, timeoutMs = 8000): Promise<MagpieModel[]> {
	const url = `${baseUrl}/v1/models`;
	let res: Response;
	try {
		res = await fetch(url, {
			headers: { Authorization: `Bearer ${MAGPIE_CLIENT_KEY}` },
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		throw new Error(`无法连接 magpie 网关 ${url}：${describeError(error)}`);
	}
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		const snippet = text.trim().slice(0, 400);
		throw new Error(`magpie 网关 ${url} 返回 HTTP ${res.status}${snippet ? `：${snippet}` : ""}`);
	}
	const text = await res.text();
	try {
		const body = JSON.parse(text) as { data?: unknown[] };
		return parseGatewayModels(body as { data?: any[] });
	} catch (error) {
		throw new Error(`magpie 网关 ${url} 返回了无法解析的模型列表（${describeError(error)}，响应片段：${text.trim().slice(0, 200)}）`);
	}
}

/**
 * Read every provider's current quota windows from the gateway (`GET /v1/magpie/quotas`).
 * The gateway polls the providers live, so this can take seconds — hence the generous timeout.
 */
export async function fetchGatewayQuotas(baseUrl: string, timeoutMs = 25_000): Promise<MagpieQuotaCard[]> {
	const url = `${baseUrl}/v1/magpie/quotas`;
	let res: Response;
	try {
		res = await fetch(url, {
			headers: { Authorization: `Bearer ${MAGPIE_CLIENT_KEY}` },
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		throw new Error(`无法连接 magpie 网关 ${url}：${describeError(error)}`);
	}
	if (!res.ok) {
		const text = await res.text().catch(() => "");
		const snippet = text.trim().slice(0, 400);
		throw new Error(`magpie 网关 ${url} 返回 HTTP ${res.status}${snippet ? `：${snippet}` : ""}`);
	}
	const text = await res.text();
	try {
		return parseQuotaCards(JSON.parse(text));
	} catch (error) {
		throw new Error(`magpie 网关 ${url} 返回了无法解析的额度数据（${describeError(error)}，响应片段：${text.trim().slice(0, 200)}）`);
	}
}

/** Start the gateway in the background (`magpie serve`) and wait until it answers. */
export async function startGatewayProcess(binary: string, env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
	let spawnFailed = false;
	try {
		const child = spawn(binary, ["serve"], { env, detached: true, stdio: "ignore", windowsHide: true });
		// Missing/non-executable binaries emit an async 'error' event; without a listener it crashes the process.
		child.on("error", () => {
			spawnFailed = true;
		});
		child.unref();
	} catch {
		return false;
	}
	const deadline = Date.now() + 12_000;
	while (Date.now() < deadline) {
		if (spawnFailed) return false;
		await new Promise((r) => setTimeout(r, 400));
		const url = resolveGatewayUrl(env);
		if (await probeGateway(url, 1000)) return true;
	}
	return false;
}
