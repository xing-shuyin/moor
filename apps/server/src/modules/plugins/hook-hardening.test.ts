import { describe, expect, it } from "vitest";
import express from "express";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import { EventBus } from "../../infra/events.js";
import { PluginInstance } from "./instance.js";
import { createPluginHostFacade, type FacadeDeps } from "./host-facade.js";
import { createHookRegistry, mountPluginHooks } from "./bridges/http.bridge.js";
import type { PluginManager } from "./manager.js";
import type { PluginManifest, PluginPermission } from "@app/protocol";

function makeDeps(hooks = createHookRegistry()): FacadeDeps & { published: unknown[] } {
	const published: unknown[] = [];
	return {
		hooks,
		storage: {} as FacadeDeps["storage"],
		eventBus: new EventBus(),
		sessionBridge: {} as FacadeDeps["sessionBridge"],
		publishPluginEvent: (...args: unknown[]) => { published.push(args); },
		published,
	};
}

function makeManifest(permissions: PluginPermission[]): PluginManifest {
	return { id: "harden-test", name: "Harden", version: "1.0.0", permissions, contributes: {} } as PluginManifest;
}

describe("HTTP hook path & method hardening", () => {
	it("normalizes trailing slash, uppercases method, exact case-sensitive match", () => {
		const hooks = createHookRegistry();
		hooks.register("p1", "post", "/Foo/", (req) => ({ body: { ok: true, p: req.path } }));
		expect(hooks.find("p1", "POST", "/Foo")).toBeDefined();
		expect(hooks.find("p1", "post", "/Foo/")).toBeDefined();
		expect(hooks.find("p1", "POST", "/Foo/bar")).toBeUndefined();
		expect(hooks.find("p1", "POST", "/foo")).toBeUndefined();
	});

	it("rejects invalid paths and methods", () => {
		const hooks = createHookRegistry();
		for (const bad of ["", "noslash", "/a/../b", "/..", "/a?x=1", "/a#f", "/a\\b", "//a", "/a//b", `/${"a\0"}`, undefined as unknown as string]) {
			expect(() => hooks.register("p1", "GET", bad, () => ({}))).toThrow();
		}
		for (const badMethod of ["", "A", "ABCDEFGHIJK", "GE T", "GET\n", 123 as unknown as string, null as unknown as string]) {
			expect(() => hooks.register("p1", badMethod, "/ok", () => ({}))).toThrow();
		}
	});

	it("rejects duplicate registration for same plugin METHOD + normalizedPath, isolates plugins", () => {
		const hooks = createHookRegistry();
		hooks.register("p1", "POST", "/ping/", () => ({ body: { n: 1 } }));
		expect(() => hooks.register("p1", "post", "/ping", () => ({ body: { n: 2 } }))).toThrow(/Duplicate/);
		// 不同插件互不冲突
		expect(() => hooks.register("p2", "POST", "/ping", () => ({ body: { n: 3 } }))).not.toThrow();
		// disposeAll 只清理指定插件
		hooks.disposeAll("p1");
		expect(hooks.find("p1", "POST", "/ping")).toBeUndefined();
		expect(hooks.find("p2", "POST", "/ping")).toBeDefined();
	});

	it("rejects traversal/encoded traversal over Express mount", async () => {
		const app = express();
		app.use(express.json());
		const hooks = createHookRegistry();
		const fakeManager = { isActiveForHooks: (id: string) => id === "p1", hooks } as unknown as PluginManager;
		mountPluginHooks(app, fakeManager, hooks);
		hooks.register("p1", "GET", "/secret", () => ({ body: { hit: true } }));
		const server = createServer(app);
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		const port = (server.address() as AddressInfo).port;
		const rawGet = (path: string): Promise<number> =>
			new Promise((resolve, reject) => {
				const req = httpRequest({ host: "127.0.0.1", port, path, method: "GET" }, (res) => {
					res.resume();
					res.on("end", () => resolve(res.statusCode ?? 0));
				});
				req.on("error", reject);
				req.end();
			});
		try {
			for (const suffix of ["/secret", "/%2e%2e/secret", "/a/%2E%2E/secret", "/%252e%252e/secret", "/.%2e/secret", "/a%2F..%2Fsecret", "/%2e%2e%2fsecret"]) {
				const status = await rawGet(`/api/plugins/p1/hooks${suffix}`);
				expect(status, suffix).toBe(suffix === "/secret" ? 200 : 404);
			}
		} finally {
			await new Promise<void>((r) => server.close(() => r()));
		}
	});
});

describe("PluginHost facade hardening", () => {
	it("propagates hook validation errors synchronously from host.http.handle", () => {
		const deps = makeDeps();
		const inst = new PluginInstance("harden-test", 1);
		const host = createPluginHostFacade(makeManifest(["http"]), inst, deps);
		expect(host.http).toBeDefined();
		expect(() => host.http!.handle("GET", "/a/../b", () => ({}))).toThrow();
		expect(() => host.http!.handle("BAD METHOD", "/a", () => ({}))).toThrow();
		inst.onDispose(deps.hooks.disposeAll);
	});

	it("throws clear error on circular / BigInt event payloads instead of crashing serialization", () => {
		const deps = makeDeps();
		const inst = new PluginInstance("harden-test", 1);
		const host = createPluginHostFacade(makeManifest(["events"]), inst, deps);
		const circular: Record<string, unknown> = {};
		circular.self = circular;
		expect(() => host.events!.emit("custom", circular)).toThrow(/JSON-serializable/);
		expect(() => host.events!.emit("custom", { n: 1n })).toThrow(/JSON-serializable/);
		host.events!.emit("custom", { ok: [1, 2] });
		expect(deps.published).toHaveLength(1);
		expect(host.events!.on("chat:turn_end", () => {})).toBeTypeOf("function");
	});

	it("mounts only permitted domains on host", () => {
		const domains = ["tools", "prompt", "http", "storage", "events"] as const;
		const all: PluginPermission[] = [...domains];
		const full = createPluginHostFacade(makeManifest(all), new PluginInstance("harden-test", 1), makeDeps());
		for (const domain of domains) expect(full[domain]).toBeDefined();
		const bare = createPluginHostFacade(makeManifest([]), new PluginInstance("harden-test", 1), makeDeps());
		for (const domain of domains) expect(domain in bare).toBe(false);
		// ui:* 权限在服务端 PluginHost 上无对应域
		const uiOnly = createPluginHostFacade(makeManifest(["ui:slots", "ui:commands", "ui:notify"]), new PluginInstance("harden-test", 1), makeDeps());
		for (const domain of domains) expect(domain in uiOnly).toBe(false);
	});
});
