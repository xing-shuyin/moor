import { describe, expect, it } from "vitest";
import { computeStepCost } from "./step-cost.js";

describe("computeStepCost", () => {
	it("charges each usage bucket at its own per-token price", () => {
		// deepseek-v4.1-flash list prices (USD per token) as magpie publishes them
		const pricing = { prompt: 0.00000015, completion: 0.0000006, cacheRead: 0.000000003 };
		expect(computeStepCost({ input: 1_000_000, output: 1_000_000, cacheRead: 1_000_000, cacheWrite: 0 }, pricing)).toBeCloseTo(0.753, 10);
	});

	it("matches magpie's own accounting for a real model aggregate", () => {
		// workbuddy/kimi-k3.2-flash, 30d totals from magpie /api/usage: its reported cost was 12.7522 USD
		const pricing = { prompt: 0.0000003, completion: 0.0000012, cacheRead: 0.000000006, cacheWrite: 0.0000003 };
		const cost = computeStepCost({ input: 29_084_725, output: 2_363_161, cacheRead: 198_502_656, cacheWrite: 0 }, pricing)!;
		expect(cost).toBeCloseTo(12.7522, 4);
	});

	it("treats unpublished buckets as free instead of dropping the whole step", () => {
		expect(computeStepCost({ input: 1000, output: 0, cacheRead: 5000, cacheWrite: 0 }, { prompt: 0.000001, completion: 0.000002 })).toBeCloseTo(0.001, 10);
	});

	it("returns undefined for unpriced models so they stay distinguishable from free ones", () => {
		expect(computeStepCost({ input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 }, undefined)).toBeUndefined();
		expect(computeStepCost({ input: 1000, output: 500, cacheRead: 0, cacheWrite: 0 }, { prompt: 0, completion: 0 })).toBe(0);
	});
});
