import type { AcpComponent } from "@app/acp";
import { PluginHost, createFsToolsPlugin, createToolRegistryPlugin, type ExecutionBackend } from "@app/engine";
import { describe, expect, it } from "vitest";
import { createAcpToolsPlugin, createReadOnlyGuard } from "./runtime-support.js";

describe("createReadOnlyGuard", () => {
	it("allows read-only tools and rejects mutating tools by name", async () => {
		let wrote = false;
		const backend: ExecutionBackend = {
			kind: "local",
			cwd: "/",
			async readFile() {
				return "hello";
			},
			async writeFile() {
				wrote = true;
			},
			async listDir() {
				return [];
			},
			async exec() {
				return { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
			},
		};
		const backendPlugin = {
			id: "test-backend",
			provides: ["execBackend"],
			apply(ctx: { provide(key: string, value: unknown): void }) {
				ctx.provide("execBackend", backend);
			},
		};
		const host = new PluginHost([backendPlugin, createToolRegistryPlugin(), createReadOnlyGuard(), createFsToolsPlugin()]);
		await host.start();
		try {
			const registry = host.get("tools");
			const signal = new AbortController().signal;
			const read = await registry.execute({ name: "read", callId: "c1", args: { path: "a.txt" }, sessionId: "s", signal });
			expect(read.isError ?? false).toBe(false);
			expect(read.content).toEqual([{ type: "text", text: "hello\n\n[Lines 1-1 of 1]" }]);

			const write = await registry.execute({ name: "write", callId: "c2", args: { path: "a.txt", content: "x" }, sessionId: "s", signal });
			expect(write.isError).toBe(true);
			expect(write.content[0]).toMatchObject({ type: "text" });
			expect((write.content[0] as { text: string }).text).toContain("read-only permission mode");
			expect(wrote).toBe(false);
		} finally {
			await host.dispose();
		}
	});
});

describe("createAcpToolsPlugin", () => {
	it("registers ACP tools in the engine ToolRegistry and forwards the workspace as defaultCwd", async () => {
		const calls: Array<{ name: string; args: Record<string, unknown>; defaultCwd?: string }> = [];
		const fake = {
			toolDefinitions: [
				{
					name: "acp_start",
					description: "Start an ACP task",
					parameters: { type: "object", properties: { agent: { type: "string" }, prompt: { type: "string" } } },
					readOnly: false,
				},
				{
					name: "acp_status",
					description: "Inspect an ACP task",
					parameters: { type: "object", properties: {} },
					readOnly: true,
				},
			],
			async execute(name: string, args: Record<string, unknown>, context?: { defaultCwd?: string }) {
				calls.push({ name, args, defaultCwd: context?.defaultCwd });
				return { text: '{"task":{"status":"running"}}' };
			},
		} as unknown as AcpComponent;

		const host = new PluginHost([createToolRegistryPlugin(), createAcpToolsPlugin(fake, "D:/workspace")]);
		await host.start();
		try {
			const registry = host.get("tools");
			const tools = registry.listAll();
			expect(tools.map((tool) => tool.name)).toEqual(["acp_start", "acp_status"]);
			const start = tools.find((tool) => tool.name === "acp_start")!;
			expect(start.namespace).toBe("acp");
			expect(start.readOnly).toBe(false);
			expect(tools.find((tool) => tool.name === "acp_status")!.readOnly).toBe(true);

			const result = await start.execute(
				{ agent: "codex", prompt: "hi" },
				{ sessionId: "s1", callId: "c1", signal: new AbortController().signal },
			);
			expect(result.isError ?? false).toBe(false);
			expect(result.content).toEqual([{ type: "text", text: '{"task":{"status":"running"}}' }]);
			expect(calls).toEqual([{ name: "acp_start", args: { agent: "codex", prompt: "hi" }, defaultCwd: "D:/workspace" }]);
		} finally {
			await host.dispose();
		}
	});

	it("turns component tool errors into isError results", async () => {
		const fake = {
			toolDefinitions: [{ name: "acp_wait", description: "Wait", parameters: { type: "object", properties: {} }, readOnly: true }],
			async execute() {
				return { text: "Error: task not found", isError: true };
			},
		} as unknown as AcpComponent;
		const host = new PluginHost([createToolRegistryPlugin(), createAcpToolsPlugin(fake, "D:/workspace")]);
		await host.start();
		try {
			const tool = host.get("tools").listAll()[0]!;
			const result = await tool.execute({}, { sessionId: "s1", callId: "c1", signal: new AbortController().signal });
			expect(result.isError).toBe(true);
			expect(result.content).toEqual([{ type: "text", text: "Error: task not found" }]);
		} finally {
			await host.dispose();
		}
	});
});
