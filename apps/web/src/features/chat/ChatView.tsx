import type { MessageKey } from "./../../i18n";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type {
	ChatEvent,
	ChatEventPayload,
	ChatMessage,
	ContentBlock,
	Conversation,
	ConversationDetail,
	ConversationEntriesPage,
	ConversationPermission,
	FileEntry,
	InboxItem,
	InteractionView,
	MagpieModel,
	MagpieStatus,
	PendingUserMessage,
	QuestionAnswers,
	SubagentRun,
	ThinkingLevel,
	TodoItem,
	ToolResultMessage,
	Workspace,
} from "@app/protocol";
import { api, errorText } from "../../api";
import { copyTextDetailed } from "../../clipboard";
import { playSoundEvent, soundEventForTurnEnd } from "../../sound";
import { notifyEvent } from "../../notify";
import { socket } from "../../ws";
import { Icon } from "../../components/Icon";
import { t, useI18n } from "../../i18n";
import { Modal } from "../../components/Modal";
import { useIsMobile } from "../../hooks/useIsMobile";
import { UserPromptNav } from "./UserPromptNav";
import { ChatConversationIdContext } from "./bash-close";
import { ChatQuestionReanswerContext, type QuestionReanswerApi } from "./question-reanswer";
import { Slot } from "../../slots";
import { clientPipeline } from "../../plugins/pipeline";
import { toQuietSettings, type DisplaySettings } from "../../display";
import { entryKey, foldQuiet, plainTextOfMessage, summarizeFold, type MessageEntryRef, type QuietDisplayItem, type QuietSettings } from "../../quiet";
import { ModelSelect, PermissionSelect } from "../../components/selectors";
import { nonZeroExitCodeOfToolResult } from "./tool-result";
import { toolVisual } from "./tool-meta";
import { canContinueTurn } from "./continue-turn";
import { AssistantFlow, BlockCard, DISABLED_NOCOPY_ACTIONS, LiveAnswerTail, LiveElapsed, LiveThinkingCard, LiveThinkingCapsule, LiveToolCapsule, MessageItem, type AssistantLiveTail, type LiveCapsuleTool, type LiveToolMap, type LiveToolState, type MessageItemActions, type MessageDisplay } from "./MessageItem";
import { BlockPreview } from "./BlockPreview";
import { LiveTextBuffer } from "./live-stream";
import { SmoothPacer, takeDeltaSlice } from "../../stream-smoothing";
import { buildCapsuleRenderItems, finalAssistantEntryIds, placeLiveCapsules } from "./capsule-blocks";
import { ApprovalCard, QuestionCard } from "./QuestionCard";
import { isLocalInteractionAnswer, markLocalInteractionAnswer, resolvedElsewhereNotice } from "./interaction-origin";
import { TodoStrip } from "./TodoStrip";
import { PendingUserCard } from "./PendingUserCard";
import { uploadFilesToWorkspace } from "./uploads";
import { attachmentRawUrl, dataUrlToFile, isImageAttachmentPath } from "../attachments/attachments";
import { AttachmentPreviewModal } from "../attachments/AttachmentPreviewModal";
import { useStickyScroll } from "./useStickyScroll";
import {
	earliestLoadedSeq,
	interleaveCompactionMarks,
	loadedServerCount,
	mergeCompactionMarks,
	mergeEarlierEntries,
	mergeLatestEntries,
} from "./entry-pages";
import { CompactionDivider } from "./CompactionDivider";
import { ScrollJumpButton } from "./ScrollJumpButton";
import { ComposerMenu, type ComposerMenuRow } from "./ComposerMenu";
import { ensureBuiltinComposerExtensions } from "./composer-builtins";
import { fetchWorkspaceSkills, registerSkillCommands } from "./skill-commands";
import {
	getSlashCommand,
	listSlashCommands,
	searchMentions,
	type MentionSuggestion,
	type SlashCommandContext,
	type SlashCommandDefinition,
} from "./composer-registry";
import { detectComposerTrigger, filterSlashCommands, parseSlashInvocation } from "./composer-triggers";
import { resolveComposerCapture } from "./composer-focus-capture";
import { cloneComposerRefs, fetchPromptHistory, recordPromptHistory, type PromptHistoryEntry } from "./prompt-history";
import { deriveSessionStats, type SessionStats } from "./session-stats";
import { shortModelName } from "../../format";
import {
	caretOffsetInEditor,
	clearEditor,
	composerRefsFromText,
	focusEditorEnd,
	insertRefToken,
	rememberEditorCaret,
	insertTextAtCaret,
	makeComposerRef,
	makeConversationRef,
	makeLineRef,
	newComposerRefId,
	normalizeEmptyEditor,
	refIdsInEditor,
	refKey,
	removeRefTokenFromEditor,
	replaceEditorRange,
	restoreEditor,
	serializeEditor,
	type ComposerRef,
	type ComposerRefRange,
} from "./composer-refs";

ensureBuiltinComposerExtensions();

const SLASH_SOURCE_KEYS: Record<string, string> = {
	builtin: "chat.slash.source.builtin",
	prompt: "chat.slash.source.prompt",
	skill: "chat.slash.source.skill",
	plugin: "chat.slash.source.plugin",
	extension: "chat.slash.source.extension",
};

function slashSourceLabel(source: string): string {
	const key = SLASH_SOURCE_KEYS[source];
	return key ? t((key) as MessageKey) : source;
}

type ComposerMenuState =
	| {
			kind: "slash";
			start: number;
			end: number;
			query: string;
			items: SlashCommandDefinition[];
			index: number;
	  }
	| {
			kind: "at";
			start: number;
			end: number;
			query: string;
			items: MentionSuggestion[];
			index: number;
			loading: boolean;
	  };

function refsWithFreshIds(refs: readonly ComposerRef[]): ComposerRef[] {
	return cloneComposerRefs(refs).map((ref) => ({ ...ref, id: newComposerRefId() }));
}

const NON_TEXT_INPUT_TYPES: ReadonlySet<string> = new Set([
	"checkbox",
	"radio",
	"button",
	"submit",
	"reset",
	"file",
	"range",
	"color",
	"hidden",
	"image",
]);

function isTextEditingElement(el: HTMLElement | null): boolean {
	if (!el) return false;
	if (el.isContentEditable) return true;
	if (el.tagName === "TEXTAREA" || el.tagName === "SELECT") return true;
	if (el.tagName === "INPUT") return !NON_TEXT_INPUT_TYPES.has((el as HTMLInputElement).type);
	return Boolean(el.closest("[contenteditable='true']"));
}

function isSearchInputElement(el: HTMLElement | null): boolean {
	if (!el || el.tagName !== "INPUT") return false;
	const input = el as HTMLInputElement;
	return input.type === "search" || input.hasAttribute("data-search-input");
}

interface LiveTool {
	callId: string;
	name: string;
	args?: Record<string, unknown>;
	argsText: string;
	status: "preparing" | "running" | "done";
	output?: string;
	isError?: boolean;
	/** Timestamp (ms) when tool execution started — duration ticks until the tool ends. */
	startedAt?: number;
	/** Final execution duration once the tool finished. */
	durationMs?: number;
}

interface LiveState {
	tools: LiveTool[];
	/** Thinking timing for the current step (starts at first thinking delta, ends at first other activity). */
	thinkingStartedAt?: number;
	thinkingMs?: number;
	/** The step already streamed thinking text (the text itself lives in the live buffers). */
	hasThinking: boolean;
	/** The step already streamed answer text (drives capsule placement and the streaming answer tail). */
	hasText: boolean;
}

const EMPTY_LIVE: LiveState = { tools: [], hasThinking: false, hasText: false };

/** Transcript page size for a full (re)load, and for the cheap in-turn tail refresh. */
const ENTRY_PAGE_LIMIT = 80;
/**
 * In-turn silent refreshes (turn_start / turn_end) only need the tail the turn just produced: the older
 * entries stay loaded and are re-merged client-side. Trimming the page keeps a multi-step turn from
 * re-downloading the whole tail on every step, which matters on slow phone/FRP links.
 */
const LIVE_REFRESH_LIMIT = 24;

type PendingDelta =
	| { type: "text"; delta: string }
	| { type: "thinking"; delta: string; at: number }
	| { type: "tool"; callId: string; name: string; delta: string };

/** Mark the in-progress thinking phase as finished (records its duration once). */
function finalizeThinking(l: LiveState): LiveState {
	if (l.thinkingStartedAt === undefined || l.thinkingMs !== undefined) return l;
	return { ...l, thinkingMs: Math.max(0, Date.now() - l.thinkingStartedAt), thinkingStartedAt: undefined };
}

function toolSummary(args: Record<string, unknown> | undefined): string {
	if (!args) return "";
	const path =
		typeof args.path === "string"
			? args.path
			: typeof args.command === "string"
				? args.command
				: typeof args.pattern === "string"
					? args.pattern
					: "";
	if (path) return path;
	const json = JSON.stringify(args);
	return json === "{}" ? "" : json;
}

export function QuietFoldRow({
	item,
	style,
	expanded,
	onToggle,
	renderEntry,
}: {
	item: Extract<QuietDisplayItem, { kind: "fold" }>;
	style: QuietSettings["style"];
	expanded: boolean;
	onToggle: () => void;
	renderEntry: (entry: MessageEntryRef) => React.ReactNode;
}) {
	const { t } = useI18n();
	const summary = summarizeFold(item.entries);
	const label = t("chat.fold.hiddenCount", { count: summary.total });
	const actionText =
		summary.actions.length > 0
			? summary.actions.length <= 3
				? summary.actions.join(", ")
				: `${summary.actions.slice(0, 3).join(", ")} +${summary.actions.length - 3}`
			: summary.thinking > 0
				? t("chat.thinking.name")
				: "";
	const display = actionText ? `${label} · ${actionText}` : label;
	const chips: string[] = [];
	if (summary.thinking) chips.push(t("chat.fold.thinkingCount", { count: summary.thinking }));
	if (summary.tools) chips.push(t("chat.fold.toolsCount", { count: summary.tools }));
	if (summary.results) chips.push(t("chat.fold.resultsCount", { count: summary.results }));
	const title = chips.length > 0 ? `${display}（${chips.join(" · ")}）` : display;

	return (
		<>
			{style === "fold" ? (
				<button
					type="button"
					className={`quiet-fold-toggle${expanded ? " is-open" : ""}`}
					aria-expanded={expanded}
					title={title}
					onClick={onToggle}
				>
					<span className="quiet-summary">{display}</span>
					<Icon name="chevron-right" size={13} className="quiet-fold-chevron" />
				</button>
			) : (
				<div
					className="quiet-gap"
					role="button"
					tabIndex={0}
					aria-expanded={expanded}
					aria-label={title}
					title={title}
					onClick={onToggle}
					onKeyDown={(e) => {
						if (e.key === "Enter" || e.key === " ") {
							e.preventDefault();
							onToggle();
						}
					}}
				/>
			)}
			{expanded && <div className="turn-tools-trail">{item.entries.map(renderEntry)}</div>}
		</>
	);
}

export interface ChatViewProps {
	conversationId: string | null;
	workspace: Workspace | undefined;
	activeModel: string | null;
	models: MagpieModel[];
	onModelChange: (id: string) => void;
	thinking: ThinkingLevel;
	onThinkingChange: (level: ThinkingLevel) => void;
	recentModels?: readonly string[];
	onConversationMetaLoaded?: (id: string, meta: { model: string | null; thinkingLevel?: ThinkingLevel | null }) => void;
	display: DisplaySettings;
	magpie: MagpieStatus | null;
	onOpenMagpie: () => void;
	onOpenWorkspaces: () => void;
	onCreateConversation: (permission?: ConversationPermission) => Promise<Conversation>;
	onSelectConversation: (id: string) => void;
	onRefreshConversations: () => void;
	onForkEntry: (entryId: string) => void;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	onStreamingChange: (streaming: boolean) => void;
	/** A turn finished in this conversation (including a very fast one the sidebar poll never saw running). */
	onTurnEnd?: (conversationId: string) => void;
	/** "引用到对话" from the file list / file preview: insert a reference token (new id triggers the insert). */
	composerInsert?: { id: number; path: string; kind: "file" | "dir" | "lines" | "conversation"; label?: string; ranges?: ComposerRefRange[] } | null;
	/** Clicking a referenced file (tag or inline token) previews it in the right sidebar (same preview component). */
	onPreviewFile?: (path: string) => void;
	/** Jump from an `acp_start` / `acp_wait` tool detail to the matching ACP conversation viewer. */
	onOpenAcpTask?: (taskId: string) => void;
	/** Called after files were uploaded from the composer so the file tree can refresh. */
	onFilesUploaded?: () => void;
	/** Open a subagent as a normal conversation in the main area (no modal). */
	onViewSubagent?: (run: SubagentRun) => void;
	/** Push derived status-bar stats (context / speeds / cache hit rate) up to the app shell. */
	onStatsChange?: (stats: SessionStats) => void;
	/** `/new` slash command: return to a blank new conversation. */
	onNewConversation?: () => void;
}

export function ChatView({
	conversationId,
	workspace,
	activeModel,
	models,
	onModelChange,
	thinking,
	onThinkingChange,
	recentModels,
	onConversationMetaLoaded,
	display,
	magpie,
	onOpenMagpie,
	onOpenWorkspaces,
	onCreateConversation,
	onSelectConversation,
	onRefreshConversations,
	onForkEntry,
	notify,
	onStreamingChange,
	onTurnEnd,
	composerInsert,
	onPreviewFile,
	onOpenAcpTask,
	onFilesUploaded,
	onViewSubagent,
	onStatsChange,
	onNewConversation,
}: ChatViewProps) {
	const { t, locale } = useI18n();
	useEffect(() => {
		ensureBuiltinComposerExtensions();
	}, [locale]);
	const [detail, setDetail] = useState<ConversationDetail | null>(null);
	const [loading, setLoading] = useState(false);
	const [loadingEarlier, setLoadingEarlier] = useState(false);
	const loadingEarlierRef = useRef(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [streaming, setStreaming] = useState(false);
	const [permission, setPermissionState] = useState<ConversationPermission>("workspace");
	const [live, setLive] = useState<LiveState>(EMPTY_LIVE);
	const [turnError, setTurnError] = useState<string | null>(null);
	const [lastTurnAborted, setLastTurnAborted] = useState(false);
	const [continuingTurn, setContinuingTurn] = useState(false);
	/** Transient model failure (e.g. magpie gateway restarting): the failed step is being retried from scratch. */
	const [retryInfo, setRetryInfo] = useState<{ attempt: number; maxRetries: number; delayMs: number; errorMessage: string } | null>(null);
	/** Composer references: file/folder/future refs kept in sync with the inline tokens in the editor. */
	const [refs, setRefs] = useState<ComposerRef[]>([]);
	const [plainText, setPlainText] = useState("");
	const [sending, setSending] = useState(false);
	const [sendingModel, setSendingModel] = useState(false);
	const [uploading, setUploading] = useState(false);
	const [attachmentPreview, setAttachmentPreview] = useState<{ path: string; name?: string } | null>(null);
	const [expandedFolds, setExpandedFolds] = useState<Set<string>>(new Set());
	/** Pending `question` interaction for this conversation (answered via the card above the composer). */
	const [pendingInteraction, setPendingInteraction] = useState<InteractionView | null>(null);
	const [interactionBusy, setInteractionBusy] = useState(false);
	/** Subagent runs of this conversation tree (cards inside transcripts + live updates). */
	const [subagentRuns, setSubagentRuns] = useState<SubagentRun[]>([]);
	/** Undelivered inbox notices (background subagent completions / async link replies). */
	const [inbox, setInbox] = useState<InboxItem[]>([]);
	const [inboxBusy, setInboxBusy] = useState(false);
	/** Inbox notices are collapsed by default so long notification bodies never push the composer off-screen. */
	const [inboxOpen, setInboxOpen] = useState(false);
	const [expandedInboxId, setExpandedInboxId] = useState<string | null>(null);
	/** Task checklist written by `todo_write` (GET /api/conversations/:id/todos). */
	const [todos, setTodos] = useState<TodoItem[]>([]);
	/** User messages accepted while a turn is running (steer = injected into this turn, follow_up = next turn). */
	const [pendingUser, setPendingUser] = useState<PendingUserMessage[]>([]);
	const [pendingActionId, setPendingActionId] = useState<string | null>(null);
	/** Live first-token latency for the running model step (cleared once the persisted message timing arrives). */
	const [liveResponseMs, setLiveResponseMs] = useState<number | null>(null);
	/**
	 * Streamed characters of the in-flight step live outside React state: appending to these buffers only
	 * re-renders the leaves that show the text, never the whole chat view (see live-stream.ts).
	 */
	const liveAnswer = useMemo(() => new LiveTextBuffer(), []);
	const liveThinking = useMemo(() => new LiveTextBuffer(), []);
	const resetLive = useCallback(() => {
		liveAnswer.clear();
		liveThinking.clear();
		setLive(EMPTY_LIVE);
	}, [liveAnswer, liveThinking]);

	const currentIdRef = useRef<string | null>(conversationId);
	currentIdRef.current = conversationId;
	/** Toast helper for long-lived socket listeners (latest callback without resubscribing). */
	const notifyRef = useRef(notify);
	notifyRef.current = notify;
	const detailRef = useRef<ConversationDetail | null>(null);
	const stepStartedAtRef = useRef<number | null>(null);
	// Streaming deltas are buffered and applied once per animation frame instead of re-rendering per token.
	const pendingDeltasRef = useRef<PendingDelta[]>([]);
	const pendingDeltaOwnerRef = useRef<string | null>(null);
	const deltaRafRef = useRef<number | null>(null);
	const deferredFinalRef = useRef<(() => void) | null>(null);
	// Refs keep transcript-derived callbacks stable so memoized message rows don't re-render per token.
	const entriesRef = useRef<MessageEntryRef[]>([]);
	const streamingRef = useRef(streaming);
	streamingRef.current = streaming;
	const activeModelRef = useRef(activeModel);
	activeModelRef.current = activeModel;
	const thinkingRef = useRef(thinking);
	thinkingRef.current = thinking;
	const permissionRef = useRef(permission);
	permissionRef.current = permission;
	const onForkEntryRef = useRef(onForkEntry);
	onForkEntryRef.current = onForkEntry;
	const onConversationMetaLoadedRef = useRef(onConversationMetaLoaded);
	onConversationMetaLoadedRef.current = onConversationMetaLoaded;
	/** Last pending interaction that already played its sound (prevents duplicates if a pending event is re-delivered). */
	const lastSoundInteractionRef = useRef<string | null>(null);
	const {
		ref: scrollRef,
		contentRef: scrollContentRef,
		onScroll: handleChatScroll,
		jumpToBottom,
		following,
		captureAnchor,
		preserveAnchor,
		stopFollowing,
	} = useStickyScroll<HTMLDivElement>();
	const editorRef = useRef<HTMLDivElement>(null);
	const refsRef = useRef<ComposerRef[]>(refs);
	refsRef.current = refs;
	const fileInputRef = useRef<HTMLInputElement>(null);
	const [composerMenu, setComposerMenu] = useState<ComposerMenuState | null>(null);
	const [commandHelpOpen, setCommandHelpOpen] = useState(false);
	const isMobile = useIsMobile();
	const [plusSheetOpen, setPlusSheetOpen] = useState(false);
	const [plusAnchor, setPlusAnchor] = useState<{ left: number; bottom: number } | null>(null);

	useEffect(() => {
		if (!plusSheetOpen) return;
		const prev = document.body.style.overflow;
		if (isMobile) document.body.style.overflow = "hidden";
		const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPlusSheetOpen(false); };
		window.addEventListener("keydown", onKey);
		return () => { document.body.style.overflow = prev; window.removeEventListener("keydown", onKey); };
	}, [plusSheetOpen, isMobile]);
	const menuRequestRef = useRef(0);
	const menuTimerRef = useRef<number | null>(null);
	const historyIndexRef = useRef(-1);
	const historyDraftRef = useRef<{ text: string; refs: ComposerRef[] }>({ text: "", refs: [] });
	/** Workspace-scoped server history (loaded from /api/prompt-history; no browser storage). */
	const promptHistoryRef = useRef<PromptHistoryEntry[]>([]);
	const historySeqRef = useRef(0);
	const workspaceIdRef = useRef(workspace?.id);
	workspaceIdRef.current = workspace?.id;

	const closeComposerMenu = useCallback(() => {
		menuRequestRef.current += 1;
		if (menuTimerRef.current !== null) {
			window.clearTimeout(menuTimerRef.current);
			menuTimerRef.current = null;
		}
		setComposerMenu(null);
	}, []);

	/** Recompute `/` or `@` suggestions from serialized text + caret offset (slash only for whole-input token). */
	const refreshCompletions = useCallback(
		(text: string, caret: number) => {
			const trigger = detectComposerTrigger(text, caret);
			if (!trigger) {
				menuRequestRef.current += 1;
				if (menuTimerRef.current !== null) {
					window.clearTimeout(menuTimerRef.current);
					menuTimerRef.current = null;
				}
				setComposerMenu(null);
				return;
			}
			if (trigger.kind === "slash") {
				menuRequestRef.current += 1;
				if (menuTimerRef.current !== null) {
					window.clearTimeout(menuTimerRef.current);
					menuTimerRef.current = null;
				}
				const items = filterSlashCommands(listSlashCommands(), trigger.query);
				setComposerMenu(
					items.length > 0
						? { kind: "slash", start: trigger.start, end: trigger.end, query: trigger.query, items, index: 0 }
						: null,
				);
				return;
			}
			const req = ++menuRequestRef.current;
			if (menuTimerRef.current !== null) window.clearTimeout(menuTimerRef.current);
			setComposerMenu({
				kind: "at",
				start: trigger.start,
				end: trigger.end,
				query: trigger.query,
				items: [],
				index: 0,
				loading: true,
			});
			const run = async () => {
				const items = await searchMentions(trigger.query, { workspace });
				if (menuRequestRef.current !== req) return;
				setComposerMenu(
					items.length > 0
						? {
								kind: "at",
								start: trigger.start,
								end: trigger.end,
								query: trigger.query,
								items,
								index: 0,
								loading: false,
							}
						: null,
				);
			};
			if (!trigger.query) {
				void run();
			} else {
				menuTimerRef.current = window.setTimeout(() => {
					menuTimerRef.current = null;
					void run();
				}, 90);
			}
		},
		[workspace],
	);

	const applyComposerState = useCallback(
		(text: string, nextRefs: readonly ComposerRef[]) => {
			const editor = editorRef.current;
			if (!editor) return;
			const fresh = refsWithFreshIds(nextRefs);
			restoreEditor(editor, text, fresh);
			refsRef.current = fresh;
			setRefs(fresh);
			setPlainText(text);
			closeComposerMenu();
			focusEditorEnd(editor);
		},
		[closeComposerMenu],
	);

	const navigateHistory = useCallback(
		(direction: "older" | "newer", history: readonly PromptHistoryEntry[]): boolean => {
			if (direction === "older") {
				if (history.length === 0) return false;
				if (historyIndexRef.current === -1) {
					const editor = editorRef.current;
					if (!editor) return false;
					historyDraftRef.current = {
						text: serializeEditor(editor),
						refs: cloneComposerRefs(refsRef.current),
					};
					historyIndexRef.current = history.length - 1;
					const entry = history[historyIndexRef.current]!;
					applyComposerState(entry.text, entry.refs);
					return true;
				}
				if (historyIndexRef.current > 0) {
					historyIndexRef.current -= 1;
					const entry = history[historyIndexRef.current]!;
					applyComposerState(entry.text, entry.refs);
				} else {
					const editor = editorRef.current;
					if (editor) focusEditorEnd(editor);
				}
				return true;
			}
			if (historyIndexRef.current === -1) return false;
			const next = historyIndexRef.current + 1;
			if (next < history.length) {
				historyIndexRef.current = next;
				const entry = history[next]!;
				applyComposerState(entry.text, entry.refs);
				return true;
			}
			historyIndexRef.current = -1;
			const draft = historyDraftRef.current;
			applyComposerState(draft.text, draft.refs);
			return true;
		},
		[applyComposerState],
	);

	const restoreHistoryDraft = useCallback(() => {
		if (historyIndexRef.current === -1) return;
		historyIndexRef.current = -1;
		const draft = historyDraftRef.current;
		applyComposerState(draft.text, draft.refs);
	}, [applyComposerState]);

	// Load prompt history from the server whenever the active workspace changes.
	useEffect(() => {
		const workspaceId = workspace?.id;
		const seq = ++historySeqRef.current;
		let cancelled = false;
		promptHistoryRef.current = [];
		void fetchPromptHistory(workspaceId)
			.then((entries) => {
				if (cancelled || seq !== historySeqRef.current) return;
				if (workspaceIdRef.current !== workspaceId) return;
				promptHistoryRef.current = entries;
			})
			.catch(() => {
				// History is non-critical; an unreachable server leaves the list empty.
			});
		return () => {
			cancelled = true;
		};
	}, [workspace?.id]);

	// 把当前工作区的技能注册成 `/技能名` 斜杠命令；停用的技能也在内（停用只是不进提示词清单）。
	useEffect(() => {
		const workspaceId = workspace?.id;
		let cancelled = false;
		let dispose: (() => void) | undefined;
		void fetchWorkspaceSkills(workspaceId)
			.then((skills) => {
				if (cancelled) return;
				dispose = registerSkillCommands(skills);
			})
			.catch(() => {
				// Skills are optional; an unreachable server just leaves the `/` menu without them.
			});
		return () => {
			cancelled = true;
			dispose?.();
		};
	}, [workspace?.id]);

	/** Persist one submitted entry (text + references) on the server and refresh the cached list. */
	const recordHistory = useCallback(
		(text: string, refs: readonly ComposerRef[]) => {
			const workspaceId = workspace?.id;
			const seq = ++historySeqRef.current;
			void recordPromptHistory(workspaceId, text, refs)
				.then((entries) => {
					if (seq !== historySeqRef.current) return;
					if (workspaceIdRef.current !== workspaceId) return;
					promptHistoryRef.current = entries;
				})
				.catch(() => {
					// Next workspace switch / page load will re-fetch from the server.
				});
		},
		[workspace?.id],
	);

	useEffect(() => {
		historyIndexRef.current = -1;
		historyDraftRef.current = { text: "", refs: [] };
		closeComposerMenu();
	}, [conversationId, workspace?.id, closeComposerMenu]);

	useEffect(
		() => () => {
			if (menuTimerRef.current !== null) window.clearTimeout(menuTimerRef.current);
			menuRequestRef.current += 1;
		},
		[],
	);

	/** Read the editor DOM back: tokens removed in the editor drop their tags; text drives the send button. */
	const syncEditor = useCallback(() => {
		const editor = editorRef.current;
		if (!editor) return;
		normalizeEmptyEditor(editor);
		const ids = refIdsInEditor(editor);
		setRefs((prev) => {
			const next = prev.filter((ref) => ids.has(ref.id));
			return next.length === prev.length ? prev : next;
		});
		const text = serializeEditor(editor);
		setPlainText(text);
		historyIndexRef.current = -1;
		refreshCompletions(text, caretOffsetInEditor(editor) ?? text.length);
	}, [refreshCompletions]);

	// Page-level type-to-focus-chat: when the main chat view is active and no modal/menu is open,
	// printable keys focus the chat composer and insert there (including from main-page search boxes);
	// Up/Down focus the composer and cycle history when no editable control is focused.
	useEffect(() => {
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.defaultPrevented) return;
			const editor = editorRef.current;
			if (!editor) return;
			const chatRoot = editor.closest(".chat") as HTMLElement | null;
			if (!chatRoot || chatRoot.offsetParent === null) return;
			if (document.querySelector(".modal-backdrop, [role='dialog'], .dropdown-menu, .context-menu")) return;
			const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
			const action = resolveComposerCapture({
				editable: isTextEditingElement(active),
				searchInput: isSearchInputElement(active),
				interactive: Boolean(active?.closest("button, a, summary, [role='button'], [role='tab']")),
				key: event.key,
				ctrlKey: event.ctrlKey,
				metaKey: event.metaKey,
				altKey: event.altKey,
				shiftKey: event.shiftKey,
				composing:
					event.isComposing ||
					event.keyCode === 229 ||
					event.key === "Process" ||
					event.key === "Unidentified",
			});
			if (!action) return;
			if (action === "focus") {
				// IME start key: move focus before composition begins, but keep the default action untouched
				// so the IME can start Chinese/Japanese composition inside the composer.
				if (document.activeElement !== editor) {
					editor.focus();
					focusEditorEnd(editor);
				}
				return;
			}
			if (action === "insert") {
				event.preventDefault();
				insertTextAtCaret(editor, event.key);
				syncEditor();
				return;
			}
			event.preventDefault();
			if (action === "history-older") {
				if (!navigateHistory("older", promptHistoryRef.current)) focusEditorEnd(editor);
			} else if (!navigateHistory("newer", promptHistoryRef.current)) {
				focusEditorEnd(editor);
			}
		};
		window.addEventListener("keydown", onKeyDown, true);
		return () => window.removeEventListener("keydown", onKeyDown, true);
	}, [navigateHistory, syncEditor]);

	/** Insert reference tokens at the composer caret as atomic inline units (dedupe by kind + path + line ranges). */
	const insertComposerRefs = useCallback(
		(items: ComposerRef[]) => {
			const editor = editorRef.current;
			if (!editor) return;
			const added: ComposerRef[] = [];
			for (const ref of items) {
				const key = refKey(ref);
				if (refsRef.current.some((r) => refKey(r) === key)) continue;
				if (added.some((r) => refKey(r) === key)) continue;
				if (insertRefToken(editor, ref)) added.push(ref);
			}
			if (added.length > 0) {
				refsRef.current = [...refsRef.current, ...added];
				setRefs(refsRef.current);
				setPlainText(serializeEditor(editor));
			}
			closeComposerMenu();
		},
		[closeComposerMenu],
	);

	/** Remove a reference as one whole unit (tag × or inline token deletion both land here). */
	const removeComposerRef = useCallback(
		(id: string) => {
			const editor = editorRef.current;
			if (editor) {
				removeRefTokenFromEditor(editor, id);
				syncEditor();
				editor.focus();
			}
			setRefs((prev) => prev.filter((ref) => ref.id !== id));
		},
		[syncEditor],
	);

	const previewComposerRef = useCallback(
		(ref: ComposerRef) => {
			if (workspace && isImageAttachmentPath(ref.path)) {
				setAttachmentPreview({ path: ref.path, name: ref.label });
				return;
			}
			if (ref.kind === "file" || ref.kind === "lines") onPreviewFile?.(ref.path);
		},
		[onPreviewFile, workspace],
	);

	/** Accept a `/` command or `@` suggestion from the composer menu at `index` (defaults to active row). */
	const acceptComposerMenu = (itemIndex?: number) => {
		const menu = composerMenu;
		const editor = editorRef.current;
		if (!menu || !editor) return;
		const index = itemIndex ?? menu.index;
		if (menu.kind === "slash") {
			const command = menu.items[index];
			if (!command) return;
			clearEditor(editor);
			insertTextAtCaret(editor, `/${command.name} `);
			refsRef.current = [];
			setRefs([]);
			setPlainText(serializeEditor(editor));
			closeComposerMenu();
			historyIndexRef.current = -1;
			return;
		}
		const suggestion = menu.items[index];
		if (!suggestion) return;
		if (suggestion.ref) {
			const ref = suggestion.ref;
			const ok = replaceEditorRange(editor, menu.start, menu.end, { ref });
			if (!ok) {
				closeComposerMenu();
				return;
			}
			refsRef.current = [...refsRef.current, ref];
			setRefs(refsRef.current);
			setPlainText(serializeEditor(editor));
		} else {
			const ok = replaceEditorRange(editor, menu.start, menu.end, {
				text: suggestion.text ?? `@${suggestion.title} `,
			});
			if (!ok) {
				closeComposerMenu();
				return;
			}
			setPlainText(serializeEditor(editor));
		}
		closeComposerMenu();
		historyIndexRef.current = -1;
	};

	// "引用到对话" from the file list / preview: insert an atomic reference token and focus the composer.
	useEffect(() => {
		if (!composerInsert) return;
		const ref =
			composerInsert.kind === "conversation"
				? makeConversationRef(composerInsert.path.slice("conv:".length), composerInsert.label)
				: composerInsert.kind === "lines"
				? makeLineRef(composerInsert.path, composerInsert.ranges ?? [])
				: makeComposerRef(composerInsert.path, composerInsert.kind);
		if (ref) insertComposerRefs([ref]);
	}, [composerInsert, insertComposerRefs]);

	/** Upload files/images into the workspace (`.app/uploads/`) and insert them as reference tokens. */
	const uploadComposerFiles = async (files: File[]): Promise<boolean> => {
		if (!workspace) {
			notify(t("chat.upload.openWorkspaceFirst"), "error");
			return false;
		}
		if (files.length === 0) return false;
		setUploading(true);
		const { refs: uploadedRefs, failures } = await uploadFilesToWorkspace(workspace, files);
		setUploading(false);
		if (uploadedRefs.length > 0) {
			insertComposerRefs(uploadedRefs);
			onFilesUploaded?.();
			notify(t("chat.upload.uploaded", { count: uploadedRefs.length }), "ok");
		}
		if (failures.length > 0) notify(t("chat.upload.failed", { errors: failures.join(locale.startsWith("zh") ? "；" : "; ") }), "error");
		return uploadedRefs.length > 0;
	};

	/** "编辑并重问" attachment upload: same `.app/uploads/` flow, returned as references for the edit box. */
	const uploadEditFiles = useCallback(
		async (files: File[]): Promise<ComposerRef[]> => {
			const { refs: uploaded, failures } = await uploadFilesToWorkspace(workspace, files);
			if (uploaded.length > 0) {
				onFilesUploaded?.();
				notify(t("chat.upload.uploaded", { count: uploaded.length }), "ok");
			}
			if (failures.length > 0) notify(t("chat.upload.failed", { errors: failures.join(locale.startsWith("zh") ? "；" : "; ") }), "error");
			return uploaded;
		},
		[workspace, notify, onFilesUploaded, t, locale],
	);

	/** Paste: files/images are uploaded into `.app/uploads/` as reference tokens; plain text is inserted at caret. */
	const handleEditorPaste = (event: React.ClipboardEvent<HTMLDivElement>) => {
		const files = Array.from(event.clipboardData?.files ?? []);
		if (files.length > 0) {
			event.preventDefault();
			void uploadComposerFiles(files);
			return;
		}
		const text = event.clipboardData?.getData("text/plain") ?? "";
		event.preventDefault();
		const editor = editorRef.current;
		if (editor && text) {
			insertTextAtCaret(editor, text);
			syncEditor();
		}
	};

	/** Single click on an inline reference token previews it (files use the same preview component as the file list). */
	const handleEditorClick = (event: React.MouseEvent<HTMLDivElement>) => {
		const token = (event.target as HTMLElement).closest?.(".ref-token") as HTMLElement | null;
		if (token) {
			const ref = refsRef.current.find((r) => r.id === token.dataset.refId);
			closeComposerMenu();
			if (ref) previewComposerRef(ref);
			return;
		}
		// Clicking plain text can land on an existing `@…`/`/…` token: refresh after the selection settles.
		window.requestAnimationFrame(() => {
			const editor = editorRef.current;
			if (!editor) return;
			const text = serializeEditor(editor);
			refreshCompletions(text, caretOffsetInEditor(editor) ?? text.length);
		});
	};

	useEffect(() => {
		onStreamingChange(streaming);
	}, [streaming, onStreamingChange]);

	const refreshDetail = useCallback(async (id: string, silent = false, syncRunning = false, limit?: number) => {
		if (!silent) setLoading(true);
		setLoadError(null);
		try {
			// Metadata + the latest page only: the server paginates transcript entries by seq, so opening a
			// very long conversation never downloads the whole history.
			const [meta, page] = await Promise.all([
				api.get<ConversationDetail>(`/api/conversations/${id}`),
				api.get<ConversationEntriesPage>(`/api/conversations/${id}/entries?limit=${limit ?? ENTRY_PAGE_LIMIT}`),
			]);
			if (currentIdRef.current !== id) return;
			onConversationMetaLoadedRef.current?.(meta.id, { model: meta.model ?? null, thinkingLevel: meta.thinkingLevel ?? null });
			setDetail((prev) => {
				const base: ConversationDetail = {
					...meta,
					messages: [],
					entries: page.entries,
					compactions: page.compactions ?? [],
					preview: page.preview ?? meta.preview,
					messageCount: page.messageCount,
					hasEarlier: page.hasEarlier,
					nextBeforeSeq: page.nextBeforeSeq,
					totalEntries: page.totalEntries,
					leafId: page.leafId,
					stats: page.stats ?? meta.stats ?? null,
				};
				if (!prev || prev.id !== id || !silent) return base;
				const merged = mergeLatestEntries(prev.entries, page.entries);
				const serverCount = loadedServerCount(merged);
				const hasEarlier = serverCount < page.totalEntries;
				return {
					...base,
					entries: merged,
					compactions: mergeCompactionMarks(prev.compactions ?? [], page.compactions ?? []),
					hasEarlier,
					nextBeforeSeq: hasEarlier ? (earliestLoadedSeq(merged) ?? page.nextBeforeSeq) : null,
				};
			});
			// Server truth for the running flag: used on initial load and WS reconnect so a turn that
			// started elsewhere (or before a refresh) still exposes the stop button and steer/queue send.
			if (syncRunning) {
				if (meta.running !== undefined) setStreaming(meta.running);
				setLastTurnAborted(Boolean(meta.interruptedTurn));
				setPermissionState(meta.permission ?? "workspace");
			}
		} catch (err) {
			if (currentIdRef.current !== id) return;
			setLoadError(errorText(err));
		} finally {
			if (currentIdRef.current === id) setLoading(false);
		}
	}, []);

	const loadEarlier = useCallback(async () => {
		const cid = currentIdRef.current;
		if (!cid || loadingEarlierRef.current) return;
		const cursor = detailRef.current?.nextBeforeSeq;
		if (cursor === null || cursor === undefined) return;
		loadingEarlierRef.current = true;
		setLoadingEarlier(true);
		try {
			const page = await api.get<ConversationEntriesPage>(`/api/conversations/${cid}/entries?limit=80&beforeSeq=${cursor}`);
			if (currentIdRef.current !== cid) return;
			// Loading history is an explicit "read older" action: never let sticky-bottom re-pin to the
			// bottom, and anchor the currently visible DOM node so prepending cannot move what's on screen.
			stopFollowing();
			captureAnchor();
			setDetail((d) =>
				d && d.id === cid
					? {
							...d,
							entries: mergeEarlierEntries(page.entries, d.entries),
							compactions: mergeCompactionMarks(d.compactions ?? [], page.compactions ?? []),
							hasEarlier: page.hasEarlier,
							nextBeforeSeq: page.nextBeforeSeq,
							totalEntries: page.totalEntries,
							messageCount: page.messageCount,
							preview: page.preview ?? d.preview,
							stats: page.stats ?? d.stats,
						}
					: d,
			);
		} catch (err) {
			notify(t("chat.loadEarlierFailed", { error: errorText(err) }), "error");
		} finally {
			loadingEarlierRef.current = false;
			setLoadingEarlier(false);
		}
	}, [captureAnchor, notify, stopFollowing, t]);

	const refreshPendingInteraction = useCallback(async (id: string) => {
		try {
			const data = await api.get<InteractionView | null>(`/api/conversations/${id}/pending-interaction`);
			if (currentIdRef.current !== id) return;
			setPendingInteraction(data && data.status === "pending" ? data : null);
		} catch {
			// Non-critical.
		}
	}, []);

	const refreshSubagents = useCallback(async (id: string) => {
		try {
			const data = await api.get<SubagentRun[]>(`/api/conversations/${id}/subagents`);
			if (currentIdRef.current !== id) return;
			setSubagentRuns(data);
		} catch {
			// Non-critical.
		}
	}, []);

	const refreshInbox = useCallback(async (id: string) => {
		try {
			const data = await api.get<InboxItem[]>(`/api/conversations/${id}/inbox`);
			if (currentIdRef.current !== id) return;
			setInbox(data);
		} catch {
			// Non-critical.
		}
	}, []);

	const refreshTodos = useCallback(async (id: string) => {
		try {
			const data = await api.get<TodoItem[]>(`/api/conversations/${id}/todos`);
			if (currentIdRef.current !== id) return;
			setTodos(data);
		} catch {
			// Non-critical.
		}
	}, []);

	const clearTodos = useCallback(async () => {
		const id = currentIdRef.current;
		if (!id) return;
		const data = await api.del<TodoItem[]>(`/api/conversations/${id}/todos`);
		if (currentIdRef.current !== id) return;
		setTodos(Array.isArray(data) ? data : []);
	}, []);

	const refreshQueue = useCallback(async (id: string) => {
		try {
			const data = await api.get<PendingUserMessage[]>(`/api/conversations/${id}/queue`);
			if (currentIdRef.current !== id) return;
			setPendingUser(data);
		} catch {
			// Non-critical.
		}
	}, []);

	// Load when the active conversation changes.
	useEffect(() => {
		if (deltaRafRef.current !== null) {
			window.cancelAnimationFrame(deltaRafRef.current);
			deltaRafRef.current = null;
		}
		pendingDeltasRef.current = [];
		pendingDeltaOwnerRef.current = null;
		loadingEarlierRef.current = false;
		setLoadingEarlier(false);
		setDetail(null);
		resetLive();
		setTurnError(null);
		setLastTurnAborted(false);
		setContinuingTurn(false);
		setRetryInfo(null);
		setStreaming(false);
		setPermissionState("workspace");
		setLoadError(null);
		setExpandedFolds(new Set());
		setPendingInteraction(null);
		setSubagentRuns([]);
		setInbox([]);
		setInboxOpen(false);
		setExpandedInboxId(null);
		setTodos([]);
		setPendingUser([]);
		setLiveResponseMs(null);
		stepStartedAtRef.current = null;
		if (conversationId) {
			void refreshDetail(conversationId, false, true);
			void refreshPendingInteraction(conversationId);
			void refreshSubagents(conversationId);
			void refreshInbox(conversationId);
			void refreshTodos(conversationId);
			void refreshQueue(conversationId);
		}
	}, [conversationId, refreshDetail, refreshPendingInteraction, refreshSubagents, refreshInbox, refreshTodos, refreshQueue]);

	// After the WebSocket reconnects we may have missed the start/end of a turn: resync from the server.
	useEffect(() => {
		return socket.onStatus((connected) => {
			if (connected && currentIdRef.current) void refreshDetail(currentIdRef.current, true, true);
		});
	}, [refreshDetail]);

	// Live events for the current conversation.
	useEffect(() => {
		const noteFirstOutput = () => {
			const startedAt = stepStartedAtRef.current;
			if (startedAt === null) return;
			stepStartedAtRef.current = null;
			setLiveResponseMs(Math.max(0, Date.now() - startedAt));
		};
		let lastDrainAt = 0;
		const pacer = new SmoothPacer();
		const applyDeltas = (queue: PendingDelta[]) => {
			if (queue.length === 0) return;
			// Streamed characters go straight into the live buffers (subscribed to by the streaming leaves);
			// only structural facts (tools, "text/thinking started") go through React state, and the updater
			// returns the identical state object when nothing structural changed → no chat-view re-render.
			let textDelta = "";
			let thinkingDelta = "";
			let thinkingAt: number | undefined;
			const toolsDelta: PendingDelta[] = [];
			for (const item of queue) {
				if (item.type === "text") textDelta += item.delta;
				else if (item.type === "thinking") {
					thinkingDelta += item.delta;
					if (thinkingAt === undefined) thinkingAt = item.at;
				} else toolsDelta.push(item);
			}
			if (thinkingDelta) liveThinking.append(thinkingDelta);
			if (textDelta) liveAnswer.append(textDelta);
			const queueTools = toolsDelta;
			setLive((l) => {
				let next = l;
				if (thinkingDelta && !l.hasThinking) {
					next = { ...next, hasThinking: true, thinkingStartedAt: l.thinkingStartedAt ?? thinkingAt ?? Date.now() };
				}
				if (textDelta) {
					if (!next.hasText) next = { ...next, hasText: true };
					if (next.thinkingStartedAt !== undefined) next = finalizeThinking(next);
				}
				if (queueTools.length > 0) {
					next = finalizeThinking(next);
					const tools = [...next.tools];
					for (const item of queueTools) {
						if (item.type !== "tool") continue;
						const idx = tools.findIndex((t) => t.callId === item.callId);
						if (idx >= 0) {
							tools[idx] = {
								...tools[idx]!,
								name: item.name || tools[idx]!.name,
								argsText: tools[idx]!.argsText + item.delta,
							};
						} else {
							tools.push({ callId: item.callId, name: item.name, argsText: item.delta, status: "preparing" });
						}
					}
					next = { ...next, tools };
				}
				return next;
			});
		};
		const flushDeltas = () => {
			if (deltaRafRef.current !== null) {
				window.cancelAnimationFrame(deltaRafRef.current);
				deltaRafRef.current = null;
			}
			const queue = pendingDeltasRef.current;
			const owner = pendingDeltaOwnerRef.current;
			pendingDeltasRef.current = [];
			pendingDeltaOwnerRef.current = null;
			if (owner !== currentIdRef.current) return;
			applyDeltas(queue);
			// A deferred persisted-message / turn_end commit rides on the pacer finishing its drain. When a
			// structural event (tool_exec_start, turn_start, ...) flushes the queue directly there is no drain
			// left to run it, and it would stay stranded until some later delta — at which point it would
			// reset the live buffers of a step that has already begun, making the finished reply vanish and
			// reappear a beat later. Commit here instead, in the same batch as the flushed text.
			const finish = deferredFinalRef.current;
			if (finish) {
				deferredFinalRef.current = null;
				finish();
			}
		};
		// Adaptive jitter buffer: release buffered deltas smoothly in rAF frames, accelerating when bursty.
		const drainSmoothly = (now: number) => {
			deltaRafRef.current = null;
			const owner = pendingDeltaOwnerRef.current;
			if (owner !== currentIdRef.current) {
				pendingDeltasRef.current = [];
				pendingDeltaOwnerRef.current = null;
				return;
			}
			const dt = lastDrainAt ? now - lastDrainAt : 16.67;
			lastDrainAt = now;
			// Both thinking and answer text share the backlog budget so long reasoning bursts catch up smoothly.
			let backlog = 0;
			for (const d of pendingDeltasRef.current) backlog += d.delta.length;
			const budget = pacer.step(dt, backlog, now);
			const { batch, rest } = takeDeltaSlice(pendingDeltasRef.current, budget);
			pendingDeltasRef.current = rest;
			if (rest.length === 0) pendingDeltaOwnerRef.current = null;
			applyDeltas(batch);
			if (rest.length > 0 && deltaRafRef.current === null) {
				deltaRafRef.current = window.requestAnimationFrame(drainSmoothly);
			} else if (rest.length === 0 && deferredFinalRef.current) {
				// Tail buffer fully played out: now commit the persisted assistant message / turn_end cleanly.
				const finish = deferredFinalRef.current;
				deferredFinalRef.current = null;
				finish();
			}
		};
		const scheduleFlush = () => {
			if (deltaRafRef.current !== null) return;
			deltaRafRef.current = window.requestAnimationFrame(drainSmoothly);
		};
		const enqueueDelta = (event: ChatEvent, item: PendingDelta) => {
			if (pendingDeltasRef.current.length === 0) pendingDeltaOwnerRef.current = event.conversationId;
			pendingDeltasRef.current.push(item);
			pacer.recordArrival(item.delta.length, performance.now());
			scheduleFlush();
		};
		const handle = (event: ChatEvent) => {
			if (event.conversationId !== currentIdRef.current) return;
			const payload: ChatEventPayload = event;
			// Live turn output/tool events also imply the turn is running, even if its turn_start was
			// missed (opened mid-turn, page refresh or socket reconnect).
			switch (payload.type) {
				case "turn_start":
				case "text_delta":
				case "thinking_delta":
				case "tool_call_delta":
				case "tool_exec_start":
				case "tool_exec_end":
				case "assistant_message":
				case "model_retry":
					setStreaming(true);
					break;
			}
			if (payload.type === "text_delta") {
				noteFirstOutput();
				setRetryInfo(null);
				enqueueDelta(event, { type: "text", delta: payload.delta });
				return;
			}
			if (payload.type === "thinking_delta") {
				noteFirstOutput();
				setRetryInfo(null);
				enqueueDelta(event, { type: "thinking", delta: payload.delta, at: Date.now() });
				return;
			}
			if (payload.type === "tool_call_delta") {
				noteFirstOutput();
				setRetryInfo(null);
				enqueueDelta(event, { type: "tool", callId: payload.callId, name: payload.name, delta: payload.delta });
				return;
			}
			// Structural events must see all deltas that arrived before them in the same order.
			flushDeltas();
			switch (payload.type) {
				case "queue_updated":
					setPendingUser(payload.items);
					break;
				case "todos_updated":
					setTodos(payload.todos);
					break;
				case "turn_start":
					setLastTurnAborted(false);
					setContinuingTurn(false);
					// A new step starts after the previous assistant/tool entries are committed: refresh from the transcript.
					// Live tool state is an overlay on those entries (not a second copy), so it can simply stay until the next
					// assistant message resets live state — no flash of a stale/duplicate pill while the fetch is in flight.
					setRetryInfo(null);
					stepStartedAtRef.current = Date.now();
					setLiveResponseMs(null);
					if (payload.step === 1) {
						resetLive();
						setTurnError(null);
					}
					void refreshDetail(event.conversationId, true, false, LIVE_REFRESH_LIMIT);
					break;
				case "tool_exec_start":
					setLive((l) => {
						const next = finalizeThinking(l);
						const tools = [...next.tools];
						const idx = tools.findIndex((t) => t.callId === payload.callId);
						const startedAt = Date.now();
						if (idx >= 0) tools[idx] = { ...tools[idx]!, name: payload.name, args: payload.args, status: "running", startedAt };
						else tools.push({ callId: payload.callId, name: payload.name, args: payload.args, argsText: "", status: "running", startedAt });
						return { ...next, tools };
					});
					break;
				case "tool_exec_end":
					setLive((l) => {
						const output = payload.content
							.map((b) => (b.type === "text" ? b.text : ""))
							.filter(Boolean)
							.join("\n");
						const tools = [...l.tools];
						const idx = tools.findIndex((t) => t.callId === payload.callId);
						const prev = idx >= 0 ? tools[idx] : undefined;
						const durationMs = prev?.startedAt !== undefined ? Math.max(0, Date.now() - prev.startedAt) : undefined;
						if (idx >= 0) {
							tools[idx] = {
								...tools[idx]!,
								name: payload.name,
								status: "done",
								output,
								isError: payload.isError,
								...(durationMs !== undefined ? { durationMs } : {}),
							};
						} else {
							tools.push({
								callId: payload.callId,
								name: payload.name,
								argsText: "",
								status: "done",
								output,
								isError: payload.isError,
								...(durationMs !== undefined ? { durationMs } : {}),
							});
						}
						return { ...l, tools };
					});
					if (payload.name === "todo_write" && currentIdRef.current) void refreshTodos(currentIdRef.current);
					break;
				case "model_retry":
					// The interrupted step is discarded and re-requested: clear its partial live output and show the retry state.
					stepStartedAtRef.current = Date.now() + Math.max(0, payload.delayMs);
					setLiveResponseMs(null);
					setRetryInfo({
						attempt: payload.attempt,
						maxRetries: payload.maxRetries,
						delayMs: payload.delayMs,
						errorMessage: payload.errorMessage,
					});
					resetLive();
					setStreaming(true);
					setTurnError(null);
					break;
				case "assistant_message": {
					const message: ChatMessage = payload.message;
					stepStartedAtRef.current = null;
					setLiveResponseMs(null);
					const commitMessage = () => {
						deferredFinalRef.current = null;
						flushDeltas();
						setDetail((d) =>
							d
								? {
										...d,
										entries: [...d.entries, { id: `live-${Date.now()}-${d.entries.length}`, message }],
									}
								: d,
						);
						resetLive();
						setRetryInfo(null);
					};
					// If text is still buffered for smooth playback, let the pacer drain it briskly (~0.3s)
					// before swapping in the persisted message — avoids a sudden dump of trailing paragraphs.
					if (pendingDeltasRef.current.some((d) => d.type === "text" || d.type === "thinking")) {
						deferredFinalRef.current = commitMessage;
						let backlog = 0;
						for (const d of pendingDeltasRef.current) backlog += d.delta.length;
						pacer.beginDrain(backlog, performance.now());
						scheduleFlush();
					} else {
						commitMessage();
					}
					break;
				}
				case "context_compacted":
					// The compaction node is already persisted in the transcript: refresh so the divider appears.
					void refreshDetail(event.conversationId, true, false, LIVE_REFRESH_LIMIT);
					break;
				case "turn_end": {
					setContinuingTurn(false);
					const eventId = soundEventForTurnEnd(payload);
					playSoundEvent(eventId);
					void notifyEvent(eventId);
					stepStartedAtRef.current = null;
					setLiveResponseMs(null);
					const commitTurnEnd = () => {
						deferredFinalRef.current = null;
						flushDeltas();
						setLastTurnAborted(Boolean(payload.aborted || payload.error));
						setStreaming(false);
						setRetryInfo(null);
						resetLive();
						if (payload.error) setTurnError(payload.error);
						const id = event.conversationId;
						void refreshDetail(id, true, false, LIVE_REFRESH_LIMIT);
						void refreshPendingInteraction(id);
						void refreshSubagents(id);
						void refreshInbox(id);
						void refreshTodos(id);
						void refreshQueue(id);
						onTurnEnd?.(id);
						onRefreshConversations();
					};
					if (!payload.error && !payload.aborted && (pendingDeltasRef.current.length > 0 || deferredFinalRef.current)) {
						// Chain after any deferred assistant_message commit so trailing text finishes playing first.
						const prevFinish = deferredFinalRef.current;
						deferredFinalRef.current = () => {
							if (prevFinish) prevFinish();
							commitTurnEnd();
						};
						let backlog = 0;
						for (const d of pendingDeltasRef.current) backlog += d.delta.length;
						pacer.beginDrain(backlog, performance.now());
						scheduleFlush();
					} else {
						commitTurnEnd();
					}
					break;
				}
			}
		};
		const off = socket.onEvent((event) => {
			if (event.channel === "chat") {
				handle(event);
			} else if (event.channel === "interaction") {
				if (event.conversationId !== currentIdRef.current) return;
				const interaction = event.interaction;
				setPendingInteraction(interaction.status === "pending" ? interaction : null);
				if (interaction.status === "pending") {
					const key = `${event.conversationId}:${interaction.id}`;
					if (lastSoundInteractionRef.current !== key) {
						lastSoundInteractionRef.current = key;
						const eventId = interaction.kind === "approval" ? "approval" : "question";
						playSoundEvent(eventId);
						void notifyEvent(eventId);
					}
				} else if (!isLocalInteractionAnswer(interaction.id)) {
					// Another device (or another window) answered/settled it — say so instead of silently closing.
					notifyRef.current(resolvedElsewhereNotice(interaction), "info");
				}
			} else if (event.channel === "subagent") {
				if (event.parentConversationId !== currentIdRef.current) return;
				const run = event.subagent;
				setSubagentRuns((prev) => {
					const idx = prev.findIndex((item) => item.id === run.id);
					if (idx >= 0) {
						const next = [...prev];
						next[idx] = run;
						return next;
					}
					return [...prev, run];
				});
			} else if (event.channel === "links") {
				if (event.conversationId !== currentIdRef.current) return;
				void refreshInbox(event.conversationId);
			}
		});
		return () => {
			off();
			deferredFinalRef.current = null;
			if (deltaRafRef.current !== null) {
				window.cancelAnimationFrame(deltaRafRef.current);
				deltaRafRef.current = null;
			}
			pendingDeltasRef.current = [];
			pendingDeltaOwnerRef.current = null;
		};
	}, [refreshDetail, refreshPendingInteraction, refreshSubagents, refreshInbox, refreshTodos, refreshQueue, onRefreshConversations, onTurnEnd]);

	const entries = useMemo<MessageEntryRef[]>(() => detail?.entries ?? [], [detail]);
	entriesRef.current = entries;
	detailRef.current = detail;
	const contextWindow = useMemo(() => {
		const modelId = activeModel ?? detail?.model ?? null;
		if (!modelId) return null;
		return models.find((model) => model.id === modelId)?.contextWindow ?? null;
	}, [activeModel, detail?.model, models]);
	const serverStats = detail?.stats;
	const baseStats = useMemo<SessionStats>(() => {
		if (serverStats) {
			return {
				contextTokens: serverStats.contextTokens,
				contextWindow,
				responseMs: serverStats.responseMs,
				replyTokensPerSec: serverStats.replyTokensPerSec,
				cacheHitRate: serverStats.cacheHitRate,
				promptTokens: serverStats.promptTokens,
				cacheReadTokens: serverStats.cacheReadTokens,
				totalInputTokens: serverStats.totalInputTokens,
				totalOutputTokens: serverStats.totalOutputTokens,
				totalCacheWriteTokens: serverStats.totalCacheWriteTokens,
				totalCostUSD: serverStats.totalCostUSD,
				hasUsage: serverStats.hasUsage,
			};
		}
		return deriveSessionStats(entries.map((entry) => entry.message), contextWindow);
	}, [serverStats, contextWindow, entries]);
	// Prepend/merge DOM updates: restore the captured visible anchor before paint (async image/rich-block
	// height changes are also handled by the ResizeObserver inside useStickyScroll).
	useLayoutEffect(() => {
		preserveAnchor();
	}, [detail?.entries, preserveAnchor]);
	const sessionStats = useMemo<SessionStats>(
		() => (liveResponseMs === null ? baseStats : { ...baseStats, responseMs: liveResponseMs }),
		[baseStats, liveResponseMs],
	);
	useEffect(() => {
		onStatsChange?.(sessionStats);
	}, [sessionStats, onStatsChange]);
	const mode = display.mode;
	const quietEnabled = mode === "quiet";
	const quiet: QuietSettings = toQuietSettings(display);
	const messageDisplay: MessageDisplay = mode === "normal" ? "normal" : "capsule";

	// Tool results by callId: capsule pills show ✓/✗ and expand to the output themselves.
	const toolResults = useMemo(() => {
		const map = new Map<string, ToolResultMessage>();
		for (const entry of entries) {
			if (entry.message.role === "tool_result") map.set(entry.message.callId, entry.message);
		}
		return map;
	}, [entries]);

	// Persisted call durations: tool result timestamp minus the assistant message timestamp (set when the
	// stream finished, right before tools started executing). Parallel calls in one step share the batch time.
	const toolDurations = useMemo(() => {
		const map = new Map<string, number>();
		for (let i = 0; i < entries.length; i++) {
			const msg = entries[i]!.message;
			if (msg.role !== "assistant") continue;
			const calls = msg.content.filter((b): b is Extract<ContentBlock, { type: "tool_call" }> => b.type === "tool_call");
			if (calls.length === 0) continue;
			for (const call of calls) {
				for (let j = i + 1; j < entries.length; j++) {
					const next = entries[j]!.message;
					if (next.role === "assistant" || next.role === "user") break;
					if (next.role === "tool_result" && next.callId === call.callId) {
						const ms = next.timestamp - msg.timestamp;
						if (Number.isFinite(ms) && ms >= 0) map.set(call.callId, ms);
						break;
					}
				}
			}
		}
		return map;
	}, [entries]);

	const callIds = useMemo(() => {
		const ids = new Set<string>();
		for (const entry of entries) {
			if (entry.message.role !== "assistant") continue;
			for (const block of entry.message.content) if (block.type === "tool_call") ids.add(block.callId);
		}
		return ids;
	}, [entries]);

	const hasEarlier = Boolean(detail?.hasEarlier);
	// A tool_result whose tool_call is already in the transcript is represented inside that call's card/pill
	// in every display mode; standalone tool_result rows are only a fallback for orphan results. When a page
	// boundary cuts a tool call/result pair, the leading unmatched tool_result rows are hidden until the
	// earlier page (containing the tool_call) is loaded — otherwise they would appear as a temporary row and
	// disappear on prepend, destroying the scroll anchor of whoever is reading the top of the page.
	const visibleEntries = useMemo<MessageEntryRef[]>(() => {
		const out: MessageEntryRef[] = [];
		let leadingBoundary = hasEarlier;
		for (const entry of entries) {
			const msg = entry.message;
			if (msg.role === "tool_result" && callIds.has(msg.callId)) continue;
			if (leadingBoundary) {
				if (msg.role === "tool_result") continue;
				leadingBoundary = false;
			}
			out.push(entry);
		}
		return out;
	}, [entries, callIds, hasEarlier]);

	const displayItems = useMemo<QuietDisplayItem[]>(() => {
		if (!quietEnabled) return visibleEntries.map((entry) => ({ kind: "entry", entry }));
		return foldQuiet(visibleEntries);
	}, [visibleEntries, quietEnabled]);

	// Normal mode: interleave persisted compaction nodes as read-only dividers at their transcript position.
	// (Capsule / quiet modes stay compact and omit historical dividers.)
	const storedCompactions = detail?.compactions;
	const normalRenderItems = useMemo(
		() => interleaveCompactionMarks(visibleEntries, storedCompactions),
		[visibleEntries, storedCompactions],
	);

	// 极简模式：连续的助手步骤合并成一段（正文 + 跨消息合并的连续胶囊流，见 capsule-blocks.ts）。
	const capsuleRenderItems = useMemo(() => buildCapsuleRenderItems(visibleEntries), [visibleEntries]);

	// 分支按钮只属于用户消息与每个助手段最后的 AI 回复；中间工具步骤不显示复制/分支按钮。
	const finalAssistantIds = useMemo(() => finalAssistantEntryIds(visibleEntries), [visibleEntries]);

	// Older transcript pages are fetched from SQLite by cursor (`beforeSeq`) and merged client-side; the
	// server returns only the latest page initially, so mounting uses the already-loaded server entries.
	const imageBase = conversationId ? `/api/conversations/${encodeURIComponent(conversationId)}/entries` : undefined;

	// Jump to the latest message when switching conversations.
	useEffect(() => {
		jumpToBottom();
	}, [conversationId, jumpToBottom]);

	// Auto-resize the composer editor.
	useEffect(() => {
		const el = editorRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
	}, [plainText]);

	const toggleFold = (id: string) => {
		setExpandedFolds((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	};

	const changePermission = async (next: ConversationPermission, rethrow = false): Promise<boolean> => {
		const previous = permission;
		if (next === previous) return true;
		setPermissionState(next);
		if (!conversationId) return true;
		try {
			await api.patch(`/api/conversations/${conversationId}`, { permission: next });
			setDetail((d) => (d && d.id === conversationId ? { ...d, permission: next } : d));
			return true;
		} catch (err) {
			if (currentIdRef.current === conversationId) setPermissionState(previous);
			if (rethrow) throw err;
			notify(t("chat.slash.permission.failed", { error: errorText(err) }), "error");
			return false;
		}
	};

	const ensureConversation = async (): Promise<string | null> => {
		if (conversationId) return conversationId;
		setSendingModel(true);
		try {
			const conv = await onCreateConversation(permission);
			onSelectConversation(conv.id);
			setDetail({ ...conv, messages: [], entries: [] });
			// Let React commit the new conversation id before the turn's events can arrive.
			await new Promise((resolve) => window.setTimeout(resolve, 0));
			return conv.id;
		} catch (err) {
			notify(t("chat.createConversationFailed", { error: errorText(err) }), "error");
			return null;
		} finally {
			setSendingModel(false);
		}
	};

	const continueTurn = async () => {
		const id = currentIdRef.current;
		if (!id || streaming || continuingTurn) return;
		setTurnError(null);
		setLastTurnAborted(false);
		setContinuingTurn(true);
		setStreaming(true);
		try {
			const nextModel = activeModelRef.current || null;
			const currentModel = detail?.model ?? null;
			if (nextModel && nextModel !== currentModel) {
				await api.patch(`/api/conversations/${id}`, { model: nextModel });
			}
			await api.post(`/api/conversations/${id}/continue`, {});
		} catch (error) {
			if (currentIdRef.current !== id) return;
			setContinuingTurn(false);
			setStreaming(false);
			setLastTurnAborted(true);
			setTurnError(error instanceof Error ? error.message : String(error));
		}
	};

	/**
	 * `overrideText` 让斜杠命令（技能命令）直接发一轮输入，而不是读输入框；
	 * 历史里记的是原始命令，所以这种输入不再重复记进输入历史。
	 * 返回 false 表示这一轮没发出去（输入框内容保留）。
	 */
	const send = async (delivery: "steer" | "queue" = "steer", overrideText?: string): Promise<boolean> => {
		const editor = editorRef.current;
		const rawText = (overrideText ?? (editor ? serializeEditor(editor) : "")).trim();
		if (!rawText || sending || sendingModel) return false;
		// 前端全流程插件钩子：prompt:submit 可改写文本或阻断发送（返回空字符串）
		const piped = await clientPipeline.run("prompt:submit", { text: rawText, conversationId, delivery });
		const text = (piped?.text ?? "").trim();
		if (!text) return false;
		const invocation = text.startsWith("/") ? parseSlashInvocation(text) : null;
		if (invocation) {
			const command = getSlashCommand(invocation.name);
			if (!command) {
				notify(t("chat.slash.unknownCommand", { name: invocation.name }), "error");
				return false;
			}
			const refsSnapshot = cloneComposerRefs(refsRef.current);
			const actions: SlashCommandContext["actions"] = {
				...(onNewConversation ? { newConversation: onNewConversation } : {}),
				renameConversation: async (title: string) => {
					if (!conversationId) throw new Error(t("chat.slash.rename.noConversation"));
					await api.patch(`/api/conversations/${conversationId}`, { title });
					setDetail((d) => (d && d.id === conversationId ? { ...d, title } : d));
					onRefreshConversations();
				},
				setModel: (modelId) => onModelChange(modelId),
				setThinking: (level) => onThinkingChange(level),
				setPermission: async (next) => {
					await changePermission(next, true);
				},
				showHelp: () => setCommandHelpOpen(true),
				sendPrompt: (prompt: string) => send("steer", prompt),
				copyLastAssistant: async () => {
					const last = [...entries].reverse().find((entry) => entry.message.role === "assistant");
					if (!last) {
						notify(t("chat.copy.noAssistantReply"), "info");
						return false;
					}
					const content = plainTextOfMessage(last.message).trim();
					if (!content) {
						notify(t("chat.copy.emptyReply"), "info");
						return false;
					}
					const copied = await copyTextDetailed(content);
					notify(copied.ok ? t("chat.copy.copiedLastReply") : t("chat.copy.failed", { error: copied.error ?? t("chat.copy.clipboardDenied") }), copied.ok ? "ok" : "error");
					return copied.ok;
				},
			};
			const ctx: SlashCommandContext = {
				command: command.name,
				args: invocation.args,
				raw: invocation.raw,
				workspace,
				conversationId,
				model: activeModel,
				thinking,
				permission,
				models,
				notify,
				actions,
			};
			try {
				const handled = await command.run(ctx);
				if (handled === false) return false;
			} catch (err) {
				notify(t("chat.slash.execFailed", { error: errorText(err) }), "error");
				return false;
			}
			if (editor) clearEditor(editor);
			refsRef.current = [];
			setRefs([]);
			setPlainText("");
			closeComposerMenu();
			historyIndexRef.current = -1;
			historyDraftRef.current = { text: "", refs: [] };
			recordHistory(invocation.raw, refsSnapshot);
			if (editor) focusEditorEnd(editor);
			return true;
		}
		if (!models.length) {
			notify(t("chat.noModels"), "error");
			onOpenMagpie();
			return false;
		}
		if (!workspace) {
			notify(t("chat.openWorkspaceFirst"), "error");
			onOpenWorkspaces();
			return false;
		}
		jumpToBottom();
		// While a turn is running: steer (inject into the current turn) or queue (run as the next turn).
		if (streaming) {
			if (!conversationId) return false;
			const pendingRefs = refsRef.current;
			const historyRefs = cloneComposerRefs(pendingRefs);
			if (editor) clearEditor(editor);
			refsRef.current = [];
			setRefs([]);
			setPlainText("");
			closeComposerMenu();
			setSending(true);
			try {
				await api.post(`/api/conversations/${conversationId}/turns`, {
					text,
					...(activeModel ? { model: activeModel } : {}),
					thinkingLevel: thinking,
					permission,
					delivery,
				});
				if (!overrideText) recordHistory(text, historyRefs);
				historyIndexRef.current = -1;
				historyDraftRef.current = { text: "", refs: [] };
				return true;
			} catch (err) {
				if (editor) restoreEditor(editor, text, pendingRefs);
				setRefs(pendingRefs);
				setPlainText(text);
				notify(t("chat.sendFailed", { error: errorText(err) }), "error");
				return false;
			} finally {
				setSending(false);
			}
		}
		const cid = await ensureConversation();
		if (!cid) return false;
		const refsSnapshot = refsRef.current;
		const historyRefs = cloneComposerRefs(refsSnapshot);
		if (editor) clearEditor(editor);
		refsRef.current = [];
		setRefs([]);
		setPlainText("");
		closeComposerMenu();
		setTurnError(null);
		setSending(true);
		const optimistic: MessageEntryRef = {
			id: `optimistic-${Date.now()}`,
			message: { role: "user", content: text, timestamp: Date.now() },
		};
		setDetail((d) =>
			d
				? { ...d, entries: [...d.entries, optimistic] }
				: {
						id: cid,
						title: "",
						workspaceId: workspace.id,
						model: activeModel,
						createdAt: Date.now(),
						updatedAt: Date.now(),
						messages: [],
						entries: [optimistic],
					},
		);
		setStreaming(true);
		resetLive();
		try {
			await api.post(`/api/conversations/${cid}/turns`, {
				text,
				...(activeModel ? { model: activeModel } : {}),
				thinkingLevel: thinking,
				permission,
			});
			if (!overrideText) recordHistory(text, historyRefs);
			historyIndexRef.current = -1;
			historyDraftRef.current = { text: "", refs: [] };
			return true;
		} catch (err) {
			setStreaming(false);
			setTurnError(errorText(err));
			if (editor) restoreEditor(editor, text, refsSnapshot);
			setRefs(refsSnapshot);
			setPlainText(text);
			void refreshDetail(cid, true, true);
			return false;
		} finally {
			setSending(false);
		}
	};

	/** Withdraw a queued/steer message back into the composer (keeps all `@refs` and image references; preserves any existing draft). */
	const withdrawPending = async (item: PendingUserMessage) => {
		const cid = currentIdRef.current;
		if (!cid || pendingActionId) return;
		setPendingActionId(item.id);
		try {
			const res = await api.post<{ ok: boolean; item?: PendingUserMessage }>(
				`/api/conversations/${encodeURIComponent(cid)}/queue/${encodeURIComponent(item.id)}/withdraw`,
			);
			const restored = res.item ?? item;
			const editor = editorRef.current;
			if (editor) {
				const draftText = serializeEditor(editor).trim();
				const draftRefs = cloneComposerRefs(refsRef.current);
				const restoredRefs = composerRefsFromText(restored.text);
				const nextText = draftText ? `${restored.text}\n${draftText}` : restored.text;
				// Merge refs from both texts so restoreEditor rebuilds every atomic token.
				applyComposerState(nextText, [...restoredRefs, ...draftRefs]);
			}
			setPendingUser((prev) => prev.filter((p) => p.id !== item.id));
			void refreshQueue(cid);
			notify(t("chat.withdrawn"), "ok");
		} catch (err) {
			notify(t("chat.withdrawFailed", { error: errorText(err) }), "error");
			void refreshQueue(cid);
		} finally {
			setPendingActionId(null);
		}
	};

	/** Delete a queued/steer message (also removes it from the engine steer queue if not yet consumed). */
	const deletePending = async (item: PendingUserMessage) => {
		const cid = currentIdRef.current;
		if (!cid || pendingActionId) return;
		setPendingActionId(item.id);
		try {
			await api.del(`/api/conversations/${encodeURIComponent(cid)}/queue/${encodeURIComponent(item.id)}`);
			setPendingUser((prev) => prev.filter((p) => p.id !== item.id));
			void refreshQueue(cid);
		} catch (err) {
			notify(t("chat.deleteFailed", { error: errorText(err) }), "error");
			void refreshQueue(cid);
		} finally {
			setPendingActionId(null);
		}
	};

	/** Rewind to a user message and run the turn again (optionally with edited text). */
	const reask = useCallback(async (entryId: string, editedText?: string) => {
		const cid = currentIdRef.current;
		if (!cid || streamingRef.current) return;
		const currentEntries = entriesRef.current;
		const index = currentEntries.findIndex((e) => e.id === entryId);
		const source = index >= 0 ? currentEntries[index]! : null;
		if (!source || source.message.role !== "user") return;
		const text = (editedText ?? plainTextOfMessage(source.message)).trim();
		if (!text) return;
		jumpToBottom();
		setTurnError(null);
		setStreaming(true);
		resetLive();
		setExpandedFolds(new Set());
		setDetail((d) =>
			d
				? {
						...d,
						entries: [
							...d.entries.slice(0, index),
							{ id: `optimistic-${Date.now()}`, message: { role: "user", content: text, timestamp: Date.now() } },
						],
					}
				: d,
		);
		try {
			const model = activeModelRef.current;
			await api.post(`/api/conversations/${cid}/messages/${encodeURIComponent(entryId)}/reask`, {
				...(editedText !== undefined ? { text } : {}),
				...(model ? { model } : {}),
				thinkingLevel: thinkingRef.current,
				permission: permissionRef.current,
			});
		} catch (err) {
			setStreaming(false);
			setTurnError(errorText(err));
			void refreshDetail(cid, true, true);
		}
	}, [jumpToBottom, refreshDetail]);

	/** Replace the answers of a `question` tool call and regenerate everything after it. */
	const reanswerQuestion = useCallback(async (callId: string, answers: QuestionAnswers) => {
		const cid = currentIdRef.current;
		if (!cid || streamingRef.current) return;
		const currentEntries = entriesRef.current;
		const index = currentEntries.findIndex(
			(entry) => entry.message.role === "tool_result" && entry.message.callId === callId && entry.message.toolName === "question",
		);
		jumpToBottom();
		setTurnError(null);
		setStreaming(true);
		resetLive();
		setExpandedFolds(new Set());
		const text = JSON.stringify(answers, null, 2);
		// Optimistic truncation mirrors what the server does (drop the old result and everything after it).
		// When the result entry is outside the loaded page the server + turn_start refresh takes over.
		if (index >= 0) {
			setDetail((d) =>
				d
					? {
							...d,
							entries: [
								...d.entries.slice(0, index),
								{
									id: `optimistic-${Date.now()}`,
									message: {
										role: "tool_result",
										callId,
										toolName: "question",
										content: [{ type: "text", text }],
										isError: false,
										timestamp: Date.now(),
									},
								},
							],
						}
					: d,
			);
		}
		try {
			const model = activeModelRef.current;
			await api.post(`/api/conversations/${cid}/questions/${encodeURIComponent(callId)}/reanswer`, {
				answers,
				...(model ? { model } : {}),
				thinkingLevel: thinkingRef.current,
				permission: permissionRef.current,
			});
		} catch (err) {
			setStreaming(false);
			setTurnError(errorText(err));
			void refreshDetail(cid, true, true);
		}
	}, [jumpToBottom, refreshDetail]);

	const questionReanswerApi = useMemo<QuestionReanswerApi>(
		() => ({ reanswer: reanswerQuestion, disabled: streaming }),
		[reanswerQuestion, streaming],
	);

	const abort = async () => {
		if (!conversationId) return;
		try {
			const res = await api.post<{ ok: boolean }>(`/api/conversations/${conversationId}/abort`);
			if (!res?.ok && currentIdRef.current) {
				// No live session (already finished or still preparing): resync from the server.
				void refreshDetail(currentIdRef.current, true, true);
			}
		} catch (err) {
			notify(t("chat.abortFailed", { error: errorText(err) }), "error");
		}
	};

	const forkEntry = useCallback((entryId: string) => {
		onForkEntryRef.current(entryId);
	}, []);
	// Reuse per-entry action objects while their state flags are unchanged, so memoized rows stay skipped
	// during streaming deltas and tool updates.
	const actionsCacheRef = useRef(new Map<string, { disabled: boolean; canFork: boolean; canCopy: boolean; role: string; actions: MessageItemActions }>());
	useEffect(() => {
		actionsCacheRef.current.clear();
	}, [conversationId]);
	const actionsFor = (entry: MessageEntryRef): MessageItemActions => {
		const disabled = streaming || entry.id.startsWith("optimistic-") || entry.id.startsWith("live-");
		const role = entry.message.role;
		let canFork = false;
		let canCopy = true;
		if (role === "user") canFork = true;
		else if (role === "assistant") {
			canFork = finalAssistantIds.has(entry.id);
			if (!canFork) canCopy = false;
		}
		const cache = actionsCacheRef.current;
		const hit = cache.get(entry.id);
		if (hit && hit.disabled === disabled && hit.canFork === canFork && hit.canCopy === canCopy && hit.role === role) {
			return hit.actions;
		}
		const actions: MessageItemActions = { disabled };
		if (role === "user") {
			actions.onFork = () => forkEntry(entry.id);
			actions.onReask = () => void reask(entry.id);
			actions.onEditReask = (text) => void reask(entry.id, text);
		} else if (role === "assistant") {
			if (canFork) actions.onFork = () => forkEntry(entry.id);
			else actions.canCopy = false;
		}
		cache.set(entry.id, { disabled, canFork, canCopy, role, actions });
		return actions;
	};
	// Subagent runs keyed by the parent `spawn_subagent` tool callId (root + nested runs).
	const subagentsByCall = useMemo(() => {
		const map = new Map<string, SubagentRun>();
		for (const run of subagentRuns) map.set(run.parentCallId, run);
		return map;
	}, [subagentRuns]);

	const openSubagent = useCallback(
		(run: SubagentRun) => {
			onViewSubagent?.(run);
		},
		[onViewSubagent],
	);

	const cancelSubagent = useCallback(
		async (run: SubagentRun) => {
			try {
				await api.post(`/api/subagents/${run.id}/cancel`);
			} catch (err) {
				notify(t("chat.cancelSubagentFailed", { error: errorText(err) }), "error");
			}
		},
		[notify, t],
	);
	const handleCancelSubagent = useCallback(
		(run: SubagentRun) => {
			void cancelSubagent(run);
		},
		[cancelSubagent],
	);

	const respondInteraction = useCallback(
		async (input: { answers?: QuestionAnswers; cancel?: boolean; approve?: boolean }) => {
			const current = pendingInteraction;
			if (!current || interactionBusy) return;
			// Mark before posting: the server publishes the resolved view while handling this request, so the
			// WebSocket echo can land before the HTTP response and must not read as "answered elsewhere".
			markLocalInteractionAnswer(current.id);
			setInteractionBusy(true);
			try {
				await api.post(`/api/interactions/${current.id}/respond`, input);
				setPendingInteraction((cur) => (cur && cur.id === current.id ? null : cur));
			} catch (err) {
				notify(t("chat.submitAnswerFailed", { error: errorText(err) }), "error");
			} finally {
				setInteractionBusy(false);
			}
		},
		[pendingInteraction, interactionBusy, notify, t],
	);

	const deliverInbox = useCallback(async () => {
		if (!conversationId || inboxBusy) return;
		setInboxBusy(true);
		try {
			await api.post(`/api/conversations/${conversationId}/inbox/deliver`);
			setInbox([]);
		} catch (err) {
			notify(t("chat.continueFailed", { error: errorText(err) }), "error");
		} finally {
			setInboxBusy(false);
		}
	}, [conversationId, inboxBusy, notify, t]);

	// Single rendering source for tool calls: the transcript/current assistant entry owns the pill/card.
	// Live execution status (running spinner, elapsed, output, duration) is an OVERLAY applied onto that same
	// tool_call until its persisted tool_result arrives — nothing is rendered twice.
	const prevOverlayRef = useRef<LiveToolMap>(new Map());
	const liveToolOverlay = useMemo<LiveToolMap>(() => {
		const prev = prevOverlayRef.current;
		const map = new Map<string, LiveToolState>();
		for (const tool of live.tools) {
			const nextState: LiveToolState = {
				status: tool.status,
				...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
				...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
				...(tool.output !== undefined ? { output: tool.output } : {}),
				...(tool.isError !== undefined ? { isError: tool.isError } : {}),
			};
			const old = prev.get(tool.callId);
			const unchanged =
				old &&
				old.status === nextState.status &&
				old.startedAt === nextState.startedAt &&
				old.durationMs === nextState.durationMs &&
				old.output === nextState.output &&
				old.isError === nextState.isError;
			map.set(tool.callId, unchanged ? old : nextState);
		}
		prevOverlayRef.current = map;
		return map;
	}, [live.tools]);
	// Standalone live pills are only for tool calls that have not yet been attached to an assistant entry (e.g.
	// while tool-call arguments are still streaming in). Once the assistant message arrives, the entry renders it.
	const standaloneLiveTools = useMemo(() => live.tools.filter((tool) => !callIds.has(tool.callId)), [live.tools, callIds]);
	const showLive = streaming || live.hasText || live.hasThinking || standaloneLiveTools.length > 0;
	// 极简胶囊模式：进行中这一步的胶囊（思考 / 尚未写入 assistant entry 的工具调用）直接接到上一条胶囊流末尾，
	// 与持久化后的位置一致，避免先单独换行显示、随后又跳回流里。
	// 落盘顺序是「胶囊流 → 正文」（thinking 在正文之前就结算进同一条胶囊流，见 capsule-blocks），所以本步正文开始
	// 流式输出后，思考胶囊仍留在胶囊流末尾；只有本步正文之后才发起的工具调用（参数尚在流式输出）单独成行显示在
	// 正文下方。否则思考胶囊会在「正文开始 → 落盘」之间来回跳一次，整段对话跟着上下抖动。
	const capsuleThinkingLive = useMemo<AssistantLiveTail["thinking"]>(() => {
		if (mode !== "capsule" || !live.hasThinking) return undefined;
		return {
			...(live.thinkingStartedAt !== undefined ? { startedAt: live.thinkingStartedAt } : {}),
			...(live.thinkingMs !== undefined ? { durationMs: live.thinkingMs } : {}),
		};
	}, [mode, live.hasThinking, live.thinkingStartedAt, live.thinkingMs]);
	const capsuleToolsLive = useMemo<LiveCapsuleTool[]>(() => {
		if (mode !== "capsule") return [];
		return standaloneLiveTools.map((tool) => {
			const state: LiveCapsuleTool["state"] = tool.status === "done" ? (tool.isError ? "err" : "done") : "running";
			return {
				callId: tool.callId,
				name: tool.name,
				state,
				...(tool.startedAt !== undefined ? { startedAt: tool.startedAt } : {}),
				...(tool.durationMs !== undefined ? { durationMs: tool.durationMs } : {}),
			};
		});
	}, [mode, standaloneLiveTools]);
	// 跟随胶囊流末尾的部分：思考胶囊始终跟随；工具胶囊只在正文还没开始输出时跟随。
	const capsuleLive = useMemo(
		() =>
			placeLiveCapsules({
				thinking: capsuleThinkingLive,
				tools: capsuleToolsLive,
				hasText: live.hasText,
				flowAvailable: capsuleRenderItems[capsuleRenderItems.length - 1]?.kind === "assistant-flow",
			}),
		[capsuleThinkingLive, capsuleToolsLive, live.hasText, capsuleRenderItems],
	);
	const capsuleFlowLive = capsuleLive.flow;
	const capsuleLiveTailTarget = capsuleFlowLive ? capsuleRenderItems[capsuleRenderItems.length - 1] : undefined;
	const liveCapsulesAttached = capsuleLiveTailTarget?.kind === "assistant-flow";
	// 正文下方单独成行的部分：正文开始输出后的工具胶囊；没有可跟随的胶囊流时（首条消息等）则是全部胶囊。
	const capsuleRowThinking = capsuleLive.rowThinking;
	const capsuleRowTools = capsuleLive.rowTools;
	const showLiveCapsuleRow = mode === "capsule" && (capsuleRowThinking !== undefined || capsuleRowTools);
	const composerMenuRows = useMemo<ComposerMenuRow[]>(() => {
		if (!composerMenu) return [];
		if (composerMenu.kind === "slash") {
			return composerMenu.items.map((command) => ({
				key: command.name,
				label: `/${command.name}`,
				badge: slashSourceLabel(command.source),
				badgeTone: command.source,
				description: command.description,
				...(command.argumentHint ? { hint: command.argumentHint } : {}),
			}));
		}
		return composerMenu.items.map((item, index) => ({
			key: `${item.providerId}:${item.id}:${index}`,
			icon: item.icon ?? "at",
			label: `@${item.title}`,
			badge: item.providerLabel,
			badgeTone: "builtin",
			...(item.subtitle ? { description: item.subtitle } : {}),
		}));
	}, [composerMenu, locale]);

	return (
		<div className="chat">
			{conversationId && (
				<UserPromptNav
					entries={entries}
					scrollRef={scrollRef}
					hasEarlier={hasEarlier}
					loadingEarlier={loadingEarlier}
					onLoadEarlier={loadEarlier}
				/>
			)}
			<div className="chat-scroll" ref={scrollRef} onScroll={handleChatScroll}>
				{!conversationId && (
					<div className="chat-empty" style={{ minHeight: "100%" }}>
						<span className="big">
							<Icon name="chat" size={34} />
						</span>
						<h2>{t("chat.empty.title")}</h2>
						<p>
							{t("chat.empty.body")}
							{!models.length && ` ${t("chat.empty.noModels")}`}
							{!workspace && ` ${t("chat.empty.noWorkspace")}`}
						</p>
						<Slot slot="chat.empty" />
					</div>
				)}
				{conversationId && (
					<ChatConversationIdContext.Provider value={conversationId}>
					<ChatQuestionReanswerContext.Provider value={questionReanswerApi}>
					<div className="chat-inner" ref={scrollContentRef}>
						{loading && entries.length === 0 && <div className="chat-loading">{t("chat.loadingConversation")}</div>}
						{loadError && (
							<div className="msg-error">
								<Icon name="x" size={13} />
								<span className="grow">{loadError}</span>
							</div>
						)}
						{hasEarlier && (
							<button type="button" className="chat-load-earlier" onClick={() => void loadEarlier()} disabled={loadingEarlier}>
								<Icon name="chevron-up" size={12} /> {loadingEarlier ? t("chat.loadingEarlier") : t("chat.loadEarlier")}
							</button>
						)}

						{quietEnabled
							? displayItems.map((item) =>
									item.kind === "fold" ? (
										<QuietFoldRow
											key={item.id}
											item={item}
											style={quiet.style}
											expanded={expandedFolds.has(item.id)}
											onToggle={() => toggleFold(item.id)}
											renderEntry={(entry) => (
												<MessageItem
													key={entryKey(entry)}
													entry={entry}
													display="capsule"
													imageBase={imageBase}
													toolResults={toolResults}
													toolDurations={toolDurations}
													liveTools={liveToolOverlay}
													subagents={subagentsByCall}
													onOpenSubagent={openSubagent}
													onCancelSubagent={handleCancelSubagent}
													onPreviewFile={onPreviewFile}
													onOpenConversation={onSelectConversation}
													onOpenAcpTask={onOpenAcpTask}
													onUploadFiles={uploadEditFiles}
													compact
													actions={DISABLED_NOCOPY_ACTIONS}
												/>
											)}
										/>
									) : (
										<MessageItem
											key={entryKey(item.entry)}
											entry={item.entry}
											display="capsule"
											imageBase={imageBase}
											toolResults={toolResults}
											toolDurations={toolDurations}
											liveTools={liveToolOverlay}
											subagents={subagentsByCall}
											onOpenSubagent={openSubagent}
											onCancelSubagent={handleCancelSubagent}
											onPreviewFile={onPreviewFile}
											onOpenConversation={onSelectConversation}
											onOpenAcpTask={onOpenAcpTask}
											onUploadFiles={uploadEditFiles}
											actions={actionsFor(item.entry)}
										/>
									),
								)
							: mode === "capsule"
								? capsuleRenderItems.map((item) =>
										item.kind === "assistant-flow" ? (
											<AssistantFlow
												key={item.id}
												entryId={item.entry.id}
												blocks={item.blocks}
												live={item === capsuleLiveTailTarget ? capsuleFlowLive : undefined}
												copyMarkdown={item.copyMarkdown}
												toolResults={toolResults}
												toolDurations={toolDurations}
												liveTools={liveToolOverlay}
												subagents={subagentsByCall}
												onOpenSubagent={openSubagent}
												onCancelSubagent={handleCancelSubagent}
												onPreviewFile={onPreviewFile}
												onOpenAcpTask={onOpenAcpTask}
												actions={actionsFor(item.entry)}
											/>
										) : (
											<MessageItem
												key={entryKey(item.entry)}
												entry={item.entry}
												display="capsule"
												imageBase={imageBase}
												toolResults={toolResults}
												toolDurations={toolDurations}
												liveTools={liveToolOverlay}
												subagents={subagentsByCall}
												onOpenSubagent={openSubagent}
												onCancelSubagent={handleCancelSubagent}
												onPreviewFile={onPreviewFile}
												onOpenConversation={onSelectConversation}
												onOpenAcpTask={onOpenAcpTask}
												onUploadFiles={uploadEditFiles}
												actions={actionsFor(item.entry)}
											/>
										),
									)
							: normalRenderItems.map((item) =>
									item.kind === "compaction" ? (
										<CompactionDivider key={`compaction-${item.mark.id}`} mark={item.mark} />
									) : (
										<MessageItem
											key={entryKey(item.entry)}
											entry={item.entry}
											display="normal"
											imageBase={imageBase}
											toolResults={toolResults}
											toolDurations={toolDurations}
											liveTools={liveToolOverlay}
											subagents={subagentsByCall}
											onOpenSubagent={openSubagent}
											onCancelSubagent={handleCancelSubagent}
											onPreviewFile={onPreviewFile}
											onOpenConversation={onSelectConversation}
											onOpenAcpTask={onOpenAcpTask}
											onUploadFiles={uploadEditFiles}
											actions={actionsFor(item.entry)}
										/>
									),
								)}

						{showLive && (!liveCapsulesAttached || live.hasText) && (
							<div className={`msg msg-assistant msg-live display-${messageDisplay}${quietEnabled ? " display-quiet" : ""}`}>
								<div className="msg-assistant-body">
									{/* ---- normal mode live: collapsed cards, content previewed in the header ----
									    Order mirrors the committed layout (thinking → answer text → tool calls) so a card
									    never jumps to the other side of the reply when the step is persisted. */}
									{mode === "normal" && live.hasThinking && (
										<LiveThinkingCard
											buffer={liveThinking}
											startedAt={live.thinkingStartedAt}
											durationMs={live.thinkingMs}
										/>
									)}
									{live.hasText && <LiveAnswerTail buffer={liveAnswer} onPreviewFile={onPreviewFile} />}
									{mode === "normal" &&
										standaloneLiveTools.map((tool) => {
											const exitCode =
												tool.status === "done" && tool.isError
													? nonZeroExitCodeOfToolResult(tool.name, true, tool.output)
													: null;
											const stateText =
												tool.status !== "done"
													? t("chat.status.runningEllipsis")
													: exitCode !== null
														? t("chat.status.exitCode", { code: exitCode })
														: tool.isError
															? t("chat.status.execFailed")
															: t("chat.status.completed");
											const argsPreview = toolSummary(tool.args);
											return (
												<BlockCard
													key={tool.callId}
													icon={toolVisual(tool.name || "terminal").icon}
													label={tool.name || t("chat.tool.fallbackName")}
													meta={stateText}
													preview={argsPreview ? <BlockPreview text={argsPreview} mono /> : undefined}
													extra={<LiveElapsed startedAt={tool.startedAt} durationMs={tool.durationMs} />}
													tone={
														tool.status === "done" && tool.isError
															? exitCode !== null
																? "warn"
																: "err"
															: undefined
													}
													bodyClassName="detail-body"
													defaultOpen={false}
													title={`${tool.name || t("chat.tool.fallbackName")} · ${stateText}`}
												>
													{tool.status === "done" && tool.output ? (
														<pre className="live-detail-pre">
															{tool.output.length > 4000 ? `${tool.output.slice(0, 4000)}
${t("chat.live.outputTruncated")}` : tool.output}
														</pre>
													) : (
														<div className="live-detail-pending">{t("chat.live.executing")}</div>
													)}
												</BlockCard>
											);
										})}

									{/* ---- capsule mode live: inline auto-width pills (fallback when no preceding capsule flow, or below this step's streaming text) ---- */}
									{showLiveCapsuleRow && (
										<div className="capsule-row">
											{capsuleRowThinking && <LiveThinkingCapsule startedAt={live.thinkingStartedAt} durationMs={live.thinkingMs} />}
											{capsuleRowTools && standaloneLiveTools.map((tool) => (
												<LiveToolCapsule
													key={tool.callId}
													name={tool.name}
													callId={tool.callId}
													state={(() => {
														const exitCode = tool.status === "done" && tool.isError ? nonZeroExitCodeOfToolResult(tool.name, true, tool.output) : null;
														return tool.status !== "done" ? "running" : exitCode !== null ? "warn" : tool.isError ? "err" : "done";
													})()}
													startedAt={tool.startedAt}
													durationMs={tool.durationMs}
													{...(tool.status === "done" && tool.isError && nonZeroExitCodeOfToolResult(tool.name, true, tool.output) !== null
														? { exitCode: nonZeroExitCodeOfToolResult(tool.name, true, tool.output)! }
														: {})}
												/>
											))}
										</div>
									)}

									{/* ---- quiet mode / empty live hint ---- */}
									{streaming && quietEnabled && !live.hasText && (
										<div className="spinner-row">
											<Icon name="spinner" size={12} className="spin" />
											{retryInfo ? (
												<span className="retry-hint" title={retryInfo.errorMessage}>
													{t("chat.live.retrying", { attempt: retryInfo.attempt, max: retryInfo.maxRetries })}
												</span>
											) : standaloneLiveTools.some((t) => t.status !== "done") ? (
												t("chat.live.executingTools")
											) : live.hasThinking ? (
												t("chat.live.thinking")
											) : (
												t("chat.live.processing")
											)}
										</div>
									)}
									{streaming && !quietEnabled && !live.hasText && !live.hasThinking && standaloneLiveTools.length === 0 && (
										<div className="spinner-row">
											<Icon name="spinner" size={12} className="spin" />
											{retryInfo ? (
												<span className="retry-hint" title={retryInfo.errorMessage}>
													{t("chat.live.retrying", { attempt: retryInfo.attempt, max: retryInfo.maxRetries })}
												</span>
											) : (
												t("chat.live.thinking")
											)}
										</div>
									)}
								</div>
							</div>
						)}

						{pendingUser.map((item) => (
							<PendingUserCard
								key={item.id}
								item={item}
								workspaceId={workspace?.id}
								busy={pendingActionId === item.id}
								onWithdraw={() => void withdrawPending(item)}
								onDelete={() => void deletePending(item)}
								onPreviewFile={onPreviewFile}
								onOpenConversation={onSelectConversation}
							/>
						))}

						{turnError && (
							<div className="msg-error">
								<Icon name="x" size={13} />
								<span className="grow">{turnError}</span>
							</div>
						)}
					</div>
					</ChatQuestionReanswerContext.Provider>
					</ChatConversationIdContext.Provider>
				)}
			</div>

			<div className="inputbar">
				<div className="inputbar-inner">
					{composerMenu && (
						<ComposerMenu
							kind={composerMenu.kind}
							rows={composerMenuRows}
							index={composerMenu.index}
							loading={composerMenu.kind === "at" && composerMenu.loading}
							onHover={(index) =>
								setComposerMenu((prev) => (prev && prev.index !== index ? { ...prev, index } : prev))
							}
							onChoose={(index) => acceptComposerMenu(index)}
							onClose={closeComposerMenu}
						/>
					)}
					{!following && <ScrollJumpButton onJump={jumpToBottom} />}
					<div className="inputbar-dock">
						<TodoStrip todos={todos} onClear={clearTodos} />
						{inbox.length > 0 && (
						<div className={`inbox-strip${inboxOpen ? " open" : ""}`} role="status">
							<div className="inbox-strip-head">
								<button
									type="button"
									className="inbox-strip-toggle"
									aria-expanded={inboxOpen}
									title={inboxOpen ? t("chat.inbox.collapse") : t("chat.inbox.expand")}
									onClick={() => setInboxOpen((open) => !open)}
								>
									<Icon name="chat" size={13} />
									<span className="inbox-strip-title">{t("chat.inbox.pendingTitle", { count: inbox.length })}</span>
									{!inboxOpen && inbox[inbox.length - 1] && (
										<span className="inbox-strip-preview">{inbox[inbox.length - 1]!.title}</span>
									)}
									<Icon name={inboxOpen ? "chevron-down" : "chevron-right"} size={12} />
								</button>
								<span className="spacer" />
								<button
									type="button"
									className="btn sm primary"
									disabled={inboxBusy || streaming}
									onClick={() => void deliverInbox()}
								>
									<Icon name={inboxBusy ? "spinner" : "play"} size={11} className={inboxBusy ? "spin" : undefined} /> {t("chat.inbox.continueConversation")}
								</button>
							</div>
							{inboxOpen && (
								<div className="inbox-items">
									{inbox.map((item) => {
										const expanded = expandedInboxId === item.id;
										return (
											<div className={`inbox-item${expanded ? " expanded" : ""}`} key={item.id}>
												<button
													type="button"
													className="inbox-item-title"
													aria-expanded={expanded}
													onClick={() => setExpandedInboxId(expanded ? null : item.id)}
												>
													<span className="grow">{item.title}</span>
													<Icon name={expanded ? "chevron-down" : "chevron-right"} size={11} />
												</button>
												<div className="inbox-item-body">{item.body}</div>
											</div>
										);
									})}
								</div>
							)}
						</div>
					)}
					{pendingInteraction &&
						(pendingInteraction.kind === "approval" ? (
							<ApprovalCard
								interaction={pendingInteraction}
								submitting={interactionBusy}
								onDecide={(approve) => void respondInteraction({ approve })}
							/>
						) : (
							<QuestionCard
								interaction={pendingInteraction}
								submitting={interactionBusy}
								onSubmit={(answers) => void respondInteraction({ answers })}
								onSkip={() => void respondInteraction({ cancel: true })}
							/>
						))}
					</div>
						{!streaming && !continuingTurn && !pendingInteraction && canContinueTurn(entries, lastTurnAborted) && (
							<div className="continue-turn-bar">
								<span className="continue-turn-label">{t("chat.continue.interrupted")}</span>
								<button type="button" className="continue-turn-btn" onClick={() => void continueTurn()}>
									<Icon name="zap" size={13} /> {t("chat.continue.continue")}
								</button>
							</div>
						)}
					<div className="inputbox">
						{refs.length > 0 && (
							<div className="composer-refs">
								{refs.map((ref) => {
									const isImage = Boolean(workspace && isImageAttachmentPath(ref.path));
									return (
										<span key={ref.id} className={`composer-ref-tag kind-${isImage ? "image" : ref.kind}`}>
											<button
												type="button"
												className="ref-tag-main"
												data-tip={
													isImage
														? t("chat.ref.previewAnnotateOcr")
														: ref.kind === "file" || ref.kind === "lines"
															? t("chat.common.preview")
															: ref.kind === "conversation"
																? t("chat.ref.conversation")
																: ref.kind === "dir"
																	? t("chat.ref.folder")
																	: t("chat.ref.reference")
												}
												title={ref.kind === "conversation" ? t("chat.ref.refConversationTitle", { label: ref.label }) : ref.kind === "lines" ? t("chat.ref.refLinesTitle", { path: ref.path }) : ref.path}
												onClick={() => { if (ref.kind === "conversation") onSelectConversation?.(ref.path.slice("conv:".length)); else previewComposerRef(ref); }}
											>
												{isImage && workspace ? (
													<img className="ref-tag-thumb" src={attachmentRawUrl(workspace.id, ref.path)} alt="" />
												) : (
													<Icon
														name={
															ref.kind === "dir" ? "folder" : ref.kind === "file" ? "file-text" : ref.kind === "lines" ? "list" : ref.kind === "conversation" ? "link" : "tag"
														}
														size={11}
													/>
												)}
												<span className="ref-tag-label">{ref.kind === "conversation" ? t("chat.ref.conversationLabel", { label: ref.label }) : ref.label}</span>
											</button>
											<button
												type="button"
												className="ref-tag-remove"
												data-tip={t("chat.common.remove")}
												aria-label={t("chat.ref.removeRefAria")}
												onClick={() => removeComposerRef(ref.id)}
											>
												<Icon name="x" size={10} />
											</button>
										</span>
									);
								})}
							</div>
						)}
						<div
							ref={editorRef}
							className="composer-input composer-editor"
							contentEditable
							suppressContentEditableWarning
							role="textbox"
							aria-multiline="true"
							aria-label={t("chat.composer.inputAria")}
							data-placeholder={
								streaming
									? t("chat.composer.placeholderStreaming")
									: t("chat.composer.placeholderIdle")
							}
							onInput={syncEditor}
							onClick={handleEditorClick}
							onPaste={handleEditorPaste}
							onBlur={() => {
								const editor = editorRef.current;
								if (editor) rememberEditorCaret(editor);
								closeComposerMenu();
							}}
							onKeyDown={(e) => {
								if (e.nativeEvent.isComposing) return;
								const menu = composerMenu;
								if (menu) {
									if (e.key === "Escape") {
										e.preventDefault();
										closeComposerMenu();
										return;
									}
									if (menu.items.length > 0) {
										if (e.key === "ArrowDown") {
											e.preventDefault();
											setComposerMenu((prev) =>
												prev && prev.items.length > 0
													? { ...prev, index: (prev.index + 1) % prev.items.length }
													: prev,
											);
											return;
										}
										if (e.key === "ArrowUp") {
											e.preventDefault();
											setComposerMenu((prev) =>
												prev && prev.items.length > 0
													? {
															...prev,
															index: (prev.index - 1 + prev.items.length) % prev.items.length,
														}
													: prev,
											);
											return;
										}
										if ((e.key === "Enter" && !e.shiftKey) || (e.key === "Tab" && !e.shiftKey)) {
											e.preventDefault();
											acceptComposerMenu();
											return;
										}
									} else if (
										menu.kind === "at" &&
										menu.loading &&
										(e.key === "Enter" || e.key === "Tab" || e.key === "ArrowDown" || e.key === "ArrowUp")
									) {
										e.preventDefault();
										return;
									}
								}
								if (!e.ctrlKey && !e.metaKey && !e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
									const editor = editorRef.current;
									const caret = editor ? caretOffsetInEditor(editor) : null;
									if (editor && caret !== null) {
										const text = serializeEditor(editor);
										if (e.key === "ArrowUp") {
											const before = text.slice(0, caret);
											if (!before.includes("\n")) {
												const history = promptHistoryRef.current;
												if (history.length > 0 || historyIndexRef.current !== -1) {
													e.preventDefault();
													navigateHistory("older", history);
													return;
												}
											}
										} else if (historyIndexRef.current !== -1) {
											const after = text.slice(caret);
											if (!after.includes("\n")) {
												e.preventDefault();
												navigateHistory("newer", promptHistoryRef.current);
												return;
											}
										}
									}
								}
								if (e.key === "Escape" && historyIndexRef.current !== -1) {
									e.preventDefault();
									restoreHistoryDraft();
									return;
								}
								if (e.key === "Enter" && !e.shiftKey) {
									e.preventDefault();
									void send();
								} else if (e.key === "Enter" && e.shiftKey) {
									e.preventDefault();
									const editor = editorRef.current;
									if (editor) {
										insertTextAtCaret(editor, "\n");
										syncEditor();
									}
								}
							}}
						/>
						<div className="composer-tools">
							<div className="composer-tools-left">
								<button
									type="button"
									className={"composer-plus-btn" + (plusSheetOpen ? " active" : "")}
									data-tip={isMobile ? undefined : t("chat.composer.attachmentsToolsTip")}
									data-tip-align="start"
									aria-label={t("chat.composer.moreTools")}
									aria-expanded={plusSheetOpen}
									onClick={(e) => {
										const r = e.currentTarget.getBoundingClientRect();
										setPlusAnchor({ left: Math.max(12, Math.min(r.left, window.innerWidth - 320)), bottom: window.innerHeight - r.top + 8 });
										setPlusSheetOpen((v) => !v);
									}}
								>
									<Icon name="plus" size={18} />
								</button>

								<ModelSelect
									models={models}
									value={activeModel}
									onChange={(id) => {
										if (id) onModelChange(id);
									}}
									thinking={thinking}
									recentModelIds={recentModels}
									onThinkingChange={(level) => {
										if (level) onThinkingChange(level);
									}}
									direction="up"
									triggerVariant="chip"
									onManageModels={onOpenMagpie}
								/>
								<PermissionSelect
									value={permission}
									onChange={(next) => void changePermission(next)}
									direction="up"
								/>
								<button type="button" className="chip" data-tip={t("chat.composer.workspace")} onClick={onOpenWorkspaces}>
									<Icon name="folder" size={12} />
									<span className="label">{workspace ? workspace.name : t("chat.composer.selectWorkspace")}</span>
								</button>
							</div>
							<div className="composer-tools-right">
																<input
									ref={fileInputRef}
									type="file"
									multiple
									style={{ display: "none" }}
									onChange={(e) => {
										const files = Array.from(e.target.files ?? []);
										e.target.value = "";
										if (files.length > 0) void uploadComposerFiles(files);
									}}
								/>
								<Slot slot="composer.actions" />
																{streaming ? (
									plainText.trim() || refs.length > 0 ? (
										<div
											className={`split-send${sending || sendingModel || !workspace ? " disabled" : ""}`}
											role="group"
											aria-label={t("chat.composer.sendWhileGenerating")}
										>
											<button type="button" className="split-send-seg queue" data-tip={t("chat.composer.queueTip")} aria-label={t("chat.composer.queueAria")} disabled={sending || sendingModel || !workspace} onClick={() => void send("queue")}>
												<Icon name="list" size={14} />
											</button>
											<span className="split-send-divider" aria-hidden="true" />
											<button type="button" className="split-send-seg steer" data-tip={t("chat.composer.steerTip")} aria-label={t("chat.composer.steerAria")} disabled={sending || sendingModel || !workspace} onClick={() => void send("steer")}>
												<Icon name="arrow-up" size={15} />
											</button>
										</div>
									) : (
										<button type="button" className="send-btn stop" data-tip={t("chat.composer.stop")} aria-label={t("chat.composer.stop")} onClick={() => void abort()}>
											<Icon name="stop-outline" size={15} />
										</button>
									)
								) : (
									<button type="button" className="send-btn" data-tip={t("chat.composer.send")} disabled={!plainText.trim() || sending || sendingModel || !workspace} onClick={() => void send()}>
										<Icon name="send" size={15} />
									</button>
								)}
							</div>
						</div>
					</div>
					{magpie && !magpie.gatewayRunning && (
						<div className="faint" style={{ fontSize: 11, marginTop: 6, textAlign: "center" }}>
							{t("chat.magpie.gatewayStopped")}{magpie.installing ? t("chat.magpie.installingSuffix") : t("chat.magpie.startHintSuffix")}
						</div>
					)}
				</div>
			</div>
			{commandHelpOpen && (
				<Modal
					title={t("chat.slash.helpTitle")}
					meta={t("chat.slash.countMeta", { count: listSlashCommands().length })}
					narrow
					onClose={() => setCommandHelpOpen(false)}
				>
					<div className="composer-command-list">
						{listSlashCommands().map((command) => (
							<div key={command.name} className="composer-command-row">
								<span className="composer-command-name">/{command.name}</span>
								<span className={`composer-menu-badge tone-${command.source}`}>
									{slashSourceLabel(command.source)}
								</span>
								<span className="composer-command-desc">
									{command.description}
									{command.argumentHint ? <span className="composer-menu-arg"> {command.argumentHint}</span> : null}
								</span>
							</div>
						))}
					</div>
					<div className="composer-command-tip">
						{t("chat.slash.helpTip")}
					</div>
				</Modal>
			)}
			{plusSheetOpen && (
				<div className="composer-plus-backdrop" role="presentation" onClick={() => setPlusSheetOpen(false)}>
					<div
						className={"composer-plus-sheet" + (isMobile ? "" : " composer-plus-pop")}
						role="dialog"
						aria-label={t("chat.composer.toolsPanelAria")}
						onClick={(e) => e.stopPropagation()}
						style={!isMobile && plusAnchor ? { position: "fixed", left: plusAnchor.left, bottom: plusAnchor.bottom, top: "auto" } : undefined}
					>
						{isMobile && <div className="composer-plus-handle" />}
						<button type="button" className="composer-plus-item" disabled={uploading || !workspace} onClick={() => { setPlusSheetOpen(false); setTimeout(() => fileInputRef.current?.click(), 60); }}>
							<span className="composer-plus-ico">{uploading ? <Icon name="spinner" size={18} className="spin" /> : <Icon name="paperclip" size={18} />}</span>
							<div className="composer-plus-text">
								<span className="composer-plus-title">{uploading ? t("chat.composer.uploadingFiles") : t("chat.composer.uploadFiles")}</span>
								<span className="composer-plus-sub">{t("chat.composer.uploadSub")}</span>
							</div>
						</button>
						<button type="button" className="composer-plus-item" onClick={() => { setPlusSheetOpen(false); onOpenWorkspaces(); }}>
							<span className="composer-plus-ico"><Icon name="folder" size={18} /></span>
							<div className="composer-plus-text">
								<span className="composer-plus-title">{t("chat.composer.selectWorkspace")}</span>
								<span className="composer-plus-sub">{workspace ? workspace.name : t("chat.composer.noWorkspaceSelected")}</span>
							</div>
						</button>
						{conversationId && !streaming && (
							<button type="button" className="composer-plus-item" onClick={() => { setPlusSheetOpen(false); onForkEntry(entries[entries.length - 1]?.id ?? ""); }}>
								<span className="composer-plus-ico"><Icon name="link" size={18} /></span>
								<div className="composer-plus-text">
									<span className="composer-plus-title">{t("chat.composer.branchCurrent")}</span>
									<span className="composer-plus-sub">{t("chat.composer.branchSub")}</span>
								</div>
							</button>
						)}
						{isMobile && <button type="button" className="composer-plus-cancel" onClick={() => setPlusSheetOpen(false)}>{t("chat.common.cancel")}</button>}
					</div>
				</div>
			)}
{attachmentPreview && workspace && (
				<AttachmentPreviewModal
					workspaceId={workspace.id}
					path={attachmentPreview.path}
					name={attachmentPreview.name}
					notify={notify}
					onClose={() => setAttachmentPreview(null)}
					onInsertText={(text) => {
						const editor = editorRef.current;
						if (!editor) return;
						insertTextAtCaret(editor, text);
						syncEditor();
					}}
					onSaveAnnotated={async (dataUrl, fileName) => {
						const file = await dataUrlToFile(dataUrl, fileName);
						const ok = await uploadComposerFiles([file]);
						if (!ok) throw new Error(t("chat.composer.annotatedUploadFailed"));
					}}
				/>
			)}
		</div>
	);
}



