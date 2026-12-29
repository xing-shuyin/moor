import type { ExecutionBackend } from "@app/engine";
import type { ConversationPermission, PromptContextStrategy, PromptProfile } from "@app/protocol";
import type { MemoryService } from "../memory/index.js";
import type { StoredSettings } from "../settings/index.js";
import type { WorkspaceRecord } from "../workspaces/index.js";
import { buildPromptSections, type PromptSection } from "./assemble.js";
import {
	defaultAgentDir,
	discoverWorkspacePromptContext,
	type DiscoveredSkill,
	type WorkspacePromptContext,
} from "./context.js";
import { resolveActivePromptProfile } from "./profiles.js";

export interface SessionPromptInput {
	readonly settings: StoredSettings;
	readonly workspace: WorkspaceRecord;
	readonly backend: ExecutionBackend;
	readonly permission?: ConversationPermission;
	/** When provided and the active profile enables `includeMemory`, workspace memory sections are appended. */
	readonly memory?: Pick<MemoryService, "sections">;
	/** Sections placed before the workspace/profile sections (subagent persona, auto-mode contract, ...). */
	readonly prefixSections?: readonly PromptSection[];
	/** 可选：指定 agent 配置目录与全局 skill 根目录（测试隔离用；默认本机 homedir() 派生路径） */
	readonly agentDir?: string;
	readonly homeDir?: string;
}

export interface PreparedSessionPrompt {
	readonly profile: PromptProfile;
	readonly contextStrategy: PromptContextStrategy;
	readonly modelCompactionEnabled: boolean;
	readonly promptContext: WorkspacePromptContext;
	/** Final prompt sections in display order: prefix → profile/workspace/context/skills → memory. */
	readonly promptSections: readonly PromptSection[];
	/** Skills listed in the prompt's skill section (disabled skills removed). */
	readonly enabledSkills: readonly DiscoveredSkill[];
	/** 全部已发现技能（含被停用的）：`disabledSkills` 只影响提示词里的技能清单，`skill` 工具与技能斜杠命令仍可加载。 */
	readonly skills: readonly DiscoveredSkill[];
}

/**
 * Single source of the host-side prompt bootstrap shared by the main conversation, subagents,
 * auto-mode sessions and the settings prompt preview: resolve the active profile/context strategy,
 * discover workspace context + skills, assemble base sections and (optionally) append memory sections.
 */
export async function prepareSessionPrompt(input: SessionPromptInput): Promise<PreparedSessionPrompt> {
	const { settings, workspace, backend } = input;
	const profile = resolveActivePromptProfile(settings);
	const contextStrategy = profile.context;
	const modelCompactionEnabled = contextStrategy.autoCompact && contextStrategy.modelCompaction;
	let promptContext: WorkspacePromptContext;
	let baseSections: PromptSection[];
	try {
		promptContext = await discoverWorkspacePromptContext(workspace, backend, input.agentDir ?? defaultAgentDir(), input.homeDir);
		baseSections = buildPromptSections({ settings, workspace, context: promptContext, permission: input.permission });
	} catch {
		promptContext = { contextFiles: [], skills: [] };
		baseSections = buildPromptSections({ settings, workspace, context: promptContext, permission: input.permission });
	}
	const memorySections =
		input.memory && contextStrategy.includeMemory ? await input.memory.sections(workspace.id) : [];
	return {
		profile,
		contextStrategy,
		modelCompactionEnabled,
		promptContext,
		promptSections: [...(input.prefixSections ?? []), ...baseSections, ...memorySections],
		enabledSkills: promptContext.skills.filter((s) => !settings.disabledSkills.includes(s.name)),
		skills: promptContext.skills,
	};
}
