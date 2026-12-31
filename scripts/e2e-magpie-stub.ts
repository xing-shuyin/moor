/**
 * 真机 E2E 专用的可执行 magpie 替身（仅测试脚本使用，放在 scripts/ 供 E2E 长期复用）：
 * 不依赖 `.cmd`（Windows 下 `spawn` 直接执行 `.cmd` 会 EINVAL），直接用 `process.execPath`（真 node.exe）
 * 作为 `MAGPIE_BIN`，通过 `NODE_OPTIONS=--require=<stub.cjs>` 拦截：
 * - 若 argv 参数不是真实存在的文件（说明是 magpie 子命令而非 node 脚本）：
 *   - 含 `serve`：常驻不退出，保证 `magpie serve` 拉起逻辑与探活通过；
 *   - 其他子命令：输出空文本并以 0 退出（不影响 server 自身启动，因为 server 的入口 main.ts 真实存在）。
 * 同时把假网关 `gateway.json` 写入隔离的 `XDG_CONFIG_HOME/magpie/`，让独立 server 进程的 `resolveGatewayUrl` 指向假网关。
 */
import { spawn } from "node:child_process";
import { writeFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { startFakeGateway, type FakeGateway, type FakeGatewayOptions } from "../apps/server/testkit/fake-gateway.js";

export interface StubMagpieHandle {
	fake: FakeGateway;
	/** 供 server 子进程继承的环境变量（MAGPIE_BIN + NODE_OPTIONS + XDG_CONFIG_HOME） */
	env: Record<string, string>;
	close(): Promise<void>;
}

export async function startStubMagpie(rootDir: string, opts?: FakeGatewayOptions): Promise<StubMagpieHandle> {
	const fake = await startFakeGateway(opts ?? { fallback: "echo" });
	const addr = fake.baseUrl.replace(/^http:\/\//, "");
	const configHome = join(rootDir, "xdg-config");
	const magpieCfgDir = join(configHome, "magpie");
	mkdirSync(magpieCfgDir, { recursive: true });
	writeFileSync(join(magpieCfgDir, "gateway.json"), JSON.stringify({ addr }), "utf8");
	writeFileSync(join(magpieCfgDir, "settings.json"), JSON.stringify({ port: Number(addr.split(":").pop()) }), "utf8");

	const stubCjs = resolve(join(rootDir, "magpie-stub.cjs"));
	writeFileSync(
		stubCjs,
		`const fs = require("node:fs");
// node executing a real script (e.g. main.ts) has argv[1] = existing file path;
// magpie called as 'magpie serve' arrives as 'node serve' (argv[1] = 'serve', missing).
const first = process.argv[1] || "";
if (first && !fs.existsSync(first)) {
  const args = process.argv.slice(1);
  if (args.includes("serve")) {
    setInterval(() => {}, 60000);
  } else {
    process.exit(0);
  }
}
`,
		"utf8",
	);

	const keepAlive = spawn(process.execPath, ["serve"], {
		stdio: "ignore",
		env: { ...process.env, NODE_OPTIONS: `--require=${stubCjs}` },
	});
	keepAlive.on("error", () => {});

	return {
		fake,
		env: {
			MAGPIE_BIN: process.execPath,
			NODE_OPTIONS: `--require=${stubCjs}`,
			XDG_CONFIG_HOME: configHome,
			XDG_CACHE_HOME: join(rootDir, "xdg-cache"),
		},
		async close() {
			try { keepAlive.kill("SIGKILL"); } catch {}
			await fake.close();
		},
	};
}
