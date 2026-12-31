import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { createServer } from "node:http";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { APP_VERSION } from "../../config.js";
import { EventBus } from "../../infra/events.js";
import { JsonFile } from "./json-file.js";
import { validateManifest, satisfiesAppVersion } from "./manifest.js";
import { PluginInstance } from "./instance.js";
import { SessionBridge } from "./bridges/session.bridge.js";
import { createHookRegistry, mountPluginHooks, isSameOrigin } from "./bridges/http.bridge.js";
import { PluginManager } from "./manager.js";
import { registerPluginRoutes } from "./routes.js";
import type { PluginManager as PMType } from "./manager.js";
import { SUPPORTED_PLUGIN_SLOTS } from "@app/protocol";

const cleanups: Array<() => Promise<void>> = [];
async function tempDir(): Promise<string> {
	const d = await mkdtemp(join(tmpdir(), "app-plugin-test-"));
	cleanups.push(() => rm(d, { recursive: true, force: true }));
	return d;
}
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

describe("plugin manifest & version validation", () => {
	it("rejects directory name mismatch and invalid ids", () => {
		const base = { id: "hello-tools", name: "Hello", version: "1.0.0", permissions: [] };
		expect(() => validateManifest(base, "other-dir")).toThrow(/does not match/);
		expect(() => validateManifest({ ...base, id: "../evil" }, "../evil")).toThrow();
		expect(() => validateManifest({ ...base, id: "A" }, "A")).toThrow();
	});

	it("enforces contributes permissions consistency at facade and version range", () => {
		const manifest = validateManifest(
			{
				id: "hello-tools",
				name: "Hello",
				version: "1.0.0",
				permissions: ["tools"],
				contributes: { tools: [{ name: "echo", description: "Echo", readOnly: true }] },
			},
			"hello-tools",
		);
		expect(manifest.contributes?.tools?.[0].name).toBe("echo");
		expect(satisfiesAppVersion(APP_VERSION, `>=${APP_VERSION}`)).toBe(true);
		expect(satisfiesAppVersion("0.1.0", ">=99.0.0")).toBe(false);
		expect(SUPPORTED_PLUGIN_SLOTS.length).toBeGreaterThanOrEqual(16);
		// 原有 6 个槽位保持完全兼容
		for (const legacy of ["topbar.primary", "topbar.menu", "bottombar", "composer.actions", "rightpanel.tabs", "file.preview.toolbar"]) {
			expect(SUPPORTED_PLUGIN_SLOTS).toContain(legacy);
		}
	});

	it("rejects non-open slots in manifest schema", () => {
		expect(() =>
			validateManifest(
				{
					id: "x-slot",
					name: "X",
					version: "1.0.0",
					permissions: ["ui:slots"],
					contributes: { slots: [{ slot: "totally.unknown.slot" }] },
				},
				"x-slot",
			),
		).toThrow();
	});
});

describe("PluginInstance guard lifecycle", () => {
	it("wraps cleanup idempotently and cleans late registration immediately when closed", async () => {
		const inst = new PluginInstance("demo", 1);
		let count = 0;
		const dispose = inst.guardDispose(() => {
			count++;
		});
		dispose();
		dispose();
		expect(count).toBe(1);
		const order: string[] = [];
		inst.effect(async () => {
			await new Promise((r) => setTimeout(r, 5));
			order.push("first");
		});
		inst.effect(() => {
			order.push("second");
		});
		await inst.dispose();
		await inst.dispose();
		expect(order).toEqual(["second", "first"]);
		const late = inst.guardDispose(() => {
			count++;
		});
		late();
		expect(count).toBe(2);
	});
});

describe("SessionBridge tools & prompts isolation", () => {
	const manifest = validateManifest(
		{
			id: "bridge-test",
			name: "Bridge",
			version: "1.0.0",
			permissions: ["tools", "prompt"],
			contributes: { tools: [{ name: "echo", description: "Echo tool", readOnly: true }] },
		},
		"bridge-test",
	);

	function fakeTools() {
		const map = new Map<string, Record<string, unknown>>();
		return {
			map,
			register(def: Record<string, unknown> & { name: string }) {
				if (map.has(def.name)) throw new Error(`Duplicate tool: ${def.name}`);
				map.set(def.name, def);
				return () => map.delete(def.name);
			},
		};
	}

	it("propagates tools to existing and late sessions and supports diff replace without leakage", async () => {
		const bridge = new SessionBridge();
		const inst = new PluginInstance("bridge-test", 1);
		const s1 = fakeTools();
		bridge.attach(s1, undefined);
		const dispose1 = bridge.registerTool(
			"bridge-test",
			{ name: "echo", parameters: { type: "object" }, execute: async (a) => `v1:${JSON.stringify(a)}` },
			manifest,
			{ signal: inst.closedSignal, isClosed: () => inst.closed },
		);
		expect(s1.map.has("plugin__bridge-test__echo")).toBe(true);
		// 差量重注册同名工具：旧句柄后注销也不能误删新工具
		const dispose2 = bridge.registerTool(
			"bridge-test",
			{ name: "echo", parameters: { type: "object" }, execute: async () => "v2" },
			manifest,
			{ signal: inst.closedSignal, isClosed: () => inst.closed },
		);
		dispose1();
		const s2 = fakeTools();
		bridge.attach(s2, undefined);
		const tool = s2.map.get("plugin__bridge-test__echo") as { execute: (a: unknown, c: { signal: AbortSignal }) => Promise<{ content: Array<{ text: string }> }> };
		expect(await tool.execute({}, { signal: new AbortController().signal })).toEqual({ content: [{ type: "text", text: "v2" }] });
		dispose2();
		expect(s1.map.size).toBe(0);
		expect(s2.map.size).toBe(0);
	});

	it("renders per-session prompt slots with isolation and exception safety", () => {
		const bridge = new SessionBridge();
		const slots = new Map<string, { render: (i: { sessionId: string; cwd?: string }) => string | undefined }>();
		const composer = {
			addSlot(s: { id: string; render: (i: { sessionId: string; cwd?: string }) => string | undefined }) {
				slots.set(s.id, s);
				return () => slots.delete(s.id);
			},
		};
		bridge.attach(fakeTools(), composer);
		const dispose = bridge.registerPrompt("bridge-test", "ctx", (c) => `sid=${c.sessionId}`, 10, () => false);
		expect(slots.get("plugin__bridge-test__ctx")!.render({ sessionId: "s1" })).toBe("sid=s1");
		bridge.registerPrompt("bridge-test", "bad", () => {
			throw new Error("boom");
		}, 10, () => false);
		expect(slots.get("plugin__bridge-test__bad")!.render({ sessionId: "s1" })).toBeUndefined();
		dispose();
		expect(slots.has("plugin__bridge-test__ctx")).toBe(false);
	});
});

describe("HTTP hooks, routes, client.mjs security and JsonFile", () => {
	it("enforces Origin 403, exact hook path 404 and sensitive header filtering over random port", async () => {
		const app = express();
		app.use(express.json());
		const hooks = createHookRegistry();
		const fakeManager = {
			isActiveForHooks: (id: string) => id === "active-one",
			hooks,
		} as unknown as PMType;
		mountPluginHooks(app, fakeManager, hooks);
		hooks.register("active-one", "POST", "/ping", (req) => ({
			body: { path: req.path, q: req.query, cookiePassed: Boolean(req.headers.cookie) },
			headers: { "set-cookie": "evil=1" },
		}));

		const server = createServer(app);
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		const port = (server.address() as AddressInfo).port;
		cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
		const base = `http://127.0.0.1:${port}`;

		const ok = await fetch(`${base}/api/plugins/active-one/hooks/ping?x=1`, {
			method: "POST",
			headers: { "content-type": "application/json", cookie: "secret=1" },
			body: JSON.stringify({ a: 2 }),
		});
		expect(ok.status).toBe(200);
		expect(ok.headers.get("set-cookie")).toBeNull();
		expect(await ok.json()).toEqual({ path: "/ping", q: { x: "1" }, cookiePassed: false });

		const crossOrigin = await fetch(`${base}/api/plugins/active-one/hooks/ping`, {
			headers: { origin: "http://evil.example.com" },
		});
		expect(crossOrigin.status).toBe(403);

		const inactive = await fetch(`${base}/api/plugins/inactive-one/hooks/ping`);
		expect(inactive.status).toBe(404);

		const subpath = await fetch(`${base}/api/plugins/active-one/hooks/ping/extra`);
		expect(subpath.status).toBe(404);
	});

	it("manages plugin lifecycle on disk with opt-in, hooks and client.mjs anti-traversal", async () => {
		const dataDir = await tempDir();
		const pluginDir = join(dataDir, "plugins", "hello-test");
		await mkdir(pluginDir, { recursive: true });
		await writeFile(
			join(pluginDir, "manifest.json"),
			JSON.stringify({
				id: "hello-test",
				name: "Hello Test",
				version: "1.0.0",
				permissions: ["http", "storage", "events"],
				contributes: {},
			}),
		);
		await writeFile(
			join(pluginDir, "server.mjs"),
			`export default { async activate(host) {
				if (host.tools !== undefined) throw new Error("tools domain must not exist without permission");
				host.http.handle("GET", "/ping", () => ({ body: { ok: true } }));
				await host.storage.set("k1", { n: 42 });
				host.events.emit("custom", { hello: 1 });
			} };`,
		);
		await writeFile(join(pluginDir, "client.mjs"), `export default { async activate() {} };`);

		const app = express();
		app.use(express.json());
		const manager = new PluginManager({ dataDir, eventBus: new EventBus() });
		registerPluginRoutes(app, manager, manager.pluginsDir);
		app.use("/api", (_req, res) => res.status(404).json({ error: "not found" }));
		await manager.init();
		// opt-in：刚发现默认不启用
		expect(manager.list().find((p) => p.id === "hello-test")?.enabled).toBe(false);

		const server = createServer(app);
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		const port = (server.address() as AddressInfo).port;
		cleanups.push(async () => {
			await manager.disposeAll();
			await new Promise<void>((r) => server.close(() => r()));
		});
		const base = `http://127.0.0.1:${port}`;

		const beforeEnable = await fetch(`${base}/api/plugins/hello-test/client.mjs`);
		expect(beforeEnable.status).toBe(404);
		const hookBefore = await fetch(`${base}/api/plugins/hello-test/hooks/ping`);
		expect(hookBefore.status).toBe(404);

		const enabledRes = await fetch(`${base}/api/plugins/hello-test/enable`, { method: "POST" });
		const infos = (await enabledRes.json()) as Array<{ id: string; status: string; error?: string; epoch: number }>;
		expect(infos.find((i) => i.id === "hello-test")?.status).toBe("active");

		const ping = await fetch(`${base}/api/plugins/hello-test/hooks/ping`);
		expect(ping.status).toBe(200);
		expect(await ping.json()).toEqual({ ok: true });

		const clientRes = await fetch(`${base}/api/plugins/hello-test/client.mjs`);
		expect(clientRes.status).toBe(200);
		expect(clientRes.headers.get("content-type")).toContain("text/javascript");
		expect(clientRes.headers.get("x-plugin-epoch")).toBe("1");

		const traversal = await fetch(`${base}/api/plugins/..%2F..%2Fetc/client.mjs`);
		expect([400, 404]).toContain(traversal.status);
		expect((await fetch(`${base}/api/plugins/hello-test/hooks/nonexistent`)).status).toBe(404);

		// 数据目录独立且持久化
		expect(await manager.storage.get("hello-test", "k1")).toEqual({ n: 42 });
		// 删除插件保留 plugin-data
		await fetch(`${base}/api/plugins/hello-test`, { method: "DELETE" });
		expect(await manager.storage.get("hello-test", "k1")).toEqual({ n: 42 });
	});

	it("serves client.mjs when pluginsDir lives inside a dot-directory (e.g. ~/.moor/plugins)", async () => {
		const baseDir = await tempDir();
		const dotRoot = join(baseDir, ".moor");
		const pluginsDir = join(dotRoot, "plugins");
		const pluginDir = join(pluginsDir, "dot-client");
		await mkdir(pluginDir, { recursive: true });
		await writeFile(
			join(pluginDir, "manifest.json"),
			JSON.stringify({ id: "dot-client", name: "Dot Client", version: "1.0.0", permissions: [] }),
		);
		await writeFile(join(pluginDir, "client.mjs"), `export default { activate() {} };`);

		const app = express();
		const manager = new PluginManager({ pluginsDir, dataDir: join(dotRoot, "plugin-data"), eventBus: new EventBus() });
		registerPluginRoutes(app, manager, pluginsDir);
		await manager.init();
		const server = createServer(app);
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		cleanups.push(async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await manager.disposeAll();
		});
		const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

		const enabled = await fetch(`${base}/api/plugins/dot-client/enable`, { method: "POST" });
		expect(enabled.status).toBe(200);
		const clientRes = await fetch(`${base}/api/plugins/dot-client/client.mjs?e=1`);
		expect(clientRes.status).toBe(200);
		expect(clientRes.headers.get("content-type")).toContain("text/javascript");
		expect(await clientRes.text()).toContain("export default");
	});

	it("serializes concurrent JsonFile writes atomically", async () => {
		const dir = await tempDir();
		const jf = new JsonFile<{ n: number }>(join(dir, "sub", "state.json"), { n: 0 });
		await Promise.all(Array.from({ length: 20 }, (_, i) => jf.update((prev) => ({ n: prev.n + i + 1 }))));
		const val = await jf.read();
		expect(val.n).toBe((20 * 21) / 2);
	});
});
