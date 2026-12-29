import { describe, expect, it } from "vitest";
import { getAcpAgentCapabilities, getAcpCapabilities, planMagpieModelSwitch } from "./capabilities";

const magpie = { supportsAgent: (id: string) => ["claude", "codex", "agy", "kimi"].includes(id) };

const modelOptions = (values: string[]) => [
	{ id: "model", category: "model", currentValue: values[0], options: values.map((value) => ({ value })) },
];

describe("ACP model capability table", () => {
	it("describes native and Magpie capabilities per agent from the backend source of truth", () => {
		const caps = getAcpCapabilities(
			[
				{ id: "claude", name: "Claude Code" },
				{ id: "agy", name: "Antigravity" },
				{ id: "custom-acp", name: "Custom ACP" },
			],
			magpie,
		);
		const byId = Object.fromEntries(caps.map((cap) => [cap.agentId, cap]));

		expect(byId.claude.magpie.supported).toBe(true);
		expect(byId.claude.magpie.magpieCliSupported).toBe(true);
		expect(byId.claude.magpie.fallback).toBe("restart-worker");
		expect(byId.claude.magpie.fallbackResetsSession).toBe(true);

		// agy: Magpie CLI knows it, but ACP does not accept Magpie model IDs -> explicitly unsupported.
		expect(byId.agy.native.supported).toBe(true);
		expect(byId.agy.magpie.magpieCliSupported).toBe(true);
		expect(byId.agy.magpie.supported).toBe(false);
		expect(byId.agy.magpie.fallback).toBe("none");
		expect(byId.agy.magpie.hotSwitch).toBe("never");

		// Custom unknown agent: Magpie CLI does not support it -> explicitly unsupported.
		expect(byId["custom-acp"].magpie.supported).toBe(false);
		expect(byId["custom-acp"].magpie.magpieCliSupported).toBe(false);
	});

	it("switches advertised native models hot for agy without binding Magpie CLI", () => {
		const cap = getAcpAgentCapabilities({ id: "agy" }, magpie);
		const plan = planMagpieModelSwitch({ capabilities: cap, model: "gemini-4-neon", configOptions: modelOptions(["gemini-4-neon"]) });
		expect(plan).toEqual({ method: "hot-config", bindViaCli: false, configId: "model" });
	});

	it("rejects unlisted Magpie models for agy instead of silently restarting or binding Magpie", () => {
		const cap = getAcpAgentCapabilities({ id: "agy" }, magpie);
		const plan = planMagpieModelSwitch({
			capabilities: cap,
			model: "workbuddy/hy4.1-flash",
			configOptions: modelOptions(["gemini-4-neon"]),
		});
		expect(plan).toEqual({ method: "unsupported", bindViaCli: false });
	});

	it("rejects Magpie switching for agents unknown to Magpie CLI", () => {
		const cap = getAcpAgentCapabilities({ id: "custom-acp" }, magpie);
		const plan = planMagpieModelSwitch({
			capabilities: cap,
			model: "provider/model",
			configOptions: modelOptions(["native-1"]),
		});
		expect(plan.method).toBe("unsupported");
		expect(plan.bindViaCli).toBe(false);
	});

	it("binds via Magpie CLI and hot-switches listed models, or restarts worker with target model when unlisted", () => {
		const cap = getAcpAgentCapabilities({ id: "claude" }, magpie);
		const listed = planMagpieModelSwitch({
			capabilities: cap,
			model: "moonshot/kimi-k2",
			configOptions: modelOptions(["moonshot/kimi-k2"]),
		});
		expect(listed).toEqual({ method: "hot-config", bindViaCli: true, configId: "model" });

		const unlisted = planMagpieModelSwitch({
			capabilities: cap,
			model: "moonshot/kimi-k2",
			configOptions: modelOptions(["claude-sonnet"]),
		});
		expect(unlisted).toEqual({ method: "restart-bind", bindViaCli: true });
	});
});
