/**
 * 真机 E2E 总入口：串行跑 scripts/*-e2e.ts，汇总退出码。
 * 用法：
 *   npm run test:e2e                # 全部
 *   npm run test:e2e -- chat mobile  # 只跑名字包含关键字的脚本
 */
import { spawn } from "node:child_process";
import { join } from "node:path";
import { REPO_ROOT } from "./net.js";

const SCRIPTS = ["chat-ui-e2e.ts", "mobile-ui-e2e.ts", "plugins-e2e.ts", "omni-plugins-e2e.ts", "scroll-stability-e2e.ts", "acp-conversations-e2e.ts"] as const;

const filters = process.argv.slice(2).filter((arg) => !arg.startsWith("-"));
const selected = filters.length > 0 ? SCRIPTS.filter((name) => filters.some((f) => name.includes(f))) : SCRIPTS;

if (selected.length === 0) {
	console.error(`No e2e script matched: ${filters.join(", ")}. Known: ${SCRIPTS.join(", ")}`);
	process.exit(2);
}

function run(script: string): Promise<number> {
	return new Promise((resolveRun) => {
		const child = spawn(process.execPath, ["--import", "tsx", join(REPO_ROOT, "scripts", script)], {
			cwd: REPO_ROOT,
			stdio: "inherit",
		});
		child.on("exit", (code, signal) => resolveRun(code ?? (signal ? 1 : 0)));
		child.on("error", (error) => {
			console.error(`[e2e] failed to start ${script}:`, error);
			resolveRun(1);
		});
	});
}

const results: Array<{ script: string; code: number }> = [];
for (const script of selected) {
	console.log(`\n===== ${script} =====`);
	results.push({ script, code: await run(script) });
}

console.log("\n===== summary =====");
for (const { script, code } of results) console.log(`${code === 0 ? "PASS" : "FAIL"}  ${script}`);
const failed = results.filter((r) => r.code !== 0);
process.exitCode = failed.length > 0 ? 1 : 0;
