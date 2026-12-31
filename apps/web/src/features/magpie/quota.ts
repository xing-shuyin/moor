/**
 * Provider quota readings shared by the model picker and the provider page.
 *
 * `/api/magpie/quotas` polls every provider account through magpie (seconds per read), so the
 * readings live in one module-level store: a single fetch, shared by every badge, re-read only
 * when it went stale.
 */
import { useEffect, useMemo, useSyncExternalStore } from "react";
import type { MagpieQuotaCard } from "@app/protocol";
import { api, errorText } from "../../api";
import { t } from "../../i18n";

/** How long a reading stays fresh before the next consumer re-reads it. */
const STALE_MS = 60_000;

/** One quota window of one account, in the shape a tooltip needs. */
export interface QuotaSlice {
	/** Window label as the provider names it, e.g. `Month`, `5 hours`. */
	window: string;
	/** Account that owns the window. */
	user: string;
	/** Percent already used (0-100). */
	used: number;
	/** Percent still available (0-100). */
	remaining: number;
	/** Absolute amount consumed inside the window, when reported. */
	amount: number | null;
	/** Absolute size of the window, when reported. */
	limit: number | null;
	/** Unit of `amount` / `limit`, e.g. `credits`. */
	unit: string;
	/** Provider-formatted reading, e.g. `295.06 / 400`. */
	display: string;
	/** ISO timestamp of the next reset. */
	resetsAt: string | null;
	/** Informational window (extra credits, …) rather than the plan's main allowance. */
	aside: boolean;
}

/** A provider's quota across all of its accounts. */
export interface ProviderQuota {
	provider: string;
	/** Provider display name. */
	name: string;
	/** Every account's windows, sorted non-aside first then most-remaining first. */
	slices: QuotaSlice[];
	/** Representative window name used for cross-account averaging (e.g. `Total credits`). */
	window: string | null;
	/** Per-account slices for that representative window (one per account when present). */
	perAccount: QuotaSlice[];
	/** Average remaining percent across `perAccount` (0-100). */
	avgRemaining: number | null;
	/** What the badge shows: average remaining percent across accounts (or fallback window). */
	badge: { used: number; remaining: number; mode: "average" | "tightest" } | null;
	/** The window that runs out first. */
	tightest: QuotaSlice | null;
	/** The window with the most remaining quota (non-aside preferred). */
	best: QuotaSlice | null;
	/** Formatted balances reported by balance-type accounts (e.g. `¥0.63`). */
	balances: string[];
	/** Accounts magpie could not read. */
	errors: string[];
}

/**
 * Pick the window name shared by most accounts among non-aside windows (e.g. `Total credits`),
 * so subset windows like `Credits` / `Extra credits` (marked aside) don't skew the average.
 */
function pickRepresentativeWindow(slices: readonly QuotaSlice[]): { name: string; items: QuotaSlice[] } | null {
	const counts = new Map<string, number>();
	for (const slice of slices) {
		if (!slice.aside) counts.set(slice.window, (counts.get(slice.window) ?? 0) + 1);
	}
	let bestName: string | null = null;
	let bestCount = 0;
	for (const [name, count] of counts) {
		if (count > bestCount) {
			bestName = name;
			bestCount = count;
		}
	}
	if (!bestName) return null;
	const items = slices.filter((s) => s.window === bestName);
	return { name: bestName, items };
}

/**
 * Collapse quota cards into one entry per provider. The badge shows the average remaining
 * percent across accounts' main windows; `perAccount` lists each account for the tooltip.
 */
export function summarizeQuotas(cards: readonly MagpieQuotaCard[]): Map<string, ProviderQuota> {
	const out = new Map<string, ProviderQuota>();
	for (const card of cards) {
		let entry = out.get(card.provider);
		if (!entry) {
			entry = { provider: card.provider, name: card.name, slices: [], window: null, perAccount: [], avgRemaining: null, badge: null, tightest: null, best: null, balances: [], errors: [] };
			out.set(card.provider, entry);
		}
		if (card.balance && !entry.balances.includes(card.balance)) entry.balances.push(card.balance);
		if (card.error) entry.errors.push(card.user ? `${card.user}：${card.error}` : card.error);
		for (const window of card.windows) {
			entry.slices.push({
				window: window.name,
				user: card.user,
				used: window.used,
				remaining: window.remaining,
				amount: window.amount,
				limit: window.limit,
				unit: window.unit,
				display: window.display,
				resetsAt: window.resetsAt,
				aside: window.aside,
			});
		}
	}
	for (const entry of out.values()) {
		entry.slices.sort((a, b) => Number(a.aside) - Number(b.aside) || a.remaining - b.remaining);
		entry.tightest = entry.slices[0] ?? null;
		entry.best = [...entry.slices].sort((a, b) => Number(a.aside) - Number(b.aside) || b.remaining - a.remaining)[0] ?? null;
		const rep = pickRepresentativeWindow(entry.slices);
		if (rep && rep.items.length > 0) {
			entry.window = rep.name;
			entry.perAccount = rep.items;
			entry.avgRemaining = rep.items.reduce((sum, s) => sum + s.remaining, 0) / rep.items.length;
		}
		if (entry.avgRemaining !== null) {
			entry.badge = { used: 100 - entry.avgRemaining, remaining: entry.avgRemaining, mode: "average" };
		} else if (entry.tightest) {
			entry.badge = { used: entry.tightest.used, remaining: entry.tightest.remaining, mode: "tightest" };
		}
	}
	return out;
}

/** `ok` for a healthy allowance, `warn` when it is getting thin, `hot` when it is nearly gone. */
export function quotaTone(usedPct: number): "ok" | "warn" | "hot" {
	if (usedPct >= 90) return "hot";
	if (usedPct >= 70) return "warn";
	return "ok";
}

/** `74%` — the number a badge renders. */
export function formatQuotaPct(usedPct: number): string {
	return `${Math.round(usedPct)}%`;
}

/** Short label for the model picker badge: money balance (`¥0.63`) for balance providers, else `10%`. */
export function formatQuotaBadgeLabel(quota: ProviderQuota | undefined): string | null {
	if (!quota) return null;
	if (quota.balances.length > 0) return quota.balances.join(" / ");
	if (!quota.badge) return null;
	return formatQuotaPct(quota.badge.mode === "average" ? quota.badge.remaining : quota.badge.used);
}

/** `12-31 23:59` in local time, or null when the provider gives no reset time. */
export function formatResetTime(iso: string | null): string | null {
	if (!iso) return null;
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return null;
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** Multi-line tooltip text: each account's own remaining percent. */
export function quotaTooltip(quota: ProviderQuota): string {
	const lines: string[] = [];
	if (quota.balances.length > 0) {
		lines.push(t("quota.balanceRemaining", { balances: quota.balances.join(" / ") }));
	}
	if (quota.avgRemaining !== null && quota.window) {
		lines.push(
			t("quota.avgRemaining", {
				count: quota.perAccount.length,
				percent: quota.avgRemaining.toFixed(1),
				window: quota.window,
			}),
		);
	}
	lines.push(t("quota.perAccountHeader"));
	const items = quota.perAccount.length > 0 ? [...quota.perAccount].sort((a, b) => b.remaining - a.remaining) : quota.slices;
	for (const slice of items) {
		const reset = formatResetTime(slice.resetsAt);
		const who = slice.user ? `${slice.user} · ` : "";
		lines.push(
			t("quota.sliceLine", {
				who,
				window: slice.window,
				percent: slice.remaining.toFixed(1),
				display: slice.display ? ` (${slice.display})` : "",
				reset: reset ? t("quota.resetSuffix", { time: reset }) : "",
			}),
		);
	}
	for (const error of quota.errors) lines.push(t("quota.readFailed", { error }));
	return lines.join("\n");
}

interface QuotaState {
	cards: MagpieQuotaCard[];
	error: string | null;
	loading: boolean;
	/** When the current cards were read (ms epoch); 0 before the first read. */
	at: number;
}

let state: QuotaState = { cards: [], error: null, loading: false, at: 0 };
const listeners = new Set<() => void>();
let inflight: Promise<void> | null = null;

function setState(patch: Partial<QuotaState>): void {
	state = { ...state, ...patch };
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Read the quotas, reusing the current reading while it is still fresh unless `force`. */
export function refreshQuotas(force = false): Promise<void> {
	if (inflight) return inflight;
	if (!force && state.at > 0 && Date.now() - state.at < STALE_MS) return Promise.resolve();
	setState({ loading: true });
	inflight = api
		.get<MagpieQuotaCard[]>(`/api/magpie/quotas${force ? "?refresh=1" : ""}`)
		.then((cards) => setState({ cards, error: null, loading: false, at: Date.now() }))
		.catch((error) => setState({ error: errorText(error), loading: false }))
		.finally(() => {
			inflight = null;
		});
	return inflight;
}

/** Quotas keyed by provider id, ready for `quotas.get(model.provider)`. */
export function useMagpieQuotas(): {
	quotas: Map<string, ProviderQuota>;
	error: string | null;
	loading: boolean;
	refresh: () => void;
} {
	const snapshot = useSyncExternalStore(subscribe, () => state);
	useEffect(() => {
		void refreshQuotas();
		const timer = setInterval(() => void refreshQuotas(), STALE_MS);
		return () => clearInterval(timer);
	}, []);
	const quotas = useMemo(() => summarizeQuotas(snapshot.cards), [snapshot.cards]);
	return {
		quotas,
		error: snapshot.error,
		loading: snapshot.loading,
		refresh: () => void refreshQuotas(true),
	};
}
