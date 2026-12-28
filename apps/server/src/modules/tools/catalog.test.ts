import { describe, expect, it } from "vitest";
import { listBuiltinTools } from "./catalog.js";

describe("builtin tool catalog", () => {
	it("lists the engine's built-in tools in stable order with schemas and access flags", async () => {
		const tools = await listBuiltinTools();
		expect(tools.map((t) => t.name)).toEqual([
			"read",
			"write",
			"edit",
			"ls",
			"grep",
			"find",
			"bash",
			"question",
			"spawn_subagent",
			"cancel_subagent",
			"list_subagents",
			"wait_subagent",
			"list_models",
			"tool_search",
			"compact_context",
			"codemode",
			"list_conversations",
			"read_conversation",
			"send_to_conversation",
			"start_conversation",
			"claim_files",
			"skill",
			"todo_write",
			"bg_task",
			"fetch",
			"memory",
			"schedule_task",
			"checkpoint",
			"find_references",
			"get_diagnostics",
			"go_to_definition",
		]);
		for (const tool of tools) {
			expect(tool.description.length).toBeGreaterThan(0);
			expect(tool.parameters).toMatchObject({ type: "object" });
			expect(tool.namespace).toBe("core");
		}
		const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
		expect(byName.read!.readOnly).toBe(true);
		expect(byName.ls!.readOnly).toBe(true);
		expect(byName.find!.readOnly).toBe(true);
		expect(byName.grep!.readOnly).toBe(true);
		expect(byName.write!.readOnly).toBe(false);
		expect(byName.write!.capabilities).toEqual(["fs:write"]);
		expect(byName.bash!.capabilities).toEqual(["exec"]);
		expect(byName.read!.parameters).toMatchObject({ required: ["path"] });
		expect(byName.question!.readOnly).toBe(true);
		expect(byName.spawn_subagent!.capabilities).toEqual(["spawn"]);
		expect(byName.send_to_conversation!.capabilities).toEqual(["spawn"]);
		expect(byName.list_conversations!.readOnly).toBe(true);
		expect(byName.todo_write!.readOnly).toBe(true);
		expect(byName.claim_files!.readOnly).toBe(true);
		expect(byName.claim_files!.capabilities).toEqual([]);
		expect(byName.claim_files!.parameters).toMatchObject({
			properties: { action: { enum: ["claim", "release", "list"] }, paths: { type: "array" } },
		});
		expect(byName.compact_context!.readOnly).toBe(true);
		expect(byName.compact_context!.capabilities).toEqual([]);
		expect(byName.bg_task!.capabilities).toEqual(["exec"]);
		expect(byName.fetch!.capabilities).toEqual(["net"]);
		expect(byName.fetch!.readOnly).toBe(true);
		expect(byName.memory!.capabilities).toEqual(["fs:write"]);
		expect(byName.schedule_task!.capabilities).toEqual(["spawn"]);
		expect(byName.codemode!.capabilities).toEqual(["exec"]);
		expect(byName.codemode!.readOnly).toBe(false);
		expect(byName.codemode!.parameters).toMatchObject({ required: ["code"] });
	});
});
