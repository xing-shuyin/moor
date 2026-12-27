import { describe, expect, it, vi } from "vitest";
import { PluginHost, createToolRegistryPlugin, textResult } from "@app/engine";
import type { PluginDef } from "@app/engine";
import { createFileProductionPlugin } from "./observe-tool.js";

const fakeToolsPlugin: PluginDef = {
	id: "test-fake-write-tools",
	requires: ["tools"],
	apply(ctx) {
		const tools = ctx.get("tools");
		for (const name of ["write", "edit"]) {
			ctx.effect(
				tools.register({
					name,
					description: `fake ${name}`,
					capabilities: ["fs:write"],
					namespace: "core",
					defaultExposure: "direct",
					parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: true },
					execute: async () => textResult(`${name} ok`),
				}),
			);
		}
		ctx.effect(
			tools.register({
				name: "read",
				description: "fake read",
				capabilities: ["fs:read"],
				namespace: "core",
				defaultExposure: "direct",
				parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: true },
				execute: async () => textResult("read ok"),
			}),
		);
	},
};

async function setup(onProduced = vi.fn((path: string) => (path.includes("api") ? "⚠ `src/api/x.ts` is claimed by \"A\" (cA)" : null))) {
	const host = new PluginHost([createToolRegistryPlugin(), fakeToolsPlugin, createFileProductionPlugin({ onProduced })]);
	await host.start();
	const registry = host.get("tools");
	const call = (name: string, args: Record<string, unknown> = {}) =>
		registry.execute({ name, callId: "call-1", args, sessionId: "session-1", signal: new AbortController().signal });
	return { onProduced, call };
}

function textOf(result: { content: readonly { type: string; text?: string }[] }): string {
	return result.content.map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("\n");
}

describe("file production middleware (observe-tool)", () => {
	it("reports successful write/edit paths and appends the warning line without marking an error", async () => {
		const { onProduced, call } = await setup();
		const write = await call("write", { path: "src/api/x.ts" });
		expect(onProduced).toHaveBeenCalledWith("src/api/x.ts", "write");
		expect(write.isError).toBeFalsy();
		expect(textOf(write)).toContain("write ok");
		expect(textOf(write)).toContain("is claimed by");

		const edit = await call("edit", { path: "src/ui/App.tsx" });
		expect(onProduced).toHaveBeenCalledWith("src/ui/App.tsx", "edit");
		expect(textOf(edit)).toBe("edit ok");
	});

	it("ignores non file-writing tools and calls without a path", async () => {
		const { onProduced, call } = await setup();
		await call("read", { path: "src/api/x.ts" });
		await call("write", {});
		await call("write", { path: "   " });
		expect(onProduced).not.toHaveBeenCalled();
	});

	it("skips failed calls and leaves no warning on errors", async () => {
		const onProduced = vi.fn((path: string) => `⚠ ${path} is claimed`);
		const failing: PluginDef = {
			id: "test-failing-write",
			requires: ["tools"],
			apply(ctx) {
				const tools = ctx.get("tools");
				ctx.effect(
					tools.register({
						name: "write",
						description: "failing write",
						capabilities: ["fs:write"],
						namespace: "core",
						defaultExposure: "direct",
						parameters: { type: "object", properties: { path: { type: "string" } }, additionalProperties: true },
						execute: async () => textResult("permission denied", true),
					}),
				);
			},
		};
		const host = new PluginHost([createToolRegistryPlugin(), failing, createFileProductionPlugin({ onProduced })]);
		await host.start();
		const result = await host.get("tools").execute({
			name: "write",
			callId: "call-1",
			args: { path: "src/a.ts" },
			sessionId: "session-1",
			signal: new AbortController().signal,
		});
		expect(onProduced).not.toHaveBeenCalled();
		expect(result.isError).toBe(true);
		expect(textOf(result)).toBe("permission denied");
	});

	it("blocks writes rejected by beforeWrite and does not call next or onProduced", async () => {
		const onProduced = vi.fn();
		const beforeWrite = vi.fn(() => ({ allow: false, message: "claimed by someone else" }));
		const host = new PluginHost([
			createToolRegistryPlugin(),
			fakeToolsPlugin,
			createFileProductionPlugin({ onProduced, beforeWrite }),
		]);
		await host.start();
		const result = await host.get("tools").execute({
			name: "write",
			callId: "call-b1",
			args: { path: "src/a.ts" },
			sessionId: "session-1",
			signal: new AbortController().signal,
		});
		expect(result.isError).toBe(true);
		expect(textOf(result)).toContain("claimed by someone else");
		expect(onProduced).not.toHaveBeenCalled();
	});

	it("requires forceReason when force=true, and appends force warning on allowed force writes", async () => {
		const onProduced = vi.fn();
		const beforeWrite = vi.fn((_path: string, _tool: string, force: boolean) =>
			force ? { allow: true, message: "Force-wrote over active claim. Reason: hotfix" } : { allow: true },
		);
		const host = new PluginHost([
			createToolRegistryPlugin(),
			fakeToolsPlugin,
			createFileProductionPlugin({ onProduced, beforeWrite }),
		]);
		await host.start();
		const missingReason = await host.get("tools").execute({
			name: "write",
			callId: "call-f1",
			args: { path: "src/a.ts", force: true },
			sessionId: "session-1",
			signal: new AbortController().signal,
		});
		expect(missingReason.isError).toBe(true);
		expect(textOf(missingReason)).toContain("forceReason");
		expect(beforeWrite).not.toHaveBeenCalled();

		const allowed = await host.get("tools").execute({
			name: "write",
			callId: "call-f2",
			args: { path: "src/a.ts", force: true, forceReason: "hotfix" },
			sessionId: "session-1",
			signal: new AbortController().signal,
		});
		expect(allowed.isError ?? false).toBe(false);
		expect(beforeWrite).toHaveBeenCalledWith("src/a.ts", "write", true, "hotfix");
		expect(onProduced).toHaveBeenCalledTimes(1);
		expect(textOf(allowed)).toContain("Force-wrote over active claim");
	});
});
