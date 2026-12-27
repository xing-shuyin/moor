/**
 * 外部插件系统真实浏览器 E2E（无新增 npm 依赖，复用系统 Chrome headless + CDP）：
 *  1. 构建示例插件与 Web dist 到临时目录（绝不读写默认 data/）。
 *  2. 启动真实服务端（随机端口 + 临时 --data-dir），把 hello-tools / hello-panel 拷入 <tmp>/data/plugins。
 *  3. 验证 opt-in 默认未启用 -> 启用后 server.mjs 工具/hooks/storage 生效 -> client.mjs 经 ?e=<epoch> 动态 import。
 *  4. 在真实 Chrome 中打开应用：bottombar 出现插件徽标，停用后徽标与 <style data-plugin> 被回收。
 *
 * 运行：npx tsx scripts/plugins-e2e.ts
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build as viteBuild } from "vite";

const repoRoot = resolve(import.meta.dirname, "..");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function assert(condition: unknown, message: string): asserts condition {
	if (!condition) throw new Error(`ASSERTION FAILED: ${message}`);
}

async function freePort(): Promise<number> {
	return new Promise((res, rej) => {
		const srv = createServer();
		srv.listen(0, "127.0.0.1", () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			srv.close(() => res(port));
		});
		srv.on("error", rej);
	});
}

function chromePath(): string {
	const candidates =
		process.platform === "win32"
			? [
					"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
					"C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
					"C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
					"C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
				]
			: process.platform === "darwin"
				? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"]
				: ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];
	for (const c of candidates) if (existsSync(c)) return c;
	throw new Error(`Chrome/Edge not found`);
}

class Cdp {
	private nextId = 1;
	private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
	private constructor(private ws: WebSocket) {
		ws.addEventListener("message", (e) => {
			const msg = JSON.parse(String(e.data)) as { id?: number; result?: unknown; error?: { message?: string } };
			if (!msg.id) return;
			const w = this.pending.get(msg.id);
			if (!w) return;
			this.pending.delete(msg.id);
			if (msg.error) w.reject(new Error(msg.error.message));
			else w.resolve(msg.result);
		});
	}
	static async connect(url: string): Promise<Cdp> {
		const ws = new WebSocket(url);
		await new Promise<void>((res, rej) => {
			ws.addEventListener("open", () => res(), { once: true });
			ws.addEventListener("error", () => rej(new Error("ws connect failed")), { once: true });
		});
		return new Cdp(ws);
	}
	send(method: string, params: Record<string, unknown> = {}): Promise<any> {
		const id = this.nextId++;
		return new Promise((resolveCall, rejectCall) => {
			this.pending.set(id, { resolve: resolveCall, reject: rejectCall });
			this.ws.send(JSON.stringify({ id, method, params }));
		});
	}
	async evaluate<T>(expression: string): Promise<T> {
		const r = await this.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
		if (r?.exceptionDetails) throw new Error(`Page eval failed: ${r.exceptionDetails.text}`);
		return r?.result?.value as T;
	}
	async waitFor(expression: string, timeoutMs = 15_000): Promise<void> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			try {
				if (await this.evaluate<boolean>(expression)) return;
			} catch {}
			await sleep(120);
		}
		throw new Error(`Timed out waiting for: ${expression}`);
	}
	close(): void {
		try {
			this.ws.close();
		} catch {}
	}
}

async function main(): Promise<void> {
	const tmp = await mkdtemp(join(tmpdir(), "app-plugin-e2e-"));
	let serverProc: ChildProcess | undefined;
	let chromeProc: ChildProcess | undefined;
	let cdp: Cdp | undefined;
	try {
		// 1. 构建示例插件产物与 Web dist 到临时目录
		execSyncNode([resolve(repoRoot, "examples/plugins/build.mjs")], repoRoot);
		const webDist = join(tmp, "web-dist");
		await viteBuild({
			root: resolve(repoRoot, "apps/web"),
			configFile: resolve(repoRoot, "apps/web/vite.config.ts"),
			build: { outDir: webDist, emptyOutDir: true },
			logLevel: "warn",
		});

		// 2. 临时 data-dir 与示例插件目录
		const dataDir = join(tmp, "data");
		await mkdir(join(dataDir, "plugins"), { recursive: true });
		await cp(resolve(repoRoot, "examples/plugins/hello-tools"), join(dataDir, "plugins/hello-tools"), { recursive: true });
		await cp(resolve(repoRoot, "examples/plugins/hello-panel"), join(dataDir, "plugins/hello-panel"), { recursive: true });

		const port = await freePort();
		const tsxCli = resolve(repoRoot, "node_modules/tsx/dist/cli.mjs");
		serverProc = spawn(process.execPath, [tsxCli, resolve(repoRoot, "apps/server/src/main.ts"), "--port", String(port), "--data-dir", dataDir, "--web-dist", webDist], {
			cwd: repoRoot,
			stdio: ["ignore", "pipe", "pipe"],
		});
		serverProc.stdout?.on("data", (d) => process.stdout.write(`[server] ${d}`));
		serverProc.stderr?.on("data", (d) => process.stderr.write(`[server:err] ${d}`));

		const base = `http://127.0.0.1:${port}`;
		const deadline = Date.now() + 60_000;
		let ready = false;
		while (Date.now() < deadline) {
			try {
				const r = await fetch(`${base}/api/plugins`);
				if (r.ok) {
					ready = true;
					break;
				}
			} catch {}
			await sleep(300);
		}
		assert(ready, "server did not become ready");
		console.log("[e2e] server ready on random port");

		// opt-in：默认未启用
		const list0 = (await (await fetch(`${base}/api/plugins`)).json()) as Array<{ id: string; enabled: boolean }>;
		assert(list0.length === 2 && list0.every((p) => !p.enabled), "plugins must be opt-in (not enabled by default)");

		// 启用 hello-tools：测试 hooks + 工具挂载
		const enabledTools = (await (await fetch(`${base}/api/plugins/hello-tools/enable`, { method: "POST" })).json()) as Array<{
			id: string;
			status: string;
			error?: string;
		}>;
		assert(enabledTools.find((p) => p.id === "hello-tools")?.status === "active", `hello-tools active: ${JSON.stringify(enabledTools)}`);
		const ping = await fetch(`${base}/api/plugins/hello-tools/hooks/ping`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ n: 7 }),
		});
		assert(ping.status === 200, `hook ping status ${ping.status}`);
		const pong = (await ping.json()) as { pong: boolean };
		assert(pong.pong === true, "hook pong true");

		// 启用 hello-panel：前端模块可拉取
		const enabledPanel = (await (await fetch(`${base}/api/plugins/hello-panel/enable`, { method: "POST" })).json()) as Array<{
			id: string;
			status: string;
			hasClient: boolean;
		}>;
		const panelInfo = enabledPanel.find((p) => p.id === "hello-panel");
		assert(panelInfo?.status === "active" && panelInfo.hasClient, "hello-panel active with client entry");

		// 3. 打开真实 Chrome 页面验证 bottombar DOM 与停用回收
		const debugPort = await freePort();
		chromeProc = spawn(chromePath(), [
			"--headless=new",
			"--disable-gpu",
			"--no-first-run",
			"--no-default-browser-check",
			`--remote-debugging-port=${debugPort}`,
			`--user-data-dir=${join(tmp, "chrome-profile")}`,
			"about:blank",
		], { stdio: "ignore" });

		let wsUrl = "";
		const chromeDeadline = Date.now() + 20_000;
		while (Date.now() < chromeDeadline && !wsUrl) {
			try {
				const targets = (await (await fetch(`http://127.0.0.1:${debugPort}/json/list`)).json()) as Array<{ type: string; webSocketDebuggerUrl: string }>;
				wsUrl = targets.find((t) => t.type === "page")?.webSocketDebuggerUrl ?? "";
			} catch {}
			if (!wsUrl) await sleep(150);
		}
		assert(wsUrl, "chrome devtools target");
		cdp = await Cdp.connect(wsUrl);
		await cdp.send("Page.enable");
		await cdp.send("Page.navigate", { url: base });
		await cdp.waitFor(`!!document.querySelector(".hello-panel-badge")`);
		const badgeText = await cdp.evaluate<string>(`document.querySelector(".hello-panel-badge").textContent`);
		assert(badgeText === "Hello Plugin", `badge text was ${badgeText}`);
		await cdp.waitFor(`!!document.querySelector('style[data-plugin="hello-panel"]')`);
		console.log("[e2e] browser verified bottombar slot + injectStyle mounted");

		// 服务端停用后广播 lifecycle -> 前端防抖 reconcile -> 徽标和样式自动回收
		await fetch(`${base}/api/plugins/hello-panel/disable`, { method: "POST" });
		await cdp.waitFor(`!document.querySelector(".hello-panel-badge") && !document.querySelector('style[data-plugin="hello-panel"]')`, 10_000);
		console.log("[e2e] browser verified disable cleanup without reload");

		// 热重载：epoch 递增、前端自动加载新 epoch 模块
		await fetch(`${base}/api/plugins/hello-panel/enable`, { method: "POST" });
		const beforeEpoch = panelInfo ? (await (await fetch(`${base}/api/plugins`)).json() as Array<{ id: string; epoch: number }>).find((p) => p.id === "hello-panel")!.epoch : 0;
		const reloaded = (await (await fetch(`${base}/api/plugins/hello-panel/reload`, { method: "POST" })).json()) as Array<{ id: string; epoch: number; status: string }>;
		const reloadedPanel = reloaded.find((p) => p.id === "hello-panel")!;
		assert(reloadedPanel.epoch === beforeEpoch + 1 && reloadedPanel.status === "active", `reload epoch ${reloadedPanel.epoch}`);
		await cdp.waitFor(`!!document.querySelector(".hello-panel-badge")`);

		// 同源防护：带恶意 Origin 或跨站 Sec-Fetch-Site 的写请求必须 403
		const csrfOrigin = await fetch(`${base}/api/plugins/hello-panel/disable`, {
			method: "POST",
			headers: { Origin: "https://evil.example" },
		});
		assert(csrfOrigin.status === 403, `cross-origin POST expected 403, got ${csrfOrigin.status}`);
		const csrfFetchSite = await fetch(`${base}/api/plugins/hello-panel/disable`, {
			method: "POST",
			headers: { "Sec-Fetch-Site": "cross-site" },
		});
		assert(csrfFetchSite.status === 403, `cross-site Sec-Fetch-Site expected 403, got ${csrfFetchSite.status}`);

		// 插件数据清除：活跃时拒绝（409/400），停用后清空 store.json
		const activeClear = await fetch(`${base}/api/plugins/hello-tools/data/clear`, { method: "POST" });
		assert(activeClear.status === 409, `active plugin data clear expected 409, got ${activeClear.status}`);

		// 设置弹窗内插件面板：详情展开 + 活跃时禁用清除数据按钮
		await cdp.evaluate(`(() => {
			const btn = [...document.querySelectorAll("button")].find((b) => b.getAttribute("aria-label") === "设置" || b.dataset.tip === "设置");
			if (btn) btn.click();
			return !!btn;
		})()`);
		await cdp.waitFor(`!!document.querySelector(".settings-modal")`);
		await cdp.evaluate(`(() => {
			const tabs = [...document.querySelectorAll(".settings-modal button")];
			const tab = tabs.find((b) => b.textContent.trim().includes("插件"));
			if (tab) tab.click();
			return !!tab;
		})()`);
		await cdp.waitFor(`!!document.querySelector(".plugins-panel .plugin-card")`);
		const clearBtnShownWhenEnabled = await cdp.evaluate<boolean>(`(() => {
			const card = [...document.querySelectorAll(".plugin-card")].find((c) => c.querySelector(".plugin-id")?.textContent === "hello-tools");
			return !!(card && [...card.querySelectorAll("button")].find((b) => b.textContent.trim() === "清除数据"));
		})()`);
		assert(!clearBtnShownWhenEnabled, "clear-data button must be hidden while plugin is enabled");
		console.log("[e2e] verified cross-origin guard, active data-clear guard, settings plugin panel");

		await fetch(`${base}/api/plugins/hello-tools/disable`, { method: "POST" });
		await fetch(`${base}/api/plugins/hello-panel/disable`, { method: "POST" });
		await cdp.waitFor(`(() => {
			const card = [...document.querySelectorAll(".plugin-card")].find((c) => c.querySelector(".plugin-id")?.textContent === "hello-tools");
			return !!(card && [...card.querySelectorAll("button")].find((b) => b.textContent.trim() === "清除数据"));
		})()`);
		await sleep(300);
		const storePath = join(tmp, "data", "plugin-data", "hello-tools", "store.json");
		const inactiveClear = await fetch(`${base}/api/plugins/hello-tools/data/clear`, { method: "POST" });
		assert(inactiveClear.status === 200, `inactive plugin data clear expected 200, got ${inactiveClear.status}`);
		const storeExistsAfterClear = existsSync(storePath);
		assert(!storeExistsAfterClear, "store.json must be removed after data clear");
		console.log("PLUGIN E2E PASSED");
	} finally {
		cdp?.close();
		if (chromeProc?.pid) {
			try {
				if (process.platform === "win32") spawn("taskkill", ["/pid", String(chromeProc.pid), "/T", "/F"], { stdio: "ignore" });
				else chromeProc.kill("SIGKILL");
			} catch {}
		}
		if (serverProc?.pid) {
			try {
				if (process.platform === "win32") spawn("taskkill", ["/pid", String(serverProc.pid), "/T", "/F"], { stdio: "ignore" });
				else serverProc.kill("SIGKILL");
			} catch {}
		}
		await sleep(500);
		await rm(tmp, { recursive: true, force: true }).catch(() => {});
	}
}

function execSyncNode(args: string[], cwd: string): void {
	const r = spawnSyncNode(process.execPath, args, cwd);
	if (r !== 0) throw new Error(`node ${args.join(" ")} failed with exit code ${r}`);
}

function spawnSyncNode(cmd: string, args: string[], cwd: string): number {
	return spawnSync(cmd, args, { cwd, stdio: "inherit" }).status ?? 1;
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
