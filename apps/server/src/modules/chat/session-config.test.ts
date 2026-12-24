import { describe, expect, it } from "vitest";
import { PluginHost, type ModelRef } from "@app/engine";
import { builtinPromptProfiles, DEFAULT_ACTIVE_PROMPT_PROFILE_ID, DEFAULT_CONTEXT_STRATEGY } from "../prompts/index.js";
import type { StoredSettings } from "../settings/index.js";
import { MODEL_STEP_MAX_RETRIES } from "./magpie-transport.js";
import { buildSessionContextHooks, createHostAgentSession, resolveSessionRuntime } from "./session-config.js";

const model: ModelRef = { provider: "magpie", id: "model-1" };

function settingsWith(profileId: string = DEFAULT_ACTIVE_PROMPT_PROFILE_ID, overrides: Partial<StoredSettings> = {}): StoredSettings {
	return {
		promptProfiles: builtinPromptProfiles(),
		activePromptProfileId: profileId,
		...overrides,
	} as StoredSettings;
}

describe("resolveSessionRuntime", () => {
	it("resolves the active profile, context strategy and model-compaction switch", () => {
		const runtime = resolveSessionRuntime(settingsWith());
		expect(runtime.profile.id).toBe(DEFAULT_ACTIVE_PROMPT_PROFILE_ID);
		expect(runtime.contextStrategy).toEqual(DEFAULT_CONTEXT_STRATEGY);
		expect(runtime.modelCompactionEnabled).toBe(true);
	});

	it("turns model compaction off when the active profile disables it", () => {
		const profiles = builtinPromptProfiles().map((p) =>
			p.id === DEFAULT_ACTIVE_PROMPT_PROFILE_ID ? { ...p, context: { ...p.context, modelCompaction: false } } : p,
		);
		const runtime = resolveSessionRuntime(settingsWith(DEFAULT_ACTIVE_PROMPT_PROFILE_ID, { promptProfiles: profiles }));
		expect(runtime.modelCompactionEnabled).toBe(false);
	});
});

describe("buildSessionContextHooks", () => {
	it("derives compaction thresholds from the model window and strategy", () => {
		const hooks = buildSessionContextHooks({
			model,
			getModelInfo: () => ({ contextWindow: 200_000 }),
			strategy: DEFAULT_CONTEXT_STRATEGY,
			modelCompactionEnabled: true,
		});
		expect(hooks.getContextSettings()).toEqual({
			softCapTokens: 160_000,
			nudgeTokens: 120_000,
			modelCompactionEnabled: true,
			keepRecent: DEFAULT_CONTEXT_STRATEGY.keepRecentMessages,
			autoCompactionInstructions: DEFAULT_CONTEXT_STRATEGY.compactInstructions.trim(),
		});
		expect(hooks.getRetrySettings()).toEqual({ maxRetries: MODEL_STEP_MAX_RETRIES });
	});

	it("omits token thresholds when the context window is unknown and drops nudge when model compaction is off", () => {
		const noWindow = buildSessionContextHooks({
			model,
			getModelInfo: () => undefined,
			strategy: DEFAULT_CONTEXT_STRATEGY,
			modelCompactionEnabled: true,
		});
		const unknown = noWindow.getContextSettings();
		expect(unknown.softCapTokens).toBeUndefined();
		expect(unknown.nudgeTokens).toBeUndefined();
		expect(unknown.modelCompactionEnabled).toBe(true);

		const noNudge = buildSessionContextHooks({
			model,
			getModelInfo: () => ({ contextWindow: 200_000 }),
			strategy: DEFAULT_CONTEXT_STRATEGY,
			modelCompactionEnabled: false,
		});
		const settings = noNudge.getContextSettings();
		expect(settings.softCapTokens).toBe(160_000);
		expect(settings.nudgeTokens).toBeUndefined();
		expect(settings.modelCompactionEnabled).toBe(false);

		const noInstructions = buildSessionContextHooks({
			model,
			getModelInfo: () => ({ contextWindow: 0 }),
			strategy: { ...DEFAULT_CONTEXT_STRATEGY, compactInstructions: "   " },
			modelCompactionEnabled: true,
		});
		const blank = noInstructions.getContextSettings();
		expect(blank.autoCompactionInstructions).toBeUndefined();
		expect(blank.softCapTokens).toBeUndefined();
	});
});

describe("createHostAgentSession", () => {
	it("creates an idle AgentSession with the supplied id, policy and runtime hooks", () => {
		const host = new PluginHost([]);
		const runtime = resolveSessionRuntime(settingsWith());
		const session = createHostAgentSession({
			id: "session-1",
			host,
			cwd: "/workspace",
			model,
			policy: { readOnlyOnly: true },
			maxSteps: 12,
			runtime,
			getModelInfo: () => ({ contextWindow: 100_000 }),
		});
		expect(session.id).toBe("session-1");
		expect(session.currentPhase).toBe("idle");
		expect(session.getPolicy()).toMatchObject({ readOnlyOnly: true });
	});
});
