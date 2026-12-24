import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import { textResult } from "../runtime/tool-registry.js";

export interface ModelListEntry {
	readonly id: string;
	readonly name: string;
	readonly provider: string;
	readonly contextWindow?: number;
	readonly reasoning?: boolean;
}

export interface ModelListOptions {
	readonly list: () => Promise<{ readonly current?: string; readonly models: readonly ModelListEntry[] }>;
}

/** `list_models` 工具：列出当前可用模型（用于 `spawn_subagent` 的 `model` 参数选择）。 */
export function createModelListPlugin(options: ModelListOptions): PluginDef {
	return {
		id: "plugin-model-list",
		description: "List models available for this conversation and subagent overrides",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "list_models",
					capabilities: [],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.list_models,
					defaultExposure: "deferred",
					parameters: { type: "object", properties: {}, additionalProperties: false },
					async execute() {
						const { models, current } = await options.list();
						if (models.length === 0) return textResult("No models are currently available.");
						const lines = models.map((m) => {
							const marks = [
								m.id === current ? "current" : "",
								m.reasoning ? "reasoning" : "",
								m.contextWindow ? `${Math.round(m.contextWindow / 1000)}k ctx` : "",
							].filter(Boolean);
							return `- ${m.id}${m.name && m.name !== m.id ? ` (${m.name})` : ""}${marks.length ? ` [${marks.join(", ")}]` : ""}`;
						});
						return textResult(lines.join("\n"), false, { current, models });
					},
				}),
			);
		},
	};
}
