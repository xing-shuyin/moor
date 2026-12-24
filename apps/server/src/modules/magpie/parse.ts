import type { MagpieModel, MagpiePreset, MagpieProvider } from "@app/protocol";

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
		models.push({
			id: raw.id,
			provider: typeof raw.owned_by === "string" && raw.owned_by ? raw.owned_by : (raw.id.split("/")[0] ?? "magpie"),
			name: typeof raw.display_name === "string" && raw.display_name ? raw.display_name : raw.id,
			contextWindow: positive(raw.context_window) ?? positive(raw.context_length) ?? 128_000,
			maxTokens: positive(raw.max_output_tokens) ?? 8_192,
			reasoning: Boolean(raw.reasoning) || levels.size > 0,
			reasoningLevels: [...levels],
			inputModalities: Array.isArray(raw.modalities?.input) ? raw.modalities!.input! : ["text"],
		});
	}
	return models;
}

function positive(v: unknown): number | undefined {
	return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined;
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
