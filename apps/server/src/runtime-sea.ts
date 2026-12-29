/**
 * Node Single Executable Application (SEA) runtime helpers.
 *
 * In an SEA binary the bundled code runs from a virtual CommonJS module (no real
 * filesystem directory next to the bundle). Assets embedded into the SEA blob
 * (frontend `web-dist` and the ACP `delegate-mcp.mjs` script) are extracted once
 * to `<dataDir>/runtime/` so browsers, static servers and child Node processes
 * can read them from real paths. Plugins keep loading from `<dataDir>/plugins`.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { basename, dirname, join } from "node:path";

export interface SeaApi {
	isSea(): boolean;
	getAsset(key: string, encoding: "utf8"): string;
	getAsset(key: string): ArrayBuffer;
	getAssetKeys(): string[];
}

const DELEGATE_ASSET_KEY = "acp/delegate-mcp.mjs";
const CHAT_BRIDGE_ASSET_KEY = "acp/chat-bridge-mcp.mjs";
const WEB_ASSET_PREFIX = "web/";
const PTY_ASSET_PREFIX = "pty/";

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

function writeIfChanged(path: string, data: string | Buffer): boolean {
	mkdirSync(dirname(path), { recursive: true });
	if (existsSync(path)) {
		try {
			const current = readFileSync(path);
			const next = typeof data === "string" ? Buffer.from(data, "utf8") : data;
			if (current.equals(next)) return false;
		} catch {}
	}
	writeFileSync(path, data);
	return true;
}

/**
 * Extract the embedded node-pty package (JS loader + platform prebuild) to
 * `<dataDir>/runtime/pty/node_modules/node-pty`, so the local terminal works in the
 * installed binary without npm or Xcode command line tools on the target machine.
 */
function preparePtyAssets(sea: SeaApi, runtimeDir: string): void {
	const ptyRoot = join(runtimeDir, "pty");
	const pkgDir = join(ptyRoot, "node_modules", "node-pty");
	let wroteBinary = false;
	for (const key of sea.getAssetKeys()) {
		if (!key.startsWith(PTY_ASSET_PREFIX)) continue;
		const safeRel = key
			.slice(PTY_ASSET_PREFIX.length)
			.split("/")
			.filter((part) => part && part !== "." && part !== "..")
			.join("/");
		if (!safeRel) continue;
		const target = join(pkgDir, safeRel);
		const changed = writeIfChanged(target, Buffer.from(sea.getAsset(key)));
		const name = basename(safeRel);
		if (process.platform !== "win32" && (name === "spawn-helper" || name.endsWith(".node"))) {
			// writeFileSync drops the exec bit from the tarball — spawn-helper must be executable.
			try {
				chmodSync(target, name === "spawn-helper" ? 0o755 : 0o644);
			} catch {}
			if (changed) wroteBinary = true;
		}
	}
	// Mach-O code signatures are embedded in the file; on macOS re-sign ad-hoc after a
	// fresh extraction so the arm64 kernel never rejects pty.node / spawn-helper.
	if (wroteBinary && process.platform === "darwin") {
		const prebuildDir = join(pkgDir, "prebuilds", `${process.platform}-${process.arch}`);
		for (const name of ["spawn-helper", "pty.node", "conpty.node"]) {
			const file = join(prebuildDir, name);
			if (!existsSync(file)) continue;
			spawnSync("codesign", ["--sign", "-", "--force", file], { stdio: "ignore" });
		}
	}
	if (existsSync(pkgDir)) process.env.MOOR_PTY_ROOT = ptyRoot;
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
	preparePtyAssets(sea, runtimeDir);
	return { webDist, delegateScript };
}
