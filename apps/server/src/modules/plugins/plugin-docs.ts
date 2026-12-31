import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getSeaApi } from "../../runtime-sea.js";

const DOC_ASSET_KEY = "docs/plugin-development.md";

/**
 * 读取完整的插件开发手册：
 * 1. 在线/安装版（Node SEA 单文件二进制）：直接内嵌在二进制 SEA asset 中，随时可读取（无外部文件依赖）；
 * 2. 源码/npm 安装：读取仓库根 `docs/plugin-development.md`；
 * 3. 均不可读时回退到精简摘要。
 */
export function readPluginDevelopmentGuide(): string {
	// SEA：优先从二进制内嵌资源读取
	try {
		const sea = getSeaApi();
		if (sea) {
			try {
				const embedded = sea.getAsset(DOC_ASSET_KEY, "utf8");
				if (embedded && embedded.length > 500) return embedded;
			} catch {
				// 旧版本二进制未打包该资源，尝试 dataDir/runtime 下释放的文件
			}
		}
	} catch {
		// ignore
	}

	try {
		const here = dirname(fileURLToPath(import.meta.url));
		// apps/server/src/modules/plugins -> 仓库根为向上 5 级；apps/server/dist 等布局做候选探测
		const candidates = [
			join(here, "..", "..", "..", "..", "..", "docs", "plugin-development.md"),
			join(here, "..", "..", "..", "..", "docs", "plugin-development.md"),
			join(process.cwd(), "docs", "plugin-development.md"),
		];
		for (const p of candidates) {
			if (existsSync(p)) {
				const content = readFileSync(p, "utf8");
				if (content.length > 500) return content;
			}
		}
	} catch {
		// ignore
	}
	return PLUGIN_DOC_FALLBACK;
}

const PLUGIN_DOC_FALLBACK = `# Moor Plugin Development Guide (Summary)
Write plain JavaScript ESM (server.mjs and/or client.mjs) + manifest.json in a folder named <id>.
Export default { activate(host) { ... } } (or function activate(host)). Avoid TypeScript syntax and external npm imports in server.mjs/client.mjs.

DOCUMENTATION RULE (MANDATORY): Whenever a plugin changes (code, permissions, tools, routes, slots, config, storage), ALWAYS update its README.md in the SAME iteration (include it in write_code / PUT files). Bump manifest.version when public contracts change.

Manifest: { id (kebab-case, == folder name), name, version, permissions: [...], nodeModules?: ["node:fs"], contributes?: { tools: [{name, description, readOnly?, exposure?}], dynamicTools?: boolean, commands: [...], slots: [{slot, align?}], hooks: [...], services: [...] } }.

Platform 2.0 extra permissions/domains:
- "sessions": host.sessions.create/submit(id,text,{wait:true})/steer/cancel/wait/history/delete
- "models": host.models.complete({prompt,system,model,jsonSchema})/completeJson/stream/list
- "jobs": host.jobs.schedule({name,cron|intervalMs|delayMs,overlap,timeoutMs,retry}, handler) -> persistent jobs with timeout/retry/history
- "secrets": host.secrets.set/get/delete/list + request({secretKey,url,allowedHosts}) (AES-256-GCM encrypted + credential proxy)
- "blobs": host.blobs.put/get/stat/list/delete (content-addressed binary storage)
- "data": host.data.put/get/delete/query/count/export/import/migrate (SQLite document collections)
- "policy": host.policy.addRule({effect:'allow'|'deny'|'ask',tools,argsMatch}), autoEnforce() (also needs 'pipeline'), audit/redact/requestApproval
- "telemetry": host.telemetry.inc/gauge/observe/health/snapshot; runtime introspect includes telemetry & diagnostics export at /api/plugins/runtime/diagnostics
Also: host.tools.registerDynamic (needs contributes.dynamicTools:true), host.events.durable (persistent outbox with retry/dead-letter/replay), host.services.capabilities (schema+version+health routing), host.services.wrap lazy decorators, HTTP binary (req.rawBody) & SSE ({ sse: (writer) => ... }) responses, client host.http.fetch and host.ui.modal/confirm. Undeclared sensitive node:* imports must be declared in manifest.nodeModules. Permission escalation on reinstall returns 409 PERMISSION_ESCALATION unless allowPermissionChange:true.

Permissions -> host domains:
- "tools": host.tools.register({ name, description, parameters, execute(args, {signal}) }) -> full name plugin__<id>__<name>
- "prompt": host.prompt.addSlot(id, (ctx)=>string, { priority })
- "http": host.http.handle(method, path, fn) or host.http.route(method, '/items/:id', fn) at /api/plugins/<id>/hooks/...; handler returns { status?, body, headers? } (body is what client receives).
- "storage": host.storage.get/set/delete(key) (persistent KV)
- "events": host.events.on(source, cb) / host.events.emit(type, payload) to client
- "pipeline": host.pipeline.on(point, (value, ctx) => newValue, { priority }), .bail(point, val => undefined | result), .around(point, async (val, next, ctx) => ...) over:
  prompt:compose, context:messages, turn:input, model:request, model:response, tool:after_exec,
  tool:before_exec (bail), submit:before (bail {reject:true, reason}), turn:before_prompt (bail {blocked:true, reason}),
  turn:before_step (bail {stop:true, reason}), compaction:before, compaction:before_exec (bail {cancel:true}),
  transcript:append ({sessionId, message}), ws:publish (SYNC ONLY; return event or null to drop).
- "features": host.builtins.wrap(toolName|'*', async (call, next) => next(newArgs), {priority}), overrideTool(name, def) (auto-restores on disable), disable([...]), patchProfile({disable, insert, replace}).
- "services": host.services.provide(name, obj), wrap(name, orig => ({...})), get(name), call(name, method, ...args).
- "fs:plugins": host.pluginStudio.writeFiles(pluginId, { "server.mjs": "..." }).

Client.mjs (browser-only ESM, no Node APIs):
- "ui:slots": host.slots.mount({ slot, id, align?, order?, mount(el){ ... return cleanup; } }) for slots: topbar.primary, topbar.menu, bottombar, composer.actions, rightpanel.tabs, file.preview.toolbar, message.actions, leftpanel.sections, contextmenu.file, contextmenu.message, chat.empty, sidebar.header, sidebar.footer, modal.overlay, global.overlay, settings.panel.
- "ui:commands": host.commands.registerSlash({ name, description, run({args}) }), registerMention, register/invoke (cross-plugin command bus).
- "ui:notify": host.ui.notify(msg, level), injectStyle(css), overlay(mountFn).
- "ui:pipeline": host.pipeline.on('prompt:submit', ({text, conversationId, delivery}) => ({text, ...}) or text:'' to block); 'ws:inbound' (sync).

Lifecycle rules: all register calls return idempotent dispose; return undefined from waterfall to keep value; priority smaller runs first (around: larger priority wraps outer). All effects auto-cleaned on disable/reload.

Install from URL/archive: POST /api/plugins/install with { url: 'https://github.com/owner/repo' } or { sourcePath: '/path/to/plugin.zip' } (or .tar.gz / local dir); installs and enables by default ({ enable: false } to keep disabled).
`;

export const PLUGIN_DOC_PATH_HINT = "Read full guide via `manage_plugin({ action: 'docs' })` or `GET /api/plugins/docs/guide` (works on installed SEA binaries too).";
