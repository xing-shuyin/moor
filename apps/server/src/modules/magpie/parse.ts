import type {
	MagpieModel,
	MagpieModelPricing,
	MagpiePreset,
	MagpieProvider,
	MagpieQuotaCard,
	MagpieQuotaWindow,
} from "@app/protocol";

/** Parse `magpie providers` table output into structured rows. */
export function parseProvidersOutput(text: string): MagpieProvider[] {
	const rows: MagpieProvider[] = [];
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("magpie") || line.startsWith("usage")) continue;
		const cols = line.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
		if (cols.length < 3) continue;
		const [name, id, host, ...rest] = cols;
		if (!name || !id || !host) continue;
		const joined = rest.join("  ");
		const enabled = !/switched off|○/.test(joined);
		const usageMatch = joined.match(/(?:←|<-)\s*(.+)$/) || joined.match(/(magpie provider on .+)$/);
		const usedBy = usageMatch ? usageMatch[1]!.trim() : "";
		const summary = rest
			.filter((part) => !/^[●○]/.test(part) && !/^(←|<-)/.test(part) && !/^magpie provider on\b/.test(part))
			.join(" · ")
			.replace(/^[●○]\s*/, "")
			.trim();
		rows.push({
			id,
			name,
			host,
			enabled,
			summary: summary || joined.replace(/^[●○]\s*/, ""),
			usedBy,
		});
	}
	return rows;
}

/** Parse `magpie presets` output into structured groups (partners / vendors / ...). */
export function parsePresetsOutput(text: string): MagpiePreset[] {
	const presets: MagpiePreset[] = [];
	let group = "";
	for (const rawLine of text.split(/\r?\n/)) {
		const trimmed = rawLine.trim();
		if (!trimmed) continue;
		const row = trimmed.match(/^(.+?)\s{2,}(\S+)\s{2,}magpie provider add\s+(\S+)/);
		if (row) {
			presets.push({ group, name: row[1]!.trim(), id: row[3]!.trim() });
			continue;
		}
		// Group header lines have a single token/heading without the add command.
		if (!/magpie provider add/.test(trimmed)) {
			group = trimmed.toLowerCase();
		}
	}
	return presets;
}

interface RawModel {
	id?: string;
	display_name?: string;
	owned_by?: string;
	context_window?: number;
	context_length?: number;
	max_output_tokens?: number;
	reasoning?: boolean;
	reasoning_levels?: string[];
	supported_reasoning_levels?: Array<{ effort?: string } | string>;
	modalities?: { input?: string[] };
	free?: unknown;
	pricing?: unknown;
}

/** Convert the magpie gateway `/v1/models` catalog into protocol models. */
export function parseGatewayModels(payload: { data?: RawModel[] } | null | undefined): MagpieModel[] {
	const list = Array.isArray(payload?.data) ? payload!.data! : [];
	const models: MagpieModel[] = [];
	for (const raw of list) {
		if (!raw || typeof raw.id !== "string" || !raw.id.trim()) continue;
		const levels = new Set<string>();
		for (const l of raw.reasoning_levels ?? []) if (typeof l === "string") levels.add(l);
		for (const l of raw.supported_reasoning_levels ?? []) {
			if (typeof l === "string") levels.add(l);
			else if (l && typeof l.effort === "string") levels.add(l.effort);
		}
		const pricing = parseModelPricing(raw.pricing);
		models.push({
			id: raw.id,
			provider: typeof raw.owned_by === "string" && raw.owned_by ? raw.owned_by : (raw.id.split("/")[0] ?? "magpie"),
			name: typeof raw.display_name === "string" && raw.display_name ? raw.display_name : raw.id,
			contextWindow: positive(raw.context_window) ?? positive(raw.context_length) ?? 128_000,
			maxTokens: positive(raw.max_output_tokens) ?? 8_192,
			reasoning: Boolean(raw.reasoning) || levels.size > 0,
			reasoningLevels: [...levels],
			inputModalities: Array.isArray(raw.modalities?.input) ? raw.modalities!.input! : ["text"],
			free: raw.free === true,
			...(pricing ? { pricing } : {}),
		});
	}
	return models;
}

/** `pricing` block of a gateway model: `{ prompt, completion, input_cache_read?, input_cache_write? }` per token. */
function parseModelPricing(raw: unknown): MagpieModelPricing | undefined {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const src = raw as Record<string, unknown>;
	const rate = (v: unknown): number | undefined => {
		const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
		return Number.isFinite(n) && n >= 0 ? n : undefined;
	};
	const pricing: MagpieModelPricing = {};
	const prompt = rate(src.prompt);
	const completion = rate(src.completion);
	const cacheRead = rate(src.input_cache_read);
	const cacheWrite = rate(src.input_cache_write);
	if (prompt !== undefined) pricing.prompt = prompt;
	if (completion !== undefined) pricing.completion = completion;
	if (cacheRead !== undefined) pricing.cacheRead = cacheRead;
	if (cacheWrite !== undefined) pricing.cacheWrite = cacheWrite;
	// An empty block means magpie published no prices — treat it as unpriced instead of "free".
	return Object.keys(pricing).length > 0 ? pricing : undefined;
}

function positive(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
}

interface RawQuotaWindow {
	name?: unknown;
	used?: unknown;
	remaining?: unknown;
	amount?: unknown;
	limit?: unknown;
	unit?: unknown;
	display?: unknown;
	resetsAt?: unknown;
	aside?: unknown;
}

interface RawQuotaCard {
	provider?: unknown;
	name?: unknown;
	kind?: unknown;
	plan?: unknown;
	user?: unknown;
	pin?: unknown;
	error?: unknown;
	windows?: unknown;
	balance?: unknown;
}

/** Convert a magpie quota payload (`/v1/magpie/quotas` or `magpie quota --json`) into protocol cards. */
export function parseQuotaCards(payload: unknown): MagpieQuotaCard[] {
	const list = Array.isArray(payload) ? payload : (payload as { data?: unknown } | null)?.data;
	if (!Array.isArray(list)) return [];
	const cards: MagpieQuotaCard[] = [];
	for (const raw of list as RawQuotaCard[]) {
		if (!raw || typeof raw.provider !== "string" || !raw.provider) continue;
		const user = str(raw.user) ?? "";
		const windows: MagpieQuotaWindow[] = [];
		for (const item of Array.isArray(raw.windows) ? (raw.windows as RawQuotaWindow[]) : []) {
			if (!item || typeof item !== "object") continue;
			const name = str(item.name) ?? "";
			if (!name) continue;
			const used = pct(item.used);
			const remaining = pct(item.remaining) ?? (used === null ? null : 100 - used);
			if (used === null && remaining === null) continue;
			windows.push({
				name,
				used: clampPct(used ?? 100 - (remaining as number)),
				remaining: clampPct(remaining as number),
				amount: num(item.amount),
				limit: num(item.limit),
				unit: str(item.unit) ?? "",
				display: str(item.display) ?? "",
				resetsAt: str(item.resetsAt) ?? null,
				aside: Boolean(item.aside),
			});
		}
		cards.push({
			provider: raw.provider,
			name: str(raw.name) ?? raw.provider,
			kind: str(raw.kind) ?? "",
			plan: str(raw.plan) ?? null,
			user,
			pin: str(raw.pin) ?? (user ? `${raw.provider}/${user}` : raw.provider),
			windows,
			error: str(raw.error) ?? null,
			balance: str(raw.balance) ?? null,
		});
	}
	return cards;
}

function str(v: unknown): string | undefined {
	return typeof v === "string" && v.trim() ? v.trim() : undefined;
}

function num(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) ? v : null;
}

function pct(v: unknown): number | null {
	const n = num(v);
	return n === null ? null : clampPct(n);
}

function clampPct(v: number): number {
	return Math.min(100, Math.max(0, Math.round(v * 10) / 10));
}

/** Best-effort extraction of a human message from `magpie` CLI failure output. */
export function cliErrorText(result: { stdout: string; stderr: string; code: number }): string {
	const combined = `${result.stderr}\n${result.stdout}`
		.split(/\r?\n/)
		.map((l) => l.trim().replace(/^magpie\.com\s*:\s*/i, ""))
		.filter(Boolean)
		.join("\n");
	return combined || `magpie exited with code ${result.code}`;
}
