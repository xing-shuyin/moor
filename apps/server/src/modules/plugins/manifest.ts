import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { APP_VERSION } from "../../config.js";
import { PluginManifestSchema, type PluginManifest } from "@app/protocol";
import { PLUGIN_ID_PATTERN } from "@app/protocol";

export function isSafePluginId(id: string): boolean {
	return PLUGIN_ID_PATTERN.test(id);
}

/** 目录名必须与 manifest.id 完全一致。 */
export function validateManifest(manifest: unknown, dirName: string): PluginManifest {
	const parsed = PluginManifestSchema.safeParse(manifest);
	if (!parsed.success) {
		throw new Error(`Invalid manifest: ${parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
	}
	if (parsed.data.id !== dirName) {
		throw new Error(`Plugin directory name "${dirName}" does not match manifest.id "${parsed.data.id}"`);
	}
	const engineRange = parsed.data.engines?.moor;
	if (engineRange) {
		const range = engineRange.trim();
		if (!satisfiesAppVersion(APP_VERSION, range)) {
			throw new Error(`Plugin requires app version "${range}", current is ${APP_VERSION}`);
		}
	}
	return parsed.data;
}

function parseTriple(v: string): [number, number, number] {
	const parts = v.split("-")[0].split(".").map((n) => Number.parseInt(n, 10) || 0);
	return [parts[0] ?? 0, parts[1] ?? 0, parts[2] ?? 0];
}

/** 支持 ">=a.b.c"、精确版本与 "*" 的轻量引擎版本判断（避免额外引入 semver 依赖）。 */
export function satisfiesAppVersion(current: string, range: string): boolean {
	if (range === "*") return true;
	const cur = parseTriple(current);
	if (range.startsWith(">=")) {
		const target = parseTriple(range.slice(2).trim());
		for (let i = 0; i < 3; i++) {
			if (cur[i] !== target[i]) return cur[i] > target[i];
		}
		return true;
	}
	const target = parseTriple(range);
	return cur[0] === target[0] && cur[1] === target[1] && cur[2] === target[2];
}

/** 校验 manifest.entry 声明的文件存在且位于插件目录内（防路径逃逸与符号链接逃逸）。 */
export async function resolvePluginEntry(dir: string, relPath: string): Promise<string> {
	if (!relPath || isAbsolute(relPath) || relPath.includes("\0")) {
		throw new Error(`Invalid plugin entry path: ${relPath}`);
	}
	const root = await realpath(dir);
	const candidate = await realpath(resolve(root, relPath));
	const rel = relative(root, candidate);
	if (rel.startsWith("..") || isAbsolute(rel)) {
		throw new Error(`Plugin entry escapes plugin directory: ${relPath}`);
	}
	const info = await stat(candidate);
	if (!info.isFile()) throw new Error(`Plugin entry is not a file: ${relPath}`);
	return candidate;
}

export async function readManifestJson(dir: string): Promise<unknown> {
	return JSON.parse(await readFile(resolve(dir, "manifest.json"), "utf8"));
}
