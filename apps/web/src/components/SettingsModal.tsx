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
import { SecurityPanel } from "./settings/SecurityPanel";
import { ShortcutsPanel } from "./settings/ShortcutsPanel";
import { AutoPanel } from "./settings/AutoPanel";
import { MagpiePanel } from "../features/magpie/MagpieView";
import { SAVE_LABELS, isValidRegex, type SaveState } from "./settings/shared";
import { buildSettingsSearchIndex, rankSearchEntries, type SettingSearchEntry } from "../settingsSearch";

export type SettingsSection = "prompts" | "tools" | "approval" | "skills" | "mcp" | "plugins" | "magpie" | "collab" | "auto" | "shortcuts" | "sound" | "security";

const NAV_GROUPS: { label: string; items: { id: SettingsSection; label: string; icon: string }[] }[] = [
	{
		label: "智能体控制",
		items: [
			{ id: "prompts", label: "系统提示词", icon: "file-text" },
			{ id: "tools", label: "工具", icon: "tool" },
			{ id: "approval", label: "工具审批", icon: "shield" },
		],
	},
	{
		label: "扩展与运维",
		items: [
			{ id: "skills", label: "技能", icon: "layers" },
			{ id: "mcp", label: "MCP 服务器", icon: "server" },
			{ id: "plugins", label: "插件", icon: "layers" },
			{ id: "collab", label: "协作", icon: "link" },
			{ id: "auto", label: "自动任务", icon: "workflow" },
			{ id: "security", label: "安全与密码", icon: "lock" },
			{ id: "shortcuts", label: "快捷键", icon: "keyboard" },
			{ id: "sound", label: "声音与通知", icon: "bell" },
			{ id: "magpie", label: "模型供应商", icon: "cpu" },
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
function sanitizeProfileForSave(p: PromptProfile): PromptProfile {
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
		name: p.name.trim().slice(0, 80) || "未命名配置",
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

function buildPayload(src: PayloadSource): SettingsPatchInput {
	return {
		promptProfiles: src.promptProfiles.map(sanitizeProfileForSave),
		activePromptProfileId: src.activePromptProfileId,
		extraPrompts: src.extraPrompts.map((p) => ({
			id: p.id,
			name: p.name.trim() || "未命名",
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
				label: rule.label.trim() || "未命名规则",
				pattern: rule.pattern.trim(),
				reason: rule.reason.trim() || "匹配自定义审批规则",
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

	const payload = useMemo(
		() =>
			buildPayload({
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
			}),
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
					buildPayload({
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
					}),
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

	const saveTip =
		saveState === "error"
			? `${error ?? "保存失败"}${hydrated ? "（点击重试）" : "（点击重新读取）"}`
			: saveState === "dirty"
				? "更改将在片刻后自动保存；Ctrl+S 立即保存"
				: saveState === "saving"
					? "正在保存设置…"
					: saveState === "loading"
						? "正在读取设置…"
						: "所有更改已自动保存，下一轮对话生效";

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
		[promptProfiles, extraPrompts, toolsView, skills, mcpServers, approvalRules, defaultApprovalRules, shortcuts, auto, magpie],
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
			case "prompts": return promptProfiles.length + " 个配置 · " + extraPrompts.filter((p) => p.enabled).length + " 条补充提示词";
			case "tools": return toolsView ? "共 " + toolsView.tools.length + " 个 · 停用 " + disabledTools.length + " 个" : "内置工具与参数预设";
			case "approval": return approvalEnabled ? "审批已开启 · " + approvalRules.length + " 条规则" : "审批未开启 · 自动执行工具";
			case "skills": return skills.length + " 个技能 · 停用 " + disabledSkills.length + " 个";
			case "mcp": return mcpServers.length ? mcpServers.length + " 个服务器 · 启用 " + mcpServers.filter((s) => s.enabled).length + " 个" : "连接外部 MCP 工具服务";
			case "plugins": return "扩展界面与功能插槽";
			case "collab": return linkCrossWorkspace ? "跨工作区协作已开启" : "跨会话消息与子智能体";
			case "auto": return auto.autoApply ? "自动任务 · 自动交付已开启" : "自动任务 · 人工确认交付";
			case "security": return "访问密码与登录保护";
			case "shortcuts": return "自定义键盘快捷键";
			case "sound": return "提示音、桌面与推送通知";
			case "magpie": return magpie ? magpie.models.length + " 个模型" : "模型来源与供应商";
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
						<button type="button" className="settings-mobile-back" onClick={goBackMobile} aria-label="返回设置列表">
							<Icon name="chevron-left" size={20} />
							<span>返回</span>
						</button>
						<span className="settings-mobile-title-sep" />
						<span className="settings-mobile-current">{activeNavItem.label}</span>
					</div>
				) : (
					<span className="row settings-title-row">
						<Icon name="settings" size={15} /> 设置
						<span
							className="settings-help"
							data-tip="设置自动保存；提示词、工具、技能与 MCP 更改在下一轮对话生效。"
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
							placeholder="搜索所有设置…"
							aria-label="搜索设置项"
							role="combobox"
							aria-expanded={showDropdown}
							aria-controls="settings-search-listbox"
							aria-activedescendant={showDropdown && searchResults[safeActiveResult] ? `settings-search-opt-${safeActiveResult}` : undefined}
							aria-autocomplete="list"
							spellCheck={false}
						/>
						{query && (
							<button type="button" className="settings-search-clear" data-tip="清空搜索" onClick={() => { setQuery(""); setSearchOpen(false); setActiveResult(0); searchRef.current?.focus(); }}>
								<Icon name="x" size={11} />
							</button>
						)}
						{!query && !isMobile && <span className="kbd">Ctrl K</span>}
						{showDropdown && (
							<div className="settings-search-dropdown" id="settings-search-listbox" role="listbox" aria-label="搜索结果">
								{searchResults.length === 0 ? (
									<div className="settings-search-no-results">
										<div>没有找到与「{query.trim()}」匹配的设置项</div>
										<span className="hint">试试英文名称、同义词（如「批准」「压缩」「模型」）或工具/技能名</span>
									</div>
								) : (
									<>
										<div className="settings-search-summary">跨分类找到 {searchResults.length} 项{searchResults.length >= 40 ? "（仅显示前 40 项）" : ""}</div>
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
											<span><span className="kbd">↑</span> <span className="kbd">↓</span> 选择</span>
											<span><span className="kbd">Enter</span> 跳转并定位</span>
											<span><span className="kbd">Esc</span> 收起</span>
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
						{SAVE_LABELS[saveState]}
					</button>
				</div>
			}
		>
			<div className={"settings-layout" + (isMobile ? (mobilePage === "index" ? " mobile-index" : " mobile-detail") : "")}>
				<nav className={"settings-nav" + (isMobile && mobilePage === "index" ? " mobile-home" : "")} aria-label="设置分类">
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
									placeholder="搜索设置项、工具或技能…"
									aria-label="搜索设置"
								/>
								{query && (
									<button type="button" className="settings-search-clear" aria-label="清空搜索" onClick={() => { setQuery(""); setActiveResult(0); }}>
										<Icon name="x" size={13} />
									</button>
								)}
							</div>

							{query.trim() ? (
								<div className="settings-mobile-results">
									{searchResults.length === 0 ? (
										<div className="settings-mobile-empty">
											<div>没有找到与「{query.trim()}」匹配的设置</div>
											<span>试试「模型」「审批」「技能」或英文关键词</span>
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
										<div className="settings-mobile-group-block" key={group.label}>
											<div className="settings-mobile-group-label">{group.label}</div>
											<div className="settings-mobile-group">
												{group.items.map((item) => {
													const count = navCount(item.id);
													return (
														<button
															key={item.id}
															type="button"
															className="settings-mobile-row"
															aria-label={item.label}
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
																<span className="settings-mobile-row-title">{item.label}</span>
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
											<span className="settings-mobile-row-title">当前工作区：{workspace ? workspace.name : "未选择"}</span>
											<span className="settings-mobile-row-sub">{workspace ? workspace.path : "提示词与部分设置按工作区生效"}</span>
										</div>
									</div>
									<div className="settings-mobile-auto-hint">更改自动保存，下一轮对话生效</div>
								</div>
							)}
						</div>
					) : (
					<>
					<div className="settings-nav-scroll">
						{NAV_GROUPS.map((group) => (
							<div className="settings-nav-group" key={group.label}>
								<div className="settings-nav-label">{group.label}</div>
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
											<span className="settings-nav-text">{item.label}</span>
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
							<span className="settings-ws-name">{workspace ? workspace.name : "未选择工作区"}</span>
							{workspace && (
								<span className="settings-ws-meta" data-tip={`${workspace.kind === "ssh" ? "远程 SSH" : "本地"} · ${workspace.path}`}>
									{workspace.kind === "ssh" ? "远程 SSH" : "本地"} · {workspace.path}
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
								忽略
							</button>
						</div>
					)}

					{loading ? (
						<div className="settings-loading">
							<Icon name="spinner" size={16} className="spin" /> 正在读取设置…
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
