import { describe, expect, it } from "vitest";
// Test-only import: the engine package's built-in tool descriptions are the canonical list of core tools.
import { BUILTIN_TOOL_DESCRIPTIONS } from "@app/engine";
import { RAW_NAME_TOOLS, TOOL_LABELS, TOOL_VISUALS, toolDisplayName, toolVisual } from "./tool-meta";

describe("built-in tool display metadata", () => {
	const builtinNames = Object.keys(BUILTIN_TOOL_DESCRIPTIONS);

	it("lists a non-trivial set of built-in tools", () => {
		expect(builtinNames.length).toBeGreaterThanOrEqual(20);
	});

	it("gives every built-in tool an explicit label or a documented raw name", () => {
		for (const name of builtinNames) {
			const raw = RAW_NAME_TOOLS.includes(name);
			const labelled = Boolean(TOOL_LABELS[name]?.trim());
			expect(raw || labelled, `Tool "${name}" needs a TOOL_LABELS entry or must be in RAW_NAME_TOOLS`).toBe(true);
			expect(TOOL_LABELS[name]?.trim(), `Tool "${name}" must not have an empty label`).not.toBe("");
			expect(toolDisplayName(name)).toBeTruthy();
		}
	});

	it("gives every built-in tool an explicit icon and tone (no silent fallback)", () => {
		for (const name of builtinNames) {
			expect(TOOL_VISUALS[name], `Tool "${name}" needs an entry in TOOL_VISUALS`).toBeDefined();
			expect(toolVisual(name)).toEqual(TOOL_VISUALS[name]);
		}
	});

	it("keeps the generic fallback for unknown / external tools", () => {
		expect(toolDisplayName("some_mcp_tool")).toBe("some_mcp_tool");
		expect(toolVisual("some_mcp_tool")).toEqual({ icon: "terminal", tone: "default" });
	});
});
