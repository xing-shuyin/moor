import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../../infra/events.js";
import { PluginManager } from "./manager.js";
import { SessionBridge, externalToolFullName } from "./bridges/session.bridge.js";
import type { PluginManifest } from "@app/protocol";

const manifest: PluginManifest = {
	id: "life",
	name: "life",
	version: "1.0.0",
	permissions: ["tools"],
	contributes: { tools: [{ name: "hang", description: "hang" }] },
};

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((r) => rm(r, { recursive: true, force: true })));
});

async function setup(code: string, opts: { activateTimeoutMs?: number } = {}) {
	const root = await mkdtemp(join(tmpdir(), "keel-plugin-life-"));
	roots.push(root);
	const dataDir = join(root, "data");
	const dir = join(dataDir, "plugins", "life");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
	await writeFile(join(dir, "server.mjs"), code);
	const manager = new PluginManager({
		dataDir,
		eventBus: new EventBus(),
		activateTimeoutMs: opts.activateTimeoutMs,
	});
	return { manager, dataDir, dir };
}

describe("plugin lifecycle", () => {
	it("重启 init 恢复启用并激活", async () => {
		const { manager, dataDir, dir } = await setup(
			`export default { async activate(host) { host.tools.register({ name: "hang", description: "hang", execute: async () => "ok" }); } };`,
		);
		await manager.init();
		await manager.enable("life");
		expect(manager.list().find((p) => p.id === "life")?.status).toBe("active");
		await manager.disposeAll();

		const restarted = new PluginManager({ dataDir, eventBus: new EventBus() });
		await restarted.init();
		const rec = restarted.list().find((p) => p.id === "life");
		expect(rec?.enabled).toBe(true);
		expect(rec?.status).toBe("active");

		// scan() 在目录外部变更时不应误关已启用插件
		await writeFile(join(dir, "server.mjs"), `export default { async activate(host) { host.tools.register({ name: "hang", description: "hang", execute: async () => "ok2" }); } };`);
		await restarted.scan();
		expect(restarted.list().find((p) => p.id === "life")?.status).toBe("active");
		await restarted.disposeAll();
	});

	it("activate 超时不残留实例与 hooks", async () => {
		const { manager } = await setup(
			`export default { async activate() { await new Promise(() => {}); } };`,
			{ activateTimeoutMs: 50 },
		);
		await manager.init();
		await manager.enable("life");
		const rec = manager.list().find((p) => p.id === "life");
		expect(rec?.status).toBe("error");
		expect(rec?.error).toMatch(/timed out/);
		await manager.disposeAll();
	});

	it("SessionBridge 工具执行在插件 dispose 时尽快中断", async () => {
		const bridge = new SessionBridge();
		const registered = new Map<string, { execute: (args: Record<string, unknown>) => Promise<{ isError?: boolean }> }>();
		bridge.attach({
			register: (def: { name: string }) => {
				registered.set(def.name, def as never);
				return () => registered.delete(def.name);
			},
		} as never);
		const ctrl = new AbortController();
		let closed = false;
		bridge.registerTool(
			"life",
			{
				name: "hang",
				description: "hang",
				execute: () => new Promise(() => {}),
			} as never,
			manifest,
			{ signal: ctrl.signal, isClosed: () => closed },
		);
		const fn = registered.get(externalToolFullName("life", "hang"))!;
		expect(fn).toBeDefined();
		const pending = (fn.execute as (args: unknown, ctx: unknown) => Promise<{ isError?: boolean }>)({}, {});
		closed = true;
		ctrl.abort(new Error("plugin disposed"));
		const res = await pending;
		expect(res.isError).toBe(true);
		bridge.disposePlugin("life");
		expect(registered.size).toBe(0);
	});
});
