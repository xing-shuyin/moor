import type { AutoCharter, AutoModelOverrides, AutoRole, AutoSettings } from "@app/protocol";
import { acpAgentFromModel, normalizeAutoModelOverrides } from "@app/protocol";
import type { ModelRef } from "@app/engine";

/** Pure model-spec resolution shared by AutoRunner and AutoService goal suggestion. */

export type AutoSessionRole = Extract<AutoRole, "draft" | "executor" | "auditor">;

export function cleanModelSpec(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed || trimmed === "default" || trimmed === "none") return null;
	return trimmed.slice(0, 200);
}

/**
 * Ordered model specs for a role: explicit run override → charter override → Settings default → task default.
 * Values are magpie model ids or `acp:<agent>` specs.
 */
export function roleModelCandidates(input: {
	role: AutoSessionRole;
	runModel?: string | null;
	runModels?: AutoModelOverrides | null;
	charter?: Pick<AutoCharter, "models"> | null;
	settings?: Pick<AutoSettings, "models"> | null;
}): string[] {
	const sources = [
		input.runModels?.[input.role],
		input.charter?.models?.[input.role],
		input.settings?.models?.[input.role],
		input.runModel,
	];
	const out: string[] = [];
	for (const source of sources) {
		const clean = cleanModelSpec(source);
		if (clean && !out.includes(clean)) out.push(clean);
	}
	return out;
}

export interface MagpieModelChoice {
	id: string;
	provider: string;
}

export interface ResolveAutoModelInput {
	role: AutoSessionRole;
	runModel?: string | null;
	runModels?: AutoModelOverrides | null;
	charter?: Pick<AutoCharter, "models"> | null;
	settings?: Pick<AutoSettings, "models"> | null;
	/** Lazy magpie catalog loader (only called when a non-ACP candidate needs resolving). */
	loadMagpieModels: () => Promise<readonly MagpieModelChoice[]>;
	/** Optional ACP agent list used to validate `acp:<agent>` specs (skipped for scripted test drivers). */
	loadAcpAgents?: () => Promise<readonly { id: string }[]>;
}

/**
 * Resolve a role's session target. ACP specs (`acp:<agent>`) work even when magpie is not configured;
 * magpie candidates fall back to the first available model (legacy behavior).
 */
export async function resolveAutoModel(input: ResolveAutoModelInput): Promise<ModelRef> {
	const candidates = roleModelCandidates(input);
	let acpAgents: readonly { id: string }[] | null | undefined;
	let magpieModels: readonly MagpieModelChoice[] | undefined;
	for (const spec of candidates) {
		const agent = acpAgentFromModel(spec);
		if (agent) {
			if (input.loadAcpAgents) {
				if (acpAgents === undefined) acpAgents = (await input.loadAcpAgents().catch(() => [])) ?? [];
				const known = acpAgents ?? [];
				if (!known.some((item) => item.id === agent)) {
					throw new Error(`ACP Agent "${agent}" 未配置或不可用；请检查 ACP 设置中的 agents（data/acp/config.json）`);
				}
			}
			return { provider: "acp", id: spec };
		}
		if (magpieModels === undefined) magpieModels = await input.loadMagpieModels();
		const found = magpieModels.find((model) => model.id === spec);
		if (found) return { provider: found.provider, id: found.id };
	}
	if (magpieModels === undefined) magpieModels = await input.loadMagpieModels();
	if (magpieModels.length === 0) throw new Error("magpie 没有可用模型，请先在设置里配置模型供应商");
	const first = magpieModels[0]!;
	return { provider: first.provider, id: first.id };
}

export { normalizeAutoModelOverrides };
