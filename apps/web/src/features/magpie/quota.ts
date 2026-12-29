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

/** How long a reading stays fresh before the next consumer re-reads it. */
const STALE_MS = 60_000;

/** One quota window of one account, in the shape a badge/tooltip needs. */
export interface QuotaSlice {
	/** Window label as the provider names it, e.g. `Month`, `5 hours`. */
	window: string;
	/** Account that owns the window. */
	user: string;
	/** Percent already used (0-100). */
	used: number;
	/** Percent still available (0-100). */
	remaining: number;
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
	/** Every account's windows, the one that runs out first at index 0. */
	slices: QuotaSlice[];
	/** The window that runs out first — this is what the badge shows. */
	tightest: QuotaSlice | null;
	/** Accounts magpie could not read. */
	errors: string[];
}

/**
 * Collapse quota cards into one entry per provider. A provider can have several accounts, each
 * with its own windows; the badge reflects the tightest window so the hint warns earliest.
 */
export function summarizeQuotas(cards: readonly MagpieQuotaCard[]): Map<string, ProviderQuota> {
	const out = new Map<string, ProviderQuota>();
	for (const card of cards) {
		let entry = out.get(card.provider);
		if (!entry) {
			entry = { provider: card.provider, name: card.name, slices: [], tightest: null, errors: [] };
			out.set(card.provider, entry);
		}
		if (card.error) entry.errors.push(card.user ? `${card.user}：${card.error}` : card.error);
		for (const window of card.windows) {
			entry.slices.push({
				window: window.name,
				user: card.user,
				used: window.used,
				remaining: window.remaining,
				display: window.display,
				resetsAt: window.resetsAt,
				aside: window.aside,
			});
		}
	}
	for (const entry of out.values()) {
		entry.slices.sort((a, b) => Number(a.aside) - Number(b.aside) || a.remaining - b.remaining);
		entry.tightest = entry.slices[0] ?? null;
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

/** `12-31 23:59` in local time, or null when the provider gives no reset time. */
export function formatResetTime(iso: string | null): string | null {
	if (!iso) return null;
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return null;
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** Multi-line tooltip text: what the percentage means, per account and window. */
export function quotaTooltip(quota: ProviderQuota): string {
	const lines: string[] = [];
	const tightest = quota.tightest;
	if (tightest) {
		const reset = formatResetTime(tightest.resetsAt);
		lines.push(`额度已用 ${Math.round(tightest.used)}%，剩余 ${Math.round(tightest.remaining)}%`);
		lines.push(`${tightest.window}${tightest.display ? ` · ${tightest.display}` : ""}${reset ? ` · ${reset} 重置` : ""}`);
		if (tightest.user) lines.push(`账号 ${tightest.user}`);
	}
	for (const slice of quota.slices) {
		if (slice === tightest) continue;
		const reset = formatResetTime(slice.resetsAt);
		const who = slice.user ? `${slice.user} · ` : "";
		lines.push(`${who}${slice.window} 已用 ${Math.round(slice.used)}%${slice.display ? ` (${slice.display})` : ""}${reset ? ` · ${reset} 重置` : ""}`);
	}
	for (const error of quota.errors) lines.push(`读取失败：${error}`);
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
