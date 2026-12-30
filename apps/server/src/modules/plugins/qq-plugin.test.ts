import { createHmac } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EventBus } from "../../infra/events.js";
import { PluginManager } from "./manager.js";

const pkgDir = join(process.cwd(), "plugins", "qq");
const src = (name: string) => join(pkgDir, "lib", name);
const roots: string[] = [];
const servers: Server[] = [];

async function makeRoot() {
	const root = await mkdtemp(join(tmpdir(), "moor-qq-test-"));
	roots.push(root);
	return root;
}

afterEach(async () => {
	while (servers.length) {
		const s = servers.pop()!;
		await new Promise<void>((resolve) => s.close(() => resolve()));
	}
	while (roots.length) await rm(roots.pop()!, { recursive: true, force: true }).catch(() => {});
});

/** 本机 loopback Webhook 接收器：记录收到的请求并可等待第 N 条。 */
async function startWebhookReceiver() {
	const received: Array<{ headers: Record<string, unknown>; body: any; raw: string }> = [];
	const server = createServer((req, res) => {
		const chunks: Buffer[] = [];
		req.on("data", (c: Buffer) => chunks.push(c));
		req.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			let body: unknown = raw;
			try {
				body = JSON.parse(raw);
			} catch {
				/* 保留原始文本 */
			}
			received.push({ headers: req.headers as Record<string, unknown>, body, raw });
			res.writeHead(200, { "content-type": "application/json" });
			res.end('{"ok":true}');
		});
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
	servers.push(server);
	const address = server.address();
	const port = typeof address === "object" && address ? address.port : 0;
	const url = `http://127.0.0.1:${port}/qq`;
	const wait = async (count = 1, timeoutMs = 5000) => {
		const start = Date.now();
		while (received.length < count) {
			if (Date.now() - start > timeoutMs) throw new Error(`等待 webhook 投递超时（已收到 ${received.length}/${count}）`);
			await new Promise((r) => setTimeout(r, 10));
		}
		return received;
	};
	return { url, received, wait };
}

describe("QQ 插件模块", () => {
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

	it("normalizeConfig 归一化新配置形状并钳制范围，publicConfig 脱敏", async () => {
		const { normalizeConfig, publicConfig, DEFAULT_CONFIG } = await import(src("config.mjs"));
		const cfg = normalizeConfig({
			appId: " a ",
			appSecret: "secret-123456",
			maxInbox: 99999,
			webhookRetries: -3,
			webhookTimeoutMs: 10,
			maxChunkChars: 1,
			// 旧桥接字段应被丢弃
			groupPolicy: "allowlist",
			groupAllowlist: ["g1"],
			commandPrefix: "!",
			sessionScope: "sender",
			workspacePath: "D:/x",
		});
		expect(cfg.appId).toBe("a");
		expect(cfg.maxInbox).toBe(5000);
		expect(cfg.webhookRetries).toBe(0);
		expect(cfg.webhookTimeoutMs).toBe(1000);
		expect(cfg.maxChunkChars).toBe(200);
		expect(cfg.intents).toBe(DEFAULT_CONFIG.intents);
		for (const legacy of ["groupPolicy", "groupAllowlist", "commandPrefix", "sessionScope", "workspacePath", "ackMessage"]) {
			expect(cfg).not.toHaveProperty(legacy);
		}
		const pub = publicConfig(cfg);
		expect(pub).not.toHaveProperty("appSecret");
		expect(pub.appSecretSet).toBe(true);
		expect(pub.appSecretPreview).toBe("se******56");
	});

	it("buildEnvelope 归一消息信封，targetFromKey 解析发送目标", async () => {
		const { buildEnvelope, stripRaw, targetFromKey } = await import(src("envelope.mjs"));
		const env = buildEnvelope({
			type: "GROUP_AT_MESSAGE_CREATE",
			id: "m1",
			text: " 你好 ",
			timestamp: 1700000000000,
			author: { userOpenid: "u1", isBot: false },
			target: { kind: "group", groupOpenid: "g1", userOpenid: "u1", msgId: "m1", targetKey: "group:g1" },
			attachments: [{ url: "https://x/y.png" }],
			raw: { id: "m1", content: " 你好 " },
		});
		expect(env).toMatchObject({
			id: "m1",
			type: "GROUP_AT_MESSAGE_CREATE",
			kind: "group",
			text: " 你好 ",
			at: 1700000000000,
			author: { userOpenid: "u1", isBot: false },
			target: { kind: "group", targetKey: "group:g1", msgId: "m1", groupOpenid: "g1", userOpenid: "u1" },
		});
		expect(env.attachments).toHaveLength(1);
		expect(env.raw).toEqual({ id: "m1", content: " 你好 " });
		expect(stripRaw(env)).not.toHaveProperty("raw");

		expect(targetFromKey("group:g1")).toMatchObject({ groupOpenid: "g1" });
		expect(targetFromKey("c2c:u1")).toMatchObject({ userOpenid: "u1" });
		expect(targetFromKey("channel:c1")).toMatchObject({ channelId: "c1" });
		expect(targetFromKey("dm:c2")).toMatchObject({ channelId: "c2" });
		expect(targetFromKey("")).toBeNull();
		expect(targetFromKey("unknown:x")).toBeNull();
		expect(targetFromKey("group:")).toBeNull();
	});

	it("Inbox 分配单调 seq、按容量裁剪、支持过滤查询", async () => {
		const { Inbox } = await import(src("inbox.mjs"));
		const inbox = new Inbox({ capacity: 10 });
		for (let i = 1; i <= 12; i++) {
			inbox.push({ id: `m${i}`, type: "C2C_MESSAGE_CREATE", kind: i % 2 ? "c2c" : "group", text: `t${i}`, at: i, author: {}, target: { kind: "x", targetKey: `c2c:u${i}`, msgId: `m${i}` }, attachments: [], raw: { i } });
		}
		expect(inbox.head()).toBe(12);
		expect(inbox.size()).toBe(10);
		expect(inbox.firstSeq()).toBe(3);
		const all = inbox.list({ limit: 50 });
		expect(all).toHaveLength(10);
		expect(all[0]).not.toHaveProperty("raw");
		expect(inbox.list({ limit: 2 }).map((m: any) => m.seq)).toEqual([11, 12]);
		expect(inbox.list({ since: 10 }).map((m: any) => m.seq)).toEqual([11, 12]);
		expect(inbox.list({ kind: "group", limit: 50 }).every((m: any) => m.kind === "group")).toBe(true);
		expect(inbox.list({ targetKey: "c2c:u12" }).map((m: any) => m.id)).toEqual(["m12"]);
		expect(inbox.list({ limit: 1, includeRaw: true })[0].raw).toEqual({ i: 12 });
		expect(inbox.get("m12")?.seq).toBe(12);
	});

	it("WebhookDispatcher 签名/过滤/includeRaw/停用/删除与持久化", async () => {
		const { WebhookDispatcher, normalizeWebhookInput } = await import(src("webhooks.mjs"));
		const deliveries: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
		const fetchImpl = (async (url: string, init?: RequestInit) => {
			deliveries.push({ url, headers: (init?.headers || {}) as Record<string, string>, body: String(init?.body ?? "") });
			return new Response('{"ok":true}', { status: 200 });
		}) as typeof fetch;
		let persisted: unknown[] = [];
		const dispatcher = new WebhookDispatcher({
			fetchImpl,
			persist: async (list: unknown[]) => {
				persisted = list;
			},
			getConfig: () => ({ webhookTimeoutMs: 5000, webhookRetries: 0 }),
		});
		const all = await dispatcher.upsert({ url: "http://hook.local/all", secret: "s3cret" });
		const groupOnly = await dispatcher.upsert({ url: "http://hook.local/group", kinds: ["group"], includeRaw: true });
		expect(all).toMatchObject({ url: "http://hook.local/all", hasSecret: true, enabled: true, kinds: [] });
		expect(all).not.toHaveProperty("secret");
		expect(persisted).toHaveLength(2);

		const envelope = {
			seq: 5,
			id: "m5",
			type: "GROUP_AT_MESSAGE_CREATE",
			kind: "group",
			text: "hi",
			at: 1,
			author: { userOpenid: "u1", isBot: false },
			target: { kind: "group", targetKey: "group:g1", msgId: "m5", groupOpenid: "g1" },
			attachments: [],
			raw: { secret: "raw-payload" },
		};
		dispatcher.forward(envelope);
		// 等待两条投递完成（每目标串行链）
		for (let i = 0; i < 100 && deliveries.length < 2; i++) await new Promise((r) => setTimeout(r, 10));
		expect(deliveries).toHaveLength(2);
		const signed = deliveries.find((d) => d.url.endsWith("/all"))!;
		const expected = `sha256=${createHmac("sha256", "s3cret").update(signed.body).digest("hex")}`;
		expect(signed.headers["x-qq-signature"]).toBe(expected);
		expect(signed.headers["x-qq-event"]).toBe("message");
		expect(JSON.parse(signed.body).message).not.toHaveProperty("raw");
		const withRaw = deliveries.find((d) => d.url.endsWith("/group"))!;
		expect(withRaw.headers["x-qq-signature"]).toBeUndefined();
		expect(JSON.parse(withRaw.body).message.raw).toEqual({ secret: "raw-payload" });

		// c2c 消息不投给仅 group 的 Webhook；停用后全不投
		deliveries.length = 0;
		dispatcher.forward({ ...envelope, seq: 6, id: "m6", kind: "c2c", target: { ...envelope.target, kind: "c2c", targetKey: "c2c:u1" } });
		for (let i = 0; i < 100 && deliveries.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
		expect(deliveries.map((d) => d.url)).toEqual(["http://hook.local/all"]);
		await dispatcher.upsert({ id: all.id, enabled: false });
		deliveries.length = 0;
		dispatcher.forward({ ...envelope, seq: 7, id: "m7" });
		await new Promise((r) => setTimeout(r, 50));
		expect(deliveries.map((d) => d.url)).toEqual(["http://hook.local/group"]);

		expect(await dispatcher.remove(groupOnly.id)).toBe(true);
		expect(await dispatcher.remove(groupOnly.id)).toBe(false);
		expect(dispatcher.listPublic().map((w: any) => w.id)).toEqual([all.id]);
		expect(() => normalizeWebhookInput({ url: "ftp://x" })).toThrow(/http/);
		expect(() => normalizeWebhookInput({ url: "" })).toThrow();
		dispatcher.dispose();
	});

	it("WebhookDispatcher 失败重试后成功；全失败计入统计", async () => {
		const { WebhookDispatcher } = await import(src("webhooks.mjs"));
		let calls = 0;
		const fetchImpl = (async () => {
			calls += 1;
			return new Response("boom", { status: calls < 2 ? 500 : 200 });
		}) as typeof fetch;
		const dispatcher = new WebhookDispatcher({
			fetchImpl,
			getConfig: () => ({ webhookTimeoutMs: 5000, webhookRetries: 1 }),
		});
		const wh = await dispatcher.upsert({ url: "http://hook.local/flaky" });
		const envelope = { seq: 1, id: "m1", type: "C2C_MESSAGE_CREATE", kind: "c2c", text: "x", at: 1, author: {}, target: { kind: "c2c", targetKey: "c2c:u1", msgId: "m1" }, attachments: [], raw: null };
		const res = await dispatcher.deliver(wh, envelope, "message");
		expect(res.delivered).toBe(true);
		expect(calls).toBe(2);
		expect(dispatcher.summary().delivered).toBe(1);

		const failing = new WebhookDispatcher({
			fetchImpl: (async () => new Response("nope", { status: 503 })) as typeof fetch,
			getConfig: () => ({ webhookTimeoutMs: 5000, webhookRetries: 0 }),
		});
		const bad = await failing.upsert({ url: "http://hook.local/down" });
		const failed = await failing.deliver(bad, envelope, "message");
		expect(failed.delivered).toBe(false);
		expect(failing.summary().failed).toBe(1);
		expect(failing.listPublic()[0].stats.lastError).toContain("503");
		dispatcher.dispose();
		failing.dispose();
	});

	it("MessageService.ingest 分配 seq、计数并触发 Webhook 转发", async () => {
		const { MessageService } = await import(src("pipeline.mjs"));
		const { Inbox } = await import(src("inbox.mjs"));
		const { WebhookDispatcher } = await import(src("webhooks.mjs"));
		const deliveries: string[] = [];
		const dispatcher = new WebhookDispatcher({
			fetchImpl: (async (url: string) => {
				deliveries.push(url);
				return new Response("{}", { status: 200 });
			}) as typeof fetch,
			getConfig: () => ({ webhookTimeoutMs: 5000, webhookRetries: 0 }),
		});
		await dispatcher.upsert({ url: "http://hook.local/relay" });
		const service = new MessageService({ inbox: new Inbox({ capacity: 10 }), dispatcher });
		const first = service.ingest({
			type: "C2C_MESSAGE_CREATE",
			id: "m1",
			text: "你好",
			author: { userOpenid: "u1", isBot: false },
			target: { kind: "c2c", userOpenid: "u1", msgId: "m1", targetKey: "c2c:u1" },
			attachments: [],
			raw: { content: "你好" },
		});
		expect(first.seq).toBe(1);
		expect(first.target.targetKey).toBe("c2c:u1");
		expect(service.stats()).toMatchObject({ receivedCount: 1, headSeq: 1, inboxSize: 1 });
		for (let i = 0; i < 100 && deliveries.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
		expect(deliveries).toEqual(["http://hook.local/relay"]);
		dispatcher.dispose();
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
			constructor(public url: string) {
				FakeWs.instances.push(this);
			}
			send(data: string) {
				sent.push(JSON.parse(data));
			}
			close(code = 1000, reason = "") {
				this.readyState = 3;
				this.onclose?.({ code, reason });
			}
			fireOpen() {
				this.readyState = 1;
				this.onopen?.();
			}
			firePacket(p: unknown) {
				this.onmessage?.({ data: JSON.stringify(p) });
			}
		}

		const client = createQqApiClient({ appId: "a", appSecret: "s", fetchImpl: fakeFetch });
		const gateway = new QqGateway({
			client,
			getConfig: () => ({ appId: "a", appSecret: "s", intents: 123 }),
			onMessage: (ev: unknown) => {
				received.push(ev);
			},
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
		// 群全量消息正文不再被截掉首词（只剔除 <@id> 标记）
		await gateway.handlePacket(
			{ op: 0, t: "GROUP_MESSAGE_CREATE", d: { id: "m2", group_openid: "g1", content: "hello world <@bot>", mentions: [{ id: "bot" }], author: { member_openid: "u2" } } },
			ws as never,
		);
		await gateway.inboundChain;
		expect(received).toHaveLength(2);
		expect(received[0].target).toMatchObject({ kind: "c2c", userOpenid: "u1" });
		expect(received[1].text).toBe("hello world");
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

describe("QQ 插件与 Moor PluginManager 集成", () => {
	it("安装启用后注册工具与 hooks；Webhook 注册/测试投递/删除；/send 校验", async () => {
		const root = await makeRoot();
		const mgr = new PluginManager({ dataDir: join(root, "data"), eventBus: new EventBus() });
		await mgr.init();
		await mgr.installFromDir(pkgDir);
		const enabledList = await mgr.enable("qq");
		const qqInfo = enabledList.find((p) => p.id === "qq");
		if (qqInfo?.status !== "active") console.error("QQ activate error:", qqInfo?.error);
		expect(qqInfo?.status).toBe("active");
		const info = mgr.list().find((i) => i.id === "qq");
		expect(info?.tools).toEqual(expect.arrayContaining(["plugin__qq__qq_status", "plugin__qq__qq_send_text", "plugin__qq__qq_send_media"]));

		const hook = (method: string, path: string) => {
			const fn = mgr.hooks.find("qq", method, path);
			if (!fn) throw new Error(`hook 未注册：${method} ${path}`);
			return fn;
		};

		const statusRes = await hook("GET", "/status")({ method: "GET", path: "/status", query: {}, body: undefined, headers: {} });
		const statusBody = statusRes.body as any;
		expect(statusBody.config.appId).toBe("");
		expect(statusBody.config.hookSecret).toBeUndefined();
		expect(statusBody.recentMessages).toEqual([]);
		expect(statusBody.stats.receivedCount).toBe(0);
		expect(statusBody.webhooks).toEqual([]);

		const putRes = await hook("PUT", "/config")({
			method: "PUT",
			path: "/config",
			query: {},
			body: { webhookRetries: 1, maxInbox: 50 },
			headers: {},
		});
		expect((putRes.body as any).config).toMatchObject({ webhookRetries: 1, maxInbox: 50 });

		// 注册 Webhook（带签名密钥）
		const receiver = await startWebhookReceiver();
		const createRes = await hook("POST", "/webhooks")({
			method: "POST",
			path: "/webhooks",
			query: {},
			body: { url: receiver.url, secret: "top-secret", kinds: ["group", "c2c"] },
			headers: {},
		});
		expect((createRes.body as any).ok).toBe(true);
		const webhookId = (createRes.body as any).webhook.id as string;
		expect((createRes.body as any).webhook.hasSecret).toBe(true);
		expect((createRes.body as any).webhook).not.toHaveProperty("secret");

		const listRes = await hook("GET", "/webhooks")({ method: "GET", path: "/webhooks", query: {}, body: undefined, headers: {} });
		expect((listRes.body as any).webhooks.map((w: any) => w.id)).toEqual([webhookId]);

		// 测试投递：本机 loopback 实收，签名可校验
		const testRes = await hook("POST", "/webhook/test")({
			method: "POST",
			path: "/webhook/test",
			query: {},
			body: { id: webhookId },
			headers: {},
		});
		expect((testRes.body as any)).toMatchObject({ ok: true, delivered: true });
		const [delivery] = await receiver.wait(1);
		expect(delivery!.headers["x-qq-event"]).toBe("test");
		expect(delivery!.headers["x-qq-signature"]).toBe(`sha256=${createHmac("sha256", "top-secret").update(delivery!.raw).digest("hex")}`);
		expect((delivery!.body as any).message).toMatchObject({ type: "TEST", kind: "c2c" });

		// /send 校验：无目标报错（不会真的打 QQ API）
		const sendRes = await hook("POST", "/send")({ method: "POST", path: "/send", query: {}, body: { text: "hi" }, headers: {} });
		expect(sendRes.status).toBe(400);
		expect((sendRes.body as any).ok).toBe(false);
		const sendEmptyRes = await hook("POST", "/send")({
			method: "POST",
			path: "/send",
			query: {},
			body: { targetKey: "group:g1", text: "" },
			headers: {},
		});
		expect(sendEmptyRes.status).toBe(400);

		// 删除 Webhook（POST /webhooks/remove）
		const removeRes = await hook("POST", "/webhooks/remove")({
			method: "POST",
			path: "/webhooks/remove",
			query: {},
			body: { id: webhookId },
			headers: {},
		});
		expect((removeRes.body as any).webhooks).toEqual([]);
		const removeAgain = await hook("POST", "/webhooks/remove")({
			method: "POST",
			path: "/webhooks/remove",
			query: {},
			body: { id: webhookId },
			headers: {},
		});
		expect(removeAgain.status).toBe(404);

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
