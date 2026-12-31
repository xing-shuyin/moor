import { APP_DISPLAY_NAME, storageKey } from "./app-identity";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { AutoRun, BgTasksView, Conversation, ConversationPermission, ConversationSummary, MagpieStatus, QuestionPopupMode, SubagentRun, ThinkingLevel, Workspace } from "@app/protocol";
import { api, errorText } from "./api";
import { socket } from "./ws";
import { TopBar } from "./components/TopBar";
import { useIsMobile } from "./hooks/useIsMobile";
import { Sidebar } from "./components/Sidebar";
import { StatusBar } from "./components/StatusBar";
import { EMPTY_SESSION_STATS, type SessionStats } from "./features/chat/session-stats";
import { RightFilesPanel, type FilePreviewRequest, type RightTab } from "./components/RightFilesPanel";
import { TerminalWorkbench } from "./features/terminal/TerminalPanel";
import { terminalRuntime } from "./features/terminal/terminal-runtime";
import { formatPathReference } from "./format";
import { WorkspaceDialog } from "./components/WorkspaceDialog";
import { SettingsModal, type SettingsSection } from "./components/SettingsModal";
import { BgTasksModal } from "./components/BgTasksModal";
import { ArchiveModal } from "./components/ArchiveModal";
import { ImportConversationsModal } from "./features/import/ImportConversationsModal";
import { ConversationAnalysisModal } from "./features/analysis/ConversationAnalysisModal";
import { PanelResizer } from "./components/PanelResizer";
import { Icon } from "./components/Icon";
import { Slot, type SlotEntry } from "./slots";
import { CombinedSlotProvider } from "./plugins";
import { topBarSlotEntries } from "./components/slot-entries/topbar";
import { bottomBarSlotEntries } from "./components/slot-entries/bottombar";
import { TooltipLayer } from "./tooltip";
import { toggleTheme, useTheme, type ThemeId } from "./theme";
import { installSoundUnlock, loadSoundSettings, playSoundEvent } from "./sound";
import { loadNotificationSettings, notifyEvent } from "./notify";
import { autoAlertNotification, autoSoundEvent, type AutoAlertState } from "./features/auto/auto-alerts";
import { classifyShortcutTarget, getShortcutSettings, loadShortcutSettings, matchShortcutAction, shortcutsAllowedInContext } from "./shortcuts";
import { collectRunningConversationTargets, pickRunningSwitchTarget, type RunningSwitchDirection } from "./running-conversations";
import { loadDisplaySettings, saveDisplaySettings, type DisplaySettings } from "./display";
import { ChatView } from "./features/chat/ChatView";
import { readRecentModelIds, recordRecentModelId } from "./components/selectors";
import { GlobalQuestionPopup } from "./features/chat/GlobalQuestionPopup";
import { getQuestionPopupMode, loadQuestionPopupMode, onQuestionPopupModeChange } from "./question-popup";
import { SubagentConversation } from "./features/chat/SubagentConversation";
import { lineRangeSuffix, type ComposerRefRange } from "./features/chat/composer-refs";
import { SchedulesView } from "./features/schedules/SchedulesView";
import { AutoRunsView } from "./features/auto/AutoRunsView";
import { ScmView } from "./features/scm/ScmView";
import { AcpConversationView } from "./features/acp/AcpConversationView";
import { AcpChatView } from "./features/acp/AcpChatView";
import type { AcpOpenTarget } from "./features/acp/types";
import { useI18n, getActiveLocale } from "./i18n";
const activeLocaleRef = { get current() { return getActiveLocale(); } };
type ToastKind = "ok" | "error" | "info";
type FeatureModal = "git" | "schedules";

/** Sidebar drag-resize bounds (px). Defaults match the CSS `--left-w` / `--right-w` tokens. */
const LEFT_MIN = 200;
const LEFT_MAX = 520;
const RIGHT_MIN = 220;
const RIGHT_MAX = 820;
/** Sidebar conversations loaded per page for each project; grows when "加载更多" is clicked. */
const CONVERSATION_PAGE_SIZE = 5;

function readStoredWidth(key: string, min: number, max: number): number | null {
	const raw = localStorage.getItem(key);
	if (!raw) return null;
	const value = Number(raw);
	if (!Number.isFinite(value)) return null;
	return Math.round(Math.min(max, Math.max(min, value)));
}

function readStoredThinking(): ThinkingLevel {
	const v = localStorage.getItem(storageKey("thinking"));
	return v === "off" || v === "minimal" || v === "low" || v === "medium" || v === "high" || v === "xhigh" ? v : "off";
}

type RouteTarget =
	| { type: "conversation"; id: string }
	| { type: "subagent"; id: string }
	| { type: "acp-task"; id: string }
	| { type: "acp-chat"; id: string };

function readHashRoute(): RouteTarget | null {
	const raw = window.location.hash.replace(/^#\/?/, "");
	if (!raw) return null;
	const parts = raw.split("/").filter(Boolean).map((p) => decodeURIComponent(p));
	if (parts[0] === "c" && parts[1]) return { type: "conversation", id: parts[1] };
	if (parts[0] === "sub" && parts[1]) return { type: "subagent", id: parts[1] };
	if (parts[0] === "acp" && parts[1] === "task" && parts[2]) return { type: "acp-task", id: parts[2] };
	if (parts[0] === "acp" && parts[1] === "chat" && parts[2]) return { type: "acp-chat", id: parts[2] };
	return null;
}

function writeHashRoute(target: RouteTarget | null, replace = false) {
	const nextHash = !target
		? ""
		: target.type === "conversation"
			? `#/c/${encodeURIComponent(target.id)}`
			: target.type === "subagent"
				? `#/sub/${encodeURIComponent(target.id)}`
				: target.type === "acp-task"
					? `#/acp/task/${encodeURIComponent(target.id)}`
					: `#/acp/chat/${encodeURIComponent(target.id)}`;
	const nextUrl = `${window.location.pathname}${window.location.search}${nextHash}`;
	if (`${window.location.pathname}${window.location.search}${window.location.hash}` === nextUrl) return;
	if (replace) window.history.replaceState(null, "", nextUrl);
	else window.history.pushState(null, "", nextUrl);
}

export function App() {
	const { t, locale } = useI18n();
	const theme = useTheme();
	const [featureModal, setFeatureModal] = useState<FeatureModal | null>(null);
	const isMobile = useIsMobile();
	const [leftCollapsed, setLeftCollapsed] = useState(
		() => window.matchMedia?.("(max-width: 820px)").matches || localStorage.getItem(storageKey("leftCollapsed")) === "1",
	);
	const [rightCollapsed, setRightCollapsed] = useState(
		() => window.matchMedia?.("(max-width: 820px)").matches || localStorage.getItem(storageKey("rightCollapsed")) === "1",
	);
	/** Mobile slide-over drawer: none, conversation sidebar (left), or files/terminal workbench (right). */
	const [mobileDrawer, setMobileDrawer] = useState<"none" | "left" | "right">("none");
	/** Right sidebar tab (files / git / terminal); the sidebar stays mounted when collapsed to keep terminals alive. */
	const [rightTab, setRightTab] = useState<RightTab>("files");
	/** User-dragged sidebar widths (px); null = CSS default (right sidebar auto-widens for the terminal tab). */
	const [leftWidth, setLeftWidth] = useState<number | null>(() => readStoredWidth(storageKey("leftWidth"), LEFT_MIN, LEFT_MAX));
	const [rightWidth, setRightWidth] = useState<number | null>(() => readStoredWidth(storageKey("rightWidth"), RIGHT_MIN, RIGHT_MAX));
	const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
	const [activeWorkspaceId, setActiveWorkspaceId] = useState(() => localStorage.getItem(storageKey("workspace")) ?? "");
	const [conversations, setConversations] = useState<ConversationSummary[]>([]);
	const [archiveConversations, setArchiveConversations] = useState<ConversationSummary[]>([]);
	const [loadedWorkspaces, setLoadedWorkspaces] = useState<Set<string>>(() => new Set());
	const loadedWorkspacesRef = useRef(loadedWorkspaces);
	loadedWorkspacesRef.current = loadedWorkspaces;
	const [hasMoreConversations, setHasMoreConversations] = useState<Record<string, boolean>>({});
	const [loadingMoreWorkspaceId, setLoadingMoreWorkspaceId] = useState<string | null>(null);
	const workspaceLimitsRef = useRef<Map<string, number>>(new Map());
	const loadingMoreRef = useRef<Set<string>>(new Set());
	const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
	// Draft preferences for a not-yet-created conversation; persisted conversations keep their own model/thinkingLevel.
	const [recentModels, setRecentModels] = useState<string[]>(() => readRecentModelIds());
	const [draftModel, setDraftModel] = useState<string | null>(() => localStorage.getItem(storageKey("model")));
	const [draftThinking, setDraftThinkingState] = useState<ThinkingLevel>(readStoredThinking);
	const [livePrefs, setLivePrefs] = useState<Record<string, { model: string | null; thinkingLevel: ThinkingLevel | null; at: number }>>({});
	const [detailPrefs, setDetailPrefs] = useState<Record<string, { model: string | null; thinkingLevel: ThinkingLevel | null; at: number }>>({});
	const [optimisticPrefs, setOptimisticPrefs] = useState<Record<string, Partial<{ model: string | null; thinkingLevel: ThinkingLevel | null }>>>({});
	const prefPatchSeqRef = useRef(new Map<string, number>());
	const [display, setDisplay] = useState<DisplaySettings>(loadDisplaySettings);
	/** Pending question/approval display mode (server setting, mirrored by ./question-popup). */
	const [questionPopupMode, setQuestionPopupMode] = useState<QuestionPopupMode>(getQuestionPopupMode);
	const [magpie, setMagpie] = useState<MagpieStatus | null>(null);
	const [wsConnected, setWsConnected] = useState(false);
	const [workspaceDialogOpen, setWorkspaceDialogOpen] = useState(false);
	const [settingsOpen, setSettingsOpen] = useState(false);
	const [settingsSection, setSettingsSection] = useState<SettingsSection | undefined>(undefined);
	/** Read-only ACP task or blank new-ACP draft shown in the main column (ACP chats use activeConversationId). */
	const [viewedAcp, setViewedAcp] = useState<AcpOpenTarget | null>(null);
	/** Latest confirmed kind of the active conversation when not in loaded sidebar pages (URL deep links). */
	const [activeConversationKind, setActiveConversationKind] = useState<"main" | "acp" | null>(null);
	/** Undelivered agent-notification counts per conversation (sidebar unread dots). */
	const [inboxCounts, setInboxCounts] = useState<Record<string, number>>({});
	/** All subagent runs (any conversation) for the sidebar tree + conversation-style subagent view. */
	const [allSubagents, setAllSubagents] = useState<SubagentRun[]>([]);
	/** Subagent currently displayed in the main area like a normal conversation (null = normal ChatView). */
	const [viewedSubagentId, setViewedSubagentId] = useState<string | null>(null);
	const [schedulesVersion, setSchedulesVersion] = useState(0);
	const [autoOpen, setAutoOpen] = useState(false);
	const [autoVersion, setAutoVersion] = useState(0);
	/** Last observed auto-run lifecycle state per run (for global sound/system-notification alerts). */
	const autoAlertStatesRef = useRef(new Map<string, AutoAlertState>());
	const [filesVersion, setFilesVersion] = useState(0);
	const [streaming, setStreaming] = useState(false);
	/** Conversations whose turn just finished: sidebar shows a green check until the conversation is opened. */
	const [recentDoneIds, setRecentDoneIds] = useState<Set<string>>(() => new Set());
	/** Bottom-bar conversation metrics reported by ChatView (context / response speed / reply speed / cache hit rate). */
	const [sessionStats, setSessionStats] = useState<SessionStats>(EMPTY_SESSION_STATS);
	const handleSessionStatsChange = useCallback((stats: SessionStats) => setSessionStats(stats), []);
	const [bgTasksOpen, setBgTasksOpen] = useState(false);
	const [archiveOpen, setArchiveOpen] = useState(false);
	const [importOpen, setImportOpen] = useState(false);
	/** Conversation whose analysis dialog is open (owned here, not by the top-bar menu row, which unmounts on close). */
	const [analysisTarget, setAnalysisTarget] = useState<{ id: string; title?: string } | null>(null);
	// Switching conversations (or entering a subagent / ACP view) closes the analysis dialog.
	useEffect(() => {
		if (!analysisTarget) return;
		if (viewedSubagentId || viewedAcp || analysisTarget.id !== activeConversationId) setAnalysisTarget(null);
	}, [analysisTarget, activeConversationId, viewedSubagentId, viewedAcp]);
	const [bgTaskRunning, setBgTaskRunning] = useState(0);
	const [toast, setToast] = useState<{ id: number; kind: ToastKind; text: string } | null>(null);
	/** Reference handed to the chat composer from "引用到对话" (files/folders/line ranges) — new id triggers a token insert. */
	const [composerInsert, setComposerInsert] = useState<{
		id: number;
		path: string;
		kind: "file" | "dir" | "lines" | "conversation";
		label?: string;
		ranges?: ComposerRefRange[];
	} | null>(null);
	/** Request to preview a referenced file in the right sidebar inline preview pane. */
	const [filePreviewRequest, setFilePreviewRequest] = useState<FilePreviewRequest | null>(null);
	/** Shared read-only ACP task/chat list (also drives the sidebar section): running ACP chats join shortcuts. */
	// ACP chats live directly in `conversations` (`kind === "acp"`), so no separate ACP list polling is needed.

	const conversationsRef = useRef(conversations);
	conversationsRef.current = conversations;
	const activeConversationIdRef = useRef<string | null>(null);
	activeConversationIdRef.current = activeConversationId;
	/** Projects shown in the active sidebar / selectors (archived projects live in the archive panel). */
	const activeWorkspaces = useMemo(() => workspaces.filter((w) => !w.archivedAt), [workspaces]);

	const notify = useCallback((text: string, kind: ToastKind = "info") => {
		setToast({ id: Date.now(), kind, text });
	}, []);

	useEffect(() => {
		const onPackMissing = (ev: Event) => {
			const fallback = (ev as CustomEvent<{ fallback?: string }>).detail?.fallback ?? activeLocaleRef.current;
			notify(t("settings.locale.packMissingBody", { locale: fallback }), "info");
		};
		window.addEventListener("moor:i18n-pack-missing", onPackMissing);
		return () => window.removeEventListener("moor:i18n-pack-missing", onPackMissing);
	}, [notify, t]);

	/** Open the settings dialog on a specific section (e.g. 模型供应商, 协作). */
	const openSettings = useCallback((section?: SettingsSection) => {
		setSettingsSection(section);
		setMobileDrawer("none");
		setSettingsOpen(true);
	}, []);

	/** Open an ACP target (task / independent chat / new-chat draft) in the main column; keeps the normal conversation for "返回对话". */
	const openAcp = useCallback((target: AcpOpenTarget, replaceUrl = false) => {
		setMobileDrawer("none");
		setViewedSubagentId(null);
		localStorage.removeItem(storageKey("subagent"));
		setViewedAcp(target);
		if (target.kind === "task") writeHashRoute({ type: "acp-task", id: target.id }, replaceUrl);
		else if (target.kind === "chat") writeHashRoute({ type: "acp-chat", id: target.id }, replaceUrl);
	}, []);
	const openAcpTask = useCallback((taskId: string) => openAcp({ kind: "task", id: taskId }), [openAcp]);
	const openAcpChat = useCallback((chatId: string, replace = false) => {
		// Unified selection: an ACP chat is selected exactly like a main conversation.
		setMobileDrawer("none");
		setViewedSubagentId(null);
		setViewedAcp(null);
		localStorage.removeItem(storageKey("subagent"));
		setActiveConversationId(chatId);
		activeConversationIdRef.current = chatId;
		setActiveConversationKind("acp");
		localStorage.setItem(storageKey("conversation"), chatId);
		writeHashRoute({ type: "conversation", id: chatId }, replace);
		void api.get<ConversationSummary>(`/api/conversations/${encodeURIComponent(chatId)}`).then((meta) => {
			if (meta.workspaceId) {
				setActiveWorkspaceId(meta.workspaceId);
				localStorage.setItem(storageKey("workspace"), meta.workspaceId);
			}
			setConversations((prev) => (prev.some((c) => c.id === meta.id) ? prev : [meta, ...prev]));
		}).catch(() => {});
	}, []);
	const newAcpChat = useCallback((agentId: string) => {
		setActiveConversationId(null);
		activeConversationIdRef.current = null;
		setActiveConversationKind(null);
		localStorage.removeItem(storageKey("conversation"));
		openAcp({ kind: "new", agent: agentId });
	}, [openAcp]);
	useEffect(() => {
		if (!mobileDrawer || mobileDrawer === "none") return;
		const prevOverflow = document.body.style.overflow;
		document.body.style.overflow = "hidden";
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setMobileDrawer("none");
		};
		window.addEventListener("keydown", onKey);
		return () => {
			document.body.style.overflow = prevOverflow;
			window.removeEventListener("keydown", onKey);
		};
	}, [mobileDrawer]);

	useEffect(() => {
		if (!isMobile) setMobileDrawer("none");
	}, [isMobile]);

	const closeAcp = useCallback(() => {
		setViewedAcp(null);
		if (activeConversationIdRef.current) writeHashRoute({ type: "conversation", id: activeConversationIdRef.current });
		else writeHashRoute(null);
	}, []);

	const refreshInboxCounts = useCallback(async () => {
		try {
			const res = await api.get<{ counts: Record<string, number> }>("/api/inbox/counts");
			setInboxCounts(res.counts ?? {});
		} catch {
			// Non-critical: keep the last known badges.
		}
	}, []);

	const [subagentsLoaded, setSubagentsLoaded] = useState(false);
	const refreshAllSubagents = useCallback(async () => {
		try {
			const list = await api.get<SubagentRun[]>("/api/subagents");
			setAllSubagents(list);
			setSubagentsLoaded(true);
			return list;
		} catch {
			// Non-critical: keep the last known tree.
			return null;
		}
	}, []);

	const refreshBgTasksCount = useCallback(async () => {
		try {
			const view = await api.get<BgTasksView>("/api/bg-tasks");
			setBgTaskRunning((view.tasks ?? []).filter((task) => task.status === "running").length);
		} catch {
			// Non-critical: keep the last known count.
		}
	}, []);

	const cancelSidebarSubagent = useCallback(
		async (run: SubagentRun) => {
			try {
				await api.post(`/api/subagents/${run.id}/cancel`);
				window.setTimeout(() => void refreshAllSubagents(), 300);
			} catch (err) {
				notify(t("shell.cancelSubagentFailed", { detail: errorText(err) }), "error");
			}
		},
		[notify, refreshAllSubagents],
	);

	useEffect(() => {
		if (!toast) return;
		const timer = window.setTimeout(() => setToast((cur) => (cur && cur.id === toast.id ? null : cur)), toast.kind === "error" ? 7000 : 3500);
		return () => window.clearTimeout(timer);
	}, [toast]);

	// True when the main column shows an existing engine conversation (not a draft, ACP chat, subagent or ACP task).
	const activeMainConversationId = !activeConversationId || viewedAcp || viewedSubagentId || activeConversationKind === "acp"
		? null
		: activeConversationId;
	const activeMainConversationIdRef = useRef<string | null>(activeMainConversationId);
	activeMainConversationIdRef.current = activeMainConversationId;

	const applyOptimisticPref = useCallback((id: string, patch: Partial<{ model: string | null; thinkingLevel: ThinkingLevel | null }>) => {
		setOptimisticPrefs((prev) => ({ ...prev, [id]: { ...prev[id], ...patch } }));
	}, []);

	const persistConversationPref = useCallback(async (
		id: string,
		body: { model?: string | null; thinkingLevel?: ThinkingLevel | null },
		optimistic: Partial<{ model: string | null; thinkingLevel: ThinkingLevel | null }>,
		previous: { model: string | null; thinkingLevel: ThinkingLevel | null },
	) => {
		const seq = (prefPatchSeqRef.current.get(id) ?? 0) + 1;
		prefPatchSeqRef.current.set(id, seq);
		applyOptimisticPref(id, optimistic);
		try {
			const updated = await api.patch<Conversation>(`/api/conversations/${id}`, body);
			// WS broadcast already carries this write; keeping optimistic until then avoids a flash back.
			setLivePrefs((prev) => ({ ...prev, [id]: { model: updated.model ?? null, thinkingLevel: updated.thinkingLevel ?? null, at: Date.now() } }));
			setConversations((prev) => prev.map((c) => (c.id === id ? { ...c, model: updated.model ?? null, thinkingLevel: updated.thinkingLevel ?? null } : c)));
		} catch (err) {
			if (prefPatchSeqRef.current.get(id) !== seq) return;
			setOptimisticPrefs((prev) => {
				const next = { ...prev[id] };
				for (const key of Object.keys(optimistic)) {
					if (next[key as keyof typeof next] === optimistic[key as keyof typeof optimistic]) {
						(next as Record<string, unknown>)[key] = previous[key as keyof typeof previous];
					}
				}
				return { ...prev, [id]: next };
			});
			notify(t("chat.modelSaveFailed", { error: errorText(err) }), "error");
		} finally {
			if (prefPatchSeqRef.current.get(id) === seq) {
				setOptimisticPrefs((prev) => {
					const entry = { ...prev[id] };
					for (const key of Object.keys(optimistic)) delete entry[key as keyof typeof entry];
					const next = { ...prev };
					if (Object.keys(entry).length > 0) next[id] = entry;
					else delete next[id];
					return next;
				});
			}
		}
	}, [applyOptimisticPref, notify, t]);

	const setThinking = useCallback((level: ThinkingLevel) => {
		const convId = activeMainConversationIdRef.current;
		if (!convId) {
			setDraftThinkingState(level);
			localStorage.setItem(storageKey("thinking"), level);
			return;
		}
		const summary = conversationsRef.current.find((c) => c.id === convId);
		const prev = {
			model: summary?.model ?? livePrefs[convId]?.model ?? null,
			thinkingLevel: summary?.thinkingLevel ?? livePrefs[convId]?.thinkingLevel ?? level,
		};
		void persistConversationPref(convId, { thinkingLevel: level }, { thinkingLevel: level }, prev);
	}, [persistConversationPref, livePrefs]);

	const setModel = useCallback((id: string) => {
		if (!id) return;
		setRecentModels(recordRecentModelId(id));
		const convId = activeMainConversationIdRef.current;
		if (!convId) {
			setDraftModel(id);
			localStorage.setItem(storageKey("model"), id);
			return;
		}
		const summary = conversationsRef.current.find((c) => c.id === convId);
		const prev = {
			model: summary?.model ?? livePrefs[convId]?.model ?? id,
			thinkingLevel: summary?.thinkingLevel ?? livePrefs[convId]?.thinkingLevel ?? null,
		};
		void persistConversationPref(convId, { model: id }, { model: id }, prev);
	}, [persistConversationPref, livePrefs]);

	const applyDisplay = useCallback((next: DisplaySettings) => {
		saveDisplaySettings(next);
		setDisplay(next);
	}, []);

	const toggleLeft = useCallback(() => {
		if (window.matchMedia?.("(max-width: 820px)").matches) {
			setMobileDrawer((d) => (d === "left" ? "none" : "left"));
			return;
		}
		setLeftCollapsed((v) => {
			localStorage.setItem(storageKey("leftCollapsed"), v ? "0" : "1");
			return !v;
		});
	}, []);

	const toggleRight = useCallback(() => {
		if (window.matchMedia?.("(max-width: 820px)").matches) {
			setMobileDrawer((d) => (d === "right" ? "none" : "right"));
			return;
		}
		setRightCollapsed((v) => {
			localStorage.setItem(storageKey("rightCollapsed"), v ? "0" : "1");
			return !v;
		});
	}, []);

	const resizeLeft = useCallback((width: number) => {
		const next = Math.round(Math.min(LEFT_MAX, Math.max(LEFT_MIN, width)));
		setLeftWidth(next);
		localStorage.setItem(storageKey("leftWidth"), String(next));
	}, []);

	const resetLeftWidth = useCallback(() => {
		setLeftWidth(null);
		localStorage.removeItem(storageKey("leftWidth"));
	}, []);

	const resizeRight = useCallback((width: number) => {
		const next = Math.round(Math.min(RIGHT_MAX, Math.max(RIGHT_MIN, width)));
		setRightWidth(next);
		localStorage.setItem(storageKey("rightWidth"), String(next));
	}, []);

	const resetRightWidth = useCallback(() => {
		setRightWidth(null);
		localStorage.removeItem(storageKey("rightWidth"));
	}, []);

	// Keep dragged widths usable when the window shrinks so the main column always has room.
	useEffect(() => {
		const clampWidths = () => {
			const viewportMax = Math.max(LEFT_MIN, window.innerWidth - 640);
			setLeftWidth((w) => {
				if (w === null) return w;
				const max = Math.max(LEFT_MIN, Math.min(LEFT_MAX, viewportMax));
				if (w <= max) return w;
				localStorage.setItem(storageKey("leftWidth"), String(max));
				return max;
			});
			setRightWidth((w) => {
				if (w === null) return w;
				const max = Math.max(RIGHT_MIN, Math.min(RIGHT_MAX, viewportMax));
				if (w <= max) return w;
				localStorage.setItem(storageKey("rightWidth"), String(max));
				return max;
			});
		};
		clampWidths();
		window.addEventListener("resize", clampWidths);
		return () => window.removeEventListener("resize", clampWidths);
	}, []);

	const selectWorkspace = useCallback((id: string) => {
		setActiveWorkspaceId(id);
		localStorage.setItem(storageKey("workspace"), id);
		setFilesVersion((v) => v + 1);
		setLoadedWorkspaces((prev) => {
			if (prev.has(id)) return prev;
			return new Set([...prev, id]);
		});
	}, []);

	const refreshWorkspaces = useCallback(async () => {
		try {
			const list = await api.get<Workspace[]>("/api/workspaces");
			setWorkspaces(list);
			const active = list.filter((w) => !w.archivedAt);
			setActiveWorkspaceId((prev) => (active.some((w) => w.id === prev) ? prev : (active[0]?.id ?? "")));
		} catch (err) {
			notify(t("shell.loadWorkspaceFailed", { detail: errorText(err) }), "error");
		}
	}, [locale, notify]);

	// Persist the active workspace after React commits the final state (avoids stale writes from batched updates).
	useEffect(() => {
		if (activeWorkspaceId) localStorage.setItem(storageKey("workspace"), activeWorkspaceId);
	}, [activeWorkspaceId]);

	const refreshMagpie = useCallback(async () => {
		try {
			const status = await api.get<MagpieStatus>("/api/magpie/status");
			setMagpie(status);
		} catch (err) {
			setMagpie({
				installed: false,
				binaryPath: null,
				version: null,
				gatewayRunning: false,
				gatewayUrl: "",
				gatewayVersion: null,
				models: [],
				installing: false,
				installSupported: true,
				error: errorText(err),
			});
		}
	}, []);

	/**
	 * Load a page of fresh conversations per project (never browser-cached).
	 * With no `workspaceIds`, refreshes only the projects already loaded — never every project.
	 */
	const refreshConversations = useCallback(
		async (silent = false, workspaceIds?: string[]) => {
			const targets = workspaceIds ?? [...loadedWorkspacesRef.current];
			if (targets.length === 0) {
				if (workspaceIds) {
					setConversations([]);
					setLoadedWorkspaces(new Set());
				}
				return;
			}
			try {
				const limits = targets.map((id) => workspaceLimitsRef.current.get(id) ?? CONVERSATION_PAGE_SIZE);
				const results = await Promise.all(
					targets.map((id, index) =>
						api.get<ConversationSummary[]>(
							`/api/conversations?workspaceId=${encodeURIComponent(id)}&limit=${limits[index]}&kind=all`,
						),
					),
				);
				const targetSet = new Set(targets);
				setConversations((prev) => {
					const fetched = results.flat();
					const fetchedIds = new Set(fetched.map((c) => c.id));
					// Keep pinned active conversation or items belonging to other projects; drop stale rows in refreshed projects.
					const kept = prev.filter((c) => {
						if (fetchedIds.has(c.id)) return false;
						if (targetSet.has(c.workspaceId)) return c.id === activeConversationIdRef.current;
						return true;
					});
					const merged = [...fetched, ...kept];
					return merged.filter((c, i, arr) => arr.findIndex((x) => x.id === c.id) === i);
				});
				setHasMoreConversations((prev) => {
					const next = { ...prev };
					targets.forEach((id, index) => {
						next[id] = results[index].length >= limits[index];
					});
					return next;
				});
				setLoadedWorkspaces((prev) => new Set([...prev, ...targets]));
			} catch (err) {
				if (!silent) notify(t("shell.loadConversationsFailed", { detail: errorText(err) }), "error");
			}
		},
		[notify],
	);

	const loadWorkspaceConversations = useCallback(
		(workspaceId: string) => {
			void refreshConversations(false, [workspaceId]);
		},
		[refreshConversations],
	);

	const loadMoreWorkspaceConversations = useCallback(
		async (workspaceId: string) => {
			if (loadingMoreRef.current.has(workspaceId)) return;
			loadingMoreRef.current.add(workspaceId);
			setLoadingMoreWorkspaceId(workspaceId);
			workspaceLimitsRef.current.set(
				workspaceId,
				(workspaceLimitsRef.current.get(workspaceId) ?? CONVERSATION_PAGE_SIZE) + CONVERSATION_PAGE_SIZE,
			);
			try {
				await refreshConversations(false, [workspaceId]);
			} finally {
				loadingMoreRef.current.delete(workspaceId);
				setLoadingMoreWorkspaceId(null);
			}
		},
		[refreshConversations],
	);

	const openArchiveConversations = useCallback(async () => {
		setArchiveOpen(true);
		try {
			const list = await api.get<ConversationSummary[]>("/api/conversations?kind=all");
			setArchiveConversations(list);
		} catch (err) {
			notify(t("shell.loadArchivedConversationsFailed", { detail: errorText(err) }), "error");
		}
	}, [locale, notify]);

	const markConversationDone = useCallback((id: string) => {
		setRecentDoneIds((prev) => {
			if (prev.has(id)) return prev;
			const next = new Set(prev);
			next.add(id);
			return next;
		});
	}, []);

	const clearRecentDone = useCallback((id: string) => {
		setRecentDoneIds((prev) => {
			if (!prev.has(id)) return prev;
			const next = new Set(prev);
			next.delete(id);
			return next;
		});
	}, []);

	const handleTurnEnd = useCallback(
		(id: string) => {
			// The user is already looking at this conversation; no "just finished" badge needed.
			if (id === activeConversationIdRef.current) return;
			markConversationDone(id);
		},
		[markConversationDone],
	);

	// Opening a conversation (or switching away from it) clears its "just finished" badge.
	const badgeActiveRef = useRef<string | null>(activeConversationId);
	useEffect(() => {
		const prev = badgeActiveRef.current;
		badgeActiveRef.current = activeConversationId;
		setRecentDoneIds((prevDone) => {
			if (!prevDone.has(activeConversationId ?? "") && (!prev || !prevDone.has(prev))) return prevDone;
			const next = new Set(prevDone);
			if (activeConversationId) next.delete(activeConversationId);
			if (prev) next.delete(prev);
			return next;
		});
	}, [activeConversationId]);

	// Background conversations never reach the active ChatView's turn_end handler; watch the polled
	// running flag flip true → false instead. Skipped across a conversation switch, where the old
	// active conversation's running flag may still be stale.
	const prevRunningRef = useRef<Map<string, boolean>>(new Map());
	const prevActiveConversationRef = useRef<string | null>(null);
	useEffect(() => {
		const prev = prevRunningRef.current;
		const next = new Map<string, boolean>();
		const activeChanged = prevActiveConversationRef.current !== activeConversationId;
		prevActiveConversationRef.current = activeConversationId;
		const finished: string[] = [];
		for (const conv of conversations) {
			const running = Boolean(conv.running);
			next.set(conv.id, running);
			if (!activeChanged && prev.get(conv.id) === true && !running) finished.push(conv.id);
		}
		prevRunningRef.current = next;
		if (finished.length > 0) {
			setRecentDoneIds((prevDone) => {
				if (finished.every((id) => prevDone.has(id))) return prevDone;
				const nextDone = new Set(prevDone);
				for (const id of finished) nextDone.add(id);
				return nextDone;
			});
		}
	}, [conversations, activeConversationId]);

	const selectConversation = useCallback((id: string, replaceUrl = false) => {
		setMobileDrawer("none");
		setActiveConversationKind(conversationsRef.current.find((c) => c.id === id)?.kind === "acp" ? "acp" : null);
		const known = conversationsRef.current.find((c) => c.id === id);
		if (!known) {
			void api.get<ConversationSummary>(`/api/conversations/${encodeURIComponent(id)}`).then((meta) => {
				setActiveConversationKind(meta.kind === "acp" ? "acp" : "main");
				setConversations((prev) => (prev.some((c) => c.id === meta.id) ? prev : [meta, ...prev]));
				if (meta.workspaceId) {
					setActiveWorkspaceId(meta.workspaceId);
					localStorage.setItem(storageKey("workspace"), meta.workspaceId);
				}
			}).catch(() => {});
		}
		setActiveConversationId(id);
		setViewedSubagentId(null);
		setViewedAcp(null);
		localStorage.removeItem(storageKey("subagent"));
		localStorage.setItem(storageKey("conversation"), id);
		writeHashRoute({ type: "conversation", id }, replaceUrl);
		clearRecentDone(id);
		// Opening a conversation also makes its project the active one (files / terminal / git / composer follow it).
		const conv = conversationsRef.current.find((c) => c.id === id);
		if (conv) {
			setActiveWorkspaceId(conv.workspaceId);
			localStorage.setItem(storageKey("workspace"), conv.workspaceId);
		}
	}, [clearRecentDone]);

	const newChat = useCallback((replaceUrl = false) => {
		setMobileDrawer("none");
		setActiveConversationId(null);
		setActiveConversationKind(null);
		setViewedSubagentId(null);
		setViewedAcp(null);
		localStorage.removeItem(storageKey("conversation"));
		localStorage.removeItem(storageKey("subagent"));
		writeHashRoute(null, replaceUrl);
	}, []);

	/** Project row "+": switch to that project and start a blank conversation in it. */
	const newChatInWorkspace = useCallback(
		(workspaceId: string) => {
			setMobileDrawer("none");
			selectWorkspace(workspaceId);
			newChat();
		},
		[selectWorkspace, newChat],
	);

	/** Show a subagent as a normal conversation in the main area (switching to its parent conversation first). */
	const openSubagentView = useCallback(
		(run: SubagentRun) => {
			if (run.parentConversationId !== activeConversationId) selectConversation(run.parentConversationId);
			setViewedAcp(null);
			setViewedSubagentId(run.id);
			// Persist the viewed subagent so refresh / server restart reopens the same subagent conversation.
			localStorage.setItem(storageKey("subagent"), run.id);
			writeHashRoute({ type: "subagent", id: run.id });
		},
		[activeConversationId, selectConversation],
	);

	// If the viewed subagent disappears (parent conversation deleted / runs pruned), fall back to the conversation.
	useEffect(() => {
		if (!viewedSubagentId || !subagentsLoaded) return;
		if (allSubagents.some((run) => run.id === viewedSubagentId)) return;
		setViewedSubagentId(null);
		localStorage.removeItem(storageKey("subagent"));
	}, [allSubagents, subagentsLoaded, viewedSubagentId]);

	const renameSubagent = useCallback(
		async (id: string, title: string) => {
			try {
				await api.patch(`/api/subagents/${id}`, { title });
				await refreshAllSubagents();
			} catch (err) {
				notify(t("shell.renameSubagentFailed", { detail: errorText(err) }), "error");
			}
		},
		[refreshAllSubagents, notify],
	);

	const forkSubagent = useCallback(
		async (run: SubagentRun) => {
			try {
				const copy = await api.post<SubagentRun>(`/api/subagents/${run.id}/fork`);
				await refreshAllSubagents();
				openSubagentView(copy);
				notify(t("shell.subagentBranched"), "ok");
			} catch (err) {
				notify(t("shell.branchSubagentFailed", { detail: errorText(err) }), "error");
			}
		},
		[refreshAllSubagents, openSubagentView, notify],
	);

	const archiveSubagent = useCallback(
		async (run: SubagentRun, archived = true) => {
			try {
				await api.patch(`/api/subagents/${run.id}`, { archived });
				if (archived && viewedSubagentId === run.id) {
					setViewedSubagentId(null);
					localStorage.removeItem(storageKey("subagent"));
				}
				await refreshAllSubagents();
				notify(archived ? t("shell.subagentArchived") : t("shell.subagentUnarchived"), "ok");
			} catch (err) {
				notify(t(archived ? "shell.archiveSubagentFailed" : "shell.unarchiveSubagentFailed", { detail: errorText(err) }), "error");
			}
		},
		[viewedSubagentId, refreshAllSubagents, notify],
	);

	const deleteSubagent = useCallback(
		async (run: SubagentRun) => {
			try {
				const res = await api.del<{ ok: true; removed: string[] }>(`/api/subagents/${run.id}`);
				if (viewedSubagentId && res.removed?.includes(viewedSubagentId)) {
					setViewedSubagentId(null);
					localStorage.removeItem(storageKey("subagent"));
				}
				await refreshAllSubagents();
				notify(t("shell.subagentDeleted"), "info");
			} catch (err) {
				notify(t("shell.deleteSubagentFailed", { detail: errorText(err) }), "error");
			}
		},
		[viewedSubagentId, refreshAllSubagents, notify],
	);

	const deleteAllSubagents = useCallback(
		async (conversationId: string) => {
			try {
				const res = await api.del<{ ok: true; removed: number }>(`/api/conversations/${conversationId}/subagents`);
				if (viewedSubagentId && allSubagents.find((run) => run.id === viewedSubagentId)?.parentConversationId === conversationId) {
					setViewedSubagentId(null);
					localStorage.removeItem(storageKey("subagent"));
				}
				await refreshAllSubagents();
				notify(res.removed > 0 ? t("shell.subagentsDeletedCount", { count: res.removed }) : t("shell.noSubagentsToDelete"), "info");
			} catch (err) {
				notify(t("shell.deleteAllSubagentsFailed", { detail: errorText(err) }), "error");
			}
		},
		[viewedSubagentId, allSubagents, refreshAllSubagents, notify],
	);

	const createConversation = useCallback(async (permission?: ConversationPermission): Promise<Conversation> => {
		const ws = activeWorkspaces.find((w) => w.id === activeWorkspaceId) ?? activeWorkspaces[0];
		if (!ws) throw new Error(t("shell.noWorkspaceOpen"));
		const conv = await api.post<Conversation>("/api/conversations", {
			workspaceId: ws.id,
			model: draftModel,
			thinkingLevel: draftThinking,
			...(permission ? { permission } : {}),
		});
			socket.subscribe(conv.id);
		setActiveConversationKind("main");
		setViewedAcp(null);
		setActiveConversationId(conv.id);
		setLivePrefs((prev) => ({ ...prev, [conv.id]: { model: conv.model ?? null, thinkingLevel: conv.thinkingLevel ?? null, at: Date.now() } }));
		localStorage.setItem(storageKey("conversation"), conv.id);
		void refreshConversations();
		return conv;
	}, [locale, activeWorkspaces, activeWorkspaceId, draftModel, draftThinking, refreshConversations]);

	const renameConversation = useCallback(
		async (id: string, title: string) => {
			try {
				await api.patch(`/api/conversations/${id}`, { title });
				await refreshConversations();
			} catch (err) {
				notify(t("shell.renameFailed", { detail: errorText(err) }), "error");
			}
		},
		[refreshConversations, notify],
	);

	const deleteConversation = useCallback(
		async (id: string) => {
			try {
				await api.del(`/api/conversations/${id}`);
				socket.unsubscribe(id);
				localStorage.removeItem(storageKey("conversation"));
				setActiveConversationId((prev) => (prev === id ? null : prev));
				if (activeConversationIdRef.current === id || activeConversationId === id) setActiveConversationKind(null);
				clearRecentDone(id);
				await refreshConversations();
				notify(t("shell.conversationDeleted"), "info");
			} catch (err) {
				notify(t("shell.deleteFailed", { detail: errorText(err) }), "error");
			}
		},
		[refreshConversations, clearRecentDone, notify],
	);

	/** Archive / unarchive a conversation (archiving hides it from the project list without deleting data). */
	const archiveConversation = useCallback(
		async (id: string, archived = true) => {
			try {
				await api.patch(`/api/conversations/${id}`, { archived });
				if (archived) clearRecentDone(id);
				if (archived && activeConversationId === id) {
					localStorage.removeItem(storageKey("conversation"));
					setActiveConversationId((prev) => (prev === id ? null : prev));
					if (viewedSubagentId && allSubagents.find((run) => run.id === viewedSubagentId)?.parentConversationId === id) {
						setViewedSubagentId(null);
						localStorage.removeItem(storageKey("subagent"));
					}
				}
				await refreshConversations();
				notify(archived ? t("shell.conversationArchived") : t("shell.conversationUnarchived"), "ok");
			} catch (err) {
				notify(t(archived ? "shell.archiveFailed" : "shell.unarchiveFailed", { detail: errorText(err) }), "error");
			}
		},
		[activeConversationId, viewedSubagentId, allSubagents, refreshConversations, clearRecentDone, notify],
	);

	/** Fork a conversation (optionally from a specific message entry = branch at that message). */
	const forkConversation = useCallback(
		async (id: string, leafId?: string) => {
			try {
				const conv = await api.post<Conversation>(`/api/conversations/${id}/fork`, leafId ? { leafId } : {});
				socket.subscribe(conv.id);
				await refreshConversations();
				selectConversation(conv.id);
				notify(leafId ? t("shell.branchedFromMessage") : t("shell.branchedFromCurrent"), "ok");
			} catch (err) {
				notify(t("shell.branchFailed", { detail: errorText(err) }), "error");
			}
		},
		[refreshConversations, selectConversation, notify],
	);

	/** File manager "以项目打开": open any folder on the active workspace host as its own project. */
	const openFolderAsProject = useCallback(
		async (absPath: string) => {
			if (!activeWorkspaceId) {
				notify(t("shell.openProjectFirst"), "error");
				return;
			}
			try {
				const ws = await api.post<Workspace>(`/api/workspaces/${activeWorkspaceId}/open-directory`, { path: absPath });
				await refreshWorkspaces();
				selectWorkspace(ws.id);
				notify(t("shell.openedAsProject", { name: ws.name }), "ok");
			} catch (err) {
				notify(t("shell.openAsProjectFailed", { detail: errorText(err) }), "error");
			}
		},
		[activeWorkspaceId, notify, refreshWorkspaces, selectWorkspace],
	);

	/** "引用到对话": insert an atomic reference token (file, folder, or selected lines `@path#L3-L5`). */
	const referenceToChat = useCallback(
		(target: { path: string; kind: "file" | "dir" | "lines"; ranges?: ComposerRefRange[] }) => {
			setComposerInsert({
				id: Date.now() + Math.random(),
				path: target.path,
				kind: target.kind,
				...(target.kind === "lines" && target.ranges?.length ? { ranges: target.ranges } : {}),
			});
			const label =
				target.kind === "lines" && target.ranges?.length
					? `@${target.path}#${lineRangeSuffix(target.ranges)}`
					: formatPathReference(target.path, target.kind === "dir" ? "dir" : "file");
			notify(t("shell.referencedToChat", { label }), "ok");
		},
		[notify],
	);

	/** Conversation context menu "引用": drop a @conv:<id> token into the active chat composer. */
	const referenceConversationToChat = useCallback(
		(targetId: string) => {
			const target = conversations.find((c) => c.id === targetId);
			if (!target) return;
			const title = target.title?.trim() || t("shell.untitledConversation");
			if (targetId === activeConversationId && !viewedAcp && !viewedSubagentId) {
				notify(t("shell.cannotReferenceCurrent"), "info");
				return;
			}
			if (!activeConversationId || viewedAcp || viewedSubagentId) {
				if (target.workspaceId !== activeWorkspaceId) selectWorkspace(target.workspaceId);
				newChat();
			}
			setComposerInsert({
				id: Date.now() + Math.random(),
				path: `conv:${targetId}`,
				kind: "conversation",
				label: title,
			});
			notify(t("shell.referencedConversation", { title }), "ok");
		},
		[conversations, activeConversationId, activeWorkspaceId, viewedAcp, viewedSubagentId, selectWorkspace, newChat, notify],
	);

	/** Preview a referenced file using the same inline preview pane as the file list (expands the right sidebar). */
	const previewFileInSidebar = useCallback((path: string) => {
		if (window.matchMedia?.("(max-width: 820px)").matches) setMobileDrawer("right");
		setRightCollapsed(false);
		localStorage.setItem(storageKey("rightCollapsed"), "0");
		setRightTab("files");
		setFilePreviewRequest({ path, nonce: Date.now() + Math.random() });
	}, []);

	const renameWorkspace = useCallback(
		async (id: string, name: string) => {
			const trimmed = name.trim();
			if (!trimmed) return;
			try {
				await api.patch<Workspace>(`/api/workspaces/${id}`, { name: trimmed });
				await refreshWorkspaces();
				notify(t("shell.projectRenamed", { name: trimmed }), "ok");
			} catch (err) {
				notify(t("shell.renameProjectFailed", { detail: errorText(err) }), "error");
			}
		},
		[refreshWorkspaces, notify],
	);

	/** Remove a project from the sidebar; disk files and its conversation history are left untouched. */
	const deleteWorkspace = useCallback(
		async (id: string) => {
			try {
				await api.del(`/api/workspaces/${id}`);
				await Promise.all([refreshWorkspaces(), refreshConversations()]);
				notify(t("shell.projectRemoved"), "info");
			} catch (err) {
				notify(t("shell.removeProjectFailed", { detail: errorText(err) }), "error");
			}
		},
		[refreshWorkspaces, refreshConversations, notify],
	);

	/** Archive / unarchive a project (hidden from the active sidebar; its conversations stay intact). */
	const archiveWorkspace = useCallback(
		async (id: string, archived = true) => {
			try {
				await api.patch<Workspace>(`/api/workspaces/${id}`, { archived });
				if (archived) {
					const activeConv = activeConversationId
						? conversationsRef.current.find((c) => c.id === activeConversationId)
						: undefined;
					const viewedParent = viewedSubagentId
						? allSubagents.find((run) => run.id === viewedSubagentId)?.parentConversationId
						: undefined;
					if (activeConv?.workspaceId === id || viewedParent === id) {
						localStorage.removeItem(storageKey("conversation"));
						localStorage.removeItem(storageKey("subagent"));
						setActiveConversationId(null);
						setViewedSubagentId(null);
					}
				}
				await refreshWorkspaces();
				notify(archived ? t("shell.projectArchived") : t("shell.projectUnarchived"), "ok");
			} catch (err) {
				notify(t(archived ? "shell.archiveFailed" : "shell.unarchiveFailed", { detail: errorText(err) }), "error");
			}
		},
		[activeConversationId, viewedSubagentId, allSubagents, refreshWorkspaces, notify],
	);

	// Notification sounds & system notifications: unlock Web Audio on the first user gesture and mirror
	// server-side preferences locally so event triggers can play/notify without prop drilling.
	useEffect(() => {
		installSoundUnlock();
		void loadSoundSettings();
		void loadNotificationSettings();
	}, []);

	// Global keyboard shortcuts: load server-side bindings on startup (mirrored in shortcuts.ts).
	useEffect(() => {
		void loadShortcutSettings();
	}, []);

	/** Switch between running conversations (main conversations + independent ACP chats) with wrap-around. */
	const runningSwitchRef = useRef<(direction: RunningSwitchDirection) => boolean>(() => false);
	runningSwitchRef.current = (direction) => {
		const targets = collectRunningConversationTargets({
			workspaces,
			conversations,
			activeConversationId: viewedAcp || viewedSubagentId ? null : activeConversationId,
			activeStreaming: !activeIsAcp && streaming,
		});
		const current =
			!viewedAcp && !viewedSubagentId && activeConversationId
				? activeIsAcp
					? { kind: "acpChat" as const, id: activeConversationId }
					: { kind: "conversation" as const, id: activeConversationId }
				: null;
		const target = pickRunningSwitchTarget(targets, current, direction);
		if (!target) return false;
		selectConversation(target.id);
		return true;
	};

	// Global shortcut dispatcher: skips modals/menus/terminal/other inputs & IME composition, matches the
	// configured chord and only prevents the default key action when a switch actually happens.
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented) return;
			const active = document.activeElement instanceof Element ? document.activeElement : null;
			const target = classifyShortcutTarget(active ?? (event.target instanceof Element ? event.target : null));
			const overlay = document.querySelector(".modal-backdrop, [aria-modal='true']");
			const modalOpen = Boolean(overlay && overlay.getClientRects().length > 0);
			const allowed = shortcutsAllowedInContext({
				composing:
					event.isComposing ||
					event.keyCode === 229 ||
					event.key === "Process" ||
					event.key === "Unidentified",
				modalOpen,
				menuOpen: Boolean(document.querySelector(".dropdown-menu, .ctx-menu")),
				inTerminal: target.inTerminal,
				editable: target.editable,
				inConversationComposer: target.inConversationComposer,
			});
			if (!allowed) return;
			const action = matchShortcutAction(getShortcutSettings(), event);
			if (!action) return;
			if (action === "conversation.previousRunning" || action === "conversation.nextRunning") {
				if (event.repeat) {
					event.preventDefault();
					return;
				}
				const direction: RunningSwitchDirection = action === "conversation.previousRunning" ? "previous" : "next";
				if (runningSwitchRef.current(direction)) {
					event.preventDefault();
					event.stopPropagation();
				}
			}
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, []);

	// Initial load.
	useEffect(() => {
		let cancelled = false;
		(async () => {
			const [, , , subagentList] = await Promise.all([
				refreshWorkspaces(),
				refreshMagpie(),
				refreshInboxCounts(),
				refreshAllSubagents(),
				refreshBgTasksCount(),
			]);
			// Seed auto-run states without sounds so existing paused/failed/completed tasks don't alert on page load.
			try {
				const autoRuns = await api.get<AutoRun[]>("/api/auto/runs");
				if (!cancelled) {
					for (const run of autoRuns) {
						if (autoAlertStatesRef.current.has(run.id)) continue;
						autoAlertStatesRef.current.set(run.id, {
							status: run.status,
							pauseReason: run.pauseReason ?? null,
							applyStatus: run.apply?.status ?? null,
						});
					}
				}
			} catch {
				// Non-critical: lifecycle events still establish state as they arrive.
			}
			try {
				const initialWs = initialWorkspaceIdRef.current;
				const listUrl = initialWs
					? `/api/conversations?workspaceId=${encodeURIComponent(initialWs)}&limit=${CONVERSATION_PAGE_SIZE}&kind=all`
					: `/api/conversations?limit=${CONVERSATION_PAGE_SIZE}&kind=all`;
				const list = await api.get<ConversationSummary[]>(listUrl);
				if (cancelled) return;
				setConversations(list);
				const hashRoute = readHashRoute();
				if (hashRoute) {
					if (hashRoute.type === "acp-task") {
						openAcp({ kind: "task", id: hashRoute.id }, true);
						return;
					}
					if (hashRoute.type === "acp-chat") {
						openAcpChat(hashRoute.id, true);
						return;
					}
					if (hashRoute.type === "subagent") {
						const run =
							(subagentList ?? []).find((r) => r.id === hashRoute.id) ??
							(await api.get<{ run?: SubagentRun }>(`/api/subagents/${encodeURIComponent(hashRoute.id)}`)
								.then((res) => res.run ?? null)
								.catch(() => null));
						if (cancelled) return;
						if (run && !run.archivedAt) {
							socket.subscribe(run.parentConversationId);
							setActiveConversationId(run.parentConversationId);
							setViewedSubagentId(run.id);
							localStorage.setItem(storageKey("conversation"), run.parentConversationId);
							localStorage.setItem(storageKey("subagent"), run.id);
							return;
						}
						notify(t("shell.subagentLinkInvalid"), "error");
						writeHashRoute(null, true);
					}
					if (hashRoute.type === "conversation") {
						const targetConv = await api
							.get<ConversationSummary>(`/api/conversations/${encodeURIComponent(hashRoute.id)}`)
							.catch(() => null);
						if (cancelled) return;
						if (targetConv && !targetConv.archivedAt) {
							if (targetConv.workspaceId) {
								setActiveWorkspaceId(targetConv.workspaceId);
								localStorage.setItem(storageKey("workspace"), targetConv.workspaceId);
							}
							setActiveConversationKind(targetConv.kind === "acp" ? "acp" : "main");
							setConversations((prev) =>
								prev.some((c) => c.id === targetConv.id) ? prev : [...prev, targetConv],
							);
							socket.subscribe(targetConv.id);
							setActiveConversationId(targetConv.id);
							setViewedSubagentId(null);
							setViewedAcp(null);
							localStorage.setItem(storageKey("conversation"), targetConv.id);
							localStorage.removeItem(storageKey("subagent"));
							void refreshConversations(false, [targetConv.workspaceId]);
							return;
						}
						notify(t("shell.conversationLinkInvalid"), "error");
						writeHashRoute(null, true);
					}
				}
				// Restore a viewed subagent conversation across refresh / server restart (header + sidebar highlight).
				const savedSubagent = localStorage.getItem(storageKey("subagent"));
				const savedRun = savedSubagent ? (subagentList ?? []).find((run) => run.id === savedSubagent) : undefined;
				if (savedSubagent && !savedRun) localStorage.removeItem(storageKey("subagent"));
				const saved = localStorage.getItem(storageKey("conversation"));
				if (savedRun) {
					const parentConv = list.find((c) => c.id === savedRun.parentConversationId && !c.archivedAt);
					const parentId = parentConv ? parentConv.id : null;
					if (parentId) {
						socket.subscribe(parentId);
						setActiveConversationId(parentId);
						setViewedSubagentId(savedRun.id);
						localStorage.setItem(storageKey("conversation"), parentId);
						return;
					}
					localStorage.removeItem(storageKey("subagent"));
				}
				const savedConv = saved
					? (list.find((c) => c.id === saved) ??
						(await api.get<ConversationSummary>(`/api/conversations/${encodeURIComponent(saved)}`).catch(() => null)))
					: undefined;
				if (cancelled) return;
				if (savedConv && !savedConv.archivedAt) {
					setActiveConversationKind(savedConv.kind === "acp" ? "acp" : "main");
					setConversations((prev) => (prev.some((c) => c.id === savedConv.id) ? prev : [...prev, savedConv]));
					socket.subscribe(savedConv.id);
					setActiveConversationId(savedConv.id);
				}
			} catch (err) {
				notify(t("shell.loadConversationsFailed", { detail: errorText(err) }), "error");
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [refreshWorkspaces, refreshMagpie, refreshInboxCounts, refreshAllSubagents, refreshBgTasksCount, notify, openAcp, refreshConversations, selectConversation]);

	// Keep active conversation synced with browser back/forward and pasted hash links.
	useEffect(() => {
		const onLocationChange = () => {
			const route = readHashRoute();
			if (!route) {
				if (activeConversationIdRef.current || viewedSubagentId || viewedAcp) newChat(true);
				return;
			}
			if (route.type === "conversation") {
				if (activeConversationIdRef.current !== route.id || viewedSubagentId || viewedAcp) {
					selectConversation(route.id, true);
				}
			} else if (route.type === "acp-task") {
				openAcp({ kind: "task", id: route.id }, true);
			} else if (route.type === "acp-chat") {
				if (activeConversationIdRef.current !== route.id) selectConversation(route.id, true);
			} else if (route.type === "subagent") {
				const run = allSubagents.find((r) => r.id === route.id);
				if (run) {
					selectConversation(run.parentConversationId, true);
					setViewedSubagentId(run.id);
					localStorage.setItem(storageKey("subagent"), run.id);
				}
			}
		};
		window.addEventListener("popstate", onLocationChange);
		window.addEventListener("hashchange", onLocationChange);
		return () => {
			window.removeEventListener("popstate", onLocationChange);
			window.removeEventListener("hashchange", onLocationChange);
		};
	}, [selectConversation, newChat, openAcp, allSubagents, viewedSubagentId, viewedAcp]);

	// Refresh only the current project's 5 conversations on page load (other projects stay unloaded).
	const initialWorkspaceIdRef = useRef<string>(activeWorkspaceId);
	useEffect(() => {
		const id = initialWorkspaceIdRef.current;
		if (!id) return;
		void refreshConversations(false, [id]);
		// Only on mount — subsequent project opens are loaded explicitly by Sidebar / openConversation.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, []);

	const refreshLoadedConversations = useCallback(
		async (silent = false) => {
			await refreshConversations(silent);
		},
		[refreshConversations],
	);

	useEffect(() => {
		const onAcpChanged = () => void refreshLoadedConversations(true);
		window.addEventListener("app-acp-changed", onAcpChanged);
		return () => window.removeEventListener("app-acp-changed", onAcpChanged);
	}, [refreshLoadedConversations]);

	// Keep the sidebar fresh for background subagents and running state of non-active conversations.
	useEffect(() => {
		void refreshAllSubagents();
		const timer = window.setInterval(() => {
			void refreshAllSubagents();
			void refreshLoadedConversations(true);
			void refreshBgTasksCount();
		}, 3000);
		return () => window.clearInterval(timer);
	}, [refreshAllSubagents, refreshLoadedConversations, refreshBgTasksCount]);

	// WebSocket events & connection state.
	useEffect(() => {
		const offEvent = socket.onEvent((event) => {
			if (event.channel === "chat" && event.type === "turn_end") {
				setFilesVersion((v) => v + 1);
				void refreshConversations();
				void refreshInboxCounts();
				void refreshAllSubagents();
			} else if (event.channel === "schedules") {
				setSchedulesVersion((v) => v + 1);
				void refreshConversations();
			} else if (event.channel === "auto") {
				setAutoVersion((v) => v + 1);
				if (event.status) {
					const previous = autoAlertStatesRef.current.get(event.runId) ?? null;
					const next: AutoAlertState = {
						status: event.status,
						pauseReason: event.pauseReason ?? null,
						applyStatus: event.applyStatus ?? null,
					};
					autoAlertStatesRef.current.set(event.runId, next);
					const soundId = autoSoundEvent(previous, next);
					if (soundId) {
						playSoundEvent(soundId);
						void notifyEvent(
							soundId,
							autoAlertNotification(soundId, {
								goal: event.goal,
								status: event.status,
								pauseReason: event.pauseReason,
								error: event.error,
								applyStatus: event.applyStatus,
							}),
						);
					}
				}
			} else if (event.channel === "conversations" && event.type === "updated") {
				const model = event.model ?? null;
				const thinkingLevel = event.thinkingLevel ?? null;
				setLivePrefs((prev) => ({ ...prev, [event.conversationId]: { model, thinkingLevel, at: Date.now() } }));
				setConversations((prev) => prev.map((c) => (c.id === event.conversationId ? { ...c, model, thinkingLevel } : c)));
			} else if (event.channel === "magpie") {
				void refreshMagpie();
			} else if (event.channel === "links") {
				void refreshConversations();
				void refreshInboxCounts();
			} else if (event.channel === "subagent") {
				// Live upsert for the sidebar subagent tree (covers the active conversation; others poll).
				const run = event.subagent;
				setAllSubagents((prev) => {
					const idx = prev.findIndex((item) => item.id === run.id);
					if (idx >= 0) {
						const next = [...prev];
						next[idx] = run;
						return next;
					}
					return [...prev, run];
				});
			}
		});
		const offStatus = socket.onStatus(setWsConnected);
		socket.start();
		return () => {
			offEvent();
			offStatus();
		};
	}, [refreshMagpie, refreshConversations, refreshInboxCounts, refreshAllSubagents]);

	// Pending question/approval display mode: load once and follow changes made in the settings dialog.
	useEffect(() => {
		const off = onQuestionPopupModeChange(setQuestionPopupMode);
		void loadQuestionPopupMode();
		return off;
	}, []);

	// Periodic magpie status refresh (installation / gateway may change outside the app).
	useEffect(() => {
		const timer = window.setInterval(() => void refreshMagpie(), 20_000);
		return () => window.clearInterval(timer);
	}, [refreshMagpie]);

	// Drafts without an explicit choice default to the first available model; saved conversations keep their own model.
	useEffect(() => {
		const first = magpie?.models?.[0]?.id;
		if (!first) return;
		setDraftModel((prev) => prev ?? first);
	}, [magpie]);

	const handleConversationMetaLoaded = useCallback((id: string, meta: { model: string | null; thinkingLevel?: ThinkingLevel | null }) => {
		setDetailPrefs((prev) => {
			const cur = prev[id];
			const next = { model: meta.model ?? null, thinkingLevel: meta.thinkingLevel ?? null };
			if (cur && cur.model === next.model && cur.thinkingLevel === next.thinkingLevel) return prev;
			return { ...prev, [id]: { ...next, at: Date.now() } };
		});
	}, []);

	const activeSummary = activeConversationId ? conversations.find((c) => c.id === activeConversationId) : undefined;
	const activeLive = activeConversationId ? livePrefs[activeConversationId] : undefined;
	const activeDetail = activeConversationId ? detailPrefs[activeConversationId] : undefined;
	const activeOptimistic = activeConversationId ? optimisticPrefs[activeConversationId] : undefined;
	// Freshest server-observed value wins (WS / PATCH response vs latest detail fetch vs summary list).
	const preferLive = Boolean(activeLive && (!activeDetail || activeLive.at >= activeDetail.at));
	const baseModel = preferLive ? activeLive!.model : (activeDetail ? activeDetail.model : (activeSummary?.model ?? activeLive?.model ?? null));
	const baseThinking = preferLive ? activeLive!.thinkingLevel : (activeDetail ? activeDetail.thinkingLevel : (activeSummary?.thinkingLevel ?? activeLive?.thinkingLevel ?? null));
	const activeModel: string | null = activeMainConversationId
		? (activeOptimistic && "model" in activeOptimistic ? (activeOptimistic.model ?? null) : baseModel)
		: (draftModel ?? magpie?.models?.[0]?.id ?? null);
	const thinking: ThinkingLevel = activeMainConversationId
		? (activeOptimistic && "thinkingLevel" in activeOptimistic ? activeOptimistic.thinkingLevel : baseThinking) ?? draftThinking
		: draftThinking;

	const activeWorkspace = activeWorkspaces.find((w) => w.id === activeWorkspaceId);

	useEffect(() => {
		document.title = activeWorkspace?.name || APP_DISPLAY_NAME;
	}, [activeWorkspace?.name]);

	// ---- UI slots: assembled from per-slot feature modules (topbar.primary + bottombar) ----
	const activeConversationSummary = useMemo(
		() => conversations.find((c) => c.id === activeConversationId),
		[conversations, activeConversationId],
	);
	const activeIsAcp = Boolean(
		!viewedAcp &&
		!viewedSubagentId &&
		activeConversationId &&
		(activeConversationSummary ? activeConversationSummary.kind === "acp" : activeConversationKind === "acp"),
	);
	/** Conversation whose inline question card is really on screen right now (subagent / ACP views hide ChatView). */
	const inlineInteractionConversationId = !viewedSubagentId && !viewedAcp && !activeIsAcp ? activeConversationId : null;

	const slotEntries = useMemo(
		() => [
			...topBarSlotEntries({
				leftCollapsed: isMobile ? mobileDrawer !== "left" : leftCollapsed,
				rightCollapsed: isMobile ? mobileDrawer !== "right" : rightCollapsed,
				toggleLeft,
				toggleRight,
				bgTaskRunning,
				bgTasksOpen,
				onOpenBgTasks: () => setBgTasksOpen(true),
				onNewChat: () => {
					setMobileDrawer("none");
					newChat();
				},
				conversationId: viewedSubagentId || viewedAcp || activeIsAcp ? null : activeConversationId,
				conversationTitle: conversations.find((c) => c.id === activeConversationId)?.title,
				onOpenAnalysis: (id, title) => setAnalysisTarget({ id, title }),
				onOpenTerminal: () => terminalRuntime.setDockMode("floating"),
			}),
			...bottomBarSlotEntries({
				wsConnected,
				streaming,
				display,
				onApplyDisplay: applyDisplay,
				stats: viewedSubagentId || viewedAcp || activeIsAcp ? EMPTY_SESSION_STATS : sessionStats,
			}),
		],
		[
			isMobile,
			mobileDrawer,
			leftCollapsed,
			rightCollapsed,
			display,
			wsConnected,
			streaming,
			toggleLeft,
			toggleRight,
			applyDisplay,
			bgTaskRunning,
			bgTasksOpen,
			openSettings,
			sessionStats,
			viewedSubagentId,
			viewedAcp,
			activeIsAcp,
			activeConversationId,
			locale,
			conversations,
		],
	);

	return (
		<CombinedSlotProvider
			entries={slotEntries}
			notify={notify}
			activeConversationId={activeConversationId}
			activeWorkspaceId={activeWorkspaceId}
		>
			<div className={"app" + (isMobile ? " mobile-app" : "") + (mobileDrawer !== "none" ? " mobile-drawer-open" : "")}>
				<TopBar />
				{isMobile && mobileDrawer === "left" && (
					<div className="mobile-drawer-scrim" aria-label={t("shell.closeSidebar")} onClick={() => setMobileDrawer("none")} />
				)}
				<div
					className={`layout${rightWidth !== null && !isMobile ? " right-custom" : ""}${isMobile && mobileDrawer === "right" ? " mobile-right-open" : ""}`}
					style={{
						...(leftWidth !== null ? ({ "--left-w": `${leftWidth}px` } as CSSProperties) : {}),
						...(rightWidth !== null ? ({ "--right-w": `${rightWidth}px` } as CSSProperties) : {}),
					}}
				>
					<div className={"mobile-left-drawer-wrap" + (isMobile && mobileDrawer === "left" ? " open" : "")}>
					{isMobile && (
						<div className="mobile-drawer-head">
							<span>{t("shell.sessionsAndProjects")}</span>
							<button type="button" className="icon-btn" aria-label={t("shell.closeSessionSidebar")} onClick={() => setMobileDrawer("none")}>
								<Icon name="x" size={18} />
							</button>
						</div>
					)}
					<Sidebar
						workspaces={workspaces}
						activeWorkspaceId={activeWorkspaceId}
						conversations={conversations}
						loadedWorkspaces={loadedWorkspaces}
						onLoadWorkspaceConversations={loadWorkspaceConversations}
						hasMoreConversations={hasMoreConversations}
						loadingMoreWorkspaceId={loadingMoreWorkspaceId}
						onLoadMoreConversations={(id) => void loadMoreWorkspaceConversations(id)}
						activeId={viewedAcp ? null : activeConversationId}
						onSelectConversation={selectConversation}
						onSelectWorkspace={(id) => {
							selectWorkspace(id);
							if (!loadedWorkspaces.has(id)) loadWorkspaceConversations(id);
						}}
						onNew={newChat}
						onNewInWorkspace={newChatInWorkspace}
						onRename={(id, title) => void renameConversation(id, title)}
						onRenameWorkspace={(id, name) => void renameWorkspace(id, name)}
						onDeleteWorkspace={(id) => void deleteWorkspace(id)}
						onArchiveWorkspace={(id) => void archiveWorkspace(id, true)}
						onDelete={(id) => void deleteConversation(id)}
						onArchive={(id) => void archiveConversation(id, true)}
						onReferenceConversation={referenceConversationToChat}
										onFork={(id) => void forkConversation(id)}
						onOpenWorkspaces={() => setWorkspaceDialogOpen(true)}
						onOpenImport={() => setImportOpen(true)}
						onOpenSchedules={() => setFeatureModal((cur) => (cur === "schedules" ? null : "schedules"))}
						schedulesOpen={featureModal === "schedules"}
						onOpenAuto={() => setAutoOpen((v) => !v)}
						autoOpen={autoOpen}
						onOpenArchive={() => void openArchiveConversations()}
						archiveOpen={archiveOpen}
						onNewAcpChat={newAcpChat}
						onOpenSettings={() => openSettings(isMobile ? undefined : "prompts")}
						settingsOpen={settingsOpen}
						onToggleTheme={toggleTheme}
						theme={theme}
						collapsed={isMobile ? false : leftCollapsed}
						unreadCounts={inboxCounts}
						subagents={allSubagents}
						onOpenSubagent={openSubagentView}
						onCancelSubagent={(run) => void cancelSidebarSubagent(run)}
						onRenameSubagent={(id, title) => void renameSubagent(id, title)}
						onForkSubagent={(run) => void forkSubagent(run)}
						onArchiveSubagent={(run) => void archiveSubagent(run, true)}
						onDeleteSubagent={(run) => void deleteSubagent(run)}
						onDeleteSubagents={(conversationId) => void deleteAllSubagents(conversationId)}
						activeSubagentId={viewedSubagentId}
						activeStreaming={!activeIsAcp && streaming}
						recentDoneIds={recentDoneIds}
					/>
					</div>
					{!isMobile && !leftCollapsed && (
						<PanelResizer side="left" min={LEFT_MIN} max={LEFT_MAX} onResize={resizeLeft} onReset={resetLeftWidth} />
					)}
					<main className="main">
						<div
							style={{
								display: viewedSubagentId || viewedAcp || activeIsAcp ? "none" : "flex",
								flex: 1,
								minHeight: 0,
								flexDirection: "column",
							}}
						>
							<ChatView
								conversationId={activeIsAcp ? null : activeConversationId}
								workspace={activeWorkspace}
								activeModel={activeModel}
								models={magpie?.models ?? []}
								onModelChange={setModel}
								thinking={thinking}
								onThinkingChange={setThinking}
								recentModels={recentModels}
								onConversationMetaLoaded={handleConversationMetaLoaded}
								display={display}
								magpie={magpie}
								onOpenMagpie={() => openSettings("magpie")}
								onOpenWorkspaces={() => setWorkspaceDialogOpen(true)}
								onCreateConversation={createConversation}
								onSelectConversation={selectConversation}
								onRefreshConversations={() => void refreshConversations()}
								onForkEntry={(entryId) => {
									if (activeConversationId && entryId) void forkConversation(activeConversationId, entryId);
								}}
								notify={notify}
								onStreamingChange={setStreaming}
								onTurnEnd={handleTurnEnd}
								composerInsert={composerInsert}
								onPreviewFile={previewFileInSidebar}
								onOpenAcpTask={openAcpTask}
								onFilesUploaded={() => setFilesVersion((v) => v + 1)}
								onViewSubagent={openSubagentView}
								onStatsChange={handleSessionStatsChange}
								onNewConversation={newChat}
							/>
						</div>
						{!viewedAcp && viewedSubagentId && (
							<SubagentConversation
								subagentId={viewedSubagentId}
								display={display}
								allSubagents={allSubagents}
								onBack={() => {
									setViewedSubagentId(null);
									localStorage.removeItem(storageKey("subagent"));
								}}
								onOpenSubagent={openSubagentView}
								onCancelSubagent={(run) => void cancelSidebarSubagent(run)}
								onPreviewFile={previewFileInSidebar}
								onOpenAcpTask={openAcpTask}
								notify={notify}
								onChanged={() => void refreshAllSubagents()}
							/>
						)}
						{viewedAcp?.kind === "task" && (
							<AcpConversationView taskId={viewedAcp.id} onSelectTask={openAcpTask} onBack={closeAcp} />
						)}
						{viewedAcp?.kind === "new" && (
							<AcpChatView
								key={`new:${viewedAcp.agent}`}
								chatId={null}
								newAgent={viewedAcp.agent}
								defaultCwd={activeWorkspace?.path}
								workspaceId={activeWorkspace?.id}
								onOpenChat={(createdId, replace) => {
									setViewedAcp(null);
									openAcpChat(createdId, replace);
									void refreshConversations(false, [activeWorkspace?.id ?? ""]).then(() => {
										void refreshConversations(true, [activeWorkspace?.id ?? ""]);
									});
								}}
								onBack={closeAcp}
							/>
						)}
						{activeIsAcp && activeConversationId && (
							<AcpChatView
								key={activeConversationId}
								chatId={activeConversationId}
								onOpenChat={openAcpChat}
								onBack={() => newChat()}
							/>
						)}
					</main>
					{!isMobile && !rightCollapsed && (
						<PanelResizer side="right" min={RIGHT_MIN} max={RIGHT_MAX} onResize={resizeRight} onReset={resetRightWidth} />
					)}
					{isMobile && mobileDrawer === "right" && (
						<div className="mobile-workbench-head">
							<span>{t("shell.workbench")} · {rightTab === "terminal" ? t("shell.tabTerminal") : rightTab === "git" ? t("shell.tabGit") : t("shell.tabFiles")}</span>
							<button type="button" className="icon-btn" aria-label={t("shell.closeWorkbench")} onClick={() => setMobileDrawer("none")}>
								<Icon name="x" size={18} />
							</button>
						</div>
					)}
					{/* Always mounted (hidden via CSS when collapsed) so terminal tabs and processes survive. */}
					<RightFilesPanel
						workspace={activeWorkspace}
						workspaces={activeWorkspaces}
						collapsed={isMobile ? false : rightCollapsed}
						tab={rightTab}
						onTabChange={setRightTab}
						theme={theme}
						refreshKey={filesVersion}
						notify={notify}
						onOpenScm={() => setFeatureModal("git")}
						onOpenAsProject={openFolderAsProject}
						onReferenceToChat={referenceToChat}
						previewRequest={filePreviewRequest}
						onPreviewRequestConsumed={() => setFilePreviewRequest(null)}
					/>
				</div>
				<TerminalWorkbench theme={theme} workspaces={activeWorkspaces} {...(activeWorkspace ? { currentWorkspaceId: activeWorkspace.id } : {})} />
				{featureModal === "git" && (
					<ScmView workspace={activeWorkspace} refreshKey={filesVersion} notify={notify} onClose={() => setFeatureModal(null)} />
				)}
				{featureModal === "schedules" && (
					<SchedulesView
						workspaces={activeWorkspaces}
						models={magpie?.models ?? []}
						activeWorkspaceId={activeWorkspaceId}
						version={schedulesVersion}
						notify={notify}
						onOpenConversation={(id) => {
							selectConversation(id);
							setFeatureModal(null);
						}}
						onClose={() => setFeatureModal(null)}
					/>
				)}
				{autoOpen && (
					<AutoRunsView
						workspaces={activeWorkspaces}
						models={magpie?.models ?? []}
						activeWorkspaceId={activeWorkspaceId}
						version={autoVersion}
						display={display}
						notify={notify}
						onClose={() => setAutoOpen(false)}
					/>
				)}
				{bgTasksOpen && (
					<BgTasksModal
						notify={notify}
						onClose={() => setBgTasksOpen(false)}
						onChanged={() => void refreshBgTasksCount()}
					/>
				)}
				{archiveOpen && (
					<ArchiveModal
						workspaces={workspaces}
						conversations={archiveConversations}
						subagents={allSubagents}
						onClose={() => setArchiveOpen(false)}
						onUnarchiveWorkspace={(id) => void archiveWorkspace(id, false)}
						onDeleteWorkspace={(id) => void deleteWorkspace(id)}
						onUnarchiveConversation={(id) => {
							void archiveConversation(id, false);
							setArchiveConversations((prev) => prev.filter((c) => c.id !== id));
						}}
						onDeleteConversation={(id) => {
							void deleteConversation(id);
							setArchiveConversations((prev) => prev.filter((c) => c.id !== id));
						}}
						onUnarchiveSubagent={(id) => {
							const run = allSubagents.find((item) => item.id === id);
							if (run) void archiveSubagent(run, false);
						}}
						onDeleteSubagent={(id) => {
							const run = allSubagents.find((item) => item.id === id);
							if (run) void deleteSubagent(run);
						}}
					/>
				)}
				{analysisTarget && (
					<ConversationAnalysisModal
						conversationId={analysisTarget.id}
						conversationTitle={analysisTarget.title}
						onClose={() => setAnalysisTarget(null)}
					/>
				)}
				{importOpen && (
					<ImportConversationsModal
						workspaces={workspaces}
						defaultWorkspaceId={activeWorkspaceId || undefined}
						notify={notify}
						onClose={() => setImportOpen(false)}
						onImported={async () => {
							await Promise.all([refreshWorkspaces(), refreshConversations(true)]);
						}}
					/>
				)}
				<StatusBar />
				{workspaceDialogOpen && (
					<WorkspaceDialog
						workspaces={activeWorkspaces}
						activeId={activeWorkspaceId}
						onClose={() => setWorkspaceDialogOpen(false)}
						onSelect={selectWorkspace}
						onChanged={refreshWorkspaces}
						notify={notify}
					/>
				)}
				{settingsOpen && (
					<SettingsModal
						workspace={activeWorkspace}
						notify={notify}
						initialSection={settingsSection}
						magpie={magpie}
						onRefreshMagpie={refreshMagpie}
						onClose={() => setSettingsOpen(false)}
					/>
				)}
				<GlobalQuestionPopup
					mode={questionPopupMode}
					inlineConversationId={inlineInteractionConversationId}
					chatConversationId={activeIsAcp ? null : activeConversationId}
					conversations={conversations}
					notify={notify}
					onJump={selectConversation}
				/>
				{toast && (
					<div className={`toast ${toast.kind}`} role="status">
						<Icon name={toast.kind === "error" ? "x" : toast.kind === "ok" ? "check" : "chat"} size={13} />
						<span style={{ flex: 1, minWidth: 0 }}>{toast.text}</span>
						<button type="button" className="icon-btn sm" data-tip={t("common.close")} onClick={() => setToast(null)}>
							<Icon name="x" size={11} />
						</button>
					</div>
				)}
				<TooltipLayer />
				<Slot slot="global.overlay" />
			</div>
		</CombinedSlotProvider>
	);
}
