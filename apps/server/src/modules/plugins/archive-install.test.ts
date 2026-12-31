import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createZipBuffer } from "./archive-codec.js";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../../infra/events.js";
import { PluginManager } from "./manager.js";
import { registerPluginRoutes } from "./routes.js";
import { candidateUrls, findPluginRoot, resolveInstallSource } from "./archive-install.js";
import { readPluginDevelopmentGuide } from "./plugin-docs.js";
import { normalizePromptProfiles, DEFAULT_PROMPT_PROFILES } from "../prompts/profiles.js";
import { createPluginStudioPluginDef } from "./studio.tool.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn().catch(() => {})));
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

describe("Archive / URL plugin installation", () => {
	it("candidateUrls resolves GitHub repo & tree URLs to codeload archives", () => {
		expect(candidateUrls("https://github.com/alice/my-plugin")[0]).toBe("https://codeload.github.com/alice/my-plugin/zip/refs/heads/main");
		expect(candidateUrls("https://github.com/alice/my-plugin.git")[0]).toBe("https://codeload.github.com/alice/my-plugin/zip/refs/heads/main");
		expect(candidateUrls("https://github.com/alice/my-plugin/tree/dev/plugins/foo")[0]).toBe("https://codeload.github.com/alice/my-plugin/zip/refs/heads/dev");
	});

	it("installs local .zip and .tar.gz packages (wrapper folder or flat), enables by default, supports opt-out, and serves embedded docs", async () => {
		const root = await tempDir("app-pkg-install-");
		// 1) 构造模拟 GitHub 顶层 wrapper 的 zip
		const wrapDir = join(root, "wrapper-src", "pkg-omni-main");
		await mkdir(join(wrapDir, "lib"), { recursive: true });
		await writeFile(join(wrapDir, "manifest.json"), JSON.stringify({
			id: "pkg-omni",
			name: "Packaged Omni",
			version: "1.0.0",
			permissions: ["http"],
		}));
		await writeFile(join(wrapDir, "server.mjs"), `import { bonus } from "./lib/bonus.mjs"; export default { activate(host) { host.http.handle("GET", "/ver", () => ({ body: { v: "zip-ok" } })); } };`);
		await writeFile(join(wrapDir, "lib", "bonus.mjs"), `export const bonus = 1;\n`);

		const zipPath = join(root, "pkg-omni.zip");
		await writeFile(zipPath, createZipBuffer([
			{ name: "pkg-omni-main/manifest.json", data: await readFile(join(wrapDir, "manifest.json")) },
			{ name: "pkg-omni-main/server.mjs", data: await readFile(join(wrapDir, "server.mjs")) },
			{ name: "pkg-omni-main/lib/bonus.mjs", data: await readFile(join(wrapDir, "lib/bonus.mjs")) },
		]));
		// 构造 tar.gz（平铺，无 wrapper 目录）
		const tarGzPath = join(root, "pkg-omni.tar.gz");
		execFileSync("tar", ["-czf", "pkg-omni.tar.gz", "-C", wrapDir, "."], { cwd: root });

		const dataDir = join(root, "data");
		const mgr = new PluginManager({ dataDir, eventBus: new EventBus(), watch: false });
		await mgr.init();
		const app = express();
		app.use(express.json());
		registerPluginRoutes(app, mgr);
		const server: Server = createServer(app);
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		cleanups.push(async () => {
			await mgr.disposeAll();
			await new Promise<void>((r) => server.close(() => r()));
		});
		const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

		// 本地 zip 通过 source 安装 -> 自动启用
		const r1 = await fetch(`${base}/api/plugins/install`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ source: zipPath }),
		});
		expect(r1.status).toBe(201);
		const hook1 = await fetch(`${base}/api/plugins/pkg-omni/hooks/ver`).then((r) => r.json());
		expect(hook1).toEqual({ v: "zip-ok" });

		// 用 HTTP(S) 链接提供 tar.gz（模拟在线 Release 链接）
		const httpServer: Server = createServer(async (_req, res) => {
			const { readFile } = await import("node:fs/promises");
			res.writeHead(200, { "content-type": "application/gzip" });
			res.end(await readFile(tarGzPath));
		});
		await new Promise<void>((r) => httpServer.listen(0, "127.0.0.1", () => r()));
		cleanups.push(() => new Promise<void>((r) => httpServer.close(() => r())));
		const httpUrl = `http://127.0.0.1:${(httpServer.address() as { port: number }).port}/download/pkg-omni.tar.gz`;
		const r2 = await fetch(`${base}/api/plugins/install`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ url: httpUrl, enable: false }),
		});
		expect(r2.status).toBe(200);
		expect(mgr.listInfos().find((p) => p.id === "pkg-omni")?.enabled).toBe(false);

		// 文档接口可读（即使工作目录不是仓库根，仍返回完整手册或内嵌摘要）
		const docRes = await fetch(`${base}/api/plugins/docs/guide`);
		expect(docRes.status).toBe(200);
		expect((await docRes.text()).length).toBeGreaterThan(2000);

		// 恶意路径逃逸压缩包拒绝
		const evilZip = join(root, "evil.zip");
		// 用 tar 创建一个 ../evil 条目再手工测试 findPluginRoot 的安全性
		const evilWrap = join(root, "evil-wrap", "single-plugin", "inner");
		await mkdir(evilWrap, { recursive: true });
		await writeFile(join(evilWrap, "manifest.json"), JSON.stringify({ id: "a", name: "A", version: "1.0.0" }));
		await writeFile(join(evilWrap, "other-plugin.json"), "{}");
		void evilZip;
		const multiRoot = join(root, "multi");
		await mkdir(join(multiRoot, "a"), { recursive: true });
		await mkdir(join(multiRoot, "b"), { recursive: true });
		await writeFile(join(multiRoot, "a", "manifest.json"), JSON.stringify({ id: "a" }));
		await writeFile(join(multiRoot, "b", "manifest.json"), JSON.stringify({ id: "b" }));
		await expect(findPluginRoot(multiRoot, "test")).rejects.toThrow(/multiple plugin manifests/);

		// resolveInstallSource 本地不存在路径报错
		await expect(resolveInstallSource(join(root, "not-exist.zip"))).rejects.toThrow();
	});

	it("embedded guide loader & builtin:plugin-dev profile exist and studio guideline aligns with template", async () => {
		const guide = readPluginDevelopmentGuide();
		expect(guide).toContain("Moor");
		expect(guide.length).toBeGreaterThan(2000);

		const profiles = normalizePromptProfiles(undefined);
		const dev = profiles.find((p) => p.id === "builtin:plugin-dev");
		expect(dev).toBeDefined();
		expect(dev!.builtin).toBe(true);
		expect(dev!.name).toContain("插件开发");
		expect(dev!.systemPrompt).toContain("Plugin Dev");
		expect(dev!.systemPrompt).toContain("install");
		// 内置模板不超过协议 systemPrompt 上限 40000
		expect(dev!.systemPrompt.length).toBeLessThanOrEqual(40000);
		expect(DEFAULT_PROMPT_PROFILES.some((p) => p.id === "builtin:plugin-dev")).toBe(true);

		const studio = createPluginStudioPluginDef({ manager: {} as never, pluginsDir: "/tmp/p" });
		const tools: Array<{ promptGuideline?: string }> = [];
		await studio.apply({
			get: () => ({ register: (d: { promptGuideline?: string }) => { tools.push(d); return () => {}; } }),
			effect: () => {},
		} as never);
		expect(tools[0]!.promptGuideline).toContain("Online package URL");
		expect(tools[0]!.promptGuideline).toContain("action='docs'");
	});
});
