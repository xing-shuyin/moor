import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PluginHttpResponse } from "@app/plugin-sdk";
import { createHookRegistry, mountPluginHooks } from "./bridges/http.bridge.js";
import type { PluginManager } from "./manager.js";
import { registerPluginRoutes } from "./routes.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn()));
});

async function listen(app: express.Express): Promise<{ base: string; close: () => Promise<unknown> }> {
	const server: Server = await new Promise((resolve) => {
		const s = app.listen(0, "127.0.0.1", () => resolve(s));
	});
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
	const item = { base: `http://127.0.0.1:${port}`, close };
	cleanups.push(close);
	return item;
}

function fakeManager(pluginsDir: string) {
	const hooks = createHookRegistry();
	const mgr = {
		pluginsDir,
		hooks,
		scan: vi.fn(async () => []),
		list: vi.fn(() => []),
		listInfos: vi.fn(() => [{ id: "p1", status: "active" }]),
		get: vi.fn(() => undefined),
		getPluginDir: vi.fn((id: string) => path.join(pluginsDir, id)),
		isActiveForHooks: vi.fn(() => true),
		installFromDir: vi.fn(async () => []),
		enable: vi.fn(async () => []),
		disable: vi.fn(async () => []),
		reload: vi.fn(async () => []),
		remove: vi.fn(async () => []),
	};
	return mgr as unknown as PluginManager & typeof mgr;
}

describe("plugin management routes security", () => {
	it("rejects cross-site Origin and Sec-Fetch-Site on all mutating routes", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "keel-plug-"));
		cleanups.push(() => rm(dir, { recursive: true, force: true }));
		const mgr = fakeManager(path.join(dir, "plugins"));
		const app = express();
		app.use(express.json());
		registerPluginRoutes(app, mgr, mgr.pluginsDir);
		const { base } = await listen(app);

		const mutating: Array<[string, string]> = [
			["POST", "/api/plugins/install"],
			["POST", "/api/plugins/p1/enable"],
			["POST", "/api/plugins/p1/disable"],
			["POST", "/api/plugins/p1/reload"],
			["DELETE", "/api/plugins/p1"],
		];
		for (const [method, url] of mutating) {
			const badOrigin = await fetch(base + url, {
				method,
				headers: { "content-type": "application/json", origin: "https://evil.example" },
				body: method === "DELETE" ? undefined : "{}",
			});
			expect(badOrigin.status, `${method} ${url} origin`).toBe(403);

			const crossSite = await fetch(base + url, {
				method,
				headers: { "content-type": "application/json", "sec-fetch-site": "cross-site" },
				body: method === "DELETE" ? undefined : "{}",
			});
			expect(crossSite.status, `${method} ${url} sec-fetch-site`).toBe(403);
		}
		const nullOrigin = await fetch(base + "/api/plugins/p1/enable", {
			method: "POST",
			headers: { origin: "null" },
		});
		expect(nullOrigin.status).toBe(403);
		const fileOrigin = await fetch(base + "/api/plugins/p1/enable", {
			method: "POST",
			headers: { origin: "file:///index.html" },
		});
		expect(fileOrigin.status).toBe(403);
		expect(mgr.enable).not.toHaveBeenCalled();
		expect(mgr.installFromDir).not.toHaveBeenCalled();

		// 无 Origin 的本机请求与同源 Origin 放行
		const sameHost = new URL(base).host;
		const okLocal = await fetch(base + "/api/plugins/p1/enable", { method: "POST" });
		expect(okLocal.status).toBe(200);
		const okSame = await fetch(base + "/api/plugins/p1/disable", {
			method: "POST",
			headers: { origin: `http://${sameHost}` },
		});
		expect(okSame.status).toBe(200);
	});

	it("rejects invalid or self-copying sourcePath on install", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "keel-plug-"));
		cleanups.push(() => rm(dir, { recursive: true, force: true }));
		const pluginsDir = path.join(dir, "plugins");
		await mkdir(pluginsDir, { recursive: true });
		const mgr = fakeManager(pluginsDir);
		const app = express();
		app.use(express.json());
		registerPluginRoutes(app, mgr, pluginsDir);
		const { base } = await listen(app);

		const post = (body: unknown) =>
			fetch(base + "/api/plugins/install", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			});

		expect((await post({ sourcePath: "" })).status).toBe(400);
		expect((await post({ sourcePath: 123 })).status).toBe(400);
		expect((await post({})).status).toBe(400);
		expect((await post({ sourcePath: path.join(dir, "missing") })).status).toBe(400);
		expect((await post({ sourcePath: pluginsDir })).status).toBe(400);

		const installedDir = path.join(pluginsDir, "demo");
		await mkdir(installedDir, { recursive: true });
		await writeFile(path.join(installedDir, "manifest.json"), JSON.stringify({ id: "demo" }));
		expect((await post({ sourcePath: installedDir })).status).toBe(400);
		expect(mgr.installFromDir).not.toHaveBeenCalled();
	});

	it("enforces origin and active-state checks on plugin http hooks", async () => {
		const mgr = fakeManager("/tmp/plugins");
		mgr.hooks.register("demo", "POST", "/hello", () => ({ status: 200, body: { ok: true } }));
		mgr.hooks.register("demo", "GET", "/boom", () => {
			throw new Error("boom failure");
		});
		const app = express();
		app.use(express.json());
		mountPluginHooks(app, mgr, mgr.hooks);
		const { base } = await listen(app);

		const cross = await fetch(base + "/api/plugins/demo/hooks/hello", {
			method: "POST",
			headers: { origin: "https://evil.example" },
		});
		expect(cross.status).toBe(403);

		const ok = await fetch(base + "/api/plugins/demo/hooks/hello", {
			method: "POST",
			headers: { origin: base },
		});
		expect(ok.status).toBe(200);
		expect(await ok.json()).toEqual({ ok: true });

		(mgr.isActiveForHooks as ReturnType<typeof vi.fn>).mockReturnValue(false);
		const inactive = await fetch(base + "/api/plugins/demo/hooks/hello", { method: "POST" });
		expect(inactive.status).toBe(404);
	});

	it("returns 500 on hook error and 504 on timeout", async () => {
		const mgr = fakeManager("/tmp/plugins");
		mgr.hooks.register("demo", "GET", "/boom", () => {
			throw new Error("boom failure");
		});
		mgr.hooks.register("demo", "GET", "/slow", async (): Promise<PluginHttpResponse> => {
			await new Promise((resolve) => setTimeout(resolve, 500));
			return { status: 200, body: { late: true } };
		});
		mgr.hooks.register("demo", "GET", "/huge", () => ({
			status: 200,
			body: { data: "x".repeat(11 * 1024 * 1024) },
		}));
		const app = express();
		app.use(express.json());
		mountPluginHooks(app, mgr, mgr.hooks, { timeoutMs: 50 });
		const { base } = await listen(app);

		const boom = await fetch(base + "/api/plugins/demo/hooks/boom");
		expect(boom.status).toBe(500);
		expect((await boom.json()).error).toContain("boom failure");

		const slow = await fetch(base + "/api/plugins/demo/hooks/slow");
		expect(slow.status).toBe(504);

		const huge = await fetch(base + "/api/plugins/demo/hooks/huge");
		expect(huge.status).toBe(500);
	});
});

describe("plugin management routes response contracts", () => {
	it("returns bare arrays for GET /api/plugins and POST /api/plugins/install (loader contract)", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "keel-plug-contract-"));
		cleanups.push(() => rm(dir, { recursive: true, force: true }));
		const src = path.join(dir, "source");
		await mkdir(src, { recursive: true });
		await writeFile(path.join(src, "manifest.json"), JSON.stringify({ id: "demo-plugin" }));
		const mgr = fakeManager(path.join(dir, "plugins"));
		const app = express();
		app.use(express.json());
		registerPluginRoutes(app, mgr, mgr.pluginsDir);
		const { base } = await listen(app);

		const list = await fetch(base + "/api/plugins");
		expect(list.status).toBe(200);
		expect(await list.json()).toEqual([{ id: "p1", status: "active" }]);

		const installed = await fetch(base + "/api/plugins/install", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ sourcePath: src }),
		});
		expect(installed.status).toBe(201);
		expect(Array.isArray(await installed.json())).toBe(true);
	});
});

describe("plugin data clear and reload-scan routes", () => {
	it("clears data only for non-active known plugins and reloads scan", async () => {
		const dir = await mkdtemp(path.join(os.tmpdir(), "keel-plug-clear-"));
		cleanups.push(() => rm(dir, { recursive: true, force: true }));
		const mgr = fakeManager(path.join(dir, "plugins"));
		(mgr.listInfos as unknown as ReturnType<typeof vi.fn>).mockReturnValue([
			{ id: "p1", status: "active" },
			{ id: "p2", status: "disabled" },
		]);
		const clearPluginData = vi.fn(async () => {});
		(mgr as unknown as { clearPluginData: typeof clearPluginData }).clearPluginData = clearPluginData;
		const app = express();
		app.use(express.json());
		registerPluginRoutes(app, mgr, mgr.pluginsDir);
		const { base } = await listen(app);

		expect((await fetch(base + "/api/plugins/p1/data/clear", { method: "POST" })).status).toBe(409);
		expect((await fetch(base + "/api/plugins/missing/data/clear", { method: "POST" })).status).toBe(404);
		expect((await fetch(base + "/api/plugins/p2/data/clear", { method: "POST" })).status).toBe(200);
		expect(clearPluginData).toHaveBeenCalledWith("p2");

		const scan = await fetch(base + "/api/plugins/reload-scan", { method: "POST" });
		expect(scan.status).toBe(200);
		expect(Array.isArray(await scan.json())).toBe(true);
		expect(mgr.scan).toHaveBeenCalled();
	});
});
