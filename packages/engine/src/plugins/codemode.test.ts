import { describe, expect, it } from "vitest";
import { PluginHost, createToolRegistryPlugin, textResult } from "../index.js";
import type { ToolDef, ToolPolicy } from "../runtime/tool-registry.js";
import { createCodemodePlugin } from "./codemode.js";

function tool(name: string, extra: Partial<ToolDef> = {}): ToolDef {
	return {
		name,
		description: `${name} tool`,
		parameters: { type: "object", properties: {} },
		capabilities: [],
		execute: async (args) => textResult(`${name}:${JSON.stringify(args)}`, false, { echo: name }),
		...extra,
	};
}

async function setup(
	run: Parameters<typeof createCodemodePlugin>[0]["run"],
	options: { policy?: () => ToolPolicy; timeoutMs?: number; maxToolCalls?: number } = {},
) {
	const policy = options.policy ?? (() => ({}));
	const host = new PluginHost([
		createToolRegistryPlugin(),
		createCodemodePlugin({
			run,
			getPolicy: policy,
			...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
			...(options.maxToolCalls !== undefined ? { maxToolCalls: options.maxToolCalls } : {}),
		}),
	]);
	await host.start();
	const registry = host.get("tools");
	registry.register(tool("read", { capabilities: ["fs:read"] }));
	registry.register(tool("write", { capabilities: ["fs:write"] }));
	registry.register(tool("question", { defaultExposure: "model-only" }));
	registry.register(tool("deferred_tool", { defaultExposure: "deferred" }));
	registry.register(tool("script_only", { defaultExposure: "codemode" }));
	registry.register(tool("hidden_tool", { defaultExposure: "hidden" }));
	registry.register(tool("disabled_tool"));
	registry.register(tool("ondemand_tool"));
	return { host, registry };
}

describe("codemode plugin", () => {
	it("exposes only script-callable tools for the current policy (no model-only/hidden/disabled/codemode recursion)", async () => {
		let seenNames: string[] = [];
		const { host, registry } = await setup(
			async (request) => {
				seenNames = request.tools.map((t) => t.name);
				return { output: "ok" };
			},
			{
				policy: () => ({
					disabled: ["disabled_tool"],
					onDemand: ["ondemand_tool"],
					promoted: ["deferred_tool"],
				}),
			},
		);
		try {
			const codemode = registry.get("codemode")!;
			const res = await codemode.execute({ code: "return 1" }, { sessionId: "s", callId: "c", signal: new AbortController().signal });
			expect(res.isError ?? false).toBe(false);
			expect(seenNames).toEqual(["read", "write", "deferred_tool", "script_only"]);
			expect(seenNames).not.toContain("codemode");
			expect(seenNames).not.toContain("question");
			expect(seenNames).not.toContain("hidden_tool");
			expect(seenNames).not.toContain("disabled_tool");
			expect(seenNames).not.toContain("ondemand_tool");
		} finally {
			await host.dispose();
		}
	});

	it("respects readOnlyOnly when resolving script tools", async () => {
		const { host, registry } = await setup(
			async (request) => ({ output: request.tools.map((t) => t.name).join(",") }),
			{ policy: () => ({ readOnlyOnly: true }) },
		);
		try {
			const res = await registry.get("codemode")!.execute(
				{ code: "return Object.keys(tools)" },
				{ sessionId: "s", callId: "c", signal: new AbortController().signal },
			);
			const text = res.content[0]?.type === "text" ? res.content[0].text : "";
			expect(text.split(",")).toContain("read");
			expect(text.split(",")).toContain("script_only");
			expect(text.split(",")).not.toContain("write");
		} finally {
			await host.dispose();
		}
	});

	it("forwards inner calls through the registry middleware chain and formats output + logs", async () => {
		const order: string[] = [];
		const { host, registry } = await setup(async (request) => {
			order.push(`tools:${request.tools.map((t) => t.name).join(",")}`);
			const first = await request.callTool("read", { path: "a.ts" });
			const second = await request.callTool("write", { path: "b.ts", content: "x" });
			return {
				output: `${first.text} | ${second.text} | ${JSON.stringify(first)}`,
				logs: ["[log] hi"],
				details: { toolCalls: 2 },
			};
		});
		registry.use(async (call, next) => {
			order.push(`mw:${call.tool.name}:${call.callId}`);
			return next();
		});
		try {
			const res = await registry.get("codemode")!.execute(
				{ code: "return 1" },
				{ sessionId: "s", callId: "call-1", signal: new AbortController().signal },
			);
			expect(res.isError ?? false).toBe(false);
			const text = res.content[0]?.type === "text" ? res.content[0].text : "";
			expect(text).toContain('read:{"path":"a.ts"}');
			expect(text).toContain('write:{"path":"b.ts","content":"x"}');
			expect(text).toContain("[console]\n[log] hi");
			expect(text).toContain('"details"');
			expect(order).toContain("mw:read:call-1:codemode:1");
			expect(order).toContain("mw:write:call-1:codemode:2");
		} finally {
			await host.dispose();
		}
	});

	it("rejects unavailable tools from scripts with a helpful error", async () => {
		const { host, registry } = await setup(async (request) => {
			try {
				await request.callTool("question", { questions: [] });
				return { output: "should not happen" };
			} catch (error) {
				return { output: error instanceof Error ? error.message : String(error), isError: true };
			}
		});
		registry.use(async (call, next) => {
			if (call.tool.name === "write") return textResult("blocked by approval", true);
			return next();
		});
		try {
			const res = await registry.get("codemode")!.execute(
				{ code: "return 1" },
				{ sessionId: "s", callId: "c", signal: new AbortController().signal },
			);
			expect(res.isError).toBe(true);
			expect(res.content[0]?.type === "text" ? res.content[0].text : "").toContain('Tool "question" is not available');
		} finally {
			await host.dispose();
		}
	});

	it("aborts running scripts after the timeout and marks the result timedOut", async () => {
		const { host, registry } = await setup(
			(request) =>
				new Promise((resolve) => {
					request.signal.addEventListener("abort", () => resolve({ output: "aborted", isError: true, aborted: true }), {
						once: true,
					});
				}),
			{ timeoutMs: 25 },
		);
		try {
			const res = await registry.get("codemode")!.execute(
				{ code: "await tools.read({})" },
				{ sessionId: "s", callId: "c", signal: new AbortController().signal },
			);
			expect(res.isError).toBe(true);
			const text = res.content[0]?.type === "text" ? res.content[0].text : "";
			expect(text).toContain("timed out after 25ms");
			expect(res.details).toMatchObject({ timedOut: true });
		} finally {
			await host.dispose();
		}
	});
});
