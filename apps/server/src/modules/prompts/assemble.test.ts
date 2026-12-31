import { describe, expect, it } from "vitest";
import { normalizeAutoSettings, normalizeNotificationSettings, normalizeShortcutSettings, normalizeSoundSettings } from "@app/protocol";
import type { StoredSettings } from "../settings/service.js";
import type { WorkspaceRecord } from "../workspaces/index.js";
import { buildPromptSections, composePromptSections, DEFAULT_SYSTEM_PROMPT } from "./assemble.js";
import { formatSkillFile, parseSkillFrontmatter, skillBody, slugifySkillName } from "./context.js";
import { DEFAULT_ACTIVE_PROMPT_PROFILE_ID, normalizePromptProfiles } from "./profiles.js";

const localWorkspace: WorkspaceRecord = { id: "ws_local", name: "demo", kind: "local", path: "D:/demo", createdAt: 1 };
const sshWorkspace: WorkspaceRecord = {
	id: "ws_ssh",
	name: "prod",
	kind: "ssh",
	path: "/srv/app",
	createdAt: 1,
	ssh: { host: "10.0.0.5", port: 22, username: "deploy", authType: "privateKey", privateKeyPath: "C:/keys/id", hasSecret: false },
};

const defaultSounds = normalizeSoundSettings(undefined);
const defaultNotifications = normalizeNotificationSettings(undefined);
const defaultShortcuts = normalizeShortcutSettings(undefined);
const defaultAuto = normalizeAutoSettings(undefined);

const baseSettings: StoredSettings = {
	locale: "system",
	terminalCommands: [],
	promptProfiles: normalizePromptProfiles(undefined),
	activePromptProfileId: DEFAULT_ACTIVE_PROMPT_PROFILE_ID,
	extraPrompts: [],
	disabledSkills: [],
	mcpServers: [],
	disabledTools: [],
	approvalEnabled: true,
	approvalRules: null,
	subagentMaxDepth: 3,
		subagentMaxSteps: 0,
	subagentAutoContinue: true,
	linkCrossWorkspace: false,
	linkAutoContinue: true, linkReplyAutoContinue: true,
		linkInterrupt: true,
		linkProgress: false,
		questionPopup: "inline",
	deferredTools: null,
	sounds: defaultSounds,
	notifications: defaultNotifications,
	acpMagpie: {},
	shortcuts: defaultShortcuts,
	auto: defaultAuto,
};

describe("prompt assembly", () => {
	it("declares a local workspace and uses the default system prompt when not customized", () => {
		const sections = buildPromptSections({ settings: baseSettings, workspace: localWorkspace, context: { contextFiles: [], skills: [] } });
		expect(sections.map((s) => s.id)).toEqual(["base-soul", "file-cards", "rich-blocks", "workspace"]);
		expect(sections[0]!.content).toBe(DEFAULT_SYSTEM_PROMPT);
		expect(sections[1]!.content).toContain("file");
		expect(sections[1]!.content).toContain("only when");
		expect(sections[2]!.content).toContain("mermaid");
		expect(sections[2]!.content).toContain("html");
		expect(sections[2]!.content).toContain("svg");
		expect(sections[2]!.content).toContain("echarts");
		expect(sections[3]!.content).toContain("Local workspace");
		expect(sections[3]!.content).toContain("D:/demo");
	});

	it("adds an explicit remote SSH persona so the model never treats the workspace as local", () => {
		const sections = buildPromptSections({ settings: baseSettings, workspace: sshWorkspace, context: { contextFiles: [], skills: [] } });
		const workspaceSection = sections.find((s) => s.id === "workspace")!;
		expect(workspaceSection.title).toContain("远程 SSH");
		expect(workspaceSection.content).toContain("REMOTE SSH workspace");
		expect(workspaceSection.content).toContain("deploy@10.0.0.5:22");
		expect(workspaceSection.content).toContain("/srv/app");
		expect(workspaceSection.content).toContain("Do NOT wrap bash commands");
		expect(workspaceSection.content).toContain("do NOT treat this workspace as the local client OS");
		const full = composePromptSections(sections);
		expect(full.indexOf("Remote SSH workspace")).toBeGreaterThan(full.indexOf("You are moor"));
	});

	it("describes permission modes in the workspace section", () => {
		const ctx = { contextFiles: [], skills: [] };
		const full = buildPromptSections({ settings: baseSettings, workspace: localWorkspace, context: ctx, permission: "full" }).find(
			(s) => s.id === "workspace",
		)!;
		expect(full.content).toContain("Permission mode: full");
		expect(full.content).not.toContain("paths outside it are rejected");

		const readonly = buildPromptSections({ settings: baseSettings, workspace: localWorkspace, context: ctx, permission: "readonly" }).find(
			(s) => s.id === "workspace",
		)!;
		expect(readonly.content).toContain("Permission mode: read-only");
		expect(readonly.content).toContain("paths outside it are rejected");

		const sshFull = buildPromptSections({ settings: baseSettings, workspace: sshWorkspace, context: ctx, permission: "full" }).find(
			(s) => s.id === "workspace",
		)!;
		expect(sshFull.content).toContain("Permission mode: full");
		expect(sshFull.content).not.toContain("Paths outside the remote root are rejected");
	});

	it("includes custom system prompt, enabled extra prompts, context files and enabled skills only", () => {
		const settings: StoredSettings = {
	locale: "system",
			terminalCommands: [],
			promptProfiles: [
				{
					id: "pf_custom",
					name: "Custom",
					description: "",
					systemPrompt: "Custom soul.",
					context: normalizePromptProfiles(undefined)[0]!.context,
				},
			],
			activePromptProfileId: "pf_custom",
			extraPrompts: [
				{ id: "p1", name: "Style", content: "Answer in Chinese.", enabled: true },
				{ id: "p2", name: "Disabled", content: "Never shown.", enabled: false },
			],
			disabledSkills: ["off-skill"],
			mcpServers: [],
			disabledTools: [],
			approvalEnabled: true,
			approvalRules: null,
			subagentMaxDepth: 3,
		subagentMaxSteps: 0,
			subagentAutoContinue: true,
			linkCrossWorkspace: false,
			linkAutoContinue: true, linkReplyAutoContinue: true,
		linkInterrupt: true,
		linkProgress: false,
		questionPopup: "inline",
			deferredTools: null,
			sounds: defaultSounds,
			notifications: defaultNotifications,
		acpMagpie: {},
			shortcuts: defaultShortcuts,
			auto: defaultAuto,
		};
		const sections = buildPromptSections({
			settings,
			workspace: localWorkspace,
			context: {
				contextFiles: [{ path: "D:/demo/AGENTS.md", content: "Follow repo rules." }],
				skills: [
					{ name: "on-skill", description: "enabled skill", filePath: "D:/demo/.pi/skills/on/SKILL.md", source: "project", content: "---\nname: on-skill\n---\nbody" },
					{ name: "off-skill", description: "disabled skill", filePath: "D:/demo/.pi/skills/off/SKILL.md", source: "project", content: "---\nname: off-skill\n---\nbody" },
				],
			},
		});
		expect(sections.map((s) => s.id)).toEqual(["base-soul", "file-cards", "rich-blocks", "workspace", "extra-p1", "project-context", "skills"]);
		const full = composePromptSections(sections);
		expect(full).toContain("Custom soul.");
		expect(full).toContain("## Style\nAnswer in Chinese.");
		expect(full).not.toContain("Never shown.");
		expect(full).toContain("Follow repo rules.");
		expect(full).toContain("on-skill");
		expect(full).not.toContain("off-skill");
	});

	it("respects context strategy switches (context files / skills off) and switchable profiles", () => {
		const profiles = normalizePromptProfiles(undefined);
		const claudeCode = profiles.find((p) => p.id === "builtin:claude-code")!;
		expect(profiles.map((p) => p.id)).toContain("builtin:concise");
		expect(claudeCode.systemPrompt).toContain("# Tone and style");
		const settings: StoredSettings = {
	locale: "system",
			terminalCommands: [],
			promptProfiles: profiles.map((p) =>
				p.id === claudeCode.id
					? {
							...p,
							systemPrompt: "Profile A prompt.",
							context: { ...p.context, includeContextFiles: false, includeSkills: false, compactThreshold: 0.7, keepRecentMessages: 8 },
						}
					: p,
			),
			activePromptProfileId: claudeCode.id,
			extraPrompts: [],
			disabledSkills: [],
			mcpServers: [],
			disabledTools: [],
			approvalEnabled: true,
			approvalRules: null,
			subagentMaxDepth: 3,
		subagentMaxSteps: 0,
			subagentAutoContinue: true,
			linkCrossWorkspace: false,
			linkAutoContinue: true, linkReplyAutoContinue: true,
		linkInterrupt: true,
		linkProgress: false,
		questionPopup: "inline",
			deferredTools: null,
			sounds: defaultSounds,
			notifications: defaultNotifications,
		acpMagpie: {},
			shortcuts: defaultShortcuts,
			auto: defaultAuto,
		};
		const sections = buildPromptSections({
			settings,
			workspace: localWorkspace,
			context: {
				contextFiles: [{ path: "D:/demo/AGENTS.md", content: "Follow repo rules." }],
				skills: [{ name: "on-skill", description: "enabled skill", filePath: "D:/demo/.pi/skills/on/SKILL.md", source: "project", content: "---\nname: on-skill\n---\nbody" }],
			},
		});
		expect(sections.map((s) => s.id)).toEqual(["base-soul", "file-cards", "rich-blocks", "workspace"]);
		expect(sections[0]!.title).toContain("Claude Code");
		expect(sections[0]!.content).toBe("Profile A prompt.");
	});
});

describe("skill file helpers", () => {
	it("round-trips name, description and body through SKILL.md frontmatter", () => {
		const file = formatSkillFile("code-review", "Review code changes", "# Steps\n\n1. Read the diff");
		const parsed = parseSkillFrontmatter(file, "fallback");
		expect(parsed).toEqual({ name: "code-review", description: "Review code changes" });
		expect(skillBody(file)).toBe("# Steps\n\n1. Read the diff");
	});

	it("slugifies skill names safely", () => {
		expect(slugifySkillName("Code Review")).toBe("code-review");
		expect(slugifySkillName("  My Skill!! ")).toBe("my-skill");
		expect(slugifySkillName("代码审查")).toBe("代码审查");
		expect(slugifySkillName("!!!")).toBe("skill");
	});
});
