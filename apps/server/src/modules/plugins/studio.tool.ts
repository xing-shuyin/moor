import { rm } from "node:fs/promises";
import { resolve } from "node:path";
import type { PluginDef } from "@app/engine";
import { textResult } from "@app/engine";
import type { PluginManager } from "./manager.js";

export interface PluginStudioOptions {
	manager: PluginManager;
	pluginsDir: string;
}

export const PLUGIN_STUDIO_GUIDELINE = [
	"You can create live UI/tool plugins for Keel dynamically (DeepSeek-Harness style) WITHOUT compiling, bundling, or refreshing the page.",
	"When the user asks to create/add a widget, mini-app, dashboard or panel on the page, write PLAIN JavaScript files (NO TypeScript type syntax, NO npm imports, NO esbuild) with the `write` tool into a temp folder (e.g. <cwd>/.tmp/plugins/<id>/):",
	"  1) manifest.json: {\"id\":\"<id>\",\"name\":\"标题\",\"version\":\"1.0.0\",\"description\":\"...\",\"permissions\":[\"http\",\"storage\",\"ui:slots\",\"ui:notify\"],\"contributes\":{\"slots\":[{\"slot\":\"topbar.primary\",\"align\":\"end\",\"title\":\"标题\"}]}}",
	"  2) server.mjs (only needed for server logic/storage/tools): export default { activate(host) { host.http?.handle('GET','/hello',()=>({body:{ok:true}})); } }",
	"  3) client.mjs: export default { activate(host) { host.slots?.mount({ slot: 'topbar.primary', id: 'btn', align: 'end', title: '标题', mount(el) { /* create a button in el; on click append a floating panel/drawer directly to document.body with native DOM + inline CSS */ return () => { /* remove button and panel */ }; } }); } }",
	"Rules for client.mjs:",
	"- Pure browser ESM JS (default export object { activate(host) }). Use document.createElement / innerHTML and plain CSS injected via a <style> tag (clean it up in the mount cleanup function).",
	"- Recommended UI pattern: a small button mounted into slot 'topbar.primary' or 'bottombar', which toggles a floating card/modal/drawer appended to document.body (position:fixed; z-index:9999). This works immediately without touching host layout and cleans up on plugin disable/reload.",
	"- Server HTTP hooks are called from client via fetch('/api/plugins/<id>/hooks/<path>', { method, headers:{'content-type':'application/json'}, body: JSON.stringify(...) }); on server register them with host.http.handle('GET'|'POST', '/<path>', (req) => ({ body: {...} })). req.body and req.query are available.",
	"- host.storage.get('key')/set('key',val) persist server-side JSON. host.events.emit('evt', data) on server pushes to client host.events.on('evt', cb).",
	"- Always return a cleanup function from mount(el) (or host.effect(...)) that removes created DOM/timers.",
	"Then call manage_plugin({ action: 'install', sourcePath: '<absolute folder>' }) to hot-install. On user follow-up feedback, edit the same files with `edit`/`write` and call manage_plugin({ action: 'install', sourcePath }) again — it hot-replaces in place. Use action 'remove' with id to uninstall.",
].join("\n");

export function createPluginStudioPluginDef(opts: PluginStudioOptions): PluginDef {
	return {
		id: "core:plugin-studio",
		description: "Hot-install and manage pure-JS Keel plugins created on the fly by the agent",
		requires: ["tools"],
		apply: (ctx) => {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "manage_plugin",
					namespace: "core",
					capabilities: ["fs:write"],
					defaultExposure: "direct",
					promptGuideline: PLUGIN_STUDIO_GUIDELINE,
					description:
						"Hot-install/reload/uninstall a self-contained JS plugin folder (manifest.json + optional server.mjs/client.mjs). Changes take effect immediately without page refresh.",
					parameters: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["install", "enable", "disable", "remove", "list"] },
							sourcePath: { type: "string", description: "Absolute path to the folder containing manifest.json (for action=install)" },
							id: { type: "string", description: "Plugin id (for enable/disable/remove/list)" },
						},
						required: ["action"],
						additionalProperties: false,
					},
					async execute(args) {
						try {
							const action = String(args.action || "");
							if (action === "list") {
								const infos = await opts.manager.list();
								return textResult(
									JSON.stringify(infos.map((p) => ({ id: p.id, name: p.manifest?.name, status: p.status, enabled: p.enabled, tools: p.tools })), null, 2),
								);
							}
							if (action === "install") {
								const sourcePath = String(args.sourcePath || "").trim();
								if (!sourcePath) return textResult("install 需要提供 sourcePath（插件目录绝对路径）", true);
								// 先读 manifest 拿 id
								const { readFile } = await import("node:fs/promises");
								const rawManifest = JSON.parse(await readFile(resolve(sourcePath, "manifest.json"), "utf8"));
								const id = String(rawManifest?.id || "");
								if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(id)) return textResult(`插件 id 不合法：${id}`, true);

								const existing = (await opts.manager.list()).find((p) => p.id === id);
								if (existing?.enabled) await opts.manager.disable(id);
								if (existing) await rm(resolve(opts.pluginsDir, id), { recursive: true, force: true });
								await opts.manager.installFromDir(sourcePath);
								const infos = await opts.manager.enable(id);
								const info = infos.find((p) => p.id === id);
								if (info?.status !== "active") {
									return textResult(`插件已复制但启用失败：${info?.error || info?.status || "未知错误"}`, true);
								}
								return textResult(
									`插件「${rawManifest.name || id}」(${id}) 已实时挂载生效（epoch=${info.epoch}），无需刷新页面。工具：${info.tools.join(", ") || "无"}。`,
								);
							}

							const id = String(args.id || "").trim();
							if (!id) return textResult(`${action} 需要提供 id`, true);
							if (action === "enable") {
								await opts.manager.enable(id);
								return textResult(`插件 ${id} 已启用。`);
							}
							if (action === "disable") {
								await opts.manager.disable(id);
								return textResult(`插件 ${id} 已停用。`);
							}
							if (action === "remove") {
								await opts.manager.remove(id);
								return textResult(`插件 ${id} 已删除卸载，界面上对应组件已即时移除。`);
							}
							return textResult(`未知 action：${action}`, true);
						} catch (err) {
							return textResult(`manage_plugin 失败：${(err as Error)?.message || String(err)}`, true);
						}
					},
				}),
			);
		},
	};
}
