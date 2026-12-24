import { describe, expect, it } from "vitest";
import { PluginHost, createToolRegistryPlugin, textResult, type PluginDef } from "@app/engine";
import { createHostApprovalPlugin, type HostApprovalRequest } from "./host-approval.js";
import type { StoredSettings } from "../settings/index.js";

const RISKY_COMMAND = "rm -rf /tmp/app-test-target";

function toolPlugin(calls: string[]): PluginDef {
	return {
		id: "test-tools",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "bash",
					namespace: "core",
					description: "test bash",
					parameters: { type: "object", properties: { command: { type: "string" } } },
					capabilities: ["exec"],
					async execute(args) {
						calls.push(String(args.command ?? ""));
						return textResult("ran");
					},
				}),
			);
			ctx.effect(
				tools.register({
					name: "read",
					namespace: "core",
					description: "test read",
					parameters: { type: "object", properties: {} },
					capabilities: [],
					async execute() {
						return textResult("read ok");
					},
				}),
			);
		},
	};
}

async function runTool(approval: PluginDef, calls: string[], name: string, args: Record<string, unknown> = {}) {
	const host = new PluginHost([createToolRegistryPlugin(), toolPlugin(calls), approval]);
	await host.start();
	try {
		return await host.get("tools").execute({
			name,
			callId: "call-1",
			args,
			sessionId: "s",
			signal: new AbortController().signal,
		});
	} finally {
		await host.dispose();
	}
}

function settings(overrides: Partial<Pick<StoredSettings, "approvalEnabled" | "approvalRules">> = {}) {
	return { approvalEnabled: true, approvalRules: null, ...overrides };
}

function text(result: { content: readonly { type: string; text?: string }[] }): string {
	return result.content.map((b) => (b.type === "text" ? b.text ?? "" : "")).join("\n");
}

describe("createHostApprovalPlugin", () => {
	it("interactive: asks the configured handler for risky commands and runs when approved", async () => {
		const calls: string[] = [];
		const asked: Array<{ command: string; reason: string }> = [];
		const requestApproval: HostApprovalRequest = async (_call, risk) => {
			asked.push({ command: risk.command, reason: risk.reason });
			return { approved: true };
		};
		const approval = createHostApprovalPlugin({ settings: settings(), mode: "interactive", requestApproval });

		const risky = await runTool(approval, calls, "bash", { command: RISKY_COMMAND });
		expect(risky.isError ?? false).toBe(false);
		expect(calls).toEqual([RISKY_COMMAND]);
		expect(asked).toHaveLength(1);
		expect(asked[0]!.command).toBe(RISKY_COMMAND);

		const safe = await runTool(approval, calls, "read");
		expect(safe.isError ?? false).toBe(false);
		expect(asked).toHaveLength(1);
	});

	it("interactive: denial returns the user's reason and never executes the tool", async () => {
		const calls: string[] = [];
		const approval = createHostApprovalPlugin({
			settings: settings(),
			mode: "interactive",
			requestApproval: async () => ({ approved: false, reason: "user said no" }),
		});
		const result = await runTool(approval, calls, "bash", { command: RISKY_COMMAND });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("user said no");
		expect(calls).toEqual([]);
	});

	it("interactive: approval disabled allows risky commands without asking", async () => {
		const calls: string[] = [];
		let asked = 0;
		const approval = createHostApprovalPlugin({
			settings: settings({ approvalEnabled: false }),
			mode: "interactive",
			requestApproval: async () => {
				asked += 1;
				return { approved: false };
			},
		});
		const result = await runTool(approval, calls, "bash", { command: RISKY_COMMAND });
		expect(result.isError ?? false).toBe(false);
		expect(calls).toEqual([RISKY_COMMAND]);
		expect(asked).toBe(0);
	});

	it("interactive: falls back to a denial when no approval handler is wired", async () => {
		const calls: string[] = [];
		const approval = createHostApprovalPlugin({ settings: settings(), mode: "interactive" });
		const result = await runTool(approval, calls, "bash", { command: RISKY_COMMAND });
		expect(result.isError).toBe(true);
		expect(text(result)).toContain("Approval handler is not configured");
		expect(calls).toEqual([]);
	});

	it("unattended: denies risky commands with the rule reason plus hint, and allows safe commands", async () => {
		const calls: string[] = [];
		let asked = 0;
		const approval = createHostApprovalPlugin({
			settings: settings(),
			mode: "unattended",
			requestApproval: async () => {
				asked += 1;
				return { approved: true };
			},
			denyHint: "无人值守直接拒绝",
			unattendedReason: "不能询问用户",
		});

		const denied = await runTool(approval, calls, "bash", { command: RISKY_COMMAND });
		expect(denied.isError).toBe(true);
		expect(text(denied)).toContain("无人值守直接拒绝");
		expect(calls).toEqual([]);
		expect(asked).toBe(0);

		const safeBash = await runTool(approval, calls, "bash", { command: "echo hello" });
		expect(safeBash.isError ?? false).toBe(false);
		expect(calls).toEqual(["echo hello"]);

		const read = await runTool(approval, calls, "read");
		expect(read.isError ?? false).toBe(false);
	});

	it("unattended: approval disabled allows risky commands directly", async () => {
		const calls: string[] = [];
		const approval = createHostApprovalPlugin({
			settings: settings({ approvalEnabled: false }),
			mode: "unattended",
			denyHint: "unused",
		});
		const result = await runTool(approval, calls, "bash", { command: RISKY_COMMAND });
		expect(result.isError ?? false).toBe(false);
		expect(calls).toEqual([RISKY_COMMAND]);
	});
});
