import { readFile, readdir, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { resolvePluginEntry } from "./manifest.js";

/** 读取插件目录下的可编辑文本文件（跳过 node_modules / 备份 / 二进制，限制单文件 1MB）。 */
export async function listPluginFiles(dir: string): Promise<{ files: Record<string, string> }> {
	const out: Record<string, string> = {};
	const walk = async (sub: string, depth: number): Promise<void> => {
		if (depth > 4 || Object.keys(out).length >= 100) return;
		const entries = await readdir(join(dir, sub), { withFileTypes: true });
		for (const e of entries) {
			if (e.name === "node_modules" || e.name.startsWith(".") || e.name.includes(".bak-")) continue;
			const rel = sub ? `${sub}/${e.name}` : e.name;
			if (e.isDirectory()) {
				await walk(rel, depth + 1);
			} else if (/\.(mjs|js|json|css|md|txt)$/.test(e.name)) {
				try {
					const full = await resolvePluginEntry(dir, rel);
					const s = await stat(full);
					if (s.size > 1024 * 1024) continue;
					out[rel] = await readFile(full, "utf8");
				} catch {
					// skip unreadable
				}
			}
		}
	};
	try {
		await walk("", 0);
	} catch {
		// directory missing -> empty
	}
	void relative;
	return { files: out };
}
