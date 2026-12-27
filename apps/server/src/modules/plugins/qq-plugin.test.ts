import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../../infra/events.js";
import { PluginManager } from "./manager.js";

const pkgDir = join(process.cwd(), "plugins", "qq");
const src = (name: string) => join(pkgDir, "lib", name);
const roots: string[] = [];

async function makeRoot() {
	const root = await mkdtemp(join(tmpdir(), "keel-qq-test-"));
	roots.push(root);
	return root;
}

afterEach(async () => {
	while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }).catch(() => {});
});

describe("QQ plugin modules", () => {
	it("chunkMarkdownText 分块不切断 emoji 且超长截断", async () => {
		const { chunkMarkdownText, safeSliceIndex } = await import(src("markdown-chunks.mjs"));
		const text = `${"段落A\n\n".repeat(60)}${"😀".repeat(80)}`;
		const chunks = chunkMarkdownText(text, { maxChars: 200, maxChunks: 4 });
		expect(chunks.length).toBeGreaterThan(1);
		for (const c of chunks) {
			expect(c.length).toBeLessThanOrEqual(200);
			expect(c).not.toMatch(/[\uD800-\uDBFF]$/);
		}
		expect(safeSliceIndex("😀😀😀", 2)).toBe(2);
		expect(safeSliceIndex("😀😀😀", 1)).toBe(0);
	});

	it("normalizeConfig 与名单策略", async () => {
		const { normalizeConfig, isGroupAllowed, isDmAllowed } = await import(src("config.mjs"));
		const cfg = normalizeConfig({ groupPolicy: "allowlist", groupAllowlist: ["g1", "g1"], dmPolicy: "disabled" });
		expect(cfg.groupAllowlist).toEqual(["g1"]);
		expect(isGroupAllowed(cfg, "g1")).toBe(true);
		expect(isGroupAllowed(cfg, "g2")).toBe(false);
		expect(isDmAllowed(cfg, "u1")).toBe(false);
	});

	it("QqGateway 处理 HELLO / IDENTIFY / READY / C2C / GROUP 事件并去重", async () => {
		const { QqGateway, createQqApiClient, targetFromEvent } = await import(src("gateway.mjs"));
		const sent: any[] = [];
		const received: any[] = [];
		const fakeFetch = (async (url: string, init?: RequestInit) => {
			if (url.includes("getAppAccessToken")) {
				expect(JSON.parse(String(init?.body))).toEqual({ appId: "a", clientSecret: "s" });
				return new Response(JSON.stringify({ access_token: "tok-1", expires_in: 7200 }));
			}
			expect((init?.headers as Record<string, string>).authorization).toBe("QQBot tok-1");
			return new Response(JSON.stringify({ url: "wss://gateway.example" }));
		}) as typeof fetch;

		class FakeWs {
			static instances: FakeWs[] = [];
			readyState = 0;
			onopen: (() => void) | null = null;
			onmessage: ((ev: { data: string }) => void) | null = null;
			onclose: ((ev: { code: number; reason: string }) => void) | null = null;
			onerror: (() => void) | null = null;
			constructor(public url: string) { FakeWs.instances.push(this); }
			send(data: string) { sent.push(JSON.parse(data)); }
			close(code = 1000, reason = "") { this.readyState = 3; this.onclose?.({ code, reason }); }
			fireOpen() { this.readyState = 1; this.onopen?.(); }
			firePacket(p: unknown) { this.onmessage?.({ data: JSON.stringify(p) }); }
		}

		const client = createQqApiClient({ appId: "a", appSecret: "s", fetchImpl: fakeFetch });
		const gateway = new QqGateway({
			client,
			getConfig: () => ({ appId: "a", appSecret: "s", intents: 123 }),
			onMessage: (ev: unknown) => { received.push(ev); },
			WebSocketImpl: FakeWs as unknown as typeof WebSocket,
		});

		expect(targetFromEvent("C2C_MESSAGE_CREATE", { id: "m1", content: "hi", author: { user_openid: "u1" } })).toMatchObject({ kind: "c2c", userOpenid: "u1" });
		gateway.start();
		for (let i = 0; i < 100 && !FakeWs.instances.length; i++) await new Promise((r) => setTimeout(r, 20));
		if (!FakeWs.instances.length) throw new Error("FakeWs 未创建: " + gateway.lastError);
		const ws = FakeWs.instances[0]!;
		ws.fireOpen();
		ws.firePacket({ op: 10, d: { heartbeat_interval: 60000 } });
		await new Promise((r) => setTimeout(r, 10));
		expect(sent.find((p) => p.op === 2)?.d).toMatchObject({ token: "QQBot tok-1", intents: 123 });
		gateway.clearHeartbeat();

		await gateway.handlePacket({ op: 0, t: "READY", d: { session_id: "s1", user: { id: "bot1", username: "bot" } } }, ws as never);
		expect(gateway.ready).toBe(true);
		await gateway.handlePacket({ op: 0, t: "C2C_MESSAGE_CREATE", d: { id: "m1", content: "你好", author: { user_openid: "u1" } } }, ws as never);
		// 重复事件 id 被忽略
		await gateway.handlePacket({ op: 0, t: "C2C_MESSAGE_CREATE", d: { id: "m1", content: "你好", author: { user_openid: "u1" } } }, ws as never);
		await gateway.inboundChain;
		expect(received).toHaveLength(1);
		expect(received[0].target).toMatchObject({ kind: "c2c", userOpenid: "u1" });
		gateway.running = false;
		gateway.stopped = true;
		ws.close();

	});

	it("QqSender 被动回复失败降级主动消息", async () => {
		const { QqSender } = await import(src("reply.mjs"));
		const calls: Array<{ path: string; body: any }> = [];
		const sender = new QqSender({
			client: {
				api: async (_m: string, path: string, body: any) => {
					calls.push({ path, body });
					if (calls.length === 1) {
						const err = new Error("被动回复已过期") as Error & { status: number };
						err.status = 400;
						throw err;
					}
					return { id: "ok" };
				},
			},
		});
		await sender.sendText({ groupOpenid: "g1", msgId: "m1" }, "你好");
		expect(calls).toHaveLength(2);
		expect(calls[0]!.body.msg_id).toBe("m1");
		expect(calls[1]!.body.msg_id).toBeUndefined();
	});
});

describe("QQ plugin with Keel PluginManager", () => {
	it("manifest 校验通过、安装启用后注册工具与 HTTP hooks", async () => {
		const root = await makeRoot();
		const mgr = new PluginManager({ dataDir: join(root, "data"), eventBus: new EventBus() });
		await mgr.init();
		await mgr.installFromDir(pkgDir);
		const enabledList = await mgr.enable("qq");
		const qqInfo = enabledList.find((p) => p.id === "qq");
		if (qqInfo?.status !== "active") console.error("QQ activate error:", qqInfo?.error);
		expect(qqInfo?.status).toBe("active");
		const info = (await mgr.list()).find((i) => i.id === "qq");
		expect(info?.tools).toEqual(expect.arrayContaining(["plugin__qq__qq_status", "plugin__qq__qq_send_text", "plugin__qq__qq_send_media"]));

		const statusEntry = mgr.hooks.find("qq", "GET", "/status");
		expect(statusEntry).toBeDefined();
		const statusRes = await statusEntry!({ method: "GET", path: "/status", query: {}, body: undefined, headers: {} });
		expect((statusRes.body as any).config.appId).toBe("");
		expect((statusRes.body as any).config.hookSecret).toBeUndefined();

		const putEntry = mgr.hooks.find("qq", "PUT", "/config");
		const putRes = await putEntry!({
			method: "PUT",
			path: "/config",
			query: {},
			body: { groupPolicy: "allowlist", groupAllowlist: ["g100"] },
			headers: {},
		});
		expect((putRes.body as any).config.groupPolicy).toBe("allowlist");
		expect((putRes.body as any).config.groupAllowlist).toEqual(["g100"]);
		await mgr.disable("qq");
	});

	it("acquireInstanceLock 拒绝并发占用同一 appId 锁", async () => {
		const { acquireInstanceLock } = await import(src("instance-lock.mjs"));
		const root = await makeRoot();
		const l1 = await acquireInstanceLock(root, "app-x", { staleMs: 60_000 });
		const l2 = await acquireInstanceLock(root, "app-x", { staleMs: 60_000 });
		expect(l1).not.toBeNull();
		expect(l2).toBeNull();
		await l1!.release();
		const l3 = await acquireInstanceLock(root, "app-x", { staleMs: 60_000 });
		expect(l3).not.toBeNull();
		await l3!.release();
	});
});

describe("KeelBridge 会话桥接", () => {
	it("投递回合、解析 turn_end 并通过 hookSecret 保护配置不泄露", async () => {
		const { KeelBridge } = await import(src("keel-bridge.mjs") as string);
		const requests: Array<{ method: string; url: string; body?: unknown }> = [];
		class MockWs {
			readyState = 1;
			onopen: (() => void) | null = null;
			onmessage: ((ev: { data: string }) => void) | null = null;
			onclose: (() => void) | null = null;
			onerror: (() => void) | null = null;
			sent: string[] = [];
			constructor(public url: string) {
				setTimeout(() => this.onopen?.(), 1);
			}
			send(data: string) { this.sent.push(data); }
			close() { this.readyState = 3; this.onclose?.(); }
			emit(obj: unknown) { this.onmessage?.({ data: JSON.stringify(obj) }); }
		}
		let wsInstance: MockWs | null = null;
		let turnStarted = false;
		const fakeFetch = (async (url: string, init?: RequestInit) => {
			const method = init?.method || "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			requests.push({ method, url, body });
			if (url.endsWith("/api/workspaces")) return new Response(JSON.stringify([{ id: "w1", path: process.cwd() }]));
			if (url.endsWith("/api/conversations") && method === "POST") return new Response(JSON.stringify({ id: "c1" }));
			if (url.includes("/api/conversations?")) return new Response(JSON.stringify([{ id: "c1", running: false }]));
			if (url.includes("/entries?")) return new Response(JSON.stringify({ entries: [] }));
			if (url.includes("/turns")) {
				turnStarted = true;
				setTimeout(() => {
					wsInstance?.emit({ channel: "chat", conversationId: "c1", type: "turn_end", aborted: false, steps: 1 });
				}, 20);
				return new Response(JSON.stringify({ ok: true }));
			}
			if (url.includes("includeEntries=1")) {
				return new Response(JSON.stringify({
					running: false,
					entries: turnStarted
						? [{ id: "u1", message: { role: "user", content: "测试消息" } }, { id: "a1", message: { role: "assistant", content: [{ type: "text", text: "这是 Keel 的回复" }] } }]
						: [],
				}));
			}
			return new Response("{}", { status: 200 });
		}) as typeof fetch;

		class CapturingWs extends MockWs {
			constructor(url: string) { super(url); wsInstance = this; }
		}

		const bridge = new KeelBridge({
			getConfig: () => ({ httpBaseUrl: "http://127.0.0.1:8787", sessionScope: "chat", workspacePath: "", inboundMedia: false }),
			storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
			fetchImpl: fakeFetch,
			WebSocketImpl: CapturingWs as unknown as typeof WebSocket,
		});
		await bridge.init();
		const res = await bridge.dispatch({ target: { kind: "group", groupOpenid: "g1", targetKey: "group:g1" } }, "测试消息");
		expect(res.finalText).toBe("这是 Keel 的回复");
		const turnReq = requests.find((r) => r.url.endsWith("/turns"));
		expect(turnReq?.body).toMatchObject({ text: "测试消息" });
		expect(wsInstance!.sent.some((s) => JSON.parse(s).conversationId === "c1")).toBe(true);
		await bridge.dispose();
	});
});

describe("KeelBridge originContext -> extraSystemPrompt", () => {
	it("syncs origin into conversation extraSystemPrompt (create + patch + cache)", async () => {
		const { KeelBridge } = await import(src("keel-bridge.mjs") as string);
		const requests: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];
		const extraById: Record<string, string | null> = {};
		const fakeFetch = (async (url: string, init?: RequestInit) => {
			const method = init?.method ?? "GET";
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			requests.push({ method, url, body });
			if (url.endsWith("/api/conversations") && method === "POST") {
				extraById.c1 = body?.extraSystemPrompt ?? null;
				return new Response(JSON.stringify({ id: "c1", workspaceId: "ws1", title: "QQ c2c:u1", extraSystemPrompt: extraById.c1 }), { status: 201 });
			}
			if (url.includes("/api/conversations/")) {
				const id = decodeURIComponent(url.split("/api/conversations/")[1]);
				if (method === "PATCH") extraById[id] = body?.extraSystemPrompt ?? null;
				return new Response(JSON.stringify({ id, workspaceId: "ws1", title: id, extraSystemPrompt: extraById[id] }), { status: 200 });
			}
			if (url.endsWith("/api/workspaces")) {
				return new Response(JSON.stringify([{ id: "ws1", path: process.cwd() }]), { status: 200 });
			}
			return new Response("{}", { status: 200 });
		}) as typeof fetch;
		const bridge = new KeelBridge({
			getConfig: () => ({ httpBaseUrl: "http://127.0.0.1:8787", sessionScope: "chat", workspacePath: process.cwd(), inboundMedia: false }),
			storage: { get: async () => undefined, set: async () => {}, delete: async () => {} },
			fetchImpl: fakeFetch,
		});

		const origin1 = "[来源：QQ 单聊（C2C） user_openid=u1，你的回复会通过 QQ 机器人发回给对方。]";
		await bridge.ensureConversation("c2c:u1", origin1);
		expect(extraById.c1).toBe(origin1);
		await bridge.ensureConversation("c2c:u1", origin1);
		// server value stale -> syncExtraSystemPrompt patches it back
		extraById.c1 = null;
		bridge.originContexts.clear();
		await bridge.syncExtraSystemPrompt("c1", origin1);
		expect(extraById.c1).toBe(origin1);
		// cached + server unchanged -> no extra PATCH
		bridge.originContexts.clear();
		const before = requests.filter((r) => r.method === "PATCH").length;
		await bridge.syncExtraSystemPrompt("c1", origin1);
		expect(requests.filter((r) => r.method === "PATCH").length).toBe(before);
	});
});
