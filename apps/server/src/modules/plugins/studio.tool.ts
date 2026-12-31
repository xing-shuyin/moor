import { mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import type { PluginDef } from "@app/engine";
import { textResult } from "@app/engine";
import type { PluginManager } from "./manager.js";
import { PLUGIN_DEV_SYSTEM_PROMPT } from "../prompts/plugin-dev-prompt.js";
import { PLUGIN_DOC_PATH_HINT, readPluginDevelopmentGuide } from "./plugin-docs.js";
import { resolveInstallSource, validateExtractedPlugin } from "./archive-install.js";

export interface PluginStudioOptions {
	manager: PluginManager;
	pluginsDir: string;
}

/**
 * manage_plugin 的 promptGuideline：与内置「插件开发（Plugin Dev）」提示词模板同源派生，
 * 使普通对话中的 Agent 也具备关键契约与在线打包意识（完整手册按需 action="docs" 读取，避免每轮塞满上下文）。
 */
export const PLUGIN_STUDIO_GUIDELINE = [
	"You can create, hot-modify, stack and package live Moor plugins (Omni Plugin System) in plain JavaScript WITHOUT compiling, bundling, or refreshing the page.",
	PLUGIN_DOC_PATH_HINT,
	`${PLUGIN_DEV_SYSTEM_PROMPT.split("# Core Contracts Cheatsheet")[0]!}`,
	"Quick capabilities (see action='docs' for full signatures & slot list):",
	"- Plain JS ESM only in server.mjs/client.mjs (NO TypeScript syntax, NO bare npm imports). manifest.json needs id (kebab-case == folder), name, version, permissions; contributes.tools/commands/slots whitelists apply. Platform 2.0 domains: sessions/models/jobs/secrets/blobs/data/policy/telemetry; sensitive node:* imports need manifest.nodeModules.",
	"- MANDATORY DOC SYNC: whenever a plugin changes (code, permissions, tools, routes, slots, config), ALWAYS update its README.md in the same write_code / PUT files call and bump manifest.version for contract changes.",
	"- pipeline: host.pipeline.on('model:request'|'prompt:compose'|'context:messages'|'tool:after_exec', (value)=>newValue, {priority}); bail('submit:before' -> {reject:true,reason}, 'tool:before_exec' -> {allow:false,reason}); around('ws:publish', ...) (ws:publish sync waterfall return null to drop).",
	"- features: host.builtins.wrap('bash'|'*', async(call,next)=>next(newArgs)), overrideTool(name, def), disable([...]), patchProfile({disable,insert}).",
	"- services: host.services.provide/wrap/get/call to stack plugins. manifest.dependencies for auto-cascade enable/disable.",
	"- http: host.http.handle('GET','/x',fn) & host.http.route('GET','/u/:id',fn) return { body: {...} }. http.middleware requires 'pipeline' too.",
	"- client.mjs: ui:slots (all slots incl message.actions/leftpanel.sections/contextmenu.*/global.overlay; return cleanup from mount), ui:commands, ui:notify (notify/injectStyle/overlay), ui:pipeline ('prompt:submit').",
	"Actions: install (sourcePath = local dir, local .zip/.tar.gz OR http(s) archive/GitHub URL; pass url for URLs), enable, disable, reload, remove, list, write_code (id + files map, auto-reload & auto-rollback), hot_patch / clear_hot_patches (in-memory), introspect, docs (full embedded manual).",
].join("\n");

function existingOrUndefined(opts: PluginStudioOptions, id: string): unknown {
	return opts.manager.listInfos().find((p) => p.id === id);
}

export function createPluginStudioPluginDef(opts: PluginStudioOptions): PluginDef {
	return {
		id: "core:plugin-studio",
		description: "Hot-install (dir/archive/URL), live-edit source files (write_code), apply hot patches (hot_patch) and read the full plugin manual for Moor plugins",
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
						"Install (dir, zip/tar.gz archive, or online GitHub/URL), hot-reload, write_code, hot_patch, or read full embedded plugin development docs (action='docs'). Changes take effect immediately without page refresh.",
					parameters: {
						type: "object",
						properties: {
							action: {
								type: "string",
								enum: ["install", "enable", "disable", "reload", "remove", "list", "write_code", "hot_patch", "clear_hot_patches", "introspect", "docs", "package"],
							},
							sourcePath: { type: "string", description: "Local directory, .zip/.tar.gz archive path, or http(s) URL (for action=install)" },
							url: { type: "string", description: "Online plugin package URL or GitHub repository URL (for action=install)" },
							enable: { type: "boolean", description: "action=install: enable right after install (default true for URL/archive, false for plain folder unless true)" },
							allowPermissionChange: { type: "boolean", description: "action=install: confirm granting expanded permissions on plugin upgrade (pass true ONLY after the user explicitly approves the new permissions)" },
							id: { type: "string", description: "Plugin id" },
							files: {
								type: "object",
								description: "action=write_code: map of relative file name (e.g. server.mjs) to plain JS file content",
							},
							patches: {
								type: "array",
								description: "action=hot_patch: [{ point, code, kind?: 'waterfall'|'bail'|'around', priority? }] where code is JS async function body receiving (value, next, ctx)",
								items: {
									type: "object",
									properties: {
										point: { type: "string" },
										code: { type: "string" },
										kind: { type: "string", enum: ["waterfall", "bail", "around"] },
										priority: { type: "number" },
									},
									required: ["point", "code"],
								},
							},
							outputDir: { type: "string", description: "action=package: output directory for the distributable .zip package (defaults to OS temp dir)" },
						},
						required: ["action"],
						additionalProperties: false,
					},
					async execute(args) {
						try {
							const action = String(args.action || "");
							if (action === "docs") {
								return textResult(readPluginDevelopmentGuide());
							}
							if (action === "list") {
								const infos = await opts.manager.list();
								return textResult(
									JSON.stringify(infos.map((p) => ({ id: p.id, name: p.manifest?.name, status: p.status, enabled: p.enabled, tools: p.tools })), null, 2),
								);
							}
							if (action === "introspect") {
								const points: Record<string, number> = {};
								for (const p of opts.manager.pipeline.points()) points[p] = opts.manager.pipeline.count(p);
								const tel = await opts.manager.telemetry.globalSnapshot();
								return textResult(JSON.stringify({ pluginsDir: opts.manager.pluginsDir, points, services: opts.manager.services.list(), capabilities: opts.manager.capabilities.list(), telemetry: tel.plugins }, null, 2));
							}
							if (action === "install") {
								const sourcePath = String(args.url || args.sourcePath || "").trim();
								if (!sourcePath) return textResult("install 需要提供 sourcePath 或 url（本地目录/压缩包或在线 URL）", true);
								// URL / 压缩包：走完整解压+安装+启用流程
								if (/^https?:\/\//i.test(sourcePath) || /\.(zip|tar\.gz|tgz|tar)$/i.test(sourcePath)) {
									const resolved = await resolveInstallSource(sourcePath);
									try {
										const meta = await validateExtractedPlugin(resolved.sourceDir);
										const shouldEnable = args.enable !== false;
										const existing = opts.manager.listInfos().find((p) => p.id === meta.id);
										if (existing?.enabled) await opts.manager.disable(meta.id);
										try {
											await opts.manager.installFromDir(resolved.sourceDir, { allowPermissionChange: args.allowPermissionChange === true });
										} catch (err) {
											if ((err as { code?: string })?.code === "PERMISSION_ESCALATION") {
												return textResult(`覆盖升级需要确认权限扩大：${(err as { diff?: string[] }).diff?.join(", ")}。请先向用户说明新增权限并获得同意，再传 allowPermissionChange=true 重试。`, true);
											}
											throw err;
										}
										const infos = shouldEnable ? await opts.manager.enable(meta.id) : opts.manager.listInfos();
										const info = infos.find((p) => p.id === meta.id);
										if (shouldEnable && info?.status !== "active") {
											return textResult(`已从 ${sourcePath} 安装「${meta.name}」，但启用失败：${info?.error || info?.status}`, true);
										}
										return textResult(`已从${/^https?:/i.test(sourcePath) ? "在线链接" : "压缩包"}安装插件「${meta.name}」(${meta.id})${shouldEnable ? "并启用" : ""}（epoch=${info?.epoch}）。可用 action='introspect' 或调用其接口验证。`);
									} finally {
										await resolved.cleanup().catch(() => {});
									}
								}
								// 本地目录：保持源目录名与 manifest.id 一致的校验，复制安装
								const { readFile } = await import("node:fs/promises");
								const rawManifest = JSON.parse(await readFile(resolve(sourcePath, "manifest.json"), "utf8"));
								const id = String(rawManifest?.id || "");
								if (!/^[a-z0-9][a-z0-9-]{1,48}$/.test(id)) return textResult(`插件 id 不合法：${id}`, true);
								const wasEnabled = Boolean(opts.manager.listInfos().find((p) => p.id === id)?.enabled);
								const shouldEnable = args.enable === true || (args.enable === undefined && (!existingOrUndefined(opts, id) || wasEnabled));
								const existing = (await opts.manager.list()).find((p) => p.id === id);
								if (existing?.enabled) await opts.manager.disable(id);
								try {
									await opts.manager.installFromDir(sourcePath, { allowPermissionChange: args.allowPermissionChange === true });
								} catch (err) {
									if ((err as { code?: string })?.code === "PERMISSION_ESCALATION") {
										if (existing && wasEnabled) await opts.manager.enable(id).catch(() => {});
										return textResult(`覆盖升级需要确认权限扩大：${(err as { diff?: string[] }).diff?.join(", ")}。请先向用户说明新增权限并获得同意，再传 allowPermissionChange=true 重试。`, true);
									}
									throw err;
								}
								if (!shouldEnable) {
									return textResult(`插件 ${id} 已安装（未启用；传 enable:true 立即启用）。`);
								}
								const infos = await opts.manager.enable(id);
								const info = infos.find((p) => p.id === id);
								if (info?.status !== "active") {
									return textResult(`插件已复制但启用失败：${info?.error || info?.status || "未知错误"}`, true);
								}
								return textResult(
									`插件「${rawManifest.name || id}」(${id}) 已实时挂载生效（epoch=${info.epoch}），无需刷新页面。工具：${info.tools.join(", ") || "无"}。`,
								);
							}
							if (action === "package") {
								const id = String(args.id || "").trim();
								if (!id) return textResult("package 需要提供 id（已安装插件 id 或含插件目录的源路径）", true);
								const installedDir = resolve(opts.pluginsDir, id);
								const sourceDir = resolve(args.sourcePath ? String(args.sourcePath) : installedDir);
								const meta = await validateExtractedPlugin(sourceDir).catch(() => null);
								if (!meta) return textResult(`未在 ${sourceDir} 找到合法 manifest.json（先用 write_code 写好 server.mjs/client.mjs/manifest.json）`, true);
								const outBase = args.outputDir ? resolve(String(args.outputDir)) : tmpdir();
								await mkdir(outBase, { recursive: true });
								const outZip = join(outBase, `${meta.id}.zip`);
								// 纯 Node ZIP 打包：跨平台一致（无需系统 tar / zip 命令，安装版二进制同样可用）
								const { readdir, readFile } = await import("node:fs/promises");
								const { createZipBuffer } = await import("./archive-codec.js");
								const collected: Array<{ name: string; data: Buffer }> = [];
								const collect = async (dir: string, prefix: string): Promise<void> => {
									for (const e of await readdir(dir, { withFileTypes: true })) {
										if (e.name === "node_modules" || e.name.startsWith(".") || e.name.includes(".bak-") || e.name.endsWith(".zip")) continue;
										const full = join(dir, e.name);
										const rel = prefix ? `${prefix}/${e.name}` : e.name;
										if (e.isDirectory()) await collect(full, rel);
										else if (e.isFile()) collected.push({ name: rel, data: await readFile(full) });
									}
								};
								await collect(sourceDir, "");
								await (await import("node:fs/promises")).writeFile(outZip, createZipBuffer(collected));
								return textResult(`已打包插件「${meta.name}」(${meta.id}) 为可分发的压缩包：${outZip}（共 ${collected.length} 个文件，manifest.json 位于压缩包根目录）\n安装版用户可直接在「设置 → 插件」粘贴该压缩包路径或上传到 Release 后用在线 URL 一键安装。`);
							}

							const id = String(args.id || "").trim();
							if (!id) return textResult(`${action} 需要提供 id`, true);
							if (action === "write_code") {
								const files = args.files as Record<string, string> | undefined;
								if (!files || typeof files !== "object") return textResult("write_code 需要提供 files 对象", true);
								const infos = await opts.manager.writePluginFiles(id, files);
								const info = infos.find((p) => p.id === id);
								if (info?.status === "error") return textResult(`已写入但插件运行报错：${info.error}`, true);
								return textResult(`插件 ${id} 源码已更新并热重载（status=${info?.status}，epoch=${info?.epoch}），失败自动回滚已就绪。`);
							}
							if (action === "hot_patch") {
								const res = await opts.manager.applyHotPatch(id, (args.patches as Array<{ point: string; code: string; kind?: "waterfall" | "bail" | "around"; priority?: number }>) ?? []);
								return textResult(`已为插件 ${id} 热挂载 ${res.applied} 个管线补丁（立即生效，停用或 clear_hot_patches 后移除）。`);
							}
							if (action === "clear_hot_patches") {
								await opts.manager.clearHotPatches(id);
								return textResult(`已清除插件 ${id} 的在线热补丁。`);
							}
							if (action === "enable") {
								await opts.manager.enable(id);
								return textResult(`插件 ${id} 已启用。`);
							}
							if (action === "disable") {
								await opts.manager.disable(id);
								return textResult(`插件 ${id} 已停用。`);
							}
							if (action === "reload") {
								await opts.manager.reload(id);
								return textResult(`插件 ${id} 已热重载。`);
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
