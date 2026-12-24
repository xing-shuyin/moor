import { describe, expect, it } from "vitest";
import { DEFAULT_CONTEXT_STRATEGY, normalizeContextStrategy, normalizePromptProfiles } from "./profiles.js";

describe("context strategy normalization (model compaction)", () => {
	it("enables model compaction with a 0.6 nudge threshold by default", () => {
		expect(DEFAULT_CONTEXT_STRATEGY.modelCompaction).toBe(true);
		expect(DEFAULT_CONTEXT_STRATEGY.compactNudgeThreshold).toBe(0.6);
	});

	it("fills the new fields for legacy stored strategies that lack them", () => {
		const legacy = {
			autoCompact: true,
			compactThreshold: 0.8,
			keepRecentMessages: 4,
			compactInstructions: "Keep decisions.",
			microcompact: true,
			keepRecentToolResults: 8,
			toolResultMaxChars: 30000,
			includeContextFiles: true,
			contextFilesMaxChars: 40000,
			includeMemory: true,
			includeSkills: true,
		};
		const normalized = normalizeContextStrategy(legacy as never);
		expect(normalized.modelCompaction).toBe(true);
		expect(normalized.compactNudgeThreshold).toBe(0.6);
		const profiles = normalizePromptProfiles([{ id: "builtin:app", context: legacy }]);
		expect(profiles[0]!.context.modelCompaction).toBe(true);
		expect(profiles[0]!.context.compactNudgeThreshold).toBe(0.6);
	});

	it("clamps the nudge threshold below the hard threshold and respects the modelCompaction switch", () => {
		const normalized = normalizeContextStrategy({
			modelCompaction: false,
			compactThreshold: 0.5,
			compactNudgeThreshold: 0.7,
		});
		expect(normalized.modelCompaction).toBe(false);
		expect(normalized.compactThreshold).toBe(0.5);
		expect(normalized.compactNudgeThreshold).toBe(0.45);
		// Nudge threshold is clamped to the schema range [0.1, 0.9] and rounded to two decimals.
		expect(normalizeContextStrategy({ compactThreshold: 0.95, compactNudgeThreshold: 1 }).compactNudgeThreshold).toBe(0.9);
		expect(normalizeContextStrategy({ compactNudgeThreshold: 0.567 }).compactNudgeThreshold).toBe(0.57);
		// Even at the lowest hard threshold the nudge threshold stays valid (<= hard).
		expect(normalizeContextStrategy({ compactThreshold: 0.1, compactNudgeThreshold: 0.6 }).compactNudgeThreshold).toBe(0.1);
	});

	it("gives every built-in profile the model-compaction defaults", () => {
		const profiles = normalizePromptProfiles(undefined);
		expect(profiles.length).toBeGreaterThan(0);
		for (const profile of profiles) {
			expect(profile.context.modelCompaction).toBe(true);
			expect(profile.context.compactNudgeThreshold).toBeLessThan(profile.context.compactThreshold);
		}
	});
});
