import { describe, expect, it } from "vitest";
import { ToolRegistry, textResult, type ToolDef } from "@app/engine";
import {
	buildToolSearchGuideline,
	DEFAULT_DEFERRED_TOOLS,
	resolveDeferredTools,
	revealToolsFor,
} from "./deferred.js";

function tool(name: string, extra: Partial<ToolDef> = {}): ToolDef {
	return {
		name,
		description: `${name} tool`,
		parameters: { type: "object", properties: {} },
		capabilities: [],
		execute: async () => textResult("ok"),
		...extra,
	};
}

describe("on-demand tool configuration", () => {
	it("uses the built-in defaults when no custom list is stored, and honors custom lists (builtin + MCP names)", () => {
		expect(resolveDeferredTools({ deferredTools: null })).toEqual([...DEFAULT_DEFERRED_TOOLS]);
		expect(resolveDeferredTools({ deferredTools: [] })).toEqual([]);
		expect(resolveDeferredTools({ deferredTools: ["memory", "mcp__docs__search", " memory "] })).toEqual([
			"memory",
			"mcp__docs__search",
		]);
		// Removing a default-deferred builtin from the list forces it inline; adding MCP tools does not affect it.
		expect(revealToolsFor(["memory", "mcp__docs__search"])).toContain("list_models");
		expect(revealToolsFor(["memory", "mcp__docs__search"])).not.toContain("memory");
		expect(revealToolsFor([...DEFAULT_DEFERRED_TOOLS])).toEqual([]);
	});

	it("tool_search guideline lists the currently on-demand tools (or says none)", () => {
		expect(buildToolSearchGuideline([])).toContain("not needed");
		const text = buildToolSearchGuideline(["memory", "mcp__docs__search"]);
		expect(text).toContain("memory");
		expect(text).toContain("mcp__docs__search");
	});

	it("hides deferred / on-demand tools (builtin and MCP) until promoted, and reveals builtins removed from the list", () => {
		const registry = new ToolRegistry();
		registry.register(tool("read"));
		registry.register(tool("memory", { defaultExposure: "deferred" }));
		registry.register(tool("mcp__docs__search")); // MCP tools are direct by engine default
		const names = (policy: Parameters<ToolRegistry["resolveActive"]>[0]) =>
			registry.resolveActive(policy).tools.map((t) => t.name);

		// Defaults: memory hidden; MCP tool visible.
		expect(names({ onDemand: [...DEFAULT_DEFERRED_TOOLS] })).toEqual(["read", "mcp__docs__search"]);
		// User puts the MCP tool on demand too: both hidden.
		expect(names({ onDemand: [...DEFAULT_DEFERRED_TOOLS, "mcp__docs__search"] })).toEqual(["read"]);
		// tool_search promoted them for this session: both visible again.
		expect(
			names({ onDemand: [...DEFAULT_DEFERRED_TOOLS, "mcp__docs__search"], promoted: ["memory", "mcp__docs__search"] }),
		).toEqual(["read", "memory", "mcp__docs__search"]);
		// User removes memory from the on-demand list: it is revealed inline while the MCP tool stays hidden.
		expect(
			names({ onDemand: ["mcp__docs__search"], reveal: revealToolsFor(["mcp__docs__search"]) }),
		).toEqual(["read", "memory"]);
	});
});
