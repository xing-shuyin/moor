import { join } from "node:path";
import {
	normalizeAutoSettings,
	normalizeLocaleSetting,
	normalizeNotificationSettings,
	normalizeQuestionPopupMode,
	normalizeShortcutSettings,
	normalizeSoundSettings,
	normalizeSubagentMaxSteps,
} from "@app/protocol";
import type {
	AcpMagpieSettings,
	ApprovalRule,
	AutoSettings,
	ExtraPrompt,
	McpServerRecord,
	NotificationSettings,
	PromptProfile,
	QuestionPopupMode,
	SettingsPatchInput,
	ShortcutSettings,
	SoundSettings,
	TerminalCommandDef,
} from "@app/protocol";
import { isValidApprovalPattern } from "../chat/approval-policy.js";
import {
	DEFAULT_ACTIVE_PROMPT_PROFILE_ID,
	DEFAULT_CONTEXT_STRATEGY,
	normalizePromptProfiles,
} from "../prompts/profiles.js";
import { DEFAULT_ACP_MAGPIE_SETTINGS, normalizeAcpMagpieSettings } from "@app/protocol";
import type { AppDatabase } from "../../infra/db/database.js";
import { newId } from "../../infra/ids.js";
import { badRequest } from "../../infra/errors.js";

export interface StoredSettings {
	/** Plaintext access token/password; null disables login protection. */
	accessToken?: string | null;
	/** Switchable prompt configurations (built-in + user-created). */
	promptProfiles: PromptProfile[];
	activePromptProfileId: string;
	extraPrompts: ExtraPrompt[];
	disabledSkills: string[];
	mcpServers: McpServerRecord[];
	/** Registered tool names (built-in or MCP) hidden from the model and rejected at execution time. */
	disabledTools: string[];
	/** Whether tool approval is enabled (default true). */
	approvalEnabled: boolean;
	/** Custom approval rule list; null = use the built-in defaults. */
	approvalRules: ApprovalRule[] | null;
	/** Maximum subagent nesting depth (0 disables subagent spawning; default 3). */
	subagentMaxDepth: number;
	/** Maximum tool-loop steps per subagent run (0 = unlimited; default 0). */
	subagentMaxSteps: number;
	/** Auto-continue the parent conversation when a background subagent finishes. */
	subagentAutoContinue: boolean;
	/** Allow conversation-to-conversation messaging across different workspaces. */
	linkCrossWorkspace: boolean;
	/** Auto-continue the caller conversation when an incoming message from another conversation arrives. */
	linkAutoContinue: boolean;
	/** Auto-continue the caller conversation when an answer to its own question arrives in its inbox. */
	linkReplyAutoContinue: boolean;
	/** Allow incoming letters to steer into a running turn instead of queueing behind it (default true). */
	linkInterrupt: boolean;
	/** Send throttled progress lines to the asker while a letter-driven turn is still working (default false). */
	linkProgress: boolean;
	/** On-demand tools (builtin + MCP names); null = use the built-in default list. */
	deferredTools: string[] | null;
	/** Notification sounds: master switch, volume and per-event preset (defaults applied when missing). */
	sounds: SoundSettings;
	/** System notifications: master switch and per-event toggles (defaults applied when missing). */
	notifications: NotificationSettings;
	/** 待决问卷/审批的显示方式：所属对话内（默认）或全局弹窗。 */
	questionPopup: QuestionPopupMode;
	/** 界面语言：system（默认）或 BCP-47 标签 */
	locale: string;
	/** ACP 模型下拉中 Magpie 模型的展示方式（默认 native）。 */
	acpMagpie: AcpMagpieSettings;
	/** Global keyboard shortcut bindings (defaults applied when missing). */
	shortcuts: ShortcutSettings;
	/** Auto-mode budget / timeout defaults (applied to new charters and role sessions). */
	auto: AutoSettings;
	terminalCommands: TerminalCommandDef[];
}

function normalizeTerminalCommands(value: unknown): TerminalCommandDef[] {
	if (!Array.isArray(value)) return [];
	const out: TerminalCommandDef[] = [];
	const seen = new Set<string>();
	for (const item of value) {
		if (!item || typeof item !== "object") continue;
		const raw = item as Record<string, unknown>;
		const name = String(raw.name ?? "").trim().slice(0, 60);
		const command = String(raw.command ?? "").trim().slice(0, 500);
		const cwd = typeof raw.cwd === "string" ? raw.cwd.trim().slice(0, 500) : "";
		if (!name || !command || seen.has(name)) continue;
		seen.add(name);
		out.push({ name, command, ...(cwd ? { cwd } : {}) });
		if (out.length >= 100) break;
	}
	return out;
}

function defaults(): StoredSettings {
	return {
		accessToken: null,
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
		linkAutoContinue: true,
		linkReplyAutoContinue: true,
		linkInterrupt: true,
		linkProgress: false,
		deferredTools: null,
		sounds: normalizeSoundSettings(undefined),
		notifications: normalizeNotificationSettings(undefined),
		questionPopup: normalizeQuestionPopupMode(undefined),
		locale: "system",
		acpMagpie: { ...DEFAULT_ACP_MAGPIE_SETTINGS },
		shortcuts: normalizeShortcutSettings(undefined),
		auto: normalizeAutoSettings(undefined),
		terminalCommands: [],
	};
}

function normalizeDepth(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.min(6, Math.round(value))) : fallback;
}


function normalizeMcpServer(input: McpServerRecord): McpServerRecord {
	const name = input.name.trim();
	if (!name) throw badRequest("MCP server name is required");
	const transport = input.transport === "http" ? "http" : "stdio";
	const base: McpServerRecord = {
		id: input.id || newId("mcp"),
		name,
		enabled: input.enabled !== false,
		transport,
	};
	if (transport === "http") {
		const url = (input.url ?? "").trim();
		if (!/^https?:\/\//i.test(url)) throw badRequest(`MCP server "${name}": a http(s) URL is required`);
		return { ...base, url };
	}
	const command = (input.command ?? "").trim();
	if (!command) throw badRequest(`MCP server "${name}": command is required for stdio transport`);
	return {
		...base,
		command,
		...(input.args?.trim() ? { args: input.args.trim() } : {}),
		...(input.env?.trim() ? { env: input.env.trim() } : {}),
	};
}

/** Persistent application settings: custom system prompt, extra prompts, disabled skills, MCP servers. */
export class SettingsService {
	constructor(private readonly db: AppDatabase) {}

	private readRaw(): StoredSettings {
		const row = this.db.prepare("SELECT data_json FROM app_settings WHERE id = 1").get() as { data_json?: string } | undefined;
		if (row?.data_json) {
			try {
				const parsed = JSON.parse(row.data_json) as unknown;
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as StoredSettings;
			} catch {}
		}
		return defaults() as unknown as StoredSettings;
	}

	private writeRaw(value: StoredSettings): void {
		this.db
			.prepare(
				"INSERT INTO app_settings(id, data_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET data_json=excluded.data_json, updated_at=excluded.updated_at",
			)
			.run(JSON.stringify(value), Date.now());
	}

	private cachedLocale = "system";
	/** 同步读取最近一次 get/update 得到的 locale（供插件语言解析用） */
	getSyncLocale(): string {
		return this.cachedLocale;
	}

	async get(): Promise<StoredSettings> {
		const raw = this.readRaw();
		const d = defaults();
		const legacy = raw as StoredSettings & { systemPrompt?: string | null };
		const storedProfiles = Array.isArray(legacy.promptProfiles) ? legacy.promptProfiles : [];
		let promptProfiles = normalizePromptProfiles(storedProfiles);
		let activePromptProfileId =
			typeof legacy.activePromptProfileId === "string" && promptProfiles.some((p) => p.id === legacy.activePromptProfileId)
				? legacy.activePromptProfileId
				: DEFAULT_ACTIVE_PROMPT_PROFILE_ID;
		// Migrate legacy custom systemPrompt into a custom profile so existing users keep their prompt.
		if (storedProfiles.length === 0 && typeof legacy.systemPrompt === "string" && legacy.systemPrompt.trim()) {
			const migrated: PromptProfile = {
				id: "pf_legacy",
				name: "我的配置",
				description: "从旧版自定义系统提示词迁移而来",
				builtin: false,
				systemPrompt: legacy.systemPrompt,
				context: { ...DEFAULT_CONTEXT_STRATEGY },
			};
			promptProfiles = [...promptProfiles, migrated];
			activePromptProfileId = migrated.id;
		}
		this.cachedLocale = normalizeLocaleSetting(raw.locale, "system");
		return {
			accessToken: typeof raw.accessToken === "string" && raw.accessToken.length > 0 ? raw.accessToken : null,
			promptProfiles,
			activePromptProfileId,
			extraPrompts: Array.isArray(raw.extraPrompts)
				? raw.extraPrompts.map((p) => ({
						id: p.id || newId("prm"),
						name: String(p.name ?? ""),
						content: String(p.content ?? ""),
						enabled: p.enabled !== false,
					}))
				: d.extraPrompts,
			disabledSkills: Array.isArray(raw.disabledSkills) ? raw.disabledSkills.map(String) : [],
			disabledTools: Array.isArray(raw.disabledTools) ? raw.disabledTools.map(String) : [],
			approvalEnabled: typeof raw.approvalEnabled === "boolean" ? raw.approvalEnabled : d.approvalEnabled,
			approvalRules: Array.isArray(raw.approvalRules)
				? raw.approvalRules.map((r) => ({
						id: r.id || newId("rule"),
						label: String(r.label ?? ""),
						pattern: String(r.pattern ?? ""),
						reason: String(r.reason ?? ""),
						enabled: r.enabled !== false,
						builtin: r.builtin === true,
					}))
				: d.approvalRules,
			subagentMaxDepth: normalizeDepth(raw.subagentMaxDepth, d.subagentMaxDepth),
			subagentMaxSteps: normalizeSubagentMaxSteps(raw.subagentMaxSteps, d.subagentMaxSteps),
			subagentAutoContinue: typeof raw.subagentAutoContinue === "boolean" ? raw.subagentAutoContinue : d.subagentAutoContinue,
			linkCrossWorkspace: typeof raw.linkCrossWorkspace === "boolean" ? raw.linkCrossWorkspace : d.linkCrossWorkspace,
			linkAutoContinue: typeof raw.linkAutoContinue === "boolean" ? raw.linkAutoContinue : d.linkAutoContinue,
			linkReplyAutoContinue:
				typeof raw.linkReplyAutoContinue === "boolean" ? raw.linkReplyAutoContinue : d.linkReplyAutoContinue,
			linkInterrupt: typeof raw.linkInterrupt === "boolean" ? raw.linkInterrupt : d.linkInterrupt,
			linkProgress: typeof raw.linkProgress === "boolean" ? raw.linkProgress : d.linkProgress,
			deferredTools: Array.isArray(raw.deferredTools)
				? [...new Set(raw.deferredTools.map(String))]
				: d.deferredTools,
			sounds: normalizeSoundSettings(raw.sounds),
			notifications: normalizeNotificationSettings(raw.notifications),
			questionPopup: normalizeQuestionPopupMode(raw.questionPopup),
			locale: normalizeLocaleSetting(raw.locale, "system"),
		acpMagpie: normalizeAcpMagpieSettings(raw.acpMagpie ?? DEFAULT_ACP_MAGPIE_SETTINGS),
			shortcuts: normalizeShortcutSettings(raw.shortcuts),
			auto: normalizeAutoSettings(raw.auto),
			terminalCommands: normalizeTerminalCommands(raw.terminalCommands),
			mcpServers: Array.isArray(raw.mcpServers)
				? raw.mcpServers.map((s) => ({
						id: s.id || newId("mcp"),
						name: String(s.name ?? ""),
						enabled: s.enabled !== false,
						transport: s.transport === "http" ? "http" : "stdio",
						...(s.command ? { command: s.command } : {}),
						...(s.args ? { args: s.args } : {}),
						...(s.env ? { env: s.env } : {}),
						...(s.url ? { url: s.url } : {}),
					}))
				: d.mcpServers,
		};
	}

	async update(patch: SettingsPatchInput): Promise<StoredSettings> {
		const current = await this.get();
		const next: StoredSettings = {
			accessToken:
				typeof patch.accessToken === "string"
					? patch.accessToken.trim()
						? patch.accessToken
						: null
					: patch.accessToken === null
						? null
						: current.accessToken,
			promptProfiles: current.promptProfiles,
			activePromptProfileId: current.activePromptProfileId,
			extraPrompts: current.extraPrompts,
			disabledSkills: current.disabledSkills,
			mcpServers: current.mcpServers,
			disabledTools: current.disabledTools,
			approvalEnabled: current.approvalEnabled,
			approvalRules: current.approvalRules,
			subagentMaxDepth: current.subagentMaxDepth,
			subagentMaxSteps: current.subagentMaxSteps,
			subagentAutoContinue: current.subagentAutoContinue,
			linkCrossWorkspace: current.linkCrossWorkspace,
			linkAutoContinue: current.linkAutoContinue,
			linkReplyAutoContinue: current.linkReplyAutoContinue,
			linkInterrupt: current.linkInterrupt,
			linkProgress: current.linkProgress,
			deferredTools: current.deferredTools,
			sounds: current.sounds,
			notifications: current.notifications,
			questionPopup: current.questionPopup,
			locale: patch.locale !== undefined ? normalizeLocaleSetting(patch.locale, current.locale) : current.locale,
			acpMagpie: current.acpMagpie,
			shortcuts: current.shortcuts,
			auto: current.auto,
			terminalCommands: patch.terminalCommands !== undefined ? normalizeTerminalCommands(patch.terminalCommands) : current.terminalCommands,
		};
		if (typeof patch.accessToken === "string" && patch.accessToken.length > 128) {
			throw badRequest("访问 密码不能超过 128 个字符");
		}
		if (patch.approvalEnabled !== undefined) next.approvalEnabled = patch.approvalEnabled;
		if (patch.approvalRules !== undefined) {
			if (patch.approvalRules === null) {
				next.approvalRules = null;
			} else {
				next.approvalRules = patch.approvalRules.map((rule) => {
					const pattern = rule.pattern.trim();
					if (!pattern) throw badRequest("审批规则的匹配模式不能为空");
					if (!isValidApprovalPattern(pattern)) {
						throw badRequest(`审批规则「${rule.label?.trim() || pattern}」不是合法的正则表达式`);
					}
					return {
						id: rule.id || newId("rule"),
						label: (rule.label ?? "").trim() || "自定义规则",
						pattern,
						reason: (rule.reason ?? "").trim() || "匹配自定义审批规则",
						enabled: rule.enabled !== false,
						...(rule.builtin ? { builtin: true } : {}),
					};
				});
			}
		}
		if (patch.subagentMaxDepth !== undefined) next.subagentMaxDepth = normalizeDepth(patch.subagentMaxDepth, current.subagentMaxDepth);
		if (patch.subagentMaxSteps !== undefined) next.subagentMaxSteps = normalizeSubagentMaxSteps(patch.subagentMaxSteps, current.subagentMaxSteps);
		if (patch.subagentAutoContinue !== undefined) next.subagentAutoContinue = patch.subagentAutoContinue;
		if (patch.linkCrossWorkspace !== undefined) next.linkCrossWorkspace = patch.linkCrossWorkspace;
		if (patch.linkAutoContinue !== undefined) next.linkAutoContinue = patch.linkAutoContinue;
		if (patch.linkReplyAutoContinue !== undefined) next.linkReplyAutoContinue = patch.linkReplyAutoContinue;
		if (patch.linkInterrupt !== undefined) next.linkInterrupt = patch.linkInterrupt;
		if (patch.linkProgress !== undefined) next.linkProgress = patch.linkProgress;
		if (patch.deferredTools !== undefined) {
			next.deferredTools = patch.deferredTools === null ? null : [...new Set(patch.deferredTools.map((n) => n.trim()).filter(Boolean))];
		}
		if (patch.sounds !== undefined) {
			next.sounds = normalizeSoundSettings(patch.sounds);
		}
		if (patch.notifications !== undefined) {
			next.notifications = normalizeNotificationSettings(patch.notifications);
		}
		if (patch.questionPopup !== undefined) {
			next.questionPopup = normalizeQuestionPopupMode(patch.questionPopup);
		}
		if (patch.acpMagpie !== undefined) {
			next.acpMagpie = normalizeAcpMagpieSettings({ ...next.acpMagpie, ...patch.acpMagpie });
		}
		if (patch.shortcuts !== undefined) {
			next.shortcuts = normalizeShortcutSettings(patch.shortcuts);
		}
		if (patch.auto !== undefined) {
			const currentModels = current.auto?.models ?? { draft: null, executor: null, auditor: null };
			next.auto = normalizeAutoSettings({
				...current.auto,
				...patch.auto,
				models: { ...currentModels, ...(patch.auto.models ?? {}) },
			});
		}
		if (patch.promptProfiles !== undefined) {
			next.promptProfiles = normalizePromptProfiles(patch.promptProfiles);
		}
		if (patch.activePromptProfileId !== undefined) {
			if (!next.promptProfiles.some((p) => p.id === patch.activePromptProfileId)) {
				throw badRequest(`提示词配置不存在：${patch.activePromptProfileId}`);
			}
			next.activePromptProfileId = patch.activePromptProfileId;
		}
		if (patch.extraPrompts !== undefined) {
			next.extraPrompts = patch.extraPrompts.map((p) => ({
				id: p.id || newId("prm"),
				name: p.name.trim(),
				content: p.content,
				enabled: p.enabled !== false,
			}));
		}
		if (patch.disabledSkills !== undefined) {
			next.disabledSkills = [...new Set(patch.disabledSkills.map((s) => s.trim()).filter(Boolean))];
		}
		if (patch.disabledTools !== undefined) {
			next.disabledTools = [...new Set(patch.disabledTools.map((s) => s.trim()).filter(Boolean))];
		}
		if (patch.mcpServers !== undefined) {
			next.mcpServers = patch.mcpServers.map((s) =>
				normalizeMcpServer({
					id: s.id || newId("mcp"),
					name: s.name,
					enabled: s.enabled !== false,
					transport: s.transport,
					...(s.command !== undefined ? { command: s.command } : {}),
					...(s.args !== undefined ? { args: s.args } : {}),
					...(s.env !== undefined ? { env: s.env } : {}),
					...(s.url !== undefined ? { url: s.url } : {}),
				}),
			);
		}
		this.cachedLocale = next.locale ?? "system";
		this.writeRaw(next);
		return next;
	}
}

export { normalizeMcpServer };
