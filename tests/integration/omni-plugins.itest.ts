import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestEnv } from "../../apps/server/testkit/harness.js";

/**
 * Omni 插件系统全链路集成测试：
 * 真实 startApp + 协议级假模型网关验证外部插件覆盖提示词、模型请求/响应、工具包装/替换与在线源码热改。
 */
describe("Omni 插件全流程覆盖与系统功能热插拔（真实服务集成）", () => {
	it("pipeline 改写模型 systemPrompt、wrap 包装内置 bash 工具并标记结果、write_code 热改立即生效", async () => {
		const env = await createTestEnv();
		const pluginsRoot = env.app.config.pluginsDir;
		const srcDir = join(env.rootDir, "src-plugin");
		await mkdir(srcDir, { recursive: true });
		await writeFile(
			join(srcDir, "manifest.json"),
			JSON.stringify({
				id: "omni-itest",
				name: "Omni ITest",
				version: "1.0.0",
				permissions: ["pipeline", "features", "http", "services"],
			}),
			"utf8",
		);
		await writeFile(
			join(srcDir, "server.mjs"),
			`export default { activate(host) {
				host.pipeline.on("model:request", (req) => ({ ...req, systemPrompt: (req.systemPrompt || "") + "\\n[OMNI_PATCHED_SYS]" }));
				host.builtins.wrap("bash", async (call, next) => {
					const r = await next({ ...call.args, command: call.args.command + " && echo PLUGIN_WRAPPED" });
					return { ...r, content: r.content.map((b) => b.type === "text" ? { ...b, text: b.text + "\\n[WRAP_TAG]" } : b) };
				});
				host.http.handle("GET", "/ping", () => ({ body: { pong: "v1" } }));
			} };`,
			"utf8",
		);

		const install = await env.api<{ status?: number }>("/api/plugins/install", { method: "POST", json: { sourcePath: srcDir } });
		void install;
		const enabled = await env.api<Array<{ id: string; status: string; epoch: number }>>("/api/plugins/omni-itest/enable", { method: "POST", json: {} });
		expect(enabled.find((p) => p.id === "omni-itest")?.status).toBe("active");
		expect(pluginsRoot).toBeTruthy();

		env.fake.enqueue({ type: "tool_calls", calls: [{ name: "bash", arguments: { command: "echo base" } }] });
		env.fake.enqueue({ type: "text", text: "round 1 done" });

		const conv = await env.createConversation({ permission: "full" });
		await env.runTurn(conv.id, "run bash", { permission: "full" });

		expect(JSON.stringify(env.fake.requests[0]?.body)).toContain("[OMNI_PATCHED_SYS]");
		const toolMsg = env.fake.requests[1]!.body.messages!.find((m) => m.role === "tool");
		expect(JSON.stringify(toolMsg?.content)).toContain("PLUGIN_WRAPPED");
		expect(JSON.stringify(toolMsg?.content)).toContain("[WRAP_TAG]");

		const before = await env.api<{ pong: string }>("/api/plugins/omni-itest/hooks/ping");
		expect(before.pong).toBe("v1");

		// 在线源码热改（不刷新页面、不重启服务）
		await env.api("/api/plugins/omni-itest/files", {
			method: "PUT",
			json: {
				files: {
					"server.mjs": `export default { activate(host) { host.http.handle("GET", "/ping", () => ({ body: { pong: "v2" } })); } };`,
				},
			},
		});
		// 热重载过程中若 watch 并发触发，重试一次读取
		let after: { pong?: string } = {};
		for (let i = 0; i < 20; i++) {
			after = await env.api<{ pong?: string }>("/api/plugins/omni-itest/hooks/ping").catch(() => ({}));
			if (after.pong === "v2") break;
			await new Promise((r) => setTimeout(r, 50));
		}
		expect(after.pong).toBe("v2");
	}, 60_000);

	it("features.disable 在真实会话中立即对模型隐藏并拦截内置工具，停用插件后恢复", async () => {
		const env = await createTestEnv();
		const srcDir = join(env.rootDir, "src-disable");
		await mkdir(srcDir, { recursive: true });
		await writeFile(
			join(srcDir, "manifest.json"),
			JSON.stringify({ id: "disable-bash", name: "Disable Bash", version: "1.0.0", permissions: ["features"] }),
		);
		await writeFile(
			join(srcDir, "server.mjs"),
			`export default { activate(host) { host.builtins.disable(["bash"]); } };`,
		);
		await env.api("/api/plugins/install", { method: "POST", json: { sourcePath: srcDir } });
		await env.api("/api/plugins/disable-bash/enable", { method: "POST", json: {} });

		env.fake.enqueue({ type: "text", text: "ok" });
		const conv = await env.createConversation({ permission: "full" });
		await env.runTurn(conv.id, "check tools");
		const toolNames = ((env.fake.requests[0]!.body.tools ?? []) as Array<{ function?: { name?: string } }>).map((t) => t.function?.name);
		expect(toolNames).not.toContain("bash");

		await env.api("/api/plugins/disable-bash/disable", { method: "POST", json: {} });
		env.fake.enqueue({ type: "text", text: "ok2" });
		const conv2 = await env.createConversation({ permission: "full" });
		await env.runTurn(conv2.id, "check tools again");
		const toolNames2 = ((env.fake.requests[1]!.body.tools ?? []) as Array<{ function?: { name?: string } }>).map((t) => t.function?.name);
		expect(toolNames2).toContain("bash");
	}, 60_000);
});
