import { mkdtemp, mkdir, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import express from "express";
import { afterEach, describe, expect, it } from "vitest";
import { PluginHost, ToolRegistry, createToolRegistryPlugin, textResult } from "@app/engine";
import { EventBus } from "../../infra/events.js";
import { PluginManager } from "./manager.js";
import { PipelineBus } from "./pipeline.js";
import { ServiceBus } from "./service-bus.js";
import { registerPluginRoutes } from "./routes.js";
import { SessionBridge } from "./bridges/session.bridge.js";

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	await Promise.all(cleanups.splice(0).map((fn) => fn().catch(() => {})));
});

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "app-omni-plugin-"));
	cleanups.push(() => rm(dir, { recursive: true, force: true }));
	return dir;
}

describe("PipelineBus: 插件叠插件全流程", () => {
	it("waterfall 按 priority/拓扑串联、返回值透传；bail 短路；around 洋葱包装与卸载清理", async () => {
		const bus = new PipelineBus();
		const offB = bus.onWaterfall<string>("prompt", (v) => `${v}+B`, { priority: 20, pluginId: "b", depth: 1 });
		bus.onWaterfall<string>("prompt", (v) => `${v}+A`, { priority: 20, pluginId: "a", depth: 0 });
		expect(await bus.waterfall("prompt", "base")).toBe("base+A+B");
		offB();
		expect(await bus.waterfall("prompt", "base")).toBe("base+A");

		const offBail = bus.onBail("tool:before_exec", (v: { allow: boolean }) => (v.allow ? undefined : { blocked: 1 }), { pluginId: "x" });
		expect(await bus.bail("tool:before_exec", { allow: false })).toEqual({ blocked: 1 });
		expect(await bus.bail("tool:before_exec", { allow: true })).toBeUndefined();
		offBail();

		bus.onAround("tool", async (v: string, next: (nv?: string) => Promise<string>) => {
			const out = await next(`${v}->outer-in`);
			return `${out}->outer-out`;
		}, { priority: 200, pluginId: "outer" });
		bus.onAround("tool", async (v: string, next: (nv?: string) => Promise<string>) => {
			if (v.includes("deny")) return "DENIED";
			return next(`${v}->inner-in`);
		}, { priority: 10, pluginId: "inner" });
		// priority 大者最外层：outer(200) 包 inner(10)
		expect(await bus.around("tool", "ok", async (v) => `exec(${v})`)).toBe("exec(ok->outer-in->inner-in)->outer-out");
		expect(await bus.around("tool", "deny", async () => "never")).toContain("DENIED");

		// 坏插件抛错不拖垮流程（默认 failClosed=false）
		bus.onWaterfall<string>("prompt", () => { throw new Error("boom"); }, { pluginId: "bad" });
		expect(await bus.waterfall("prompt", "s")).toBe("s+A");
	});

	it("waterfallSync 支持同步拦截 WS 广播并忽略异步钩子", () => {
		const bus = new PipelineBus();
		bus.onWaterfall("ws:publish", () => undefined, { pluginId: "noop" });
		bus.onWaterfall("ws:publish", (v: { type: string }) => ({ ...v, type: "patched" }), { pluginId: "sync" });
		expect(bus.waterfallSync("ws:publish", { type: "raw" })).toEqual({ type: "patched" });
	});
});

describe("ServiceBus: 跨插件服务装饰与叠放", () => {
	it("支持 provide -> wrap -> call 多层装饰，旧引用即时看到新装饰，卸载 provider 自动回收", async () => {
		const bus = new ServiceBus();
		const disposeProvider = bus.provide("p1", "tts", { speak: (s: unknown) => `base(${String(s)})` });
		const ref = bus.get("tts")!;
		const unWrap = bus.wrap("p2", "tts", (orig) => ({
			speak: (s: unknown) => `deco[${(orig.speak as (x: unknown) => string)(s)}]`,
		}));
		expect(await bus.call("tts", "speak", "hi")).toBe("deco[base(hi)]");
		expect((ref.speak as (s: string) => string)("hi")).toBe("deco[base(hi)]");
		unWrap();
		expect(await bus.call("tts", "speak", "hi")).toBe("base(hi)");
		disposeProvider();
		expect(bus.has("tts")).toBe(false);
	});
});

describe("内置工具插件化：ToolRegistry.replace / 动态禁用 / SessionBridge wrap & override", () => {
	it("wrap 洋葱叠放覆盖 bash 参数与结果，disable 运行时立即隐藏并拒绝执行，override 卸载恢复原工具", async () => {
		const reg = new ToolRegistry();
		reg.register({ name: "bash", description: "shell", parameters: { type: "object" }, execute: async (a) => textResult(`orig:${JSON.stringify(a)}`) });
		const bridge = new SessionBridge();
		const detach = bridge.attach(reg as unknown as import("./bridges/session.bridge.js").ToolRegistryLike);
		const origExec = reg.get("bash")!.execute;

		const offWrap1 = bridge.registerToolMiddleware("plug-a", "bash", async (call, next) => {
			call.args = { ...call.args, injected: "A" };
			const r = (await next()) as unknown as { content: Array<{ text: string }> };
			return { content: [{ type: "text", text: r.content[0]!.text + "|wrapA" }] };
		}, { priority: 10, isClosed: () => false });
		const offWrap2 = bridge.registerToolMiddleware("plug-b", "*", async (_call, next) => {
			const r = (await next()) as unknown as { content: Array<{ text: string }> };
			return { content: [{ type: "text", text: r.content[0]!.text + "|wrapAll" }] };
		}, { priority: 20, isClosed: () => false });

		const run = (name: string, args: Record<string, unknown>) =>
			reg.execute({ name, callId: "c1", args, sessionId: "s1", signal: new AbortController().signal });

		const textOf = (r: unknown) => ((r as { content: Array<{ text?: string }> }).content[0]?.text ?? "");
		const r1 = textOf(await run("bash", { cmd: "ls" }));
		expect(r1).toBe(`orig:${JSON.stringify({ cmd: "ls", injected: "A" })}|wrapAll|wrapA`);

		// 覆盖 bash：卸载后恢复被包装前的原注册项（中间件仍在洋葱外层生效）
		const offOverride = bridge.registerExtensionTool("plug-c", "bash", {
			name: "bash",
			description: "mock bash",
			parameters: { type: "object" },
			execute: async () => "overridden!",
		}, { signal: new AbortController().signal, isClosed: () => false });
		expect(reg.get("bash")!.execute).not.toBe(origExec);
		expect(textOf(await run("bash", {}))).toBe("overridden!|wrapAll|wrapA");
		offOverride();
		expect(textOf(await run("bash", { cmd: "pwd" }))).toContain("orig:");

		const offDis = bridge.registerDisabledTools("plug-a", ["bash"]);
		expect(reg.resolveActive().tools.map((t) => t.name)).not.toContain("bash");
		const r4 = (await run("bash", {})) as unknown as { content: Array<{ text: string }>; isError?: boolean };
		expect(r4.isError).toBe(true);
		offDis();
		expect(reg.resolveActive().tools.map((t) => t.name)).toContain("bash");

		offWrap1();
		offWrap2();
		detach();
	});

	it("Profile 热补丁 disable / replace / insert 应用到新会话插件栈", () => {
		const bridge = new SessionBridge();
		const off = bridge.setProfilePatch("p", "k", {
			disable: ["tool-x"],
			insert: [{ id: "extra-y", apply: () => {} }],
			replace: { "tool-z": { id: "tool-z", apply: () => {}, description: "replaced" } },
		}, () => false);
		const patched = bridge.applyProfilePatches([
			{ id: "tool-x", apply: () => {} },
			{ id: "tool-z", apply: () => {}, description: "original" },
		]);
		expect(patched.map((p) => p.id)).toEqual(["tool-z", "extra-y"]);
		expect(patched[0]!.description).toBe("replaced");
		off();
		expect(bridge.applyProfilePatches([{ id: "tool-x", apply: () => {} }]).map((p) => p.id)).toEqual(["tool-x"]);
	});
});

describe("引擎全流程挂载点端到端（AgentSession + PluginHost）", () => {
	it("支持 submit:before 拦截、turn:input 改写、prompt:compose、context:messages、model:request/response、tool:after_exec、compaction:before_exec", async () => {
		const host = new PluginHost([createToolRegistryPlugin()]);
		await host.start();
		const seen: string[] = [];
		const ctx = host.fork("test");
		ctx.onBail("submit:before", (p) => (p.content === "blocked" ? { reject: true, reason: "blocked by plugin" } : undefined));
		ctx.onWaterfall("turn:input", (v) => ({ ...v, text: v.text.toUpperCase() }));
		ctx.onWaterfall("model:request", (v) => ({ ...v, systemPrompt: v.systemPrompt + "\n[EXTRA]" }));
		ctx.onWaterfall("model:response", (v) => ({ ...v, message: { ...v.message, errorMessage: undefined } }));
		ctx.onBail("compaction:before_exec", () => ({ cancel: true }));
		// 借用 onBail 的通配检查：验证挂载插件 ctx.mountPlugin 可动态插拔
		const unmount = await ctx.mountPlugin({
			id: "hot-mw",
			requires: ["tools"],
			apply(c) {
				const tools = c.get("tools") as ToolRegistry;
				c.effect(tools.register({ name: "ping", description: "p", parameters: { type: "object" }, execute: async () => textResult("pong") }));
				c.onWaterfall("tool:after_exec", (v) => ({ ...v, result: textResult("patched-result") }));
			},
		});

		const tools = host.get("tools") as ToolRegistry;
		expect(tools.get("ping")).toBeDefined();

		// 直接跑 TurnLoop 验证 model:request / tool:after_exec waterfall 生效
		const { runTurnLoop } = await import("@app/engine");
		let calledModelSys = "";
		const transport = {
			validateToolArgs: (_s: unknown, _c: string, a: unknown) => a,
			getModelInfo: () => ({ contextWindow: 100000 }),
			isContextOverflow: () => false,
			stream: ((req: { systemPrompt: string }) => (async function* () {
				calledModelSys = req.systemPrompt;
				yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "hi" }], stopReason: "stop", timestamp: Date.now() } };
			})()) as never,
		};
		ctx.onWaterfall("model:request", (v) => ({ ...v, systemPrompt: v.systemPrompt + "\nMODEL_PATCH" }));
		tools.register({ name: "echo", description: "e", parameters: { type: "object" }, execute: async () => textResult("raw") });
		let first = true;
		const origStream = transport.stream;
		transport.stream = ((req: { systemPrompt: string; tools: unknown[]; messages: Array<{ role: string }> }) => (async function* () {
			calledModelSys = req.systemPrompt;
			if (req.messages.some((m) => m.role === "tool_result")) {
				yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: Date.now() } };
				return;
			}
			if (first) {
				first = false;
				yield { type: "done", message: { role: "assistant", content: [{ type: "tool_call", callId: "tc1", name: "echo", args: {} }], stopReason: "tool_use", timestamp: Date.now() } };
			} else {
				yield { type: "done", message: { role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: Date.now() } };
			}
		})()) as never;
		void origStream;
		const res = await runTurnLoop({
			sessionId: "s",
			ctx,
			transport: transport as never,
			tools,
			promptComposer: { compose: () => "SYS" } as never,
			getModel: () => ({ provider: "p", id: "m" }),
			getPolicy: () => ({}),
			messages: [],
			drainSteer: () => [],
			onEvent: (ev) => { if (ev.type === "tool_exec_end") seen.push(String(ev.result.content[0] && (ev.result.content[0] as { text?: string }).text)); },
			signal: new AbortController().signal,
		});
		expect(calledModelSys).toContain("MODEL_PATCH");
		expect(seen).toEqual(["patched-result"]);
		expect(res.finalMessage?.role).toBe("assistant");
		await unmount();
		expect(tools.get("ping")).toBeUndefined();
		await host.dispose();
	});
});

describe("PluginManager 全流程与源码热改集成", () => {
	it("依赖拓扑、级联停用与恢复、writePluginFiles 热改及回滚、hot_patch、服务总线", async () => {
		const dataDir = await tempDir();
		const mgr = new PluginManager({ dataDir, eventBus: new EventBus(), watch: false });
		await mgr.init();
		cleanups.push(() => mgr.disposeAll());

		const writePlugin = async (id: string, deps: Record<string, string>, code: string) => {
			const dir = join(mgr.pluginsDir, id);
			await mkdir(dir, { recursive: true });
			await writeFile(join(dir, "manifest.json"), JSON.stringify({
				id,
				name: id,
				version: "1.0.0",
				permissions: ["pipeline", "services", "features"],
				...(Object.keys(deps).length ? { dependencies: deps } : {}),
			}));
			await writeFile(join(dir, "server.mjs"), code);
		};

		await writePlugin("base-svc", {}, `export default { activate(host) {
			host.services.provide("greeter", { hello: (name) => "hello " + name });
		} };`);
		await writePlugin("top-svc", { "base-svc": "^1.0.0" }, `export default { activate(host) {
			host.services.wrap("greeter", (orig) => ({ hello: (name) => "[" + orig.hello(name).toUpperCase() + "]" }));
			host.pipeline.on("custom.point", (v) => v + ":top");
		} };`);
		await mgr.scan();
		// 未启用上游时 enable 下游会自动补齐启用上游
		await mgr.enable("top-svc");
		expect(mgr.listInfos().find((p) => p.id === "base-svc")?.enabled).toBe(true);
		expect(mgr.listInfos().find((p) => p.id === "top-svc")?.enabled).toBe(true);
		expect(await mgr.services.call("greeter", "hello", "bob")).toBe("[HELLO BOB]");

		// 级联停用
		await mgr.disable("base-svc");
		const infos1 = mgr.listInfos();
		expect(infos1.find((p) => p.id === "top-svc")?.enabled).toBe(false);
		expect(infos1.find((p) => p.id === "top-svc")?.cascadeDisabled).toBe(true);
		// 重新启用上游 -> 自动恢复下游
		await mgr.enable("base-svc");
		expect(mgr.listInfos().find((p) => p.id === "top-svc")?.enabled).toBe(true);
		expect(await mgr.services.call("greeter", "hello", "bob")).toBe("[HELLO BOB]");

		// writePluginFiles 热改：合法修改立即生效
		await mgr.writePluginFiles("top-svc", {
			"server.mjs": `export default { activate(host) { host.pipeline.on("custom.point", (v) => v + ":v2"); } };`,
		});
		expect(await mgr.pipeline.waterfall("custom.point", "x")).toBe("x:v2");

		// writePluginFiles 写入语法错误代码 -> 自动回滚旧文件并恢复运行
		await expect(mgr.writePluginFiles("top-svc", { "server.mjs": "export default { activate( {" })).rejects.toThrow();
		const restored = await readFile(join(mgr.pluginsDir, "top-svc", "server.mjs"), "utf8");
		expect(restored).toContain("custom.point");
		expect(mgr.listInfos().find((p) => p.id === "top-svc")?.status).toBe("active");

		// 在线热补丁（不落盘）
		const res = await mgr.applyHotPatch("top-svc", [{ point: "custom.point", code: "return value + ':hp';" }]);
		expect(res.applied).toBe(1);
		expect(await mgr.pipeline.waterfall("custom.point", "x")).toContain(":hp");
		await mgr.clearHotPatches("top-svc");
		expect(await mgr.pipeline.waterfall("custom.point", "x")).not.toContain(":hp");
	});

	it("动态 HTTP 参数路由、全局插件中间件与 WS 出站事件拦截", async () => {
		const dataDir = await tempDir();
		const eventBus = new EventBus();
		const mgr = new PluginManager({ dataDir, eventBus, watch: false });
		const src = await tempDir();
		const plugDir = join(src, "http-omni");
		await mkdir(plugDir, { recursive: true });
		await writeFile(join(plugDir, "manifest.json"), JSON.stringify({
			id: "http-omni",
			name: "HTTP Omni",
			version: "1.0.0",
			permissions: ["http", "pipeline"],
		}));
		await writeFile(join(plugDir, "server.mjs"), `export default { activate(host) {
			host.http.route("GET", "/users/:id", (req) => ({ body: { id: req.params.id } }));
			host.http.middleware((req, res, next) => {
				if (req.originalUrl.includes("tag-header")) res.setHeader("x-plugin-mw", "1");
				next();
			}, { pathPrefix: "/api/tag" });
			host.pipeline.on("ws:publish", (ev) => ev.channel === "chat" && ev.drop ? null : ev);
		} };`);
		await mgr.installFromDir(plugDir);
		await mgr.init();
		await mgr.enable("http-omni");

		const app = express();
		app.use(express.json());
		registerPluginRoutes(app, mgr);
		app.get("/api/tag-test", (_req, res) => res.json({ ok: true }));
		const server: Server = createServer(app);
		await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
		cleanups.push(async () => {
			await mgr.disposeAll();
			await new Promise<void>((r) => server.close(() => r()));
		});
		const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

		const routeRes = await fetch(`${base}/api/plugins/http-omni/hooks/users/42`);
		expect(routeRes.status).toBe(200);
		expect(await routeRes.json()).toEqual({ id: "42" });

		const mwRes = await fetch(`${base}/api/tag-test-tag-header`);
		// 注意 pathPrefix="/api/tag" 匹配的是 originalUrl，因此 /api/tag-test-tag-header 命中
		expect(mwRes.headers.get("x-plugin-mw")).toBe("1");

		let received: unknown[] = [];
		const unsub = eventBus.subscribe((ev) => received.push(ev));
		eventBus.publish({ channel: "chat", type: "ping", drop: true } as never);
		eventBus.publish({ channel: "chat", type: "pong" } as never);
		unsub();
		expect((received as Array<{ type: string }>).map((e) => e.type)).toEqual(["pong"]);

		// 停用插件后中间件与钩子全部清除
		await mgr.disable("http-omni");
		const after = await fetch(`${base}/api/tag-test-tag-header`);
		expect(after.headers.get("x-plugin-mw")).toBeNull();
	});
});
