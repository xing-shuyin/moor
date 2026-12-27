import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { AddressInfo } from "node:net";
import { createServer, type Server } from "node:http";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../../infra/events.js";
import { JsonFile } from "./json-file.js";
import { PluginManager } from "./manager.js";
import { registerPluginRoutes } from "./routes.js";
import { PluginStorage } from "./storage.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!().catch(() => {});
});

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(path.join(tmpdir(), "app-storage-routes-test-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

async function createPluginSource(root: string, name = "demo-plugin"): Promise<string> {
	const src = path.join(root, "source");
	await mkdir(src, { recursive: true });
	await writeFile(
		path.join(src, "manifest.json"),
		JSON.stringify({ id: name, name, version: "1.0.0", permissions: [] }),
	);
	return src;
}

async function startServer(manager: PluginManager): Promise<string> {
	const app = express();
	app.use(express.json());
	registerPluginRoutes(app, manager);
	const server: Server = createServer(app);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	cleanups.push(() => new Promise((resolve) => server.close(() => resolve())));
	return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("PluginStorage.clear", () => {
	it("removes store.json and tmp files, drops cached JsonFile, and allows fresh writes", async () => {
		const root = await tempDir();
		const storage = new PluginStorage(path.join(root, "plugin-data"), (p, fb) => new JsonFile(p, fb));
		await storage.set("demo-plugin", "key", "value");
		expect(await storage.get("demo-plugin", "key")).toBe("value");

		// 预置一个残留的临时文件，验证 clear 一并清理
		const pluginDataDir = path.join(root, "plugin-data", "demo-plugin");
		await writeFile(path.join(pluginDataDir, "store.json.999.999.tmp"), "{}");

		await storage.clear("demo-plugin");
		expect(existsSync(path.join(pluginDataDir, "store.json"))).toBe(false);
		expect(existsSync(path.join(pluginDataDir, "store.json.999.999.tmp"))).toBe(false);
		expect(await storage.get("demo-plugin", "key")).toBeUndefined();

		// 再次写入不会读到旧 JsonFile 内存缓存
		await storage.set("demo-plugin", "next", 1);
		const reloaded = new PluginStorage(path.join(root, "plugin-data"), (p, fb) => new JsonFile(p, fb));
		expect(await reloaded.get("demo-plugin", "key")).toBeUndefined();
		expect(await reloaded.get("demo-plugin", "next")).toBe(1);
	});
});

describe("/api/plugins/:id/data/clear & install/remove safety", () => {
	it("rejects cross-origin, rejects active plugin with 409, and clears after disable persistently", async () => {
		const root = await tempDir();
		const dataDir = path.join(root, "data");
		const manager = new PluginManager({
			dataDir,
			eventBus: new EventBus(),
			logger: { info() {}, warn() {}, error() {} } as never,
		});
		await manager.installFromDir(await createPluginSource(root));
		await manager.enable("demo-plugin");
		await manager.storage.set("demo-plugin", "token", "keep-or-clear");

		const base = await startServer(manager);
		// 跨源拒绝
		const cross = await fetch(`${base}/api/plugins/demo-plugin/data/clear`, {
			method: "POST",
			headers: { Origin: "https://evil.example" },
		});
		expect(cross.status).toBe(403);
		// 活跃状态拒绝 409
		const activeRes = await fetch(`${base}/api/plugins/demo-plugin/data/clear`, { method: "POST" });
		expect(activeRes.status).toBe(409);
		expect(await activeRes.json()).toEqual({ error: "Disable the plugin before clearing its data" });
		expect(await manager.storage.get("demo-plugin", "token")).toBe("keep-or-clear");

		// 停用后清空成功并返回 listInfos
		await manager.disable("demo-plugin");
		const clearRes = await fetch(`${base}/api/plugins/demo-plugin/data/clear`, { method: "POST" });
		expect(clearRes.status).toBe(200);
		const infos = (await clearRes.json()) as Array<{ id: string; status: string }>;
		expect(infos.find((p) => p.id === "demo-plugin")?.status).toBe("disabled");
		expect(await manager.storage.get("demo-plugin", "token")).toBeUndefined();

		// 重启后仍是停用状态，数据也未复活
		const manager2 = new PluginManager({
			dataDir,
			eventBus: new EventBus(),
			logger: { info() {}, warn() {}, error() {} } as never,
		});
		await manager2.scan();
		expect(manager2.listInfos().find((p) => p.id === "demo-plugin")?.status).toBe("disabled");
		expect(await manager2.storage.get("demo-plugin", "token")).toBeUndefined();
	});

	it("installFromDir rejects sources inside pluginsDir or containing target", async () => {
		const root = await tempDir();
		const manager = new PluginManager({
			dataDir: path.join(root, "data"),
			eventBus: new EventBus(),
			logger: { info() {}, warn() {}, error() {} } as never,
		});
		const pluginsDir = manager.pluginsDir;

		const insideSrc = await createPluginSource(path.join(pluginsDir, "inner"), "inner-src");
		await expect(manager.installFromDir(insideSrc)).rejects.toThrow("Install source must be outside pluginsDir");

		// sourceDir 包含 target（sourceDir 为 pluginsDir 父目录等）
		const outerSrc = await createPluginSource(root, "outer-plugin");
		expect(path.resolve(pluginsDir).startsWith(path.resolve(path.dirname(outerSrc)))).toBe(true);
		await expect(manager.installFromDir(root)).rejects.toThrow();
	});

	it("remove clears persisted enabled state on restart but keeps plugin KV data", async () => {
		const root = await tempDir();
		const dataDir = path.join(root, "data");
		const manager = new PluginManager({
			dataDir,
			eventBus: new EventBus(),
			logger: { info() {}, warn() {}, error() {} } as never,
		});
		await manager.installFromDir(await createPluginSource(root));
		await manager.enable("demo-plugin");
		await manager.storage.set("demo-plugin", "persisted", 42);

		await manager.remove("demo-plugin");
		const manager2 = new PluginManager({
			dataDir,
			eventBus: new EventBus(),
			logger: { info() {}, warn() {}, error() {} } as never,
		});
		await manager2.init();
		expect(manager2.listInfos().find((p) => p.id === "demo-plugin")).toBeUndefined();
		expect(await manager2.storage.get("demo-plugin", "persisted")).toBe(42);
	});
});
