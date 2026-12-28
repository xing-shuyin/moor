import { mkdtemp, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../../infra/events.js";
import { PluginManager } from "./manager.js";
import { createPluginStudioPluginDef, PLUGIN_STUDIO_GUIDELINE } from "./studio.tool.js";

const roots: string[] = [];
async function makeTemp() {
	const dir = await mkdtemp(join(tmpdir(), "moor-studio-test-"));
	roots.push(dir);
	return dir;
}
afterEach(async () => {
	while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }).catch(() => {});
});

describe("manage_plugin（纯 JS 免编译动态插件）", () => {
	it("热装纯手写 JS 插件、热更新覆盖、卸载删除全流程", async () => {
		const dataDir = await makeTemp();
		const srcDir = await makeTemp();
		const bus = new EventBus();
		const mgr = new PluginManager({ dataDir, eventBus: bus });
		await mgr.init();
		const def = createPluginStudioPluginDef({ manager: mgr, pluginsDir: join(dataDir, "plugins") });
		let toolDef: any;
		def.apply({
			get: () => ({ register: (t: any) => { toolDef = t; return () => {}; } }),
			effect: (fn: () => void) => fn(),
		} as any);
		expect(toolDef?.name).toBe("manage_plugin");
		expect(PLUGIN_STUDIO_GUIDELINE).toContain("WITHOUT compiling");

		const pluginDir = join(srcDir, "hello-live");
		await mkdir(pluginDir, { recursive: true });
		const writePlugin = async (label: string) => {
			await writeFile(join(pluginDir, "manifest.json"), JSON.stringify({
				id: "hello-live",
				name: "Hello Live",
				version: "1.0.0",
				permissions: ["http", "ui:slots"],
				contributes: { slots: [{ slot: "topbar.primary", title: label }] },
			}));
			await writeFile(join(pluginDir, "server.mjs"), `export default { activate(host) { host.http?.handle('GET', '/ping', () => ({ body: { msg: ${JSON.stringify(label)} } })); } };`);
			await writeFile(join(pluginDir, "client.mjs"), `export default { activate() {} };`);
		};
		await writePlugin("v1");
		const r1 = await toolDef.execute({ action: "install", sourcePath: pluginDir });
		expect(r1.isError).toBeFalsy();
		expect(JSON.stringify(r1.content)).toContain("hello-live");

		const ping1 = mgr.hooks.find("hello-live", "GET", "/ping");
		const res1 = await ping1!({ method: "GET", path: "/ping", query: {}, body: undefined, headers: {} });
		expect((res1.body as any).msg).toBe("v1");

		// 修改源码后再次 install：热替换
		await writePlugin("v2");
		const r2 = await toolDef.execute({ action: "install", sourcePath: pluginDir });
		expect(r2.isError).toBeFalsy();
		const ping2 = mgr.hooks.find("hello-live", "GET", "/ping");
		const res2 = await ping2!({ method: "GET", path: "/ping", query: {}, body: undefined, headers: {} });
		expect((res2.body as any).msg).toBe("v2");

		const rRemove = await toolDef.execute({ action: "remove", id: "hello-live" });
		expect(rRemove.isError).toBeFalsy();
		expect((await mgr.list()).find((p) => p.id === "hello-live")).toBeUndefined();
		void readFile;
	});
});
