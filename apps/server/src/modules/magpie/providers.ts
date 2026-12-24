import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MagpieProviderModel } from "@app/protocol";
import { magpieCacheDir, magpieConfigDir } from "./gateway.js";

interface ProviderConfigEntry {
	id?: unknown;
	name?: unknown;
	models?: unknown;
	pickedFrom?: unknown;
	delisted?: unknown;
}

interface ProvidersConfigFile {
	providers?: ProviderConfigEntry[];
}

interface CachedModelEntry {
	ID?: unknown;
	Name?: unknown;
	Efforts?: unknown;
	InputModalities?: unknown;
}

interface CachedProviderModelsFile {
	models?: CachedModelEntry[];
}

interface ProviderStateModel {
	id?: unknown;
	name?: unknown;
	efforts?: unknown;
	images?: unknown;
	context?: unknown;
	output?: unknown;
}

interface ProviderStateEntry {
	id?: unknown;
	chosen?: unknown;
	models?: ProviderStateModel[];
}

interface ProviderStateFile {
	providers?: { providers?: ProviderStateEntry[] };
}

interface ModelMeta {
	name?: string;
	reasoningLevels: Set<string>;
	inputModalities: Set<string>;
	contextWindow?: number;
	maxTokens?: number;
}

function readJson<T>(path: string): T | null {
	try {
		if (!existsSync(path)) return null;
		return JSON.parse(readFileSync(path, "utf8")) as T;
	} catch {
		return null;
	}
}

function stringList(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string") continue;
		const trimmed = item.trim();
		if (trimmed) out.push(trimmed);
	}
	return out;
}

function positive(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function metaFor(map: Map<string, ModelMeta>, id: string): ModelMeta {
	let meta = map.get(id);
	if (!meta) {
		meta = { reasoningLevels: new Set(), inputModalities: new Set() };
		map.set(id, meta);
	}
	return meta;
}

/**
 * Build the full model catalog for one magpie provider from magpie's own local state:
 * `providers.json` (authoritative exposed list), the fetched model catalog cache, and the
 * provider state cache (names / capabilities). Never shells out.
 */
export function buildProviderModels(providerId: string, env: NodeJS.ProcessEnv = process.env): MagpieProviderModel[] {
	const config = readJson<ProvidersConfigFile>(join(magpieConfigDir(env), "providers.json"));
	const entry = config?.providers?.find((item) => item?.id === providerId);
	const exposedRaw = stringList(entry?.models);
	const delisted = new Set(stringList(entry?.delisted));

	const cache = readJson<CachedProviderModelsFile>(
		join(magpieCacheDir(env), "models", `${providerId}.json`),
	);
	const cachedModels = Array.isArray(cache?.models) ? cache.models : [];

	const state = readJson<ProviderStateFile>(join(magpieCacheDir(env), "providers-state.json"));
	const stateProvider = Array.isArray(state?.providers?.providers)
		? state.providers.providers.find((item) => item?.id === providerId)
		: undefined;
	const stateModels = Array.isArray(stateProvider?.models) ? stateProvider.models : [];

	// Merge metadata from both caches (they refresh independently and may each be missing some entries).
	const meta = new Map<string, ModelMeta>();
	for (const raw of stateModels) {
		if (typeof raw?.id !== "string" || !raw.id.trim()) continue;
		const id = raw.id.trim();
		const item = metaFor(meta, id);
		if (typeof raw.name === "string" && raw.name.trim() && !item.name) item.name = raw.name.trim();
		for (const effort of stringList(raw.efforts)) item.reasoningLevels.add(effort);
		item.inputModalities.add("text");
		if (raw.images === true) item.inputModalities.add("image");
		item.contextWindow ??= positive(raw.context);
		item.maxTokens ??= positive(raw.output);
	}
	for (const raw of cachedModels) {
		if (typeof raw?.ID !== "string" || !raw.ID.trim()) continue;
		const id = raw.ID.trim();
		const item = metaFor(meta, id);
		if (typeof raw.Name === "string" && raw.Name.trim() && !item.name) item.name = raw.Name.trim();
		for (const effort of stringList(raw.Efforts)) item.reasoningLevels.add(effort);
		for (const modality of stringList(raw.InputModalities)) item.inputModalities.add(modality);
		if (item.inputModalities.size === 0) item.inputModalities.add("text");
	}

	const ids: string[] = [];
	const seen = new Set<string>();
	const push = (raw: unknown, allowDelisted = false) => {
		if (typeof raw !== "string") return;
		const id = raw.trim();
		if (!id || seen.has(id)) return;
		if (!allowDelisted && delisted.has(id)) return;
		seen.add(id);
		ids.push(id);
	};

	// Exposed models first (even if the vendor later delisted them), preserving magpie's chosen order.
	for (const id of exposedRaw) push(id, true);
	// Prefer live cached catalogs when present; fall back to the last picked-from list.
	for (const raw of stateModels) push(raw?.id);
	for (const raw of cachedModels) push(raw?.ID);
	if (meta.size === 0) {
		for (const id of stringList(entry?.pickedFrom)) push(id);
	}

	return ids.map((id) => {
		const item = meta.get(id);
		const levels = [...(item?.reasoningLevels ?? [])];
		const modalities = [...(item?.inputModalities ?? [])];
		if (modalities.length === 0) modalities.push("text");
		const model: MagpieProviderModel = {
			id,
			name: item?.name ?? id,
			exposed: exposedRaw.includes(id),
			reasoning: levels.length > 0,
			reasoningLevels: levels,
			inputModalities: modalities,
		};
		if (item?.contextWindow !== undefined) model.contextWindow = item.contextWindow;
		if (item?.maxTokens !== undefined) model.maxTokens = item.maxTokens;
		return model;
	});
}
