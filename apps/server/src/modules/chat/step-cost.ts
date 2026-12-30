import type { MagpieModelPricing } from "@app/protocol";

/** Token buckets of one model step (the four disjoint usage counters the app stores). */
export interface CostTokens {
	readonly input: number;
	readonly output: number;
	readonly cacheRead: number;
	readonly cacheWrite: number;
}

/**
 * Cost of one model step in USD: `tokens × per-token price` over the four usage buckets.
 *
 * The gateway (`/v1/models`) publishes prices per token and reports tokens only — it never returns a
 * per-request cost — so this is where `usage.costTotal` comes from. The buckets match magpie's own
 * accounting (its 30d usage cost for a model equals this sum exactly), so the number shown per step
 * adds up to what magpie reports for the session.
 *
 * Returns `undefined` (rather than 0) when the model has no published prices, so unpriced steps stay
 * distinguishable from free ones.
 */
export function computeStepCost(tokens: CostTokens, pricing?: MagpieModelPricing): number | undefined {
	if (!pricing) return undefined;
	const cost =
		tokens.input * (pricing.prompt ?? 0) +
		tokens.output * (pricing.completion ?? 0) +
		tokens.cacheRead * (pricing.cacheRead ?? 0) +
		tokens.cacheWrite * (pricing.cacheWrite ?? 0);
	return Number.isFinite(cost) ? cost : undefined;
}
