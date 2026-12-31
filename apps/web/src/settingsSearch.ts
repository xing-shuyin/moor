import type { MessageKey } from "./i18n";
import {
	DEFAULT_SHORTCUT_SETTINGS,
	type ApprovalRule,
	type AutoSettings,
	type ExtraPrompt,
	type MagpieModel,
	type MagpieStatus,
	type McpServerRecord,
	type PromptProfile,
	type ShortcutSettings,
	type SkillInfo,
	type ToolInfo,
} from "@app/protocol";
import { SHORTCUT_ACTIONS, shortcutChordTokens } from "./shortcuts";
import { t as i18nT, getActiveLocale } from "./i18n";
import type { SettingsSection } from "./components/SettingsModal";
import type { PromptSubTab } from "./components/settings/PromptsPanel";

export type ToolsSubTab = "all" | "builtin" | "mcp" | "deferred";
export type MagpieSubTab = "models" | "acp-models" | "providers" | "available" | "status";

export interface SearchTarget {
	section: SettingsSection;
	/** CSS selector used to find the target row/card inside `.settings-main`. */
	selector: string;
	promptSubTab?: PromptSubTab;
	toolsSubTab?: ToolsSubTab;
	magpieSubTab?: MagpieSubTab;
	/** Optional label shown in breadcrumb, e.g. sub-tab name or group. */
	groupLabel?: string;
	/** Scroll to nearest containing group when row is inside collapsed/tabbed list. */
	scrollBlock?: ScrollLogicalPosition;
}

export interface SettingSearchEntry {
	id: string;
	title: string;
	section: SettingsSection;
	sectionLabel: string;
	subLabel?: string;
	keywords: string[];
	target: SearchTarget;
}

export interface RankedSearchEntry {
	entry: SettingSearchEntry;
	score: number;
	matchedKeywords: string[];
}

export interface SearchIndexInput {
	promptProfiles: PromptProfile[];
	extraPrompts: ExtraPrompt[];
	tools?: ToolInfo[];
	skills: SkillInfo[];
	mcpServers: McpServerRecord[];
	approvalRules: ApprovalRule[];
	shortcuts?: ShortcutSettings;
	auto?: AutoSettings;
	magpie?: MagpieStatus | null;
}

export function escapeSelector(value: string): string {
	if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
	return value.replace(/(["\\])/g, "\\$1");
}


function tokenize(query: string): string[] {
	return query
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean);
}

/**
 * Score an entry against space-separated query terms. Every term must match at least one field.
 * Ranks title prefix > title substring > alias/keyword prefix > keyword substring > subLabel.
 */
export function scoreSearchEntry(entry: SettingSearchEntry, rawQuery: string): number | null {
	const terms = tokenize(rawQuery);
	if (terms.length === 0) return null;
	const title = entry.title.toLowerCase();
	const sub = (entry.subLabel ?? "").toLowerCase();
	const kw = entry.keywords.map((k) => k.toLowerCase());
	let score = 0;
	for (const term of terms) {
		let best = -1;
		if (title === term) best = 1100;
		else if (title.startsWith(term)) best = 900;
		else if (title.includes(term)) best = 700;
		kw.forEach((k, ki) => {
			const posBonus = Math.max(0, 60 - ki * 12);
			if (k === term) best = Math.max(best, 860 + posBonus);
			else if (k.startsWith(term)) best = Math.max(best, 640 + posBonus);
			else if (k.includes(term)) best = Math.max(best, 420 + posBonus);
		});
		if (sub && sub.includes(term)) best = Math.max(best, 300);
		if (best < 0) return null;
		score += best;
	}
	return score;
}

export function rankSearchEntries(entries: SettingSearchEntry[], query: string, limit = 40): RankedSearchEntry[] {
	const ranked: RankedSearchEntry[] = [];
	for (const entry of entries) {
		const score = scoreSearchEntry(entry, query);
		if (score !== null) ranked.push({ entry, score, matchedKeywords: matchHighlights(entry, query) });
	}
	const collator = new Intl.Collator(getActiveLocale());
	ranked.sort((a, b) => b.score - a.score || a.entry.title.length - b.entry.title.length || collator.compare(a.entry.title, b.entry.title));
	return ranked.slice(0, limit);
}

function matchHighlights(entry: SettingSearchEntry, query: string): string[] {
	const q = query.trim().toLowerCase();
	if (!q) return [];
	const out: string[] = [];
	for (const term of q.split(/\s+/)) {
		const hit = entry.keywords.find((k) => k.toLowerCase().includes(term) && k.length <= 28);
		if (hit && !entry.title.toLowerCase().includes(hit.toLowerCase())) out.push(hit);
		if (out.length >= 2) break;
	}
	return out;
}

interface StaticSeed {
	title: string;
	section: SettingsSection;
	selector: string;
	keywords: string[];
	subLabel?: string;
	promptSubTab?: PromptSubTab;
	toolsSubTab?: ToolsSubTab;
	magpieSubTab?: MagpieSubTab;
	scrollBlock?: ScrollLogicalPosition;
}

function sectionNames(): Record<SettingsSection, string> {
	return {
		prompts: i18nT("settings.search.section.prompts"),
		tools: i18nT("settings.search.section.tools"),
		skills: i18nT("settings.search.section.skills"),
		approval: i18nT("settings.search.section.approval"),
		mcp: i18nT("settings.search.section.mcp"),
		plugins: i18nT("settings.search.section.plugins"),
		collab: i18nT("settings.search.section.collab"),
		auto: i18nT("settings.search.section.auto"),
		security: i18nT("settings.search.section.security"),
		shortcuts: i18nT("settings.search.section.shortcuts"),
		language: i18nT("settings.search.section.language"),
		sound: i18nT("settings.search.section.sound"),
		magpie: i18nT("settings.search.section.magpie"),
	};
}

function kwList(key: string): string[] {
	return i18nT((key) as MessageKey)
		.split(",")
		.map((k) => k.trim())
		.filter(Boolean);
}

function attr(name: string, value: string): string {
	return `[data-${name}="${escapeSelector(value)}"]`;
}

function staticEntries(): SettingSearchEntry[] {
	const SECTION_NAMES = sectionNames();
	const seeds: StaticSeed[] = [
		// Prompts - main
		{ title: i18nT("settings.search.title.systemPrompt"), section: "prompts", subLabel: i18nT("settings.search.group.mainPrompt"), promptSubTab: "main", selector: `${attr("prompt-row", "system")}`, keywords: kwList("settings.search.kwSystemPrompt") },
		{ title: i18nT("settings.search.title.contextStrategyRow"), section: "prompts", subLabel: i18nT("settings.search.group.mainPrompt"), promptSubTab: "main", selector: `${attr("prompt-row", "context-strategy")}`, keywords: kwList("settings.search.kwContextRow") },
		{ title: i18nT("settings.search.title.workspaceLine"), section: "prompts", subLabel: i18nT("settings.search.group.mainPrompt"), promptSubTab: "main", selector: `${attr("prompt-row", "workspace")}`, keywords: kwList("settings.search.kwWorkspaceLine") },
		{ title: i18nT("settings.search.title.fileCards"), section: "prompts", subLabel: i18nT("settings.search.group.mainPrompt"), promptSubTab: "main", selector: `${attr("prompt-row", "file-cards")}`, keywords: kwList("settings.search.kwFileCards") },
		{ title: i18nT("settings.search.title.richBlocks"), section: "prompts", subLabel: i18nT("settings.search.group.mainPrompt"), promptSubTab: "main", selector: `${attr("prompt-row", "rich-blocks")}`, keywords: kwList("settings.search.kwRichBlocks") },
		{ title: i18nT("settings.search.title.projectContext"), section: "prompts", subLabel: i18nT("settings.search.group.mainPrompt"), promptSubTab: "main", selector: `${attr("prompt-row", "project-context")}`, keywords: kwList("settings.search.kwProjectContext") },
		{ title: i18nT("settings.search.title.toolGuidelines"), section: "prompts", subLabel: i18nT("settings.search.group.mainPrompt"), promptSubTab: "main", selector: `${attr("prompt-row", "guidelines")}`, keywords: kwList("settings.search.kwGuidelines") },
		{ title: i18nT("settings.search.title.skillsSection"), section: "prompts", subLabel: i18nT("settings.search.group.mainPrompt"), promptSubTab: "main", selector: `${attr("prompt-row", "skills")}`, keywords: kwList("settings.search.kwSkillsSection") },
		{ title: i18nT("settings.search.title.extraAndPreview"), section: "prompts", subLabel: i18nT("settings.search.group.mainPrompt"), promptSubTab: "main", selector: `${attr("prompt-row", "extra")}`, keywords: kwList("settings.search.kwExtraAndPreview") },
		{ title: i18nT("settings.search.title.promptProfiles"), section: "prompts", subLabel: i18nT("settings.search.group.profileMgmt"), promptSubTab: "main", selector: `.prompts-panel .prompt-profile-chips`, keywords: kwList("settings.search.kwPromptProfiles") },
		// Prompts - context
		{ title: i18nT("settings.search.title.autoCompact"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-autoCompact"]`, keywords: kwList("settings.search.kwAutoCompact") },
		{ title: i18nT("settings.search.title.modelCompaction"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-modelCompaction"]`, keywords: kwList("settings.search.kwModelCompaction") },
		{ title: i18nT("settings.search.title.nudgeThreshold"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-compactNudgeThreshold"]`, keywords: kwList("settings.search.kwNudgeThreshold") },
		{ title: i18nT("settings.search.title.compactThreshold"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-compactThreshold"]`, keywords: kwList("settings.search.kwCompactThreshold") },
		{ title: i18nT("settings.search.title.keepRecentMessages"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-keepRecentMessages"]`, keywords: kwList("settings.search.kwKeepRecentMessages") },
		{ title: i18nT("settings.search.title.microcompact"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-microcompact"]`, keywords: kwList("settings.search.kwMicrocompact") },
		{ title: i18nT("settings.search.title.keepRecentToolResults"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-keepRecentToolResults"]`, keywords: kwList("settings.search.kwKeepRecentToolResults") },
		{ title: i18nT("settings.search.title.toolResultMaxChars"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-toolResultMaxChars"]`, keywords: kwList("settings.search.kwToolResultMaxChars") },
		{ title: i18nT("settings.search.title.includeContextFiles"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-includeContextFiles"]`, keywords: kwList("settings.search.kwIncludeContextFiles") },
		{ title: i18nT("settings.search.title.contextFilesMaxChars"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-contextFilesMaxChars"]`, keywords: kwList("settings.search.kwContextFilesMaxChars") },
		{ title: i18nT("settings.search.title.includeMemory"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-includeMemory"]`, keywords: kwList("settings.search.kwIncludeMemory") },
		{ title: i18nT("settings.search.title.includeSkills"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-includeSkills"]`, keywords: kwList("settings.search.kwIncludeSkills") },
		{ title: i18nT("settings.search.title.compactInstructions"), section: "prompts", subLabel: i18nT("settings.search.group.contextStrategy"), promptSubTab: "context", selector: `[data-anchor="ctx-compactInstructions"]`, keywords: kwList("settings.search.kwCompactInstructions") },
		{ title: i18nT("settings.search.title.extraPrompts"), section: "prompts", subLabel: i18nT("settings.search.group.extraPrompts"), promptSubTab: "extra", selector: `.extra-prompt-row`, keywords: kwList("settings.search.kwExtraPrompts") },
		{ title: i18nT("settings.search.title.fullPromptPreview"), section: "prompts", subLabel: i18nT("settings.search.group.fullPreview"), promptSubTab: "full", selector: `.settings-full-head`, keywords: kwList("settings.search.kwFullPromptPreview") },

		// Tools
		{ title: i18nT("settings.search.title.builtinTools"), section: "tools", subLabel: i18nT("settings.search.group.builtinTools"), toolsSubTab: "builtin", selector: `.settings-group`, keywords: kwList("settings.search.kwBuiltinTools") },
		{ title: i18nT("settings.search.title.mcpTools"), section: "tools", subLabel: i18nT("settings.search.group.mcpTools"), toolsSubTab: "mcp", selector: `.settings-group`, keywords: kwList("settings.search.kwMcpTools") },
		{ title: i18nT("settings.search.title.deferredTools"), section: "tools", subLabel: i18nT("settings.search.group.deferredTools"), toolsSubTab: "deferred", selector: `.settings-group`, keywords: kwList("settings.search.kwDeferredTools") },

		{ title: i18nT("settings.search.title.addMcpServer"), section: "mcp", selector: ".mcp-panel .settings-row, .mcp-panel label.field", keywords: kwList("settings.search.kwAddMcp") },
		{ title: i18nT("settings.search.title.mcpServerList"), section: "mcp", selector: "[data-mcp-id]", keywords: kwList("settings.search.kwMcpList") },

		// Approval
		{ title: i18nT("settings.search.title.enableApproval"), section: "approval", selector: `${attr("approval-row", "enabled")}`, keywords: kwList("settings.search.kwApproval") },

		// Collaboration
		{ title: i18nT("settings.search.title.subagentAutoContinue"), section: "collab", selector: `${attr("collab-row", "subagent-auto")}`, keywords: kwList("settings.search.kwSubagentAuto") },
		{ title: i18nT("settings.search.title.crossWorkspace"), section: "collab", selector: `${attr("collab-row", "link-cross")}`, keywords: kwList("settings.search.kwCrossWs") },
		{ title: i18nT("settings.search.title.crossAutoExec"), section: "collab", selector: `${attr("collab-row", "link-auto")}`, keywords: kwList("settings.search.kwCrossAuto") },
		{ title: i18nT("settings.search.title.linkInterrupt"), section: "collab", selector: `${attr("collab-row", "link-interrupt")}`, keywords: kwList("settings.search.kwLinkInterrupt") },
		{ title: i18nT("settings.search.title.linkProgress"), section: "collab", selector: `${attr("collab-row", "link-progress")}`, keywords: kwList("settings.search.kwLinkProgress") },
		{ title: i18nT("settings.search.title.subagentDepth"), section: "collab", selector: `${attr("collab-row", "subagent-depth")}`, keywords: kwList("settings.search.kwSubagentDepth") },
		{ title: i18nT("settings.search.title.subagentMaxSteps"), section: "collab", selector: `${attr("collab-row", "subagent-max-steps")}`, keywords: kwList("settings.search.kwSubagentSteps") },

		// Auto
		{ title: i18nT("settings.search.title.autoConfirmCharter"), section: "auto", subLabel: i18nT("settings.search.group.autoConfirm"), selector: `${attr("auto-row", "autoConfirmCharter")}`, keywords: kwList("settings.search.kwAutoConfirmCharter") },
		{ title: i18nT("settings.search.title.autoApply"), section: "auto", subLabel: i18nT("settings.search.group.autoApply"), selector: `${attr("auto-row", "autoApply")}`, keywords: kwList("settings.search.kwAutoApply") },
		{ title: i18nT("settings.search.title.autoNextTask"), section: "auto", subLabel: i18nT("settings.search.group.autoAdvance"), selector: `${attr("auto-row", "autoNextTask")}`, keywords: kwList("settings.search.kwAutoNextTask") },
		{ title: i18nT("settings.search.title.autoPush"), section: "auto", subLabel: i18nT("settings.search.group.autoPush"), selector: `${attr("auto-row", "autoPush")}`, keywords: kwList("settings.search.kwAutoPush") },
		{ title: i18nT("settings.search.title.cleanupAfterApply"), section: "auto", subLabel: i18nT("settings.search.group.cleanupWs"), selector: `${attr("auto-row", "cleanupAfterApply")}`, keywords: kwList("settings.search.kwCleanupWs") },
		{ title: i18nT("settings.search.title.modelDraft"), section: "auto", subLabel: i18nT("settings.search.group.roleModels"), selector: `${attr("auto-row", "model-draft")}`, keywords: kwList("settings.search.kwModelDraft") },
		{ title: i18nT("settings.search.title.modelExecutor"), section: "auto", subLabel: i18nT("settings.search.group.roleModels"), selector: `${attr("auto-row", "model-executor")}`, keywords: kwList("settings.search.kwModelExecutor") },
		{ title: i18nT("settings.search.title.modelAuditor"), section: "auto", subLabel: i18nT("settings.search.group.roleModels"), selector: `${attr("auto-row", "model-auditor")}`, keywords: kwList("settings.search.kwModelAuditor") },

		// Sound & notifications
		{ title: i18nT("settings.search.title.questionPopupMode"), section: "sound", subLabel: i18nT("settings.search.group.questionPopup"), selector: `${attr("question-popup-row", "mode")}`, keywords: kwList("settings.search.kwQuestionPopup") },
		{ title: i18nT("settings.search.title.soundEnabled"), section: "sound", subLabel: i18nT("settings.search.group.sound"), selector: `${attr("sound-row", "master")}`, keywords: kwList("settings.search.kwSoundEnabled") },
		{ title: i18nT("settings.search.title.soundVolume"), section: "sound", subLabel: i18nT("settings.search.group.sound"), selector: `${attr("sound-row", "volume")}`, keywords: kwList("settings.search.kwSoundVolume") },
		{ title: i18nT("settings.search.title.systemNotifyPerm"), section: "sound", subLabel: i18nT("settings.search.group.systemNotify"), selector: `[data-notify-event]`, keywords: kwList("settings.search.kwNotifyPerm") },

		// Magpie basics
		{ title: i18nT("settings.search.title.manageModels"), section: "magpie", subLabel: i18nT("settings.search.group.manageAllModels"), magpieSubTab: "models", selector: `.model-row`, keywords: kwList("settings.search.kwManageModels") },
		{ title: i18nT("settings.search.title.addModelId"), section: "magpie", subLabel: i18nT("settings.search.group.manageAllModels"), magpieSubTab: "models", selector: `[data-anchor="magpie-add-model"]`, keywords: kwList("settings.search.kwAddModelId") },
		{ title: i18nT("settings.search.title.acpModels"), section: "magpie", subLabel: i18nT("settings.search.group.acpModels"), magpieSubTab: "acp-models", selector: `.panel-card`, keywords: kwList("settings.search.kwAcpModels") },
		{ title: i18nT("settings.search.title.providerPresets"), section: "magpie", subLabel: i18nT("settings.search.group.providers"), magpieSubTab: "providers", selector: `[data-anchor="magpie-preset"]`, keywords: kwList("settings.search.kwProviderPresets") },
		{ title: i18nT("settings.search.title.providerApiKey"), section: "magpie", subLabel: i18nT("settings.search.group.providers"), magpieSubTab: "providers", selector: `[data-anchor="magpie-apikey"]`, keywords: kwList("settings.search.kwApiKey") },
		{ title: i18nT("settings.search.title.customProvider"), section: "magpie", subLabel: i18nT("settings.search.group.providers"), magpieSubTab: "providers", selector: `.magpie-form-title`, keywords: kwList("settings.search.kwCustomProvider") },
		{ title: i18nT("settings.search.title.availableModels"), section: "magpie", subLabel: i18nT("settings.search.group.availableModels"), magpieSubTab: "available", selector: `.model-row`, keywords: kwList("settings.search.kwAvailableModels") },
		{ title: i18nT("settings.search.title.magpieStatus"), section: "magpie", subLabel: i18nT("settings.search.group.status"), magpieSubTab: "status", selector: `.panel-card`, keywords: kwList("settings.search.kwMagpieStatus") },
	];

	// Auto numeric budget & timeout fields
	const numericAuto: Array<[string, string, string[]]> = [
		["maxIterationsPerMilestone", i18nT("settings.search.numTitle.maxIterationsPerMilestone"), kwList("settings.search.kwNumIterMs")],
		["maxTotalIterations", i18nT("settings.search.numTitle.maxTotalIterations"), kwList("settings.search.kwNumTotalIter")],
		["maxTokens", i18nT("settings.search.numTitle.maxTokens"), kwList("settings.search.kwNumTokens")],
		["maxWallClockMin", i18nT("settings.search.numTitle.maxWallClockMin"), kwList("settings.search.kwNumWallclock")],
		["maxAuditsPerMilestone", i18nT("settings.search.numTitle.maxAuditsPerMilestone"), kwList("settings.search.kwNumAudits")],
		["iterationTimeoutMin", i18nT("settings.search.numTitle.iterationTimeoutMin"), kwList("settings.search.kwNumIterTimeout")],
		["draftTimeoutMin", i18nT("settings.search.numTitle.draftTimeoutMin"), kwList("settings.search.kwNumDraftTimeout")],
		["auditTimeoutMin", i18nT("settings.search.numTitle.auditTimeoutMin"), kwList("settings.search.kwNumAuditTimeout")],
		["checkTimeoutSec", i18nT("settings.search.numTitle.checkTimeoutSec"), kwList("settings.search.kwNumCheckTimeout")],
	];
	for (const [key, title, kws] of numericAuto) {
		seeds.push({ title, section: "auto", subLabel: i18nT("settings.search.group.budgetTimeout"), selector: `${attr("auto-row", key)}`, keywords: [...kws, key] });
	}

	return seeds.map((s) => ({
		id: `${s.section}:${s.selector}:${s.title}`,
		title: s.title,
		section: s.section,
		sectionLabel: SECTION_NAMES[s.section],
		subLabel: s.subLabel,
		keywords: s.keywords,
		target: {
			section: s.section,
			selector: s.selector,
			promptSubTab: s.promptSubTab,
			toolsSubTab: s.toolsSubTab,
			magpieSubTab: s.magpieSubTab,
			groupLabel: s.subLabel,
			scrollBlock: s.scrollBlock,
		},
	}));
}

export function buildSettingsSearchIndex(input: SearchIndexInput): SettingSearchEntry[] {
	const SECTION_NAMES = sectionNames();
	const entries = staticEntries();

	// Extra prompts (dynamic user-created entries)
	for (const p of input.extraPrompts) {
		entries.push({
			id: `prompts:extra:${p.id}`,
			title: p.name.trim() || i18nT("settings.search.unnamedExtra"),
			section: "prompts",
			sectionLabel: SECTION_NAMES.prompts,
			subLabel: i18nT("settings.search.group.extraPrompts"),
			keywords: [...kwList("settings.search.kwExtraPrompts").slice(0, 2), p.content.slice(0, 120)],
			target: {
				section: "prompts",
				selector: `[data-extra-prompt-id="${escapeSelector(p.id)}"]`,
				promptSubTab: "extra",
				groupLabel: i18nT("settings.search.group.extraPrompts"),
			},
		});
	}

	// Tools (built-in + MCP) — point to specific tool by name
	if (input.tools && input.tools.length > 0) {
		for (const tool of input.tools) {
			const isMcp = tool.source === "mcp";
			entries.push({
				id: `tools:tool:${tool.name}`,
				title: tool.name,
				section: "tools",
				sectionLabel: SECTION_NAMES.tools,
				subLabel: isMcp ? i18nT("settings.search.group.mcpTools") : i18nT("settings.search.group.builtinTools"),
				keywords: [
					tool.description?.slice(0, 120) ?? "",
					isMcp ? "mcp" : i18nT("settings.search.group.builtinTools"),
					tool.name.replace(/^mcp__/, "").replace(/__/g, " "),
					i18nT("settings.search.kwToolFallback"),
				].filter(Boolean),
				target: {
					section: "tools",
					selector: `${attr("tool-name", tool.name)}`,
					toolsSubTab: isMcp ? "mcp" : "builtin",
					groupLabel: isMcp ? i18nT("settings.search.group.mcpTools") : i18nT("settings.search.group.builtinTools"),
				},
			});
		}
	}

	// Skills
	for (const skill of input.skills) {
		entries.push({
			id: `skills:${skill.name}`,
			title: skill.name,
			section: "skills",
			sectionLabel: SECTION_NAMES.skills,
			subLabel: i18nT("settings.search.group.skillList"),
			keywords: [skill.description ?? "", "skill", i18nT("settings.search.kwSkill")],
			target: {
				section: "skills",
				selector: `${attr("skill-name", skill.name)}`,
				groupLabel: i18nT("settings.search.group.skillList"),
			},
		});
	}

	// MCP servers
	for (const server of input.mcpServers) {
		entries.push({
			id: `mcp:${server.id}`,
			title: server.name || server.id,
			section: "mcp",
			sectionLabel: SECTION_NAMES.mcp,
			subLabel: i18nT("settings.search.group.serverConfig"),
			keywords: [server.command ?? "", server.url ?? "", ...(server.args ?? []), "mcp", i18nT("settings.search.kwServer")],
			target: {
				section: "mcp",
				selector: `${attr("mcp-id", server.id)}`,
				groupLabel: i18nT("settings.search.group.serverConfig"),
			},
		});
	}

	// Approval rules (current user rules; section filter is cleared on jump so all are rendered)
	for (const rule of input.approvalRules) {
		entries.push({
			id: `approval:${rule.id}`,
			title: rule.label || rule.id,
			section: "approval",
			sectionLabel: SECTION_NAMES.approval,
			subLabel: i18nT("settings.search.group.approvalRules"),
			keywords: [rule.pattern, rule.reason ?? "", rule.id, ...kwList("settings.search.kwRuleRegex"), "rule"],
			target: {
				section: "approval",
				selector: `${attr("approval-rule-id", rule.id)}`,
				groupLabel: i18nT("settings.search.group.approvalRules"),
			},
		});
	}

	// Shortcuts
	for (const action of SHORTCUT_ACTIONS) {
		const id = action.id as "conversation.nextRunning" | "conversation.previousRunning";
		const chord = input.shortcuts?.bindings?.[id] ?? DEFAULT_SHORTCUT_SETTINGS.bindings[id];
		const chordLabel = chord ? shortcutChordTokens(chord).join(" ") : "";
		entries.push({
			id: `shortcuts:${action.id}`,
			title: action.label,
			section: "shortcuts",
			sectionLabel: SECTION_NAMES.shortcuts,
			subLabel: i18nT("settings.search.group.shortcutBindings"),
			keywords: [action.id, action.description, chord ?? "", chordLabel, ...kwList("settings.search.kwHotkey")],
			target: {
				section: "shortcuts",
				selector: `${attr("shortcut", action.id)}`,
				groupLabel: i18nT("settings.search.group.shortcutBindings"),
			},
		});
	}

	// Sound / notification per-event settings (rows render in SOUND_EVENT_IDS order: turnEnd, question, approval, error, aborted)
	const soundEventIds = ["turnEnd", "question", "approval", "error", "aborted"];
	const eventDefs: Array<[number, string, string]> = [
		[0, i18nT("settings.search.event0"), i18nT("settings.search.kwEvent0")],
		[1, i18nT("settings.search.event1"), i18nT("settings.search.kwEvent1")],
		[2, i18nT("settings.search.event2"), i18nT("settings.search.kwEvent2")],
		[3, i18nT("settings.search.event3"), i18nT("settings.search.kwEvent3")],
		[4, i18nT("settings.search.event4"), i18nT("settings.search.kwEvent4")],
	];
	for (const [idx, label, kws] of eventDefs) {
		const kw = kws.split(/[\s,]+/).filter(Boolean);
		entries.push({
			id: `sound:s:${soundEventIds[idx]}`,
			title: i18nT("settings.search.soundTitleSuffix", { label }),
			section: "sound",
			sectionLabel: SECTION_NAMES.sound,
			subLabel: i18nT("settings.search.group.soundPresets"),
			keywords: [...kw, ...kwList("settings.search.kwSoundExtra")],
			target: { section: "sound", selector: `${attr("sound-event", soundEventIds[idx])}`, groupLabel: i18nT("settings.search.group.soundPresets") },
		});
		entries.push({
			id: `sound:n:${soundEventIds[idx]}`,
			title: i18nT("settings.search.notifyTitleSuffix", { label }),
			section: "sound",
			sectionLabel: SECTION_NAMES.sound,
			subLabel: i18nT("settings.search.group.systemNotifySwitch"),
			keywords: [...kw, ...kwList("settings.search.kwNotifyExtra")],
			target: { section: "sound", selector: `${attr("notify-event", soundEventIds[idx])}`, groupLabel: i18nT("settings.search.group.systemNotifySwitch") },
		});
	}

	// Magpie models from magpie status
	if (input.magpie?.models?.length) {
		for (const m of input.magpie.models as MagpieModel[]) {
			entries.push({
				id: `magpie:model:${m.id}`,
				title: m.name || m.id,
				section: "magpie",
				sectionLabel: SECTION_NAMES.magpie,
				subLabel: i18nT("settings.search.group.availableModels"),
				keywords: [m.id, ...kwList("settings.search.kwModelExtra")],
				target: {
					section: "magpie",
					selector: `${attr("magpie-model", m.id)}`,
					magpieSubTab: "available",
					groupLabel: i18nT("settings.search.group.availableModels"),
				},
			});
		}
	}

	return entries;
}
