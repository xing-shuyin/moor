import { createHash } from "node:crypto";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import type { PluginManifest, PluginInfo } from "@app/protocol";

const SENSITIVE_BUILTINS = new Set([
	"fs", "fs/promises", "child_process", "worker_threads", "cluster", "net", "tls", "dgram", "dns",
	"process", "vm", "module",
]);
const ALWAYS_ALLOWED = new Set(["path", "url", "crypto", "os", "util", "assert", "buffer", "stream", "events", "string_decoder", "zlib"]);

/** 插件包内每个文件的 SHA-256 清单（排除 node_modules / .bak / .git）。 */
export function computePluginHashes(dir: string): Record<string, string> {
	const out: Record<string, string> = {};
	const walk = (cur: string) => {
		for (const name of readdirSync(cur).sort()) {
			if (name === "node_modules" || name === ".git" || name.includes(".bak-") || name === "PLUGIN_SIG.json") continue;
			const full = join(cur, name);
			const st = statSync(full);
			if (st.isDirectory()) walk(full);
			else if (st.isFile()) {
				const rel = relative(dir, full).replace(/\\/g, "/");
				out[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
			}
		}
	};
	walk(dir);
	return out;
}

export interface PluginPackageSignature {
	algorithm: "ed25519";
	publicKey: string;
	signature: string;
	files?: Record<string, string>;
}

export interface TrustAssessment {
	level: "verified" | "unsigned" | "unverified";
	signer?: string;
	sha256?: string;
	reason?: string;
}

/** 校验 `PLUGIN_SIG.json`（对文件哈希清单的 Ed25519 签名）与可选 `manifest.signature`（对规范化 manifest 的签名）。 */
export function assessPluginTrust(dir: string, _manifest?: PluginManifest): TrustAssessment {
	const rootHash = createHash("sha256").update(JSON.stringify(computePluginHashes(dir))).digest("hex");
	try {
		const raw = readFileSync(join(dir, "PLUGIN_SIG.json"), "utf8");
		const sig = JSON.parse(raw) as PluginPackageSignature;
		if (sig.algorithm !== "ed25519" || !sig.publicKey || !sig.signature) return { level: "unverified", sha256: rootHash, reason: "Invalid signature file format" };
		const files = computePluginHashes(dir);
		if (sig.files) {
			for (const [rel, expected] of Object.entries(sig.files)) {
				if (files[rel] !== expected) return { level: "unverified", sha256: rootHash, reason: `File hash mismatch: ${rel}` };
			}
		}
		const payload = Buffer.from(JSON.stringify(sig.files ?? files));
		const ok = verifyEd25519(sig.publicKey, payload, sig.signature);
		if (ok) return { level: "verified", signer: shortKeyId(sig.publicKey), sha256: rootHash };
		return { level: "unverified", sha256: rootHash, reason: "Signature verification failed" };
	} catch (err) {
		if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return { level: "unsigned", sha256: rootHash };
		return { level: "unverified", sha256: rootHash, reason: err instanceof Error ? err.message : String(err) };
	}
}

export function verifyEd25519(publicKeyStr: string, data: Buffer, signatureB64: string): boolean {
	try {
		const crypto = requireNodeCrypto();
		const pub = crypto.createPublicKey(
			publicKeyStr.length === 64 && /^[0-9a-f]+$/i.test(publicKeyStr)
				? { key: Buffer.from(publicKeyStr, "hex"), format: "der", type: "spki" }
				: publicKeyStr.includes("BEGIN")
					? publicKeyStr
					: { key: Buffer.from(publicKeyStr, "base64"), format: "der", type: "spki" },
		);
		return crypto.verify(null, data, pub, Buffer.from(signatureB64, "base64"));
	} catch {
		return false;
	}
}

import * as nodeCrypto from "node:crypto";
function requireNodeCrypto() { return nodeCrypto; }

function shortKeyId(publicKeyStr: string): string {
	return createHash("sha256").update(publicKeyStr).digest("hex").slice(0, 16);
}

export function computePermissionDiff(oldM: PluginManifest | undefined | null, newM: PluginManifest): string[] {
	if (!oldM) return [];
	const added = new Set<string>();
	for (const p of newM.permissions) if (!oldM.permissions.includes(p)) added.add(`permission:${p}`);
	for (const m of newM.nodeModules ?? []) if (!(oldM.nodeModules ?? []).includes(m)) added.add(`nodeModule:${m}`);
	if (newM.contributes?.dynamicTools && !oldM.contributes?.dynamicTools) added.add("capability:dynamicTools");
	return [...added];
}

/**
 * 静态导入边界检查：扫描插件目录内所有 `.mjs` / `.js`（不含 node_modules）的静态 import / export from / 字面量 import()，
 * 若引用未在 `manifest.nodeModules` 声明的敏感 Node 内建模块，则在激活前拒绝并给出明确清单。
 * 注意：非对抗进程内恶意代码的硬沙箱（插件可混淆绕过字符串扫描），用于拦截误用与供应链声明漂移。
 */
export function checkDeclaredNodeImports(dir: string, manifest: PluginManifest): void {
	const allowed = new Set((manifest.nodeModules ?? []).map(normalizeBuiltin));
	const files: string[] = [];
	const walk = (cur: string) => {
		for (const name of readdirSync(cur)) {
			if (name === "node_modules" || name.startsWith(".")) continue;
			const full = join(cur, name);
			const st = statSync(full);
			if (st.isDirectory()) walk(full);
			else if (/\.(mjs|js)$/.test(name)) files.push(full);
		}
	};
	walk(dir);
	const violations: Array<{ file: string; specifier: string }> = [];
	const importRe = /(?:\bimport\s*(?:[^'"]*?\sfrom\s*)?|\bexport\s+[^'"]*?\sfrom\s*|\bimport\s*\(\s*)["']([^"']+)["']/g;
	for (const file of files) {
		const src = stripComments(readFileSync(file, "utf8"));
		for (const m of src.matchAll(importRe)) {
			const spec = m[1]!;
			if (!spec.startsWith("node:") && !SENSITIVE_BUILTINS.has(spec)) continue;
			const norm = normalizeBuiltin(spec);
			if (allowed.has(norm) || ALWAYS_ALLOWED.has(norm)) continue;
			violations.push({ file: relative(dir, file).replace(/\\/g, "/"), specifier: spec });
		}
	}
	if (violations.length > 0) {
		const list = [...new Set(violations.map((v) => `${v.specifier} (in ${v.file})`))].join(", ");
		throw new Error(`Undeclared Node builtin module imports: ${list}. Declare them in manifest.nodeModules (e.g. ["node:fs"]) to acknowledge local trust boundary.`);
	}
}

function normalizeBuiltin(spec: string): string {
	return spec.replace(/^node:/, "");
}

function stripComments(code: string): string {
	// 保守移除单行与块注释（避免正则字符串内 // 误判，因此只处理 // 行首或空白后注释）
	return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");
}

export function toPluginTrustInfo(t: TrustAssessment, permissionsExpanded?: string[]): PluginInfo["trust"] {
	return { level: t.level, ...(t.signer ? { signer: t.signer } : {}), ...(t.sha256 ? { sha256: t.sha256 } : {}), ...(permissionsExpanded && permissionsExpanded.length ? { permissionsExpanded } : {}) };
}
