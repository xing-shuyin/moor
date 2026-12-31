import type { SettingsView, SkillInfo } from "@app/protocol";
import { api } from "../../api";
import { getSlashCommand, normalizeSlashCommandName, registerSlashCommand, type SlashCommandDefinition } from "./composer-registry";
import { t } from "../../i18n";

/** Skill commands sit after the built-ins (10–70) and before plugin commands (100). */
const SKILL_COMMAND_ORDER = 90;

/** Strip the SKILL.md frontmatter so the injected text matches the body the `skill` tool returns. */
export function skillBodyOf(content: string | undefined): string {
	const raw = (content ?? "").replace(/^\uFEFF/, "");
	const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(raw);
	return (match ? raw.slice(match[0].length) : raw).trim();
}

/** 斜杠命令发给模型的那一轮输入：技能头（与 `skill` 工具输出一致）+ 正文 + 用户补充的说明。 */
export function buildSkillPrompt(skill: SkillInfo, args: string): string {
	const parts: string[] = [`# ${skill.name}`];
	const description = skill.description.trim();
	if (description) parts.push(description);
	if (skill.filePath) parts.push(`File: ${skill.filePath}`);
	const body = skillBodyOf(skill.content);
	if (body) parts.push(body);
	const extra = args.trim();
	if (extra) parts.push(extra);
	return parts.join("\n\n");
}

/** 取工作区的技能清单（含被停用的，斜杠命令对它们同样有效）。 */
export async function fetchWorkspaceSkills(workspaceId?: string): Promise<SkillInfo[]> {
	const id = workspaceId?.trim();
	if (!id) return [];
	const view = await api.get<SettingsView>(`/api/settings?workspaceId=${encodeURIComponent(id)}`);
	return Array.isArray(view.skills) ? view.skills : [];
}

/**
 * 把技能注册成 `/<技能名>` 斜杠命令。
 * 停用（设置里的技能开关，`disabledSkills`）只是不再把技能列进提示词的 `<available_skills>`，
 * 斜杠命令照常可用。返回清理函数：工作区切换或组件卸载时调用。
 */
export function registerSkillCommands(skills: readonly SkillInfo[]): () => void {
	const disposers: Array<() => void> = [];
	for (const skill of skills) {
		const name = normalizeSlashCommandName(skill.name);
		// `/` 命令名只接受 ASCII 标识符；带空格或中文的技能名给不了斜杠命令（技能本身照常可用）。
		if (!/^[a-z0-9_.:-]+$/.test(name)) continue;
		// 技能不能抢走内置/插件命令的名字。
		const existing = getSlashCommand(name);
		if (existing && existing.source !== "skill") continue;
		disposers.push(registerSlashCommand(skillCommand(skill)));
	}
	return () => {
		for (const dispose of disposers) dispose();
	};
}

function skillCommand(skill: SkillInfo): SlashCommandDefinition {
	return {
		name: skill.name,
		description: skill.description.trim() || t("chat.skill.fallbackDesc"),
		argumentHint: t("chat.skill.argumentHint"),
		source: "skill",
		order: SKILL_COMMAND_ORDER,
		run: async (ctx) => {
			const send = ctx.actions.sendPrompt;
			if (!send) return false;
			const sent = await send(buildSkillPrompt(skill, ctx.args));
			return sent !== false;
		},
	};
}
