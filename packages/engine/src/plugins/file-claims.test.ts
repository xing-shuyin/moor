import { describe, expect, it, vi } from "vitest";
import { PluginHost, createToolRegistryPlugin, textResult } from "../index.js";
import { createFileClaimPlugin, type ClaimFilesInput } from "./file-claims.js";

const textOf = (result: { content: readonly { type: string; text?: string }[] }) => { const block = result.content[0]; return block && block.type === "text" ? (block.text ?? "") : ""; };

async function setup(hostReply = textResult("ok")) {
	const claim = vi.fn(async (_input: ClaimFilesInput) => hostReply);
	const host = new PluginHost([createToolRegistryPlugin(), createFileClaimPlugin({ claim })]);
	await host.start();
	const registry = host.get("tools");
	const call = (args: Record<string, unknown>) =>
		registry.execute({ name: "claim_files", callId: "call-1", args, sessionId: "session-1", signal: new AbortController().signal });
	return { claim, registry, call };
}

describe("file-claims plugin", () => {
	it("registers claim_files as a direct, side-effect-free builtin tool", async () => {
		const { registry } = await setup();
		const def = registry.listAll().find((entry) => entry.name === "claim_files");
		expect(def).toBeDefined();
		expect(def!.defaultExposure).toBe("direct");
		expect(def!.capabilities).toEqual([]);
		expect(def!.promptGuideline).toContain("claim_files");
		expect(def!.promptGuideline).toContain("[Parallel work]");
		expect(def!.promptGuideline).toContain("send_to_conversation");
		expect(def!.parameters).toMatchObject({ properties: { action: { enum: ["claim", "release", "list"] } } });
	});

	it("defaults to claim and forwards trimmed paths and note to the host", async () => {
		const { claim, call } = await setup();
		await call({ paths: [" src/a.ts ", ""], note: "  fixing auth  " });
		expect(claim).toHaveBeenCalledWith({ action: "claim", paths: ["src/a.ts"], note: "fixing auth" }, expect.anything());
	});

	it("rejects a claim without paths, unknown actions and non-string paths", async () => {
		const { claim, call } = await setup();
		const empty = await call({ action: "claim" });
		expect(empty.isError).toBe(true);
		expect(textOf(empty)).toContain("needs at least one path");
		const unknown = await call({ action: "steal", paths: ["src/a.ts"] });
		expect(unknown.isError).toBe(true);
		expect(textOf(unknown)).toContain('Unknown claim_files action "steal"');
		const bad = await call({ action: "claim", paths: ["src/a.ts", 42] });
		expect(bad.isError).toBe(true);
		expect(textOf(bad)).toContain("must be an array of strings");
		expect(claim).not.toHaveBeenCalled();
	});

	it("forwards list and pathless release requests", async () => {
		const { claim, call } = await setup();
		await call({ action: "list" });
		await call({ action: "release" });
		expect(claim).toHaveBeenNthCalledWith(1, { action: "list" }, expect.anything());
		expect(claim).toHaveBeenNthCalledWith(2, { action: "release" }, expect.anything());
	});
});
