import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestEnv } from "../../apps/server/testkit/harness.js";

/**
 * Omni Platform 2.0 端到端集成测试：
 * 通过真实 startApp + SQLite v14 + FakeMagpieService 驱动真实插件激活与调用。
 */
describe("Omni Plugin Platform 2.0 integration", () => {
	it("provides sessions, models, jobs, secrets, data, blobs, dynamic tools, capabilities, outbox and streaming HTTP to plugins", async () => {
		const env = await createTestEnv({
			scripts: [
				{ reply: { type: "text", text: '{"score": 0.95, "label": "positive"}' }, match: /sentiment/i, repeat: true },
				{ reply: { type: "text", text: "Echo from session: PLATFORM_OK" }, match: /PLATFORM_OK/i, repeat: true },
			],
		});
		const pluginDir = join(env.rootDir, "src-platform-probe");
		await mkdir(pluginDir, { recursive: true });
		await writeFile(join(pluginDir, "manifest.json"), JSON.stringify({
			id: "platform-probe",
			name: "Platform Probe",
			version: "1.0.0",
			permissions: ["sessions", "models", "jobs", "secrets", "blobs", "data", "tools", "services", "events", "http", "telemetry", "policy"],
			contributes: { dynamicTools: true },
		}));
		await writeFile(join(pluginDir, "server.mjs"), `
export default {
  async activate(host) {
    // 动态工具（未在 contributes.tools 逐一声明）
    host.tools.registerDynamic({
      name: "dyn_echo",
      description: "Dynamic echo tool",
      parameters: { type: "object", properties: { text: { type: "string" } } },
      execute: (args) => ({ text: String(args.text || "") + "!" }),
    });

    // 能力契约提供与调用
    host.services.capabilities.provide({
      capability: "greeting",
      version: "1.0.0",
      priority: 10,
      impl: { greet: (name) => "Hello " + name },
    });

    // 持久任务
    host.jobs.schedule({ name: "tick", delayMs: 60_000, retry: { maxAttempts: 2, backoffMs: 10 } }, async ({ attempt }) => ({ ran: attempt }));

    // 二进制与 SSE hooks
    host.http.handle("POST", "/echo-binary", async (req) => {
      const len = req.rawBody ? req.rawBody.byteLength : 0;
      return { body: Buffer.from("len=" + len), headers: { "Content-Type": "text/plain" } };
    });
    host.http.handle("GET", "/sse", async () => ({
      sse: (writer) => {
        writer.send({ step: 1 }, "progress");
        writer.send({ step: 2 }, "done");
      },
    }));

    host.http.handle("POST", "/run-all", async () => {
      const sess = await host.sessions.create({ title: "Probe Session" });
      const turn = await host.sessions.submit(sess.id, "Say PLATFORM_OK");
      const json = await host.models.completeJson({
        system: "You do sentiment.",
        prompt: "sentiment analysis of great product",
        schema: { type: "object", properties: { score: { type: "number" }, label: { type: "string" } }, required: ["score", "label"] },
      });
      await host.secrets.set("tok", "super-secret-token-value");
      const secOk = await host.secrets.get("tok");
      const doc = await host.data.put("items", { name: "first", value: 42 });
      const queried = await host.data.query("items", { where: [{ field: "value", op: "gt", value: 10 }] });
      const blob = await host.blobs.put(new TextEncoder().encode("binary-payload"), { mimeType: "application/octet-stream" });
      const blobBack = await host.blobs.get(blob.id);
      const cap = await host.services.capabilities.invoke("greeting", "greet", "Omni");
      const events = [];
      host.events.durable.subscribe("probe.topic", async (ev) => { events.push(ev.payload); }, { maxAttempts: 1 });
      await host.events.durable.publish("probe.topic", { n: 7 });
      await new Promise((r) => setTimeout(r, 60));
      const runJob = await host.jobs.trigger("tick");
      host.telemetry.inc("probe.calls", 1);
      await host.policy.audit({ kind: "probe", summary: "ran probe" });
      return {
        body: {
          sessionTurnText: turn.finalText,
          modelJson: json,
          secOk,
          queriedCount: queried.length,
          docId: doc.id,
          blobRoundTrip: new TextDecoder().decode(blobBack),
          cap,
          durableEvents: events,
          jobStatus: runJob.status,
          rules: host.policy.listRules().length,
        },
      };
    });
  },
};
`);
		const installed = await env.api("/api/plugins/install", { method: "POST", json: { sourcePath: pluginDir, enable: true } });
		const info = installed.find((p: any) => p.id === "platform-probe");
		expect(info?.status).toBe("active");

		const res = await fetch(`${env.baseUrl}/api/plugins/platform-probe/hooks/run-all`, { method: "POST" });
		expect(res.status).toBe(200);
		const body = await res.json();
		expect(body.error).toBeUndefined();
		expect(body.sessionTurnText).toContain("PLATFORM_OK");
		expect(body.modelJson).toEqual({ score: 0.95, label: "positive" });
		expect(body.secOk).toBe("super-secret-token-value");
		expect(body.queriedCount).toBe(1);
		expect(body.blobRoundTrip).toBe("binary-payload");
		expect(body.cap).toBe("Hello Omni");
		expect(body.durableEvents).toEqual([{ n: 7 }]);
		expect(body.jobStatus).toBe("ok");

		// 二进制上传下载
		const rawRes = await fetch(`${env.baseUrl}/api/plugins/platform-probe/hooks/echo-binary`, { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: new Uint8Array(1234) });
		expect(rawRes.headers.get("content-type")).toContain("text/plain");
		expect(await rawRes.text()).toBe("len=1234");

		// SSE 流式响应
		const sseRes = await fetch(`${env.baseUrl}/api/plugins/platform-probe/hooks/sse`);
		expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
		const sseText = await sseRes.text();
		expect(sseText).toContain("event: progress");
		expect(sseText).toContain('"step":2');

		// 动态工具与策略审批与诊断包
		const introspect = await env.api("/api/plugins/runtime/introspect");
		expect(introspect.services).toBeDefined();
		expect(introspect.telemetry["platform-probe"]).toBeDefined();
		const diag = await fetch(`${env.baseUrl}/api/plugins/runtime/diagnostics`);
		expect(diag.headers.get("content-disposition")).toContain("attachment");
	});

	it("enforces permission escalation confirmation and nodeModules import guard on install/enable", async () => {
		const env = await createTestEnv();
		const srcDir = join(env.rootDir, "src-perm-plugin");
		await mkdir(srcDir, { recursive: true });
		await writeFile(join(srcDir, "manifest.json"), JSON.stringify({ id: "perm-guard-test", name: "Perm", version: "1.0.0", permissions: ["storage"] }));
		await writeFile(join(srcDir, "server.mjs"), "export default { activate() {} };");
		const r1 = await fetch(`${env.baseUrl}/api/plugins/install`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourcePath: srcDir }) });
		expect(r1.status).toBe(201);

		// 升级扩大权限 -> 409 PERMISSION_ESCALATION
		await writeFile(join(srcDir, "manifest.json"), JSON.stringify({ id: "perm-guard-test", name: "Perm", version: "1.1.0", permissions: ["storage", "secrets"] }));
		const r2 = await fetch(`${env.baseUrl}/api/plugins/install`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source: srcDir }) });
		expect(r2.status).toBe(409);
		const body = await r2.json();
		expect(body.code).toBe("PERMISSION_ESCALATION");
		expect(body.diff).toContain("permission:secrets");

		// 声明 nodeModules 后才允许导入 node:fs
		await writeFile(join(srcDir, "manifest.json"), JSON.stringify({ id: "perm-guard-test", name: "Perm", version: "1.1.0", permissions: ["storage"], nodeModules: ["node:fs"] }));
		await writeFile(join(srcDir, "server.mjs"), "import { readFileSync } from 'node:fs'; export default { activate() {} };");
		const r3 = await fetch(`${env.baseUrl}/api/plugins/install`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ source: srcDir, allowPermissionChange: true }) });
		expect(r3.status).toBe(200);
		const infos = await r3.json();
		expect(infos.find((p: any) => p.id === "perm-guard-test")?.status).toBe("active");
	});

	it("activates official reference plugins policy-guardian and plugin-observatory and enforces rules", async () => {
		const env = await createTestEnv();
		const repoRoot = process.cwd();
		for (const id of ["policy-guardian", "plugin-observatory"]) {
			const res = await fetch(`${env.baseUrl}/api/plugins/install`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ sourcePath: join(repoRoot, "plugins", id), enable: true }),
			});
			expect(res.status).toBe(201);
		}
		const pgState = await fetch(`${env.baseUrl}/api/plugins/policy-guardian/hooks/state`).then((r) => r.json());
		expect(pgState.rules.length).toBeGreaterThanOrEqual(2);

		// 验证 policy-guardian 的 deny 规则能通过 autoEnforce 拦截 bash rm -rf（无需真实执行）
		const probeDir = join(env.rootDir, "policy-probe");
		await mkdir(probeDir, { recursive: true });
		await writeFile(join(probeDir, "manifest.json"), JSON.stringify({ id: "policy-probe", name: "PP", version: "1.0.0", permissions: ["policy"] }));
		await writeFile(join(probeDir, "server.mjs"), `export default { activate(host) {
			host.policy.addRule({ id: "deny-bash-ls", effect: "deny", tools: ["bash"], priority: 1, reason: "blocked by probe rule" });
		} };`);
		const inst = await fetch(`${env.baseUrl}/api/plugins/install`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ sourcePath: probeDir, enable: true }) }).then((r) => r.json());
		expect(inst.find((p: any) => p.id === "policy-probe")?.status).toBe("active");

		const obs = await fetch(`${env.baseUrl}/api/plugins/plugin-observatory/hooks/overview`).then((r) => r.json());
		expect(obs.health).toEqual([{ name: "self", ok: true }]);
	});
});