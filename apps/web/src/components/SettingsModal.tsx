import type { MessageKey } from "./../i18n";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_QUESTION_POPUP_MODE, normalizeAcpMagpieSettings, normalizeAutoSettings, normalizeNotificationSettings, normalizeQuestionPopupMode, normalizeShortcutSettings, normalizeSoundSettings } from "@app/protocol";
import type {
	AcpMagpieSettings,
	ApprovalRule,
	AutoSettings,
	ExtraPrompt,
	MagpieStatus,
	McpServerRecord,
	NotificationSettings,
	PromptPreview,
	PromptProfile,
	QuestionPopupMode,
	SettingsPatchInput,
	SettingsView,
	ShortcutSettings,
	SkillInfo,
	SoundSettings,
	ToolsView,
	Workspace,
} from "@app/protocol";
import { api, errorText } from "../api";
import { applySoundSettings } from "../sound";
import { applyQuestionPopupMode } from "../question-popup";
import { applyNotificationSettings } from "../notify";
import { applyShortcutSettings } from "../shortcuts";
import { Modal } from "./Modal";
import { useIsMobile } from "../hooks/useIsMobile";
import { Slot } from "../slots";

/** 把当前设置分区作为只读属性透出给 settings.panel 插槽挂载器（由 PluginSettingsHost 上下文提供）。 */
function PluginSettingsSectionBridge() {
	return <Slot slot="settings.panel" />;
}
import { Icon } from "./Icon";
import { PromptsPanel, type PromptSubTab } from "./settings/PromptsPanel";
import { ToolsPanel, type ToolGroupTab } from "./settings/ToolsPanel";
import { SkillsPanel } from "./settings/SkillsPanel";
import { McpPanel } from "./settings/McpPanel";
import { PluginsPanel } from "./settings/PluginsPanel";
import { CollaborationPanel } from "./settings/CollaborationPanel";
import { ApprovalPanel } from "./settings/ApprovalPanel";
import { SoundNotificationPanel } from "./settings/SoundNotificationPanel";
import { LanguagePanel } from "../i18n/LanguagePanel";
import { applyServerLocale, useI18n } from "../i18n";
import { SecurityPanel } from "./settings/SecurityPanel";
import { ShortcutsPanel } from "./settings/ShortcutsPanel";
import { AutoPanel } from "./settings/AutoPanel";
import { MagpiePanel } from "../features/magpie/MagpieView";
import { isValidRegex, type SaveState } from "./settings/shared";
import { buildSettingsSearchIndex, rankSearchEntries, type SettingSearchEntry } from "../settingsSearch";

export type SettingsSection = "prompts" | "tools" | "approval" | "skills" | "mcp" | "plugins" | "magpie" | "collab" | "auto" | "shortcuts" | "sound" | "security" | "language";

const NAV_GROUPS: { labelKey: string; items: { id: SettingsSection; labelKey: string; icon: string }[] }[] = [
	{
		labelKey: "settings.nav.groupAgent",
		items: [
			{ id: "prompts", labelKey: "settings.nav.prompts", icon: "file-text" },
			{ id: "tools", labelKey: "settings.nav.tools", icon: "tool" },
			{ id: "approval", labelKey: "settings.nav.approval", icon: "shield" },
		],
	},
	{
		labelKey: "settings.nav.groupExtensions",
		items: [
			{ id: "skills", labelKey: "settings.nav.skills", icon: "layers" },
			{ id: "mcp", labelKey: "settings.nav.mcp", icon: "server" },
			{ id: "plugins", labelKey: "settings.nav.plugins", icon: "layers" },
			{ id: "collab", labelKey: "settings.nav.collab", icon: "link" },
			{ id: "auto", labelKey: "settings.nav.auto", icon: "workflow" },
			{ id: "security", labelKey: "settings.nav.security", icon: "lock" },
			{ id: "shortcuts", labelKey: "settings.nav.shortcuts", icon: "keyboard" },
			{ id: "sound", labelKey: "settings.nav.sound", icon: "bell" },
			{ id: "language", labelKey: "settings.nav.languageLabel", icon: "globe" },
			{ id: "magpie", labelKey: "settings.nav.magpie", icon: "cpu" },
		],
	},
];

interface PayloadSource {
	promptProfiles: PromptProfile[];
	activePromptProfileId: string;
	extraPrompts: ExtraPrompt[];
	disabledSkills: string[];
	disabledTools: string[];
	approvalEnabled: boolean;
	approvalRules: ApprovalRule[];
	mcpServers: McpServerRecord[];
	subagentMaxDepth: number;
	subagentMaxSteps: number;
	subagentAutoContinue: boolean;
	linkCrossWorkspace: boolean;
	linkAutoContinue: boolean;
	linkReplyAutoContinue: boolean;
	linkInterrupt: boolean;
	linkProgress: boolean;
	deferredTools: string[];
	sounds: SoundSettings;
	notifications: NotificationSettings;
	questionPopup: QuestionPopupMode;
	acpMagpie: AcpMagpieSettings;
	shortcuts: ShortcutSettings;
	auto: AutoSettings;
}

/**
 * Build the PATCH body from local state. Incomplete MCP drafts (no name, no command/URL) are left out
 * until they are valid, so a half-typed server never blocks auto-saving the rest of the settings.
 */
function sanitizeProfileForSave(p: PromptProfile, unnamedProfile: string): PromptProfile {
	const threshold = Number.isFinite(p.context.compactThreshold) ? p.context.compactThreshold : 0.8;
	const thresholdValue = Math.min(0.95, Math.max(0.1, Math.round(threshold * 100) / 100));
	const nudge = Number.isFinite(p.context.compactNudgeThreshold) ? p.context.compactNudgeThreshold : 0.6;
	const maxNudge = Math.max(0.1, Math.round((thresholdValue - 0.05) * 100) / 100);
	const nudgeValue = Math.min(maxNudge, Math.round(Math.min(0.9, Math.max(0.1, nudge)) * 100) / 100);
	const keepRecent = Number.isFinite(p.context.keepRecentMessages) ? p.context.keepRecentMessages : 4;
	const keepToolResults = Number.isFinite(p.context.keepRecentToolResults) ? p.context.keepRecentToolResults : 8;
	const toolResultMaxChars = Number.isFinite(p.context.toolResultMaxChars) ? p.context.toolResultMaxChars : 30000;
	const contextFilesMaxChars = Number.isFinite(p.context.contextFilesMaxChars) ? p.context.contextFilesMaxChars : 40000;
	return {
		id: p.id,
		name: p.name.trim().slice(0, 80) || unnamedProfile,
		description: (p.description || "").slice(0, 500),
		builtin: p.builtin === true,
		systemPrompt: p.systemPrompt.slice(0, 40000),
		context: {
			autoCompact: p.context.autoCompact,
			compactThreshold: thresholdValue,
			modelCompaction: p.context.modelCompaction !== false,
			compactNudgeThreshold: nudgeValue,
			keepRecentMessages: Math.max(0, Math.min(50, Math.round(keepRecent))),
			compactInstructions: p.context.compactInstructions.slice(0, 4000),
			microcompact: p.context.microcompact !== false,
			keepRecentToolResults: Math.max(0, Math.min(50, Math.round(keepToolResults))),
			toolResultMaxChars: Math.max(0, Math.min(500000, Math.round(toolResultMaxChars))),
			includeContextFiles: p.context.includeContextFiles,
			contextFilesMaxChars: Math.max(0, Math.min(1000000, Math.round(contextFilesMaxChars))),
			includeMemory: p.context.includeMemory,
			includeSkills: p.context.includeSkills,
		},
	};
}

interface PayloadDefaults {
	unnamedProfile: string;
	unnamedExtra: string;
	unnamedRule: string;
	ruleReason: string;
}

function buildPayload(src: PayloadSource, defaults: PayloadDefaults): SettingsPatchInput {
	return {
		promptProfiles: src.promptProfiles.map((p) => sanitizeProfileForSave(p, defaults.unnamedProfile)),
		activePromptProfileId: src.activePromptProfileId,
		extraPrompts: src.extraPrompts.map((p) => ({
			id: p.id,
			name: p.name.trim() || defaults.unnamedExtra,
			content: p.content,
			enabled: p.enabled,
		})),
		disabledSkills: [...src.disabledSkills],
		disabledTools: [...src.disabledTools],
		approvalEnabled: src.approvalEnabled,
		// Incomplete drafts (empty pattern) and temporarily invalid regexes are not sent, so editing a rule
		// never breaks auto-saving the rest of the settings; the row shows an inline "正则无效" hint meanwhile.
		approvalRules: src.approvalRules
			.filter((rule) => rule.pattern.trim().length > 0 && isValidRegex(rule.pattern.trim()))
			.map((rule) => ({
				id: rule.id,
				label: rule.label.trim() || defaults.unnamedRule,
				pattern: rule.pattern.trim(),
				reason: rule.reason.trim() || defaults.ruleReason,
				enabled: rule.enabled !== false,
				...(rule.builtin ? { builtin: true } : {}),
			})),
		subagentMaxDepth: src.subagentMaxDepth,
		subagentMaxSteps: src.subagentMaxSteps,
		subagentAutoContinue: src.subagentAutoContinue,
		linkCrossWorkspace: src.linkCrossWorkspace,
		linkAutoContinue: src.linkAutoContinue,
		linkReplyAutoContinue: src.linkReplyAutoContinue !== false,
		linkInterrupt: src.linkInterrupt !== false,
		linkProgress: src.linkProgress === true,
		deferredTools: [...src.deferredTools],
		sounds: normalizeSoundSettings(src.sounds),
		notifications: normalizeNotificationSettings(src.notifications),
		questionPopup: normalizeQuestionPopupMode(src.questionPopup),
		acpMagpie: normalizeAcpMagpieSettings(src.acpMagpie),
		shortcuts: normalizeShortcutSettings(src.shortcuts),
		auto: normalizeAutoSettings(src.auto),
		mcpServers: src.mcpServers
			.filter((s) =>
				s.name.trim() && (s.transport === "http" ? /^https?:\/\//i.test((s.url ?? "").trim()) : Boolean((s.command ?? "").trim())),
			)
			.map((s) => ({
				id: s.id,
				name: s.name.trim(),
				enabled: s.enabled,
				transport: s.transport,
				...(s.command ? { command: s.command } : {}),
				...(s.args ? { args: s.args } : {}),
				...(s.env ? { env: s.env } : {}),
				...(s.url ? { url: s.url } : {}),
			})),
	};
}

export interface SettingsModalProps {
	workspace: Workspace | undefined;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	onClose: () => void;
	/** Section shown when the dialog opens (e.g. `magpie` from "go to model providers"). */
	initialSection?: SettingsSection;
	magpie: MagpieStatus | null;
	onRefreshMagpie: () => Promise<void> | void;
}

/**
 * Settings dialog in the style of the original app settings screen: left category nav, search box with Ctrl+K,
 * auto-save status badge and flat row lists. Covers prompt management, tool management (built-in + MCP),
 * Skills manager and MCP servers.
 */
export function SettingsModal({ workspace, notify, onClose, initialSection, magpie, onRefreshMagpie }: SettingsModalProps) {
	const workspaceId = workspace?.id ?? "";
	const isMobile = useIsMobile();
	const { t, locale } = useI18n();
	const [section, setSection] = useState<SettingsSection>(initialSection ?? "prompts");
	// Mobile drill-down: opened from a category (index/detail). Explicit initialSection (deep link) opens detail directly.
	const [mobilePage, setMobilePage] = useState<"index" | "detail">(initialSection ? "detail" : "index");
	const mainRef = useRef<HTMLElement | null>(null);
	const [query, setQuery] = useState("");
	const [searchOpen, setSearchOpen] = useState(false);
	const [activeResult, setActiveResult] = useState(0);
	const [toolsSubTab, setToolsSubTab] = useState<ToolGroupTab | null>(null);
	const [promptSubTab, setPromptSubTab] = useState<PromptSubTab | null>(null);
	const [magpieSubTab, setMagpieSubTab] = useState<"models" | "acp-models" | "providers" | "available" | "status" | null>(null);
	const [promptAnchor, setPromptAnchor] = useState<string>("");
	const [navSeq, setNavSeq] = useState(0);
	const searchRef = useRef<HTMLInputElement>(null);
	const searchBoxRef = useRef<HTMLDivElement>(null);
	const searchResultRefs = useRef<Array<HTMLButtonElement | null>>([]);
	const highlightTimerRef = useRef<number | null>(null);
	const scrollTimerRef = useRef<number | null>(null);
	const searchHighlightRef = useRef<HTMLElement | null>(null);

	const [loading, setLoading] = useState(true);
	const [accessTokenSet, setAccessTokenSet] = useState(false);
	const [hydrated, setHydrated] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [saveState, setSaveState] = useState<SaveState>("loading");

	const [promptProfiles, setPromptProfiles] = useState<PromptProfile[]>([]);
	const [defaultPromptProfiles, setDefaultPromptProfiles] = useState<PromptProfile[]>([]);
	const [activePromptProfileId, setActivePromptProfileId] = useState("");
	const [defaultPrompt, setDefaultPrompt] = useState("");
	const [extraPrompts, setExtraPrompts] = useState<ExtraPrompt[]>([]);
	const [disabledSkills, setDisabledSkills] = useState<string[]>([]);
	const [skills, setSkills] = useState<SkillInfo[]>([]);
	const [mcpServers, setMcpServers] = useState<McpServerRecord[]>([]);
	const [disabledTools, setDisabledTools] = useState<string[]>([]);
	const [approvalEnabled, setApprovalEnabled] = useState(true);
	const [approvalRules, setApprovalRules] = useState<ApprovalRule[]>([]);
	const [defaultApprovalRules, setDefaultApprovalRules] = useState<ApprovalRule[]>([]);
	const [subagentMaxDepth, setSubagentMaxDepth] = useState(3);
	const [subagentMaxSteps, setSubagentMaxSteps] = useState(0);
	const [subagentAutoContinue, setSubagentAutoContinue] = useState(true);
	const [linkCrossWorkspace, setLinkCrossWorkspace] = useState(false);
	const [linkAutoContinue, setLinkAutoContinue] = useState(true);
	const [linkReplyAutoContinue, setLinkReplyAutoContinue] = useState(true);
	const [linkInterrupt, setLinkInterrupt] = useState(true);
	const [linkProgress, setLinkProgress] = useState(false);
	/** Tools loaded on demand via tool_search (builtin + MCP names); synced with the 工具 tab. */
	const [deferredTools, setDeferredTools] = useState<string[]>([]);
	const [defaultDeferredTools, setDefaultDeferredTools] = useState<string[]>([]);
	/** Notification sound preferences (also mirrored into the sound playback store on load/change). */
	const [sounds, setSounds] = useState<SoundSettings>(() => normalizeSoundSettings(undefined));
	/** System notification preferences (mirrored into the notify store on load/change). */
	const [notifications, setNotifications] = useState<NotificationSettings>(() => normalizeNotificationSettings(undefined));
	/** Pending question/approval display mode (also mirrored into the global popup host store). */
	const [questionPopup, setQuestionPopup] = useState<QuestionPopupMode>(DEFAULT_QUESTION_POPUP_MODE);
	const [acpMagpie, setAcpMagpie] = useState<AcpMagpieSettings>(() => normalizeAcpMagpieSettings(undefined));
	/** Global keyboard shortcut bindings (also mirrored into the shortcut runtime store on load/change). */
	const [shortcuts, setShortcuts] = useState<ShortcutSettings>(() => normalizeShortcutSettings(undefined));
	/** Auto-mode budget / timeout defaults. */
	const [auto, setAuto] = useState<AutoSettings>(() => normalizeAutoSettings(undefined));

	const [preview, setPreview] = useState<PromptPreview | null>(null);
	const [previewLoading, setPreviewLoading] = useState(false);

	const [toolsView, setToolsView] = useState<ToolsView | null>(null);
	const [toolsLoading, setToolsLoading] = useState(false);
	const [toolsError, setToolsError] = useState<string | null>(null);

	const loadPreview = useCallback(async () => {
		if (!workspaceId) {
			setPreview(null);
			return;
		}
		setPreviewLoading(true);
		try {
			const data = await api.get<PromptPreview>(`/api/settings/prompt?workspaceId=${encodeURIComponent(workspaceId)}`);
			setPreview(data);
		} catch (err) {
			setPreview(null);
			setError(errorText(err));
		} finally {
			setPreviewLoading(false);
		}
	}, [workspaceId]);

	const loadTools = useCallback(async () => {
		setToolsLoading(true);
		setToolsError(null);
		try {
			const view = await api.get<ToolsView>("/api/settings/tools");
			setToolsView(view);
		} catch (err) {
			setToolsError(errorText(err));
		} finally {
			setToolsLoading(false);
		}
	}, []);

	// Refs used by the auto-save machinery so async callbacks always see the latest local state.
	const lastSavedJsonRef = useRef<string | null>(null);
	const hydratedRef = useRef(false);
	hydratedRef.current = hydrated;
	const savingRef = useRef(false);

	const payloadDefaults: PayloadDefaults = useMemo(
		() => ({
			unnamedProfile: t("settings.defaults.unnamedProfile"),
			unnamedExtra: t("settings.defaults.unnamedExtra"),
			unnamedRule: t("settings.defaults.unnamedRule"),
			ruleReason: t("settings.defaults.ruleReason"),
		}),
		[t, locale],
	);
	const payloadDefaultsRef = useRef(payloadDefaults);
	payloadDefaultsRef.current = payloadDefaults;
	const payload = useMemo(
		() =>
			buildPayload(
				{
					promptProfiles,
					activePromptProfileId,
					extraPrompts,
					disabledSkills,
					disabledTools,
					approvalEnabled,
					approvalRules,
					mcpServers,
					subagentMaxDepth,
					subagentMaxSteps,
					subagentAutoContinue,
					linkCrossWorkspace,
					linkAutoContinue,
					linkReplyAutoContinue,
					linkInterrupt,
					linkProgress,
					deferredTools,
					sounds,
					notifications,
					questionPopup,
					acpMagpie,
					shortcuts,
					auto,
				},
				payloadDefaults,
			),
		[
			promptProfiles,
			activePromptProfileId,
			extraPrompts,
			disabledSkills,
			disabledTools,
			approvalEnabled,
			approvalRules,
			mcpServers,
			subagentMaxDepth,
			subagentAutoContinue,
			linkCrossWorkspace,
			linkAutoContinue,
			linkReplyAutoContinue,
			linkInterrupt,
			linkProgress,
			deferredTools,
			sounds,
			notifications,
			questionPopup,
			acpMagpie,
			shortcuts,
			auto,
			payloadDefaults,
		],
	);
	const payloadJson = JSON.stringify(payload);
	const payloadJsonRef = useRef(payloadJson);
	payloadJsonRef.current = payloadJson;

	const loadSettings = useCallback(
		async (mode: "initial" | "refresh" = "initial") => {
			setHydrated(false);
			if (mode === "initial") setLoading(true);
			setError(null);
			try {
				const view = await api.get<SettingsView>(`/api/settings?workspaceId=${encodeURIComponent(workspaceId)}`);
				setAccessTokenSet(Boolean(view.accessTokenSet));
				const nextExtra = view.extraPrompts.map((p) => ({ ...p }));
				const cloneProfile = (p: PromptProfile): PromptProfile => ({ ...p, context: { ...p.context } });
				const nextProfiles = (view.promptProfiles ?? []).map(cloneProfile);
				const nextDefaultProfiles = (view.defaultPromptProfiles ?? []).map(cloneProfile);
				const nextActiveProfileId =
					nextProfiles.some((p) => p.id === view.activePromptProfileId)
						? view.activePromptProfileId
						: (nextProfiles[0]?.id ?? "");
				const nextMcp = view.mcpServers.map((s) => ({ ...s }));
				const nextDisabledTools = [...(view.disabledTools ?? [])];
				const nextApprovalEnabled = view.approvalEnabled !== false;
				const nextApprovalRules = (view.approvalRules ?? []).map((rule) => ({ ...rule }));
				const nextDefaultApprovalRules = (view.defaultApprovalRules ?? []).map((rule) => ({ ...rule }));
				setPromptProfiles(nextProfiles);
				setDefaultPromptProfiles(nextDefaultProfiles);
				setActivePromptProfileId(nextActiveProfileId);
				setDefaultPrompt(view.defaultSystemPrompt);
				setExtraPrompts(nextExtra);
				setDisabledSkills([...view.disabledSkills]);
				setDisabledTools(nextDisabledTools);
				setApprovalEnabled(nextApprovalEnabled);
				setApprovalRules(nextApprovalRules);
				setDefaultApprovalRules(nextDefaultApprovalRules);
				setSkills(view.skills);
				setMcpServers(nextMcp);
				const nextDepth = view.subagentMaxDepth ?? 3;
				const nextMaxSteps = view.subagentMaxSteps ?? 0;
				const nextSubagentAuto = view.subagentAutoContinue !== false;
				const nextLinkCross = view.linkCrossWorkspace === true;
				const nextLinkAuto = view.linkAutoContinue !== false;
				const nextLinkReplyAuto = view.linkReplyAutoContinue !== false;
				const nextLinkInterrupt = view.linkInterrupt !== false;
				const nextLinkProgress = view.linkProgress === true;
				const nextDeferred = [...(view.deferredTools ?? [])];
				const nextDefaultDeferred = [...(view.defaultDeferredTools ?? [])];
				const nextSounds = normalizeSoundSettings(view.sounds);
				const nextNotifications = normalizeNotificationSettings(view.notifications);
				const nextQuestionPopup = normalizeQuestionPopupMode(view.questionPopup);
				applyServerLocale(view.locale);
				const nextShortcuts = normalizeShortcutSettings(view.shortcuts);
				const nextAuto = normalizeAutoSettings(view.auto);
				setSubagentMaxDepth(nextDepth);
				setSubagentMaxSteps(nextMaxSteps);
				setSubagentAutoContinue(nextSubagentAuto);
				setLinkCrossWorkspace(nextLinkCross);
				setLinkAutoContinue(nextLinkAuto);
				setLinkReplyAutoContinue(nextLinkReplyAuto);
				setLinkInterrupt(nextLinkInterrupt);
				setLinkProgress(nextLinkProgress);
				setDeferredTools(nextDeferred);
				setDefaultDeferredTools(nextDefaultDeferred);
				setSounds(nextSounds);
				applySoundSettings(nextSounds);
				setNotifications(nextNotifications);
				setQuestionPopup(nextQuestionPopup);
				applyQuestionPopupMode(nextQuestionPopup);
				setAcpMagpie(normalizeAcpMagpieSettings(view.acpMagpie));
				applyNotificationSettings(nextNotifications);
				setShortcuts(nextShortcuts);
				applyShortcutSettings(nextShortcuts);
				setAuto(nextAuto);
				lastSavedJsonRef.current = JSON.stringify(
					buildPayload(
						{
							promptProfiles: nextProfiles,
							activePromptProfileId: nextActiveProfileId,
							extraPrompts: nextExtra,
							disabledSkills: view.disabledSkills,
							disabledTools: nextDisabledTools,
							approvalEnabled: nextApprovalEnabled,
							approvalRules: nextApprovalRules,
							mcpServers: nextMcp,
							subagentMaxDepth: nextDepth,
							subagentMaxSteps: nextMaxSteps,
							subagentAutoContinue: nextSubagentAuto,
							linkCrossWorkspace: nextLinkCross,
							linkAutoContinue: nextLinkAuto,
							linkReplyAutoContinue: nextLinkReplyAuto,
							linkInterrupt: nextLinkInterrupt,
							linkProgress: nextLinkProgress,
							deferredTools: nextDeferred,
							sounds: nextSounds,
							notifications: nextNotifications,
							questionPopup: nextQuestionPopup,
							acpMagpie: normalizeAcpMagpieSettings(view.acpMagpie),
							shortcuts: nextShortcuts,
							auto: nextAuto,
						},
						payloadDefaultsRef.current,
					),
				);
				setSaveState("saved");
				setHydrated(true);
			} catch (err) {
				setError(errorText(err));
				setSaveState("error");
			} finally {
				if (mode === "initial") setLoading(false);
			}
		},
		[workspaceId],
	);

	const persistRef = useRef<() => Promise<void>>(async () => {});
	persistRef.current = async () => {
		if (!hydratedRef.current || savingRef.current) return;
		const sentJson = payloadJsonRef.current;
		if (sentJson === lastSavedJsonRef.current) return;
		savingRef.current = true;
		setSaveState("saving");
		let ok = false;
		try {
			await api.patch("/api/settings", JSON.parse(sentJson) as SettingsPatchInput);
			window.dispatchEvent(new CustomEvent("app:settings-changed"));
			ok = true;
			lastSavedJsonRef.current = sentJson;
			setError(null);
			setSaveState(payloadJsonRef.current === sentJson ? "saved" : "dirty");
			void loadPreview();
			void loadTools();
		} catch (err) {
			setError(errorText(err));
			setSaveState("error");
		} finally {
			savingRef.current = false;
		}
		// Changes arrived while the request was in flight: persist them too unless the save failed.
		if (ok && hydratedRef.current && payloadJsonRef.current !== lastSavedJsonRef.current) {
			window.setTimeout(() => void persistRef.current(), 200);
		}
	};

	// Debounced auto-save whenever local settings differ from the last saved snapshot.
	useEffect(() => {
		if (!hydrated || loading) return;
		if (payloadJson === lastSavedJsonRef.current) return;
		setSaveState((cur) => (cur === "saving" ? cur : "dirty"));
		const timer = window.setTimeout(() => void persistRef.current(), 650);
		return () => window.clearTimeout(timer);
	}, [payloadJson, hydrated, loading]);

	useEffect(() => {
		void loadSettings("initial");
		void loadPreview();
		void loadTools();
	}, [loadSettings, loadPreview, loadTools]);

	/** Flush any pending auto-save right now (used before closing or before skill file operations). */
	const persistNow = useCallback(async () => {
		for (let i = 0; i < 80 && savingRef.current; i++) {
			await new Promise((resolve) => window.setTimeout(resolve, 40));
		}
		await persistRef.current();
	}, []);

	const reloadAll = useCallback(async () => {
		await loadSettings("refresh");
		await loadPreview();
		await loadTools();
	}, [loadSettings, loadPreview, loadTools]);

	const closeMobileDetail = useCallback(() => {
		setMobilePage("index");
		setQuery("");
		setSearchOpen(false);
	}, []);

	// Support Android/browser back gesture: go from detail back to the settings index before closing.
	useEffect(() => {
		if (!isMobile || mobilePage !== "detail") return;
		const state = { moorSettingsDetail: true };
		window.history.pushState(state, "");
		const onPop = () => closeMobileDetail();
		window.addEventListener("popstate", onPop);
		return () => {
			window.removeEventListener("popstate", onPop);
			if (window.history.state?.moorSettingsDetail) window.history.back();
		};
	}, [isMobile, mobilePage, closeMobileDetail]);

	useEffect(() => {
		if (isMobile && mainRef.current) mainRef.current.scrollTop = 0;
	}, [isMobile, section, mobilePage]);

	const handleClose = useCallback(() => {
		void (async () => {
			try {
				await persistNow();
			} catch {
				// Closing should never be blocked by a failed save; the badge already reported the error.
			}
			onClose();
		})();
	}, [persistNow, onClose]);

	// Ctrl/Cmd+K focuses the settings search, Ctrl/Cmd+S flushes the pending auto-save immediately.
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.defaultPrevented) return;
			const mod = event.ctrlKey || event.metaKey;
			if (!mod) return;
			const key = event.key.toLowerCase();
			if (key === "k") {
				event.preventDefault();
				searchRef.current?.focus();
				searchRef.current?.select();
			} else if (key === "s") {
				event.preventDefault();
				void persistNow();
			}
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [persistNow]);

	const toggleTool = useCallback((name: string) => {
		setDisabledTools((prev) => (prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]));
	}, []);

	const toggleDeferredTool = useCallback((name: string) => {
		setDeferredTools((prev) => (prev.includes(name) ? prev.filter((n) => n !== name) : [...prev, name]));
	}, []);

	const resetDeferredTools = useCallback(() => {
		setDeferredTools([...defaultDeferredTools]);
	}, [defaultDeferredTools]);

	const handleSoundsChange = useCallback((next: SoundSettings) => {
		const normalized = normalizeSoundSettings(next);
		setSounds(normalized);
		applySoundSettings(normalized);
	}, []);

	const handleNotificationsChange = useCallback((next: NotificationSettings) => {
		const normalized = normalizeNotificationSettings(next);
		setNotifications(normalized);
		applyNotificationSettings(normalized);
	}, []);

	const handleShortcutsChange = useCallback((next: ShortcutSettings) => {
		const normalized = normalizeShortcutSettings(next);
		setShortcuts(normalized);
		applyShortcutSettings(normalized);
	}, []);

	const saveLabels: Record<SaveState, string> = {
		loading: t("settings.modal.saveStateLoading"),
		saved: t("settings.modal.saveStateSaved"),
		dirty: t("settings.modal.saveStateDirty"),
		saving: t("settings.modal.saveStateSaving"),
		error: t("settings.modal.saveStateError"),
	};
	const saveTip =
		saveState === "error"
			? `${error ?? t("settings.modal.saveFailed")}${hydrated ? t("settings.modal.clickRetry") : t("settings.modal.clickReload")}`
			: saveState === "dirty"
				? t("settings.modal.saveTipDirty")
				: saveState === "saving"
					? t("settings.modal.saveTipSaving")
					: saveState === "loading"
						? t("settings.modal.saveTipLoading")
						: t("settings.modal.saveTipSaved");

	const searchIndex = useMemo(
		() =>
			buildSettingsSearchIndex({
				promptProfiles,
				extraPrompts,
				tools: toolsView?.tools,
				skills,
				mcpServers,
				approvalRules: [...approvalRules, ...defaultApprovalRules.filter((d) => !approvalRules.some((r) => r.id === d.id))],
				shortcuts,
				auto,
				magpie,
			}),
		[promptProfiles, extraPrompts, toolsView, skills, mcpServers, approvalRules, defaultApprovalRules, shortcuts, auto, magpie, locale],
	);

	const trimmedQuery = query.trim();
	const searchResults = useMemo(
		() => (trimmedQuery ? rankSearchEntries(searchIndex, trimmedQuery, 40) : []),
		[searchIndex, trimmedQuery],
	);
	const safeActiveResult = Math.min(activeResult, Math.max(0, searchResults.length - 1));
	const showDropdown = searchOpen && trimmedQuery.length > 0;

	useEffect(() => {
		if (!searchOpen) return;
		const onPointerDown = (event: PointerEvent) => {
			if (searchBoxRef.current && !searchBoxRef.current.contains(event.target as Node)) {
				setSearchOpen(false);
			}
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [searchOpen]);

	useEffect(() => {
		if (!showDropdown) return;
		searchResultRefs.current[safeActiveResult]?.scrollIntoView({ block: "nearest" });
	}, [safeActiveResult, showDropdown]);

	useEffect(() => {
		return () => {
			if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current);
			if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
			searchHighlightRef.current?.classList.remove("settings-search-highlight");
		};
	}, []);

	const clearSearchHighlight = () => {
		if (highlightTimerRef.current !== null) {
			window.clearTimeout(highlightTimerRef.current);
			highlightTimerRef.current = null;
		}
		searchHighlightRef.current?.classList.remove("settings-search-highlight");
		searchHighlightRef.current = null;
	};

	const jumpToSearchResult = (entry: SettingSearchEntry) => {
		const target = entry.target;
		if (scrollTimerRef.current !== null) window.clearTimeout(scrollTimerRef.current);
		setSearchOpen(false);
		setQuery("");
		setActiveResult(0);
		clearSearchHighlight();
		setMobilePage("detail");
		setNavSeq((n) => n + 1);
		if (target.toolsSubTab !== undefined) setToolsSubTab(target.toolsSubTab);
		if (target.promptSubTab !== undefined) setPromptSubTab(target.promptSubTab);
		if (target.magpieSubTab !== undefined) setMagpieSubTab(target.magpieSubTab);
		if (target.selector.includes("data-prompt-row=")) {
			const id = target.selector.match(/data-prompt-row="([^"]+)"/)?.[1] ?? "";
			setPromptAnchor(id ? `prompt:${id}` : "");
		}
		setSection(target.section);

		// Poll until the target row mounts (panels may render async tabs/data), then scroll & flash it.
		let attempts = 0;
		const tryLocate = () => {
			const root = document.querySelector(".settings-modal .settings-main");
			const el = root?.querySelector<HTMLElement>(target.selector);
			if (el) {
				el.scrollIntoView({ behavior: "smooth", block: "center" });
				el.classList.remove("settings-search-highlight");
				void el.offsetWidth;
				el.classList.add("settings-search-highlight");
				searchHighlightRef.current = el;
				highlightTimerRef.current = window.setTimeout(() => {
					el.classList.remove("settings-search-highlight");
					if (searchHighlightRef.current === el) searchHighlightRef.current = null;
					highlightTimerRef.current = null;
				}, 2400);
				return;
			}
			attempts += 1;
			if (attempts < 20) {
				scrollTimerRef.current = window.setTimeout(tryLocate, attempts < 6 ? 40 : 100);
			} else {
				const fallback = root?.querySelector<HTMLElement>(".settings-group, .settings-row, .panel-card");
				fallback?.scrollIntoView({ behavior: "smooth", block: "start" });
			}
		};
		scrollTimerRef.current = window.setTimeout(tryLocate, 30);
	};

	const onSearchKeyDown = (event: React.KeyboardEvent<HTMLInputElement>) => {
		if (event.key === "ArrowDown") {
			if (searchResults.length === 0) return;
			event.preventDefault();
			setSearchOpen(true);
			setActiveResult((prev) => (prev + 1) % searchResults.length);
		} else if (event.key === "ArrowUp") {
			if (searchResults.length === 0) return;
			event.preventDefault();
			setSearchOpen(true);
			setActiveResult((prev) => (prev - 1 + searchResults.length) % searchResults.length);
		} else if (event.key === "Enter") {
			if (showDropdown && searchResults.length > 0) {
				event.preventDefault();
				jumpToSearchResult(searchResults[safeActiveResult].entry);
			}
		} else if (event.key === "Escape") {
			if (showDropdown) {
				event.preventDefault();
				setSearchOpen(false);
			} else if (query) {
				event.preventDefault();
				setQuery("");
			}
		}
	};

	const retrySave = () => {
		if (saveState === "error") {
			if (hydratedRef.current) void persistRef.current();
			else void loadSettings("initial");
		} else if (saveState === "dirty") {
			void persistNow();
		}
	};

	const navCount = (id: SettingsSection): number => {
		if (id === "tools") return toolsView?.tools.length ?? 0;
		if (id === "skills") return skills.length;
		if (id === "mcp") return mcpServers.length;
		if (id === "magpie") return magpie?.models.length ?? 0;
		return 0;
	};
	const activeNavItem = NAV_GROUPS.flatMap((g) => g.items).find((item) => item.id === section) ?? NAV_GROUPS[0].items[0];
	const navSubtitle = (id: SettingsSection): string => {
		switch (id) {
			case "prompts": return t("settings.nav.subtitle.prompts", { profiles: promptProfiles.length, extras: extraPrompts.filter((p) => p.enabled).length });
			case "tools": return toolsView ? t("settings.nav.subtitle.tools", { total: toolsView.tools.length, disabled: disabledTools.length }) : t("settings.nav.subtitle.toolsFallback");
			case "approval": return approvalEnabled ? t("settings.nav.subtitle.approvalOn", { count: approvalRules.length }) : t("settings.nav.subtitle.approvalOff");
			case "skills": return t("settings.nav.subtitle.skills", { count: skills.length, disabled: disabledSkills.length });
			case "mcp": return mcpServers.length ? t("settings.nav.subtitle.mcp", { count: mcpServers.length, enabled: mcpServers.filter((s) => s.enabled).length }) : t("settings.nav.subtitle.mcpFallback");
			case "plugins": return t("settings.nav.subtitle.plugins");
			case "collab": return linkCrossWorkspace ? t("settings.nav.subtitle.collabOn") : t("settings.nav.subtitle.collabOff");
			case "auto": return auto.autoApply ? t("settings.nav.subtitle.autoOn") : t("settings.nav.subtitle.autoOff");
			case "security": return t("settings.nav.subtitle.security");
			case "shortcuts": return t("settings.nav.subtitle.shortcuts");
			case "sound": return t("settings.nav.subtitle.sound");
			case "language": return t("settings.nav.languageSubtitle");
			case "magpie": return magpie ? t("settings.nav.subtitle.magpie", { count: magpie.models.length }) : t("settings.nav.subtitle.magpieFallback");
		}
	};
	const goBackMobile = () => {
		if (window.history.state?.moorSettingsDetail) {
			window.history.back();
		} else {
			closeMobileDetail();
		}
	};

	return (
		<Modal
			className="settings-modal"
			size="xl"
			flushBody
			title={
				isMobile && mobilePage === "detail" ? (
					<div className="settings-mobile-title">
						<button type="button" className="settings-mobile-back" onClick={goBackMobile} aria-label={t("settings.modal.backToSettingsList")}>
							<Icon name="chevron-left" size={20} />
							<span>{t("settings.modal.back")}</span>
						</button>
						<span className="settings-mobile-title-sep" />
						<span className="settings-mobile-current">{t((activeNavItem.labelKey) as MessageKey)}</span>
					</div>
				) : (
					<span className="row settings-title-row">
						<Icon name="settings" size={15} /> {t("settings.title")}
						<span
							className="settings-help"
							data-tip={t("settings.modal.autoSaveTip")}
							tabIndex={0}
						>
							<Icon name="help" size={13} />
						</span>
					</span>
				)
			}
			onClose={handleClose}
			headExtra={
				<div className="settings-head-extra">
					<div className="settings-search" ref={searchBoxRef}>
						<Icon name="search" size={13} />
						<input
							ref={searchRef}
							value={query}
							onChange={(e) => {
								setQuery(e.target.value);
								setActiveResult(0);
								setSearchOpen(true);
							}}
							onFocus={() => {
								if (query.trim()) setSearchOpen(true);
							}}
							onKeyDown={onSearchKeyDown}
							placeholder={t("settings.modal.searchPlaceholder")}
							aria-label={t("settings.modal.searchAria")}
							role="combobox"
							aria-expanded={showDropdown}
							aria-controls="settings-search-listbox"
							aria-activedescendant={showDropdown && searchResults[safeActiveResult] ? `settings-search-opt-${safeActiveResult}` : undefined}
							aria-autocomplete="list"
							spellCheck={false}
						/>
						{query && (
							<button type="button" className="settings-search-clear" data-tip={t("settings.modal.clearSearch")} onClick={() => { setQuery(""); setSearchOpen(false); setActiveResult(0); searchRef.current?.focus(); }}>
								<Icon name="x" size={11} />
							</button>
						)}
						{!query && !isMobile && <span className="kbd">Ctrl K</span>}
						{showDropdown && (
							<div className="settings-search-dropdown" id="settings-search-listbox" role="listbox" aria-label={t("settings.modal.searchResultsAria")}>
								{searchResults.length === 0 ? (
									<div className="settings-search-no-results">
										<div>{t("settings.modal.noResults", { query: query.trim() })}</div>
										<span className="hint">{t("settings.modal.searchHint")}</span>
									</div>
								) : (
									<>
										<div className="settings-search-summary">{searchResults.length >= 40 ? t("settings.modal.searchSummaryLimit", { count: searchResults.length, limit: 40 }) : t("settings.modal.searchSummary", { count: searchResults.length })}</div>
										{searchResults.map(({ entry, matchedKeywords }, index) => {
											const active = index === safeActiveResult;
											return (
												<button
													key={entry.id}
													id={`settings-search-opt-${index}`}
													ref={(el) => {
														searchResultRefs.current[index] = el;
													}}
													type="button"
													role="option"
													aria-selected={active}
													className={`settings-search-item${active ? " active" : ""}`}
													onMouseEnter={() => setActiveResult(index)}
													onClick={() => jumpToSearchResult(entry)}
												>
													<span className="settings-search-item-main">
														<span className="settings-search-item-title">{entry.title}</span>
														{matchedKeywords.length > 0 && (
															<span className="settings-search-item-alias">{matchedKeywords.join(" · ")}</span>
														)}
													</span>
													<span className="settings-search-item-path">
														{entry.sectionLabel}
														{entry.subLabel ? ` › ${entry.subLabel}` : ""}
													</span>
													{active && <span className="settings-search-item-enter">↵</span>}
												</button>
											);
										})}
										{!isMobile && <div className="settings-search-footer">
											<span><span className="kbd">↑</span> <span className="kbd">↓</span> {t("settings.modal.keySelect")}</span>
											<span><span className="kbd">Enter</span> {t("settings.modal.keyJump")}</span>
											<span><span className="kbd">Esc</span> {t("settings.modal.keyCollapse")}</span>
										</div>}
									</>
								)}
							</div>
						)}
					</div>
					<button
						type="button"
						className={`settings-saved ${saveState}`}
						data-tip={saveTip}
						data-tip-align="end"
						onClick={retrySave}
					>
						<span className="dot" />
						{saveLabels[saveState]}
					</button>
				</div>
			}
		>
			<div className={"settings-layout" + (isMobile ? (mobilePage === "index" ? " mobile-index" : " mobile-detail") : "")}>
				<nav className={"settings-nav" + (isMobile && mobilePage === "index" ? " mobile-home" : "")} aria-label={t("settings.modal.settingsCategories")}>
					{isMobile && mobilePage === "index" ? (
						<div className="settings-mobile-index">
							<div className="settings-mobile-searchbar">
								<Icon name="search" size={16} />
								<input
									type="search"
									enterKeyHint="search"
									value={query}
									onChange={(e) => {
										setQuery(e.target.value);
										setActiveResult(0);
									}}
									onKeyDown={(e) => {
										if (e.key === "Enter" && searchResults.length > 0) {
											e.preventDefault();
											jumpToSearchResult(searchResults[safeActiveResult].entry);
										} else if (e.key === "Escape" && query) {
											e.preventDefault();
											setQuery("");
										}
									}}
									placeholder={t("settings.modal.mobileSearchPlaceholder")}
									aria-label={t("settings.modal.mobileSearchAria")}
								/>
								{query && (
									<button type="button" className="settings-search-clear" aria-label={t("settings.modal.clearSearch")} onClick={() => { setQuery(""); setActiveResult(0); }}>
										<Icon name="x" size={13} />
									</button>
								)}
							</div>

							{query.trim() ? (
								<div className="settings-mobile-results">
									{searchResults.length === 0 ? (
										<div className="settings-mobile-empty">
											<div>{t("settings.modal.mobileNoResults", { query: query.trim() })}</div>
											<span>{t("settings.modal.mobileSearchHint")}</span>
										</div>
									) : (
										<div className="settings-mobile-group">
											{searchResults.map(({ entry }) => (
												<button
													key={entry.id}
													type="button"
													className="settings-mobile-row settings-mobile-result-row"
													onClick={() => jumpToSearchResult(entry)}
												>
													<div className="settings-mobile-row-text">
														<span className="settings-mobile-row-title">{entry.title}</span>
														<span className="settings-mobile-row-sub">
															{entry.sectionLabel}{entry.subLabel ? " › " + entry.subLabel : ""}
														</span>
													</div>
													<Icon name="chevron-right" size={16} className="settings-mobile-chevron" />
												</button>
											))}
										</div>
									)}
								</div>
							) : (
								<div className="settings-mobile-groups">
									{NAV_GROUPS.map((group) => (
										<div className="settings-mobile-group-block" key={group.labelKey}>
											<div className="settings-mobile-group-label">{t((group.labelKey) as MessageKey)}</div>
											<div className="settings-mobile-group">
												{group.items.map((item) => {
													const count = navCount(item.id);
													return (
														<button
															key={item.id}
															type="button"
															className="settings-mobile-row"
															aria-label={t((item.labelKey) as MessageKey)}
															onClick={() => {
																clearSearchHighlight();
																setSection(item.id);
																setMobilePage("detail");
															}}
														>
															<span className={"settings-mobile-ico icon-" + item.id}>
																<Icon name={item.icon} size={17} />
															</span>
															<div className="settings-mobile-row-text">
																<span className="settings-mobile-row-title">{t((item.labelKey) as MessageKey)}</span>
																<span className="settings-mobile-row-sub">{navSubtitle(item.id)}</span>
															</div>
															{count > 0 && <span className="settings-mobile-count">{count}</span>}
															<Icon name="chevron-right" size={16} className="settings-mobile-chevron" />
														</button>
													);
												})}
											</div>
										</div>
									))}
									<div className="settings-mobile-ws-card">
										<Icon name={workspace?.kind === "ssh" ? "globe" : "folder"} size={16} />
										<div className="settings-mobile-row-text">
											<span className="settings-mobile-row-title">{t("settings.modal.currentWorkspace", { name: workspace ? workspace.name : t("settings.modal.noWorkspaceSelected") })}</span>
											<span className="settings-mobile-row-sub">{workspace ? workspace.path : t("settings.modal.workspaceScopedHint")}</span>
										</div>
									</div>
									<div className="settings-mobile-auto-hint">{t("settings.modal.autoSaveHint")}</div>
								</div>
							)}
						</div>
					) : (
					<>
					<div className="settings-nav-scroll">
						{NAV_GROUPS.map((group) => (
							<div className="settings-nav-group" key={group.labelKey}>
								<div className="settings-nav-label">{t((group.labelKey) as MessageKey)}</div>
								{group.items.map((item) => {
									const active = section === item.id;
									const count = navCount(item.id);
									return (
										<button
											key={item.id}
											type="button"
											className={`settings-nav-item${active ? " active" : ""}`}
											aria-current={active ? "page" : undefined}
											onClick={() => {
												clearSearchHighlight();
												setSection(item.id);
											}}
										>
											<Icon name={item.icon} size={14} />
											<span className="settings-nav-text">{t((item.labelKey) as MessageKey)}</span>
											{count > 0 && <span className="settings-nav-count">{count}</span>}
										</button>
									);
								})}
							</div>
						))}
					</div>
					</>
					)}
					<div className="settings-ws">
						<Icon name={workspace ? (workspace.kind === "ssh" ? "globe" : "folder") : "folder"} size={13} />
						<div className="settings-ws-text">
							<span className="settings-ws-name">{workspace ? workspace.name : t("settings.modal.noWorkspace")}</span>
							{workspace && (
								<span className="settings-ws-meta" data-tip={`${workspace.kind === "ssh" ? t("settings.modal.remoteSsh") : t("settings.modal.local")} · ${workspace.path}`}>
									{workspace.kind === "ssh" ? t("settings.modal.remoteSsh") : t("settings.modal.local")} · {workspace.path}
								</span>
							)}
						</div>
					</div>
				</nav>

				<main className="settings-main" ref={mainRef}>
					{error && (
						<div className="settings-banner error settings-error-bar">
							<Icon name="x" size={13} />
							<span>{error}</span>
							<button type="button" className="settings-link-btn" onClick={() => setError(null)}>
								{t("settings.modal.ignore")}
							</button>
						</div>
					)}

					{loading ? (
						<div className="settings-loading">
							<Icon name="spinner" size={16} className="spin" /> {t("settings.modal.loadingSettings")}
						</div>
					) : section === "prompts" ? (
						<PromptsPanel
							workspace={workspace}
							workspaceId={workspaceId}
							promptProfiles={promptProfiles}
							defaultPromptProfiles={defaultPromptProfiles}
							activePromptProfileId={activePromptProfileId}
							defaultPrompt={defaultPrompt}
							onPromptProfilesChange={setPromptProfiles}
							onActivePromptProfileChange={setActivePromptProfileId}
							extraPrompts={extraPrompts}
							onExtraPromptsChange={setExtraPrompts}
							preview={preview}
							previewLoading={previewLoading}
							onRefreshPreview={() => void loadPreview()}
							tools={toolsView?.tools ?? []}
							disabledTools={disabledTools}
							skills={skills}
							disabledSkills={disabledSkills}
							query=""
							initialSubTab={promptSubTab}
							initialTabSeq={navSeq}
							anchor={promptAnchor}
						/>
					) : section === "tools" ? (
						<ToolsPanel
							toolsView={toolsView}
							loading={toolsLoading}
							error={toolsError}
							disabledTools={disabledTools}
							onToggleTool={toggleTool}
							onEnableAll={() => setDisabledTools([])}
							deferredTools={deferredTools}
							defaultDeferredTools={defaultDeferredTools}
							onToggleDeferred={toggleDeferredTool}
							onResetDeferred={resetDeferredTools}
							onRefresh={() => void loadTools()}
							query=""
							initialGroupTab={toolsSubTab}
							initialGroupTabSeq={navSeq}
							onOpenMcp={() => {
								clearSearchHighlight();
								setSection("mcp");
							}}
						/>
					) : section === "approval" ? (
						<ApprovalPanel
							enabled={approvalEnabled}
							onEnabledChange={setApprovalEnabled}
							rules={approvalRules}
							defaults={defaultApprovalRules}
							onRulesChange={setApprovalRules}
							query=""
						/>
					) : section === "skills" ? (
						<SkillsPanel
							workspaceId={workspaceId}
							skills={skills}
							disabledSkills={disabledSkills}
							onChangeDisabled={setDisabledSkills}
							onPersist={persistNow}
							onReload={reloadAll}
							notify={notify}
							query=""
						/>
					) : section === "collab" ? (
						<CollaborationPanel
							subagentMaxDepth={subagentMaxDepth}
							subagentMaxSteps={subagentMaxSteps}
							onSubagentMaxStepsChange={setSubagentMaxSteps}
							onSubagentMaxDepthChange={setSubagentMaxDepth}
							subagentAutoContinue={subagentAutoContinue}
							onSubagentAutoContinueChange={setSubagentAutoContinue}
							linkCrossWorkspace={linkCrossWorkspace}
							onLinkCrossWorkspaceChange={setLinkCrossWorkspace}
							linkAutoContinue={linkAutoContinue}
							onLinkAutoContinueChange={setLinkAutoContinue}
							linkReplyAutoContinue={linkReplyAutoContinue}
							linkInterrupt={linkInterrupt}
							onLinkInterruptChange={setLinkInterrupt}
							linkProgress={linkProgress}
							onLinkProgressChange={setLinkProgress}
							onLinkReplyAutoContinueChange={setLinkReplyAutoContinue}
							query=""
						/>
					) : section === "auto" ? (
						<AutoPanel settings={auto} models={magpie?.models ?? []} onChange={setAuto} query="" />
					) : section === "shortcuts" ? (
						<ShortcutsPanel shortcuts={shortcuts} onChange={handleShortcutsChange} query="" />
					) : section === "security" ? (
						<SecurityPanel
							accessTokenSet={accessTokenSet}
							onUpdated={(next) => setAccessTokenSet(Boolean(next.accessTokenSet))}
						/>
					) : section === "sound" ? (
						<SoundNotificationPanel
							sounds={sounds}
							onSoundsChange={handleSoundsChange}
							notifications={notifications}
							onNotificationsChange={handleNotificationsChange}
							questionPopup={questionPopup}
							onQuestionPopupChange={setQuestionPopup}
							query=""
						/>
					) : section === "magpie" ? (
						<MagpiePanel
							magpie={magpie}
							onRefresh={onRefreshMagpie}
							notify={notify}
							initialTab={magpieSubTab}
							initialTabSeq={navSeq}
							acpMagpie={acpMagpie}
							onAcpMagpieChange={setAcpMagpie}
						/>
					) : section === "language" ? (
						<LanguagePanel onOpenPlugins={() => setSection("plugins")} />
					) : section === "plugins" ? (
						<PluginsPanel notify={notify} />
					) : (
						<McpPanel mcpServers={mcpServers} onChange={setMcpServers} query="" />
					)}
					<PluginSettingsSectionBridge />
				</main>
			</div>
		</Modal>
	);
}
