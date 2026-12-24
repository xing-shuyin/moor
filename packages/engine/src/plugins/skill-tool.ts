import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import { textResult } from "../runtime/tool-registry.js";

export interface SkillSummary {
	readonly name: string;
	readonly description: string;
}

export interface SkillContent extends SkillSummary {
	readonly content: string;
	readonly filePath: string;
}

export interface SkillToolOptions {
	readonly list: () => Promise<readonly SkillSummary[]>;
	/** Returns the full skill body, or null when no enabled skill has this name. */
	readonly read: (name: string) => Promise<SkillContent | null>;
}

/** `skill` 工具：按名字按需加载已启用技能的完整说明（系统提示里只有名称与简介）。 */
export function createSkillToolPlugin(options: SkillToolOptions): PluginDef {
	return {
		id: "plugin-skill-tool",
		description: "Load full skill instructions by name",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "skill",
					capabilities: [],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.skill,
					promptGuideline:
						"When a task matches an available skill listed in the prompt, call `skill` with its exact name first and follow its instructions.",
					parameters: {
						type: "object",
						properties: { name: { type: "string", description: "Skill name; omit to list available skills." } },
						additionalProperties: false,
					},
					async execute(args) {
						const name = String(args.name ?? "").trim();
						if (!name) {
							const skills = await options.list();
							if (skills.length === 0) return textResult("No enabled skills are available in this workspace.");
							return textResult(skills.map((s) => `- ${s.name}: ${s.description}`).join("\n"));
						}
						const found = await options.read(name);
						if (!found) {
							const skills = await options.list();
							const names = skills.map((s) => s.name).join(", ") || "(none)";
							return textResult(`Skill "${name}" was not found or is disabled. Available skills: ${names}`, true);
						}
						return textResult(`# ${found.name}\n${found.description ? `${found.description}\n` : ""}File: ${found.filePath}\n\n${found.content}`, false, {
							name: found.name,
							filePath: found.filePath,
						});
					},
				}),
			);
		},
	};
}
