import { describe, expect, it } from "vitest";
import { bootstrapPluginContext, getPluginContextSnapshot, subscribePluginContext, updatePluginContext } from "./context";
import { setTheme, subscribeTheme } from "../theme";

describe("plugin context", () => {
	it("normalizes empty ids to null and syncs theme changes", () => {
		bootstrapPluginContext({ activeConversationId: "c1", activeWorkspaceId: "w1" });
		expect(getPluginContextSnapshot().activeConversationId).toBe("c1");
		updatePluginContext({ activeConversationId: "", activeWorkspaceId: "" });
		expect(getPluginContextSnapshot().activeConversationId).toBeNull();
		expect(getPluginContextSnapshot().activeWorkspaceId).toBeNull();

		const seen: string[] = [];
		const unsub = subscribePluginContext((c) => seen.push(c.theme));
		const offTheme = subscribeTheme(() => {});
		expect(offTheme).toBeTypeOf("function");
		setTheme("silk-light");
		expect(getPluginContextSnapshot().theme).toBe("silk-light");
		setTheme("silk-dark");
		expect(getPluginContextSnapshot().theme).toBe("silk-dark");
		expect(seen.length).toBeGreaterThanOrEqual(2);
		unsub();
		offTheme();
	});
});
