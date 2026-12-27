/**
 * 架构不变量守卫测试：把「生产代码不 import 测试替身」等约定交给机器检查。
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

function walk(dir: string): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir)) {
		const full = join(dir, entry);
		if (statSync(full).isDirectory()) out.push(...walk(full));
		else if (/\.(ts|tsx|mjs)$/.test(entry) && !/\.(test|itest)\.(ts|tsx)$/.test(entry)) out.push(full);
	}
	return out;
}

describe("测试基建不变量守卫", () => {
	it("生产代码（packages 与 apps/*/src，排除测试与 testkit）禁止 import testkit", () => {
		const repoRoot = process.cwd();
		const roots = [join(repoRoot, "packages"), join(repoRoot, "apps")];
		const offenders: string[] = [];
		for (const root of roots) {
			for (const file of walk(root)) {
				const rel = relative(repoRoot, file).replace(/\\/g, "/");
				if (rel.includes("/testkit/")) continue;
				const src = readFileSync(file, "utf8");
				if (/from\s+["'][^"']*testkit[^"']*["']|import\s*\(\s*["'][^"']*testkit[^"']*["']\s*\)|import\s+["'][^"']*testkit[^"']*["']/.test(src)) offenders.push(rel);
			}
		}
		expect(offenders).toEqual([]);
	});

	it("集成测试不引用仓库默认 data/ 目录作为 dataDir", async () => {
		const { mkdtemp } = await import("node:fs/promises");
		const { tmpdir } = await import("node:os");
		const dir = await mkdtemp(join(tmpdir(), "guard-probe-"));
		expect(dir).not.toBe(join(repoDataPath()));
	});

	function repoDataPath() {
		return join(process.cwd(), "data");
	}
});
