/**
 * Node Single Executable Application (SEA) runtime helpers.
 *
 * In an SEA binary the bundled code runs from a virtual CommonJS module (no real
 * filesystem directory next to the bundle). Assets embedded into the SEA blob
 * (frontend `web-dist` and the ACP `delegate-mcp.mjs` script) are extracted once
 * to `<dataDir>/runtime/` so browsers, static servers and child Node processes
 * can read them from real paths. Plugins keep loading from `<dataDir>/plugins`.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface SeaApi {
	isSea(): boolean;
	getAsset(key: string, encoding: "utf8"): string;
	getAsset(key: string): ArrayBuffer;
	getAssetKeys(): string[];
}

const DELEGATE_ASSET_KEY = "acp/delegate-mcp.mjs";
const CHAT_BRIDGE_ASSET_KEY = "acp/chat-bridge-mcp.mjs";
const WEB_ASSET_PREFIX = "web/";

/** Returns the node:sea API when running inside a single executable binary, otherwise null. */
export function getSeaApi(): SeaApi | null {
	try {
		const sea = require("node:sea") as SeaApi;
		return typeof sea.isSea === "function" && sea.isSea() ? sea : null;
	} catch {
		return null;
	}
}

export function isSeaRuntime(): boolean {
	return getSeaApi() !== null;
}

function writeIfChanged(path: string, data: string | Buffer): void {
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path)) {
		try {
			const current = readFileSync(path);
			const next = typeof data === "string" ? Buffer.from(data, "utf8") : data;
			if (current.equals(next)) return;
		} catch {}
	}
	writeFileSync(path, data);
}

/** Extract embedded web-dist + delegate-mcp script to `<dataDir>/runtime/` and wire env paths. */
export function prepareSeaAssets(sea: SeaApi, dataDir: string): { webDist: string; delegateScript: string } {
	const runtimeDir = join(dataDir, "runtime");
	const webDist = join(runtimeDir, "web");
	for (const key of sea.getAssetKeys()) {
		if (!key.startsWith(WEB_ASSET_PREFIX)) continue;
		const rel = key.slice(WEB_ASSET_PREFIX.length).replace(/\//g, "\\");
		const safeRel = rel.split("\\").filter((part) => part && part !== "." && part !== "..").join("/");
		if (!safeRel) continue;
		const target = join(webDist, safeRel);
		const bytes = sea.getAsset(key);
		writeIfChanged(target, Buffer.from(bytes));
	}
	const delegateScript = join(runtimeDir, "delegate-mcp.mjs");
	try {
		const script = sea.getAsset(DELEGATE_ASSET_KEY, "utf8");
		writeIfChanged(delegateScript, script);
	} catch {}
	const chatBridgeScript = join(runtimeDir, "chat-bridge-mcp.mjs");
	try {
		const script = sea.getAsset(CHAT_BRIDGE_ASSET_KEY, "utf8");
		writeIfChanged(chatBridgeScript, script);
		process.env.MOOR_CHAT_BRIDGE_MCP_SCRIPT = chatBridgeScript;
	} catch {}
	process.env.APP_WEB_DIST = webDist;
	process.env.MOOR_DELEGATE_MCP_SCRIPT = delegateScript;
	return { webDist, delegateScript };
}
