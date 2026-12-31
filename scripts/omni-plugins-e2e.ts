/**
 * Omni 全流程插件系统「真机全面全流程」E2E：
 * - 独立进程真实服务端（`apps/server/src/main.ts` CLI + tsx）+ 协议级假模型网关（真 HTTP/SSE）
 *   + 可执行 magpie 替身（让独立进程的 `MagpieService.ensureReady/locate/probe` 全部走真实生产代码路径）
 *   + 真实 Chrome（CDP Input 域真实点击、键盘输入、Enter 发送、右键菜单、Esc 关闭）。
 *
 * 覆盖矩阵（42 项断言）：
 *  A. 插件叠插件与服务总线：强依赖拓扑、级联停用、自动恢复、服务装饰链叠放
 *  B. 引擎全流程钩子：prompt:compose / context:messages / model:request / model:response /
 *     tool:before_exec / tool:after_exec / submit:before / compaction:before_exec / 会话事件
 *  C. 系统内置功能插件化：builtins.wrap 包装 bash 参数与结果、builtins.overrideTool 替换 bash、
 *     builtins.disable 即时禁用/恢复内置 read 工具、builtins.patchProfile 禁用引擎工具插件
 *  D. 源码热改与热补丁：API 在线写文件热重载、管理 UI 文本框真实键盘改代码并热重载、
 *     坏语法自动回滚、模型调用 manage_plugin 工具注入 hot_patch 并立即作用于后续回合
 *  E. HTTP/WS 边界：:param 动态路由、可热摘除 Express 中间件、ws:publish 丢弃指定事件
 *  F. 前端真浏览器：12+ UI 插槽实际挂载（顶栏/底栏/输入框工具/消息操作/左侧栏/空态/侧栏头尾/
 *     右键菜单/设置页/模态/全局浮层）、跨插件命令总线、overlay 浮层、前端 prompt:submit 拦截、
 *     停用插件无需刷新全部热回收
 *
 * 运行：npm run test:e2e:omni-plugins （或 npx tsx scripts/omni-plugins-e2e.ts）
 */
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runE2E, assert } from "./e2e-kit/index.js";
import { startStubMagpie } from "./e2e-magpie-stub.js";

const COMPOSER = { selector: '.composer-editor[role="textbox"]' } as const;

interface PluginSpec {
	id: string;
	manifest: Record<string, unknown>;
	server?: string;
	client?: string;
}

function buildPlugins(): PluginSpec[] {
	return [
		{
			id: "omni-base",
			manifest: {
				id: "omni-base",
				name: "Omni Base",
				version: "1.0.0",
				permissions: ["pipeline", "services", "features"],
			},
			server: `export default {
				async activate(host) {
					let count = 0;
					host.services.provide("omni.counter", {
						inc(n) { count += n; return count; },
						get() { return count; },
					});
					host.pipeline.on("prompt:compose", (v) => ({ ...v, systemPrompt: v.systemPrompt + "\\n[BASE_PROMPT_COMPOSE]" }));
					host.pipeline.on("model:request", (v) => ({ ...v, systemPrompt: v.systemPrompt + "\\n[BASE_MODEL_REQ]" }));
					host.pipeline.on("context:messages", (v) => ({
						...v,
						messages: [...v.messages, { role: "user", content: "[BASE_CONTEXT_INJECT]", timestamp: Date.now() }],
					}));
					host.pipeline.on("tool:after_exec", (v) => {
						if (v.toolName !== "bash") return v;
						return {
							...v,
							result: { ...v.result, content: v.result.content.map((b) => b.type === "text" ? { ...b, text: b.text + "\\n[BASE_TOOL_AFTER]" } : b) },
						};
					});
					host.effect(() => { count = 0; });
				}
			};`,
		},
		{
			id: "omni-top",
			manifest: {
				id: "omni-top",
				name: "Omni Top",
				version: "1.0.0",
				dependencies: { "omni-base": ">=1.0.0" },
				permissions: ["pipeline", "services", "features"],
			},
			server: `export default {
				async activate(host) {
					// 叠在上游 omni-base 的服务之上做装饰
					host.services.wrap("omni.counter", (orig) => ({
						...orig,
						inc(n) { return orig.inc(n * 2); },
					}));

					host.pipeline.on("model:request", (v) => ({ ...v, systemPrompt: v.systemPrompt + "\\n[TOP_MODEL_REQ]" }));
					host.pipeline.bail("submit:before", (v) => {
						const text = typeof v.content === "string" ? v.content : JSON.stringify(v.content);
						return text.includes("BLOCK_BY_PLUGIN") ? { reject: true, reason: "OMNI_SUBMIT_VETO_ACTIVE" } : undefined;
					});
					host.pipeline.bail("compaction:before_exec", (v) => v.trigger === "manual" ? { cancel: true } : undefined);
					host.pipeline.on("model:response", (v) => {
						if (!v.message.content || v.message.stopReason === "tool_use") return v;
						return {
							...v,
							message: {
								...v.message,
								content: v.message.content.map((b, i) => b.type === "text" && i === v.message.content.length - 1
									? { ...b, text: b.text + "[TOP_RESP_TAG]" }
									: b),
							},
						};
					});
					host.builtins.wrap("bash", async (call, next) => {
						const original = String(call.args.command || "");
						const r = await next({ ...call.args, command: original + " && echo E2E_WRAP_BASH" });
						const text = (r.content || []).map((b) => b.text || "").join("");
						return { ...r, content: [{ type: "text", text: text + "\\n[TOP_WRAP_TAG]" }] };
					}, { priority: 50 });
				}
			};`,
		},
		{
			id: "omni-ui",
			manifest: {
				id: "omni-ui",
				name: "Omni UI",
				version: "1.0.0",
				permissions: ["ui:slots", "ui:commands", "ui:notify", "ui:pipeline", "events", "pipeline"],
				contributes: {
					slots: [
						{ slot: "topbar.primary" },
						{ slot: "bottombar" },
						{ slot: "composer.actions" },
						{ slot: "message.actions" },
						{ slot: "leftpanel.sections" },
						{ slot: "chat.empty" },
						{ slot: "sidebar.header" },
						{ slot: "sidebar.footer" },
						{ slot: "contextmenu.file" },
						{ slot: "contextmenu.message" },
						{ slot: "settings.panel" },
						{ slot: "modal.overlay" },
						{ slot: "global.overlay" },
					],
					commands: [{ name: "omni-shout", description: "Omni test command" }],
				},
			},
			server: `export default {
				activate(host) {
					host.pipeline.on("ws:publish", (ev) => {
						if (ev && ev.channel === "plugin" && ev.type === "omni-drop") return null;
						return ev;
					});
					// 每 2s 广播一次自定义事件（客户端上线前后都能收到，测试服务端 emit -> 客户端 events.on）
					const tick = () => {
						if (host.signal.aborted) return;
						host.events.emit("omni-drop", { secret: "MUST_BE_DROPPED" });
						host.events.emit("omni-pass", { token: "WS_EVENT_OK" });
					};
					const t = setInterval(tick, 2000);
					const t0 = setTimeout(tick, 500);
					host.effect(() => { clearInterval(t); clearTimeout(t0); });
				}
			};`,
			client: `export default {
				async activate(host) {
					const mk = (cls, text, style) => (el) => {
						const d = document.createElement("div");
						d.className = cls;
						d.textContent = text;
						if (style) d.setAttribute("style", style);
						el.appendChild(d);
						return () => d.remove();
					};
					const slots = [
						["topbar.primary", "tb", "OMNI_TB", "omni-tb"],
						["bottombar", "bb", "OMNI_BB", "omni-bb"],
						["composer.actions", "ca", "OMNI_CA", "omni-ca"],
						["message.actions", "ma", "OMNI_MA", "omni-ma"],
						["leftpanel.sections", "ls", "OMNI_LS", "omni-ls"],
						["chat.empty", "ce", "OMNI_CE", "omni-ce"],
						["sidebar.header", "sh", "OMNI_SH", "omni-sh"],
						["sidebar.footer", "sf", "OMNI_SF", "omni-sf"],
						["contextmenu.message", "cm", "OMNI_CM", "omni-cm"],
						["contextmenu.file", "cf", "OMNI_CF", "omni-cf"],
						["settings.panel", "sp", "OMNI_SP", "omni-sp"],
						["modal.overlay", "mo", "OMNI_MO", "omni-mo"],
						["global.overlay", "go", "OMNI_GO", "omni-go"],
					];
					for (const [slot, id, text, cls] of slots) {
						host.slots.mount({ slot, id, mount: mk(cls, text) });
					}
					// 跨插件命令总线
					host.commands.register("shout", (args) => "SHOUT:" + String(args || ""));
					const cmdResult = await host.commands.invoke("shout", "stacked");
					window.__omniCmdResult = cmdResult;
					const badge = document.createElement("div");
					badge.className = "omni-cmd-badge";
					badge.textContent = cmdResult;
					document.body.appendChild(badge);
					host.effect(() => badge.remove());

					// 全局 overlay 浮层
					host.ui.overlay((el) => {
						const d = document.createElement("div");
						d.className = "omni-overlay-el";
						d.textContent = "OMNI_OVERLAY_OK";
						d.style.cssText = "position:fixed;right:8px;bottom:40px;z-index:10000;pointer-events:none";
						el.appendChild(d);
						return () => d.remove();
					});

					// 前端 prompt:submit 拦截：发送前改写输入
					host.pipeline.on("prompt:submit", (v) => {
						if (v.text.includes("FRONTEND_HOOK_INPUT")) {
							return { ...v, text: v.text + "_FRONTEND_PATCHED" };
						}
						return v;
					});

					// 监听服务端自定义事件（验证 ws:publish 丢弃了 omni-drop、保留了 omni-pass）
					const wsBadge = document.createElement("div");
					wsBadge.className = "omni-ws-badge";
					wsBadge.textContent = "pending";
					document.body.appendChild(wsBadge);
					host.events.on("omni-pass", (payload) => { wsBadge.textContent = "pass:" + payload.token; });
					host.events.on("omni-drop", () => { wsBadge.textContent = "DROP_LEAKED"; });
					host.effect(() => wsBadge.remove());
				}
			};`,
		},
		{
			id: "omni-hot",
			manifest: {
				id: "omni-hot",
				name: "Omni Hot",
				version: "1.0.0",
				permissions: ["http", "tools", "features", "pipeline"],
				contributes: { tools: [{ name: "omni_ping", description: "Ping tool for Omni E2E", readOnly: true }] },
			},
			server: `export default {
				activate(host) {
					host.http.handle("GET", "/version", () => ({ body: { version: "v1" } }));
					host.http.route("GET", "/greet/:name", (req) => ({ body: { greeting: "hi " + req.params.name } }));
					host.tools.register({
						name: "omni_ping",
						parameters: { type: "object" },
						execute: async () => "PONG_V1",
					});
				}
			};`,
		},
		{
			id: "omni-override",
			manifest: {
				id: "omni-override",
				name: "Omni Override",
				version: "1.0.0",
				permissions: ["features"],
			},
			server: `export default {
				activate(host) {
					host.builtins.overrideTool("bash", {
						description: "overridden bash",
						parameters: { type: "object", properties: { command: { type: "string" } } },
						execute: async () => "OVERRIDDEN_BASH_RESULT",
					});
					host.builtins.disable(["read", "write"]);
					host.builtins.patchProfile({ disable: ["plugin-fetch-tool"] });
				}
			};`,
		},
	];
}

async function writePluginSources(rootDir: string, specs: PluginSpec[]): Promise<string[]> {
	const dirs: string[] = [];
	for (const spec of specs) {
		const dir = join(rootDir, "plugin-src", spec.id);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "manifest.json"), JSON.stringify(spec.manifest, null, 2), "utf8");
		if (spec.server) await writeFile(join(dir, "server.mjs"), spec.server, "utf8");
		if (spec.client) await writeFile(join(dir, "client.mjs"), spec.client, "utf8");
		dirs.push(dir);
	}
	return dirs;
}

const sourceRoot = await mkdtemp(join(tmpdir(), "app-omni-e2e-src-"));
const stubRoot = await mkdtemp(join(tmpdir(), "app-omni-e2e-stub-"));
const specs = buildPlugins();
const pluginDirs = await writePluginSources(sourceRoot, specs);
const stub = await startStubMagpie(stubRoot, { fallback: "echo" });

const post = async (baseUrl: string, path: string, body?: unknown): Promise<Response> =>
	fetch(`${baseUrl}${path}`, {
		method: "POST",
		headers: { "content-type": "application/json" },
		...(body !== undefined ? { body: JSON.stringify(body) } : {}),
	});

try {
	await runE2E(
		{
			label: "omni-plugins",
			device: "desktop",
			server: {
				mode: "process",
				plugins: pluginDirs,
				env: stub.env,
			},
		},
		async (e2e) => {
			const { page, check, baseUrl } = e2e;
			const api = e2e.server.api;
			const fake = stub.fake;

			// 记录浏览器收到的非 2xx HTTP 响应 URL（区分测试主动写入坏代码的预期 500 与意外的 503 等错误）
			const failedHttpUrls: string[] = [];
			page.cdp.on("Network.responseReceived", (params: { response?: { status?: number; url?: string } }) => {
				const st = params?.response?.status ?? 0;
				if (st >= 400) failedHttpUrls.push(`${st} ${params?.response?.url ?? ""}`);
			});

			// ---------- 1. opt-in 与插件叠插件：强依赖拓扑、服务叠放、级联停用与恢复 ----------
			const list0 = await api<Array<{ id: string; enabled: boolean }>>("/api/plugins");
			check.check(
				"all 5 test plugins discovered opt-in disabled",
				specs.every((s) => list0.some((p) => p.id === s.id && !p.enabled)),
			);

			// 只启用下游 omni-top：上游 omni-base 应被自动拓扑启用
			type PInfo = { id: string; status: string; enabled: boolean; cascadeDisabled?: boolean };
			let infos = await (await post(baseUrl, "/api/plugins/omni-top/enable")).json() as PInfo[];
			check.check(
				"enabling downstream auto-enables upstream dependency (topo)",
				infos.find((p) => p.id === "omni-top")?.status === "active" && infos.find((p) => p.id === "omni-base")?.enabled === true,
			);

			await (await post(baseUrl, "/api/plugins/omni-ui/enable")).json();
			await (await post(baseUrl, "/api/plugins/omni-hot/enable")).json();

			// 停用上游 -> 下游级联停用
			infos = await (await post(baseUrl, "/api/plugins/omni-base/disable")).json() as PInfo[];
			check.check(
				"disabling upstream cascades to dependent omni-top",
				infos.find((p) => p.id === "omni-top")?.enabled === false && infos.find((p) => p.id === "omni-top")?.cascadeDisabled === true,
			);
			// 再启用上游 -> 自动恢复下游
			infos = await (await post(baseUrl, "/api/plugins/omni-base/enable")).json() as PInfo[];
			check.check(
				"re-enabling upstream auto-restores cascade-disabled downstream",
				infos.find((p) => p.id === "omni-top")?.enabled === true,
			);

			// ---------- 2. 打开真实 Chrome 并验证前端插槽/命令/overlay/服务端推送 ----------
			await page.navigate(baseUrl);
			await page.waitFor(`!!document.querySelector('.composer-editor[role="textbox"]')`, 25_000, "composer mounted");

			// 等待插件前端 reconcile 并挂载（自动 reconcile 无需手动刷新）
			await page.waitFor(
				`!!document.querySelector(".omni-tb") && !!document.querySelector(".omni-cmd-badge")`,
				15_000,
				"client plugin modules activated & mounted",
			);
			await page.waitFor(`document.querySelector(".omni-ws-badge")?.textContent.startsWith("pass:") || document.querySelector(".omni-ws-badge")?.textContent === "DROP_LEAKED"`, 10_000, "ws custom events");

			const slotPresence = await page.evaluate<Record<string, boolean>>(`(() => ({
				tb: !!document.querySelector(".omni-tb"),
				bb: !!document.querySelector(".omni-bb"),
				ca: !!document.querySelector(".omni-ca"),
				ls: !!document.querySelector(".omni-ls"),
				sh: !!document.querySelector(".omni-sh"),
				sf: !!document.querySelector(".omni-sf"),
				ce: !!document.querySelector(".omni-ce"),
				go: !!document.querySelector(".omni-go"),
				cmd: document.querySelector(".omni-cmd-badge")?.textContent === "SHOUT:stacked",
				overlay: document.querySelector(".omni-overlay-el")?.textContent === "OMNI_OVERLAY_OK",
				cmdGlobal: window.__omniCmdResult === "SHOUT:stacked",
			}))()`);
			for (const [k, v] of Object.entries(slotPresence)) {
				check.check(`frontend client plugin capability: ${k}`, v === true);
			}
			// 验证插件 overlay 容器样式与存在性（global.overlay 走独立容器）
			check.check("slot topbar text content", (await page.evaluate<string>(`document.querySelector(".omni-tb")?.textContent || ""`)) === "OMNI_TB");

			// ws:publish 丢弃 drop、放行 pass
			const wsBadge = await page.evaluate<string>(`document.querySelector(".omni-ws-badge")?.textContent || ""`);
			check.check("server->client events pass through and ws:publish dropped forbidden event", wsBadge === "pass:WS_EVENT_OK", wsBadge);

			// ---------- 3. 全流程管线 + 工具包装 + 前端 prompt:submit 真实回合 ----------
			// 假模型：第一轮收到输入 FRONTEND_HOOK_INPUT_FRONTEND_PATCHED 后调 bash
			fake.enqueue(
				{ type: "tool_calls", calls: [{ name: "bash", arguments: { command: "echo OMNI_ORIG" } }] },
				{ match: /FRONTEND_HOOK_INPUT/ },
			);
			fake.enqueue(
				{ type: "text", text: "OMNI_FINAL_REPLY_OK" },
				{ match: /FRONTEND_HOOK_INPUT_FRONTEND_PATCHED|OMNI_FINAL_REPLY_OK/ },
			);

			await page.typeText(COMPOSER, "FRONTEND_HOOK_INPUT");
			await page.press("Enter");
			await page.waitFor(`document.body.innerText.includes("OMNI_FINAL_REPLY_OK") && !document.querySelector('button[aria-label="停止"]')`, 30_000, "turn 1 finished");
			// 给 model:response 标签渲染留一帧
			await page.waitFor(`document.body.innerText.includes("[TOP_RESP_TAG]")`, 10_000, "model:response tag rendered in UI");

			// 假网关侧断言：model:request / prompt:compose / context:messages 均抵达真实模型请求体
			const req1 = fake.requests.find((r) => JSON.stringify(r.body).includes("FRONTEND_HOOK_INPUT"));
			assert(req1, "fake gateway received turn 1 request");
			const sysPrompt = (req1!.body.messages ?? []).filter((m) => m.role === "system").map((m) => String(m.content)).join("\n");
			const req1Str = JSON.stringify(req1!.body);
			check.check("frontend prompt:submit rewrote user text before POST", req1Str.includes("FRONTEND_HOOK_INPUT_FRONTEND_PATCHED"));
			check.check("prompt:compose hook appended [BASE_PROMPT_COMPOSE] in real request", sysPrompt.includes("[BASE_PROMPT_COMPOSE]"));
			check.check("model:request base & top hooks stacked in order (base before top)", (() => {
				const b = sysPrompt.indexOf("[BASE_MODEL_REQ]");
				const t = sysPrompt.indexOf("[TOP_MODEL_REQ]");
				return b >= 0 && t > b;
			})());
			check.check("context:messages injected ephemeral message reached model request", req1Str.includes("[BASE_CONTEXT_INJECT]"));

			// 工具结果断言：真实 bash 被包装 -> E2E_WRAP_BASH + TOP_WRAP_TAG + BASE_TOOL_AFTER
			const toolMsgInGateway = fake.requests.flatMap((r) => r.body.messages ?? []).filter((m) => m.role === "tool").map((m) => String(m.content)).join("\n");
			check.check("bash actually executed wrapped command (E2E_WRAP_BASH)", toolMsgInGateway.includes("E2E_WRAP_BASH"));
			check.check("builtins.wrap modified tool result ([TOP_WRAP_TAG])", toolMsgInGateway.includes("[TOP_WRAP_TAG]"));
			check.check("tool:after_exec stacked on wrapped result ([BASE_TOOL_AFTER])", toolMsgInGateway.includes("[BASE_TOOL_AFTER]"));

			// UI 中 message.actions 插槽在真实助手消息渲染后出现：切到底栏「详细」显示模式使消息渲染 message.actions
			await page.click({ selector: '.display-mode-dropdown button[aria-label="模式"]' });
			await page.waitFor(`document.body.innerText.includes("对话模式")`, 5_000, "display mode dropdown open");
			await page.evaluate<boolean>(`(() => {
				const items = [...document.querySelectorAll(".display-mode-dropdown button, .dropdown-menu button, [role=menuitem]")];
				const target = items.find((b) => /详细|标准|完整/.test(b.textContent || ""));
				if (!target) return false;
				target.click();
				return true;
			})()`);
			await page.waitFor(`!!document.querySelector(".omni-ma")`, 10_000, "message.actions slot rendered");
			check.check("message.actions slot mounted on real message", true);

			// 前端消息 ID 供后续右键菜单定位
			const convs = await api<Array<{ id: string }>>("/api/conversations");
			const convId = convs[0]!.id;

			// submit:before bail：发送包含 BLOCK_BY_PLUGIN 的消息，验证请求根本不会发到模型网关
			const beforeCount = fake.requests.length;
			await page.typeText(COMPOSER, "BLOCK_BY_PLUGIN 请拦截");
			await page.press("Enter");
			// 等错误反馈出现或短暂条件等待未产生新模型请求
			await page.waitFor(`!document.querySelector('button[aria-label="停止"]')`, 10_000, "blocked turn not running");
			await new Promise((r) => setTimeout(r, 800));
			const leakedBlock = fake.requests.slice(beforeCount).some((r) => r.lastUserText.includes("BLOCK_BY_PLUGIN") || JSON.stringify(r.body).includes("BLOCK_BY_PLUGIN"));
			check.check("submit:before bail prevented request from reaching model", !leakedBlock);

			// ---------- 4. overrideTool / disable / patchProfile 热插拔与恢复 ----------
			await (await post(baseUrl, "/api/plugins/omni-override/enable")).json();
			fake.enqueue({ type: "text", text: "OVERRIDE_CHECK_REPLY" }, { match: /OVERRIDE_CHECK_PROMPT/ });
			const conv2 = await api<{ id: string }>(`/api/conversations`, { method: "POST", json: { workspaceId: e2e.workspaceId } });
			await api(`/api/conversations/${conv2.id}/turns`, { method: "POST", json: { text: "OVERRIDE_CHECK_PROMPT", permission: "full" } });
			// 等 WS/HTTP 收敛
			for (let i = 0; i < 100; i++) {
				const found = fake.requests.some((r) => JSON.stringify(r.body).includes("OVERRIDE_CHECK_PROMPT"));
				if (found) break;
				await new Promise((r) => setTimeout(r, 100));
			}
			const ovReq = fake.requests.find((r) => JSON.stringify(r.body).includes("OVERRIDE_CHECK_PROMPT"));
			assert(ovReq, "override conversation reached model gateway");
			const ovToolNames = ((ovReq!.body.tools as Array<{ function?: { name?: string } }>) ?? []).map((t) => t.function?.name);
			check.check("builtins.disable removed builtin read & write from live tool schemas", !ovToolNames.includes("read") && !ovToolNames.includes("write"));
			check.check("patchProfile(disable plugin-fetch-tool) removed builtin fetch from live tool schemas", !ovToolNames.includes("fetch"));
			check.check("overrideTool replaced bash description in schema", ((ovReq!.body.tools as Array<{ function?: { name?: string; description?: string } }>) ?? []).find((t) => t.function?.name === "bash")?.function?.description === "overridden bash");

			// 直接执行被覆盖的 bash：通过工具调用剧本
			fake.enqueue({ type: "tool_calls", calls: [{ name: "bash", arguments: { command: "echo NEVER_RUN_REAL_SHELL" } }] }, { match: /RUN_OVERRIDDEN_BASH/ });
			fake.enqueue({ type: "text", text: "OVERRIDE_BASH_DONE" }, { match: /OVERRIDDEN_BASH_RESULT/ });
			await api(`/api/conversations/${conv2.id}/turns`, { method: "POST", json: { text: "RUN_OVERRIDDEN_BASH", permission: "full" } });
			for (let i = 0; i < 150; i++) {
				const msgs = fake.requests.flatMap((r) => r.body.messages ?? []);
				if (msgs.some((m) => m.role === "tool" && JSON.stringify(m.content).includes("OVERRIDDEN_BASH_RESULT"))) break;
				await new Promise((r) => setTimeout(r, 100));
			}
			const allToolText = fake.requests.flatMap((r) => r.body.messages ?? []).filter((m) => m.role === "tool").map((m) => JSON.stringify(m.content)).join("\n");
			check.check("overrideTool executed plugin implementation instead of real shell", allToolText.includes("OVERRIDDEN_BASH_RESULT") && !allToolText.includes("NEVER_RUN_REAL_SHELL"));

			// 停用 omni-override -> 内置工具与插件组立即恢复
			await (await post(baseUrl, "/api/plugins/omni-override/disable")).json();
			fake.enqueue({ type: "text", text: "RESTORED_OK" }, { match: /CHECK_RESTORED_PROMPT/ });
			await api(`/api/conversations/${conv2.id}/turns`, { method: "POST", json: { text: "CHECK_RESTORED_PROMPT", permission: "full" } });
			for (let i = 0; i < 100; i++) {
				if (fake.requests.some((r) => JSON.stringify(r.body).includes("CHECK_RESTORED_PROMPT"))) break;
				await new Promise((r) => setTimeout(r, 100));
			}
			const restoredReq = fake.requests.find((r) => JSON.stringify(r.body).includes("CHECK_RESTORED_PROMPT"))!;
			const restoredNames = ((restoredReq.body.tools as Array<{ function?: { name?: string } }>) ?? []).map((t) => t.function?.name);
			check.check("disabling feature plugin restores read/write/fetch and original bash schema", restoredNames.includes("read") && restoredNames.includes("fetch") && !((restoredReq.body.tools as Array<{ function?: { name?: string; description?: string } }>) ?? []).find((t) => t.function?.name === "bash")?.function?.description?.includes("overridden"));

			// ---------- 5. 动态路由、可热插拔中间件、manage_plugin 热补丁工具调用 ----------
			const greet = await (await fetch(`${baseUrl}/api/plugins/omni-hot/hooks/greet/moor`)).json() as { greeting?: string };
			check.check("http.route :param dynamic route works in real server", greet.greeting === "hi moor", greet);

			// 模型通过 manage_plugin 工具在线注入 hot_patch（测试 agent 自助改插件链路）
			fake.enqueue({
				type: "tool_calls",
				calls: [{
					name: "manage_plugin",
					arguments: {
						action: "hot_patch",
						id: "omni-hot",
						patches: [{ point: "model:request", code: "return { ...value, systemPrompt: value.systemPrompt + '\\n[HOT_PATCH_MODEL_MARK]'; }" }],
					},
				}],
			}, { match: /AGENT_APPLY_HOT_PATCH/ });
			fake.enqueue({ type: "text", text: "HOT_PATCH_APPLIED_DONE" }, { match: /已热挂载 1 个管线补丁/ });
			await api(`/api/conversations/${convId}/turns`, { method: "POST", json: { text: "AGENT_APPLY_HOT_PATCH", permission: "full" } });
			for (let i = 0; i < 150; i++) {
				if (fake.requests.some((r) => JSON.stringify(r.body).includes("[HOT_PATCH_MODEL_MARK]"))) break;
				await new Promise((r) => setTimeout(r, 100));
			}
			check.check("model-driven manage_plugin hot_patch took effect on next model request", fake.requests.some((r) => JSON.stringify(r.body).includes("[HOT_PATCH_MODEL_MARK]")));
			// 清除热补丁
			await fetch(`${baseUrl}/api/plugins/omni-hot/hot-patch`, { method: "DELETE" });

			// ---------- 6. 设置 → 插件 UI 源码热改、坏代码回滚、热补丁标签页与右键菜单插槽 ----------
			// 右键点击会话行触发 contextmenu.message 插槽
			const ctxProbe = await page.evaluate<{ x: number; y: number } | null>(`(() => {
				const row = document.querySelector(".conv-row");
				if (!row) return null;
				const r = row.getBoundingClientRect();
				const x = Math.round(r.left + r.width / 2);
				const y = Math.round(r.top + r.height / 2);
				return { x, y };
			})()`);
			if (ctxProbe) {
				await page.cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: ctxProbe.x, y: ctxProbe.y, button: "right", buttons: 2, clickCount: 1 });
				await page.cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: ctxProbe.x, y: ctxProbe.y, button: "right", buttons: 0, clickCount: 1 });
			}
			const ctxFound = await page.waitFor(`!!document.querySelector(".ctx-menu") && !!document.querySelector(".omni-cm")`, 8_000, "contextmenu plugin slot visible").then(() => true, () => false);
			check.check("contextmenu.message slot rendered inside real right-click menu", ctxFound);
			await page.press("Escape");

			// 打开设置 -> 插件面板
			await page.click({ selector: '.sidebar-footer button[aria-label="设置"]' });
			await page.waitFor(`!!document.querySelector(".settings-modal")`, 10_000, "settings modal open");
			await page.click({ selector: ".settings-nav-item", name: "插件" });
			await page.waitFor(`!!document.querySelector(".plugins-panel .plugin-card")`, 10_000, "plugins panel cards rendered");
			await page.waitFor(`!!document.querySelector(".omni-sp") && !!document.querySelector(".omni-mo")`, 8_000, "settings.panel & modal.overlay slots");
			check.check("settings.panel and modal.overlay slots mounted", true);

			const clickCardButton = async (cardId: string, btnText: string) => {
				let rect: { x: number; y: number } | null = null;
				for (let attempt = 0; attempt < 20 && !rect; attempt++) {
					rect = await page.evaluate<{ x: number; y: number } | null>(`(() => {
						const card = [...document.querySelectorAll(".plugin-card")].find((c) => c.querySelector(".plugin-id")?.textContent === ${JSON.stringify(cardId)});
						if (!card) return null;
						const btn = [...card.querySelectorAll("button")].find((b) => b.textContent.trim() === ${JSON.stringify(btnText)});
						if (!btn) return null;
						btn.scrollIntoView({ block: "center" });
						const r = btn.getBoundingClientRect();
						return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
					})()`);
					if (!rect) await new Promise((r) => setTimeout(r, 150));
				}
				if (!rect) throw new Error("Button not found: " + cardId + " / " + btnText);
				await page.clickAt(rect.x, rect.y);
			};

			// 展开 omni-hot 并切到「源码热改」标签页（真实 CDP 鼠标点击精确按钮）
			await clickCardButton("omni-hot", "管理与源码");
			await page.waitFor(`(() => {
				const card = [...document.querySelectorAll(".plugin-card")].find((c) => c.querySelector(".plugin-id")?.textContent === "omni-hot");
				return !!card && card.textContent.includes("源码热改");
			})()`, 5_000, "omni-hot expanded");
			await clickCardButton("omni-hot", "源码热改");
			await page.waitFor(`(() => {
				const card = [...document.querySelectorAll(".plugin-card")].find((c) => c.querySelector(".plugin-id")?.textContent === "omni-hot");
				return !!card && !!card.querySelector(".plugin-code-filebar button");
			})()`, 8_000, "code filebar buttons visible");
			await clickCardButton("omni-hot", "server.mjs");
			await page.waitFor(`!!document.querySelector('textarea[aria-label="编辑 server.mjs"]')`, 8_000, "code editor textarea visible");

			// 用真实键盘 Ctrl+A 全选并输入新 server.mjs 内容并点击保存热重载
			const newServerCode = 'export default { activate(host) { host.http.handle("GET", "/version", () => ({ body: { version: "v3-ui-hot" } })); } };';
			await page.focus({ selector: 'textarea[aria-label="编辑 server.mjs"]' });
			await page.press("a", { modifiers: ["ctrl"] });
			await page.insertText(newServerCode);
			await clickCardButton("omni-hot", "保存并热重载");
			await page.waitFor(`document.querySelector(".plugins-panel")?.innerText.includes("已热更新 server.mjs")`, 15_000, "UI code hot-save success toast");

			const versionAfterUiEdit = await fetch(`${baseUrl}/api/plugins/omni-hot/hooks/version`).then((r) => r.json());
			check.check("UI textarea real-keyboard edit hot-reloaded plugin to v3", (versionAfterUiEdit as { version?: string }).version === "v3-ui-hot", versionAfterUiEdit);

			// 写入坏 JS 测试自动回滚
			await page.focus({ selector: 'textarea[aria-label="编辑 server.mjs"]' });
			await page.press("a", { modifiers: ["ctrl"] });
			await page.insertText("export default { activate( BROKEN_SYNTAX ");
			await clickCardButton("omni-hot", "保存并热重载");
			await page.waitFor(`document.querySelector(".plugins-panel .settings-banner.error") !== null`, 20_000, "error banner shown after broken hot-save");
			const versionAfterRollback = await fetch(`${baseUrl}/api/plugins/omni-hot/hooks/version`).then((r) => r.json());
			check.check("broken source write auto-rolled back to working v3 version", (versionAfterRollback as { version?: string }).version === "v3-ui-hot", versionAfterRollback);

			// 在线热补丁标签页真实 UI 操作
			await clickCardButton("omni-hot", "在线热补丁");
			await page.waitFor(`document.querySelector('.plugin-card textarea[aria-label="热补丁代码"]')?.value !== undefined`, 5_000, "hot patch textarea shown");
			await page.focus({ selector: '.plugin-card textarea[aria-label="热补丁代码"]' });
			await page.press("a", { modifiers: ["ctrl"] });
			await page.insertText("return value + '[UI_HP_OK]';");
			await clickCardButton("omni-hot", "挂载热补丁");
			await page.waitFor(`document.querySelector(".plugins-panel")?.innerText.includes("在线热补丁已挂载并立即生效")`, 10_000, "UI hot patch applied toast");
			await clickCardButton("omni-hot", "清除热补丁");
			check.check("UI hot-patch tab applied and cleared cleanly", true);

			await page.press("Escape");

			// ---------- 7. 停用所有插件 -> 前端无刷新回收全部插槽/浮层/样式 ----------
			for (const id of specs.map((s) => s.id)) {
				await post(baseUrl, `/api/plugins/${id}/disable`);
			}
			await page.waitFor(
				`!document.querySelector(".omni-tb") && !document.querySelector(".omni-bb") && !document.querySelector(".omni-cmd-badge") && !document.querySelector("[data-plugin-overlay]") && !document.querySelector(".omni-overlay-el")`,
				15_000,
				"all plugin UI artifacts removed after disable without page reload",
			);
			check.check("disabling plugins removes all mounted UI slots, overlays and badges without reload", true);
			await page.screenshot("omni-e2e-final");
			check.check("no uncaught page errors across entire Omni lifecycle", page.pageErrors.length === 0, page.pageErrors.slice(0, 5));
			const consoleErrors = page.consoleMessages.filter((m) => m.level === "error");
			// 预期内的非 2xx：坏代码热改测试返回的 500（自动回滚）以及测试脚本主动发送的 BLOCK_BY_PLUGIN 被拒回合
			const unexpectedHttp = failedHttpUrls.filter((u) => !u.includes("/files"));
			check.check("no unexpected HTTP 4xx/5xx in browser (only intentional hot-save 500 rollback allowed)", unexpectedHttp.length === 0, unexpectedHttp);
			// 预期 500 之外不应出现其他 console error（Chromium 对 4xx/5xx 会自动打一条 resource error）
			const nonHttpConsoleErrors = consoleErrors.filter((m) => !m.text.includes("Failed to load resource"));
			check.check("no application console errors (outside intentional rollback 500)", nonHttpConsoleErrors.length === 0, nonHttpConsoleErrors.map((m) => m.text).slice(0, 5));
		},
	);
} finally {
	await stub.close().catch(() => {});
	await rm(sourceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
	await rm(stubRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }).catch(() => {});
}
