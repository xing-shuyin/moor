import { describe, expect, it } from "vitest";
import type { MagpieQuotaCard, MagpieQuotaWindow } from "@app/protocol";
import { quotaTone, quotaTooltip, summarizeQuotas } from "./quota";

function win(partial: Partial<MagpieQuotaWindow> & { name: string; used: number }): MagpieQuotaWindow {
	return {
		remaining: 100 - partial.used,
		amount: null,
		limit: null,
		unit: "",
		display: "",
		resetsAt: null,
		aside: false,
		...partial,
	};
}

function card(user: string, windows: MagpieQuotaWindow[], provider = "workbuddy-ai"): MagpieQuotaCard {
	return { provider, name: "WorkBuddy AI", kind: "subscription", plan: "Free plan", user, pin: `${provider}/${user}`, windows, error: null };
}

describe("summarizeQuotas average remaining", () => {
	it("averages remaining percent of the shared main window, ignoring aside subsets", () => {
		// Real workbuddy-ai shape: Credits and Extra credits are aside subsets, Total credits is main.
		const cards = [
			card("a", [
				win({ name: "Credits", used: 100, unit: "credits", aside: true }),
				win({ name: "Extra credits", used: 80, unit: "credits", aside: true }),
				win({ name: "Total credits", used: 80, amount: 320, limit: 400, unit: "credits" }),
			]),
			card("b", [
				win({ name: "Credits", used: 100, unit: "credits", aside: true }),
				win({ name: "Total credits", used: 60, amount: 240, limit: 400, unit: "credits" }),
			]),
		];
		const q = summarizeQuotas(cards).get("workbuddy-ai")!;
		expect(q.window).toBe("Total credits");
		expect(q.perAccount).toHaveLength(2);
		expect(q.avgRemaining).toBeCloseTo(30, 5); // (20 + 40) / 2
		expect(q.badge).toEqual({ used: 70, remaining: 30, mode: "average" });
		expect(q.tightest?.user).toBe("a");
		expect(q.best?.user).toBe("b");
		const tip = quotaTooltip(q);
		expect(tip).toContain("2 个账号平均剩余 30.0%（窗口：Total credits）");
		expect(tip).toContain("b · Total credits 剩余 40.0%");
		expect(tip).toContain("a · Total credits 剩余 20.0%");
	});

	it("computes average over unequal limits by percentage rather than raw sums", () => {
		const cards = [
			card("a", [win({ name: "Total credits", used: 50, amount: 250, limit: 500, unit: "credits" })]),
			card("b", [win({ name: "Total credits", used: 90, amount: 90, limit: 100, unit: "credits" })]),
		];
		const q = summarizeQuotas(cards).get("workbuddy-ai")!;
		// Simple average of remaining: (50 + 10) / 2 = 30%.
		expect(q.avgRemaining).toBeCloseTo(30, 5);
		expect(q.badge?.remaining).toBeCloseTo(30, 5);
	});

	it("falls back to tightest window remaining percent when no non-aside window exists", () => {
		const cards = [
			card("a", [win({ name: "5 hours", used: 20, aside: true })]),
			card("b", [win({ name: "5 hours", used: 85, aside: true })]),
		];
		const q = summarizeQuotas(cards).get("workbuddy-ai")!;
		expect(q.badge).toEqual({ used: 85, remaining: 15, mode: "tightest" });
		expect(quotaTone(q.tightest!.used)).toBe("warn");
	});
});
