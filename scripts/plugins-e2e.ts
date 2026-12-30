/**
 * 外部插件系统真机 E2E（走 scripts/e2e-kit：系统 Chrome headless + 原生 CDP）：
 *  1. 构建示例插件与 Web dist 到临时目录（绝不读写默认 data/）。
 *  2. 启动真实服务端（随机端口 + 临时 --data-dir），把 hello-tools / hello-panel 拷入 <tmp>/data/plugins。
 *  3. 验证 opt-in 默认未启用 -> 启用后 server.mjs 工具/hooks/storage 生效 -> client.mjs 经 ?e=<epoch> 动态 import。
 *  4. 在真实 Chrome 中打开应用：bottombar 出现插件徽标，停用后徽标与 <style data-plugin> 被回收。
 *
 * 运行：npx tsx scripts/plugins-e2e.ts
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build as viteBuild } from "vite";
import { assert, REPO_ROOT, runE2E } from "./e2e-kit/index.js";

function execSyncNode(args: string[], cwd: string): void {
	const result = spawnSync(process.execPath, args, { cwd, stdio: "inherit" });
	if (result.status !== 0) throw new Error(`node ${args.join(" ")} failed with exit code ${result.status}`);
}

const buildRoot = await mkdtemp(join(tmpdir(), "app-plugin-e2e-"));
try {
	// 1. 构建示例插件产物与 Web dist 到临时目录
	execSyncNode([resolve(REPO_ROOT, "examples/plugins/build.mjs")], REPO_ROOT);
	const webDist = join(buildRoot, "web-dist");
	await viteBuild({
		root: resolve(REPO_ROOT, "apps/web"),
		configFile: resolve(REPO_ROOT, "apps/web/vite.config.ts"),
		build: { outDir: webDist, emptyOutDir: true },
		logLevel: "warn",
	});

	await runE2E(
		{
			label: "plugins",
			device: "desktop",
			server: {
				mode: "process",
				webDist,
				plugins: [resolve(REPO_ROOT, "examples/plugins/hello-tools"), resolve(REPO_ROOT, "examples/plugins/hello-panel")],
			},
		},
		async (e2e) => {
			const { page, check, baseUrl, dataDir } = e2e;
			const post = (path: string, init?: RequestInit) => fetch(`${baseUrl}${path}`, { method: "POST", ...init });

			// opt-in：默认未启用（仓库自带内置插件如 qq 也会出现在列表里，只断言示例插件）
			const exampleIds = ["hello-tools", "hello-panel"];
			const list0 = await e2e.server.api<Array<{ id: string; enabled: boolean }>>("/api/plugins");
			const examplesBefore = list0.filter((p) => exampleIds.includes(p.id));
			check.check(
				"example plugins are opt-in (not enabled by default)",
				examplesBefore.length === 2 && examplesBefore.every((p) => !p.enabled),
				examplesBefore.map((p) => ({ id: p.id, enabled: p.enabled })),
			);

			// 启用 hello-tools：测试 hooks + 工具挂载
			const enabledTools = await (await post("/api/plugins/hello-tools/enable")).json() as Array<{ id: string; status: string; error?: string }>;
			assert(enabledTools.find((p) => p.id === "hello-tools")?.status === "active", `hello-tools active: ${JSON.stringify(enabledTools)}`);
			const ping = await fetch(`${baseUrl}/api/plugins/hello-tools/hooks/ping`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ n: 7 }),
			});
			check.check("plugin hook responds", ping.status === 200, { status: ping.status });
			const pong = (await ping.json()) as { pong: boolean };
			check.check("plugin hook result pong=true", pong.pong === true, pong);

			// 启用 hello-panel：前端模块可拉取
			const enabledPanel = await (await post("/api/plugins/hello-panel/enable")).json() as Array<{ id: string; status: string; hasClient: boolean }>;
			const panelInfo = enabledPanel.find((p) => p.id === "hello-panel");
			check.check("hello-panel active with client entry", panelInfo?.status === "active" && panelInfo.hasClient, panelInfo);

			// 2. 真实 Chrome 验证 bottombar DOM 与停用回收
			await page.navigate(baseUrl);
			await page.waitFor(`!!document.querySelector(".hello-panel-badge")`, 20_000, "plugin badge mounted");
			const badgeText = await page.evaluate<string>(`document.querySelector(".hello-panel-badge").textContent`);
			check.check("plugin badge text", badgeText === "Hello Plugin", { badgeText });
			await page.waitFor(`!!document.querySelector('style[data-plugin="hello-panel"]')`, 10_000, "plugin style injected");
			check.check("plugin client module injected style", true);

			// 服务端停用后广播 lifecycle -> 前端防抖 reconcile -> 徽标和样式自动回收
			await post("/api/plugins/hello-panel/disable");
			await page.waitFor(`!document.querySelector(".hello-panel-badge") && !document.querySelector('style[data-plugin="hello-panel"]')`, 10_000, "plugin unloaded without reload");
			check.check("disable cleanup without reload", true);

			// 热重载：epoch 递增、前端自动加载新 epoch 模块
			await post("/api/plugins/hello-panel/enable");
			const beforeEpoch = (await e2e.server.api<Array<{ id: string; epoch: number }>>("/api/plugins")).find((p) => p.id === "hello-panel")!.epoch;
			const reloaded = await (await post("/api/plugins/hello-panel/reload")).json() as Array<{ id: string; epoch: number; status: string }>;
			const reloadedPanel = reloaded.find((p) => p.id === "hello-panel")!;
			assert(reloadedPanel.epoch === beforeEpoch + 1 && reloadedPanel.status === "active", `reload epoch ${reloadedPanel.epoch}`);
			await page.waitFor(`!!document.querySelector(".hello-panel-badge")`, 10_000, "plugin badge after hot reload");
			check.check("hot reload bumps epoch and remounts badge", true);

			// 同源防护：带恶意 Origin 或跨站 Sec-Fetch-Site 的写请求必须 403
			const csrfOrigin = await post("/api/plugins/hello-panel/disable", { headers: { Origin: "https://evil.example" } });
			check.check("cross-origin POST rejected", csrfOrigin.status === 403, { status: csrfOrigin.status });
			const csrfFetchSite = await post("/api/plugins/hello-panel/disable", { headers: { "Sec-Fetch-Site": "cross-site" } });
			check.check("cross-site Sec-Fetch-Site rejected", csrfFetchSite.status === 403, { status: csrfFetchSite.status });

			// 插件数据清除：活跃时拒绝（409），停用后清空 store.json
			const activeClear = await post("/api/plugins/hello-tools/data/clear");
			check.check("active plugin data clear rejected", activeClear.status === 409, { status: activeClear.status });

			// 设置弹窗内插件面板：详情展开 + 活跃时禁用清除数据按钮
			await page.click({ selector: '.sidebar-footer button[aria-label="设置"]' });
			await page.waitFor(`!!document.querySelector(".settings-modal")`, 8_000, "settings modal open");
			await page.click({ selector: ".settings-nav-item", name: "插件" });
			await page.waitFor(`!!document.querySelector(".plugins-panel .plugin-card")`, 8_000, "plugins panel rendered");
			const clearBtnShownWhenEnabled = await page.evaluate<boolean>(`(() => {
				const card = [...document.querySelectorAll(".plugin-card")].find((c) => c.querySelector(".plugin-id")?.textContent === "hello-tools");
				return !!(card && [...card.querySelectorAll("button")].find((b) => b.textContent.trim() === "清除数据"));
			})()`);
			check.check("clear-data button hidden while plugin is enabled", !clearBtnShownWhenEnabled);
			await page.screenshot("settings-plugins");

			await post("/api/plugins/hello-tools/disable");
			await post("/api/plugins/hello-panel/disable");
			await page.waitFor(
				`(() => {
					const card = [...document.querySelectorAll(".plugin-card")].find((c) => c.querySelector(".plugin-id")?.textContent === "hello-tools");
					return !!(card && [...card.querySelectorAll("button")].find((b) => b.textContent.trim() === "清除数据"));
				})()`,
				10_000,
				"clear-data button appears after disable",
			);
			check.check("clear-data button appears after disable", true);

			const storePath = join(dataDir, "plugin-data", "hello-tools", "store.json");
			const inactiveClear = await post("/api/plugins/hello-tools/data/clear");
			check.check("inactive plugin data clear succeeds", inactiveClear.status === 200, { status: inactiveClear.status });
			check.check("store.json removed after data clear", !existsSync(storePath), { storePath });

			check.check("no uncaught page errors", page.pageErrors.length === 0, page.pageErrors);
			const consoleErrors = page.consoleMessages.filter((m) => m.level === "error");
			check.check("no console errors", consoleErrors.length === 0, consoleErrors.map((m) => m.text).slice(0, 5));
		},
	);
} finally {
	await rm(buildRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
}
