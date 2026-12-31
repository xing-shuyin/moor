import { z } from "zod";

/* ------------------------------------------------------------------ */
/* App identity                                                        */
/* ------------------------------------------------------------------ */

/** Default product name used for display text and persisted identifiers. */
export const DEFAULT_APP_NAME = "app";

/**
 * Product names used by earlier releases. Only migration code should
 * reference these; everything else goes through the current app name.
 */
export const LEGACY_APP_NAMES = ["keel"] as const;

/** Lowercase, filesystem- and storage-safe product name. */
export function normalizeAppName(value: string | null | undefined): string {
	const trimmed = value?.trim().toLowerCase();
	if (!trimmed) return DEFAULT_APP_NAME;
	const cleaned = trimmed.replace(/[^a-z0-9._-]+/g, "-").replace(/^[.-]+|[.-]+$/g, "");
	return cleaned || DEFAULT_APP_NAME;
}

/* ------------------------------------------------------------------ */
/* Chat messages (structurally identical to the engine CoreMessage)     */
/* ------------------------------------------------------------------ */

export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";
export const ThinkingLevelSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]);
export type StopReason = "stop" | "tool_use" | "length" | "aborted" | "error";

export interface TokenUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	costTotal?: number;
}

export type ContentBlock =
	| { type: "text"; text: string }
	| { type: "thinking"; thinking: string; durationMs?: number }
	| { type: "tool_call"; callId: string; name: string; args: Record<string, unknown> }
	| { type: "image"; data: string; mimeType: string };

export interface UserMessage {
	role: "user";
	content: string | ContentBlock[];
	timestamp: number;
}

export interface MessageTiming {
	/** Request start → first streamed token delta (ms). */
	ttftMs: number;
	/** Request start → completed response (ms). */
	durationMs: number;
}

export interface AssistantMessage {
	role: "assistant";
	content: ContentBlock[];
	stopReason: StopReason;
	errorMessage?: string;
	usage?: TokenUsage;
	/** Runtime timing captured by the engine (absent on imported / legacy messages). */
	timing?: MessageTiming;
	timestamp: number;
}

export interface ToolResultMessage {
	role: "tool_result";
	callId: string;
	toolName: string;
	content: ContentBlock[];
	isError: boolean;
	timestamp: number;
}

export type ChatMessage = UserMessage | AssistantMessage | ToolResultMessage;

/* ------------------------------------------------------------------ */
/* Workspaces & files                                                   */
/* ------------------------------------------------------------------ */

export type WorkspaceKind = "local" | "ssh";

export interface SshWorkspaceInfo {
	host: string;
	port: number;
	username: string;
	authType: "password" | "privateKey";
	privateKeyPath?: string;
	/** Whether a password / passphrase is stored for this workspace. */
	hasSecret: boolean;
}

/** A saved remote connection: host/port/username/auth only — no directory (projects pick their own folder). */
export interface SshConnectionInfo {
	id: string;
	/** Display name (配置名称), defaults to `user@host`. */
	name: string;
	host: string;
	port: number;
	username: string;
	authType: "password" | "privateKey";
	privateKeyPath?: string;
	hasSecret: boolean;
	createdAt: number;
	updatedAt: number;
}

export interface Workspace {
	id: string;
	name: string;
	kind: WorkspaceKind;
	/** Local absolute path, or the remote absolute directory for SSH workspaces. */
	path: string;
	createdAt: number;
	/** Set when the project is archived (hidden from the active sidebar, shown in the archive panel). */
	archivedAt?: number;
	ssh?: SshWorkspaceInfo;
}

export const SshConfigInput = z.object({
	host: z.string().trim().min(1).max(255),
	port: z.number().int().min(1).max(65535).optional(),
	username: z.string().trim().min(1).max(128),
	authType: z.enum(["password", "privateKey"]),
	password: z.string().max(1024).optional(),
	privateKeyPath: z.string().trim().min(1).max(1000).optional(),
	passphrase: z.string().max(1024).optional(),
	remotePath: z.string().trim().min(1).max(1000),
});
export type SshConfigInput = z.infer<typeof SshConfigInput>;

/** Save (create or update) a directory-less remote connection config ("记住此连接"). */
export const SaveSshConnectionInput = z.object({
	id: z.string().min(1).optional(),
	name: z.string().trim().max(80).optional(),
	host: z.string().trim().min(1).max(255),
	port: z.number().int().min(1).max(65535).optional(),
	username: z.string().trim().min(1).max(128),
	authType: z.enum(["password", "privateKey"]),
	password: z.string().max(1024).optional(),
	privateKeyPath: z.string().trim().min(1).max(1000).optional(),
	passphrase: z.string().max(1024).optional(),
});
export type SaveSshConnectionInput = z.infer<typeof SaveSshConnectionInput>;

/** Create an SSH project: explicit credentials OR a saved `connectionId`, plus the chosen remote directory. */
export const SshWorkspaceInput = z.object({
	connectionId: z.string().min(1).optional(),
	host: z.string().trim().min(1).max(255).optional(),
	port: z.number().int().min(1).max(65535).optional(),
	username: z.string().trim().min(1).max(128).optional(),
	authType: z.enum(["password", "privateKey"]).optional(),
	password: z.string().max(1024).optional(),
	privateKeyPath: z.string().trim().min(1).max(1000).optional(),
	passphrase: z.string().max(1024).optional(),
	remotePath: z.string().trim().min(1).max(1000),
	/** "记住此连接": store the directory-less connection config when opening the project (default true). */
	remember: z.boolean().optional(),
	/** Optional display name for the saved connection (配置名称). */
	connectionName: z.string().trim().max(80).optional(),
});
export type SshWorkspaceInput = z.infer<typeof SshWorkspaceInput>;

/** Browse remote directories using explicit credentials or a saved connection id (folder picker). */
export const SshBrowseInput = z.object({
	connectionId: z.string().min(1).optional(),
	host: z.string().trim().min(1).max(255).optional(),
	port: z.number().int().min(1).max(65535).optional(),
	username: z.string().trim().min(1).max(128).optional(),
	authType: z.enum(["password", "privateKey"]).optional(),
	password: z.string().max(1024).optional(),
	privateKeyPath: z.string().trim().min(1).max(1000).optional(),
	passphrase: z.string().max(1024).optional(),
	remotePath: z.string().trim().max(1000).optional(),
});
export type SshBrowseInput = z.infer<typeof SshBrowseInput>;

export interface BrowseDirectoryEntry {
	name: string;
	path: string;
}

export interface SshDirectoryListing {
	path: string;
	parent: string | null;
	directories: BrowseDirectoryEntry[];
}

/** Browse local directories on the server host (folder picker for new local workspaces). */
export const LocalBrowseInput = z.object({
	path: z.string().trim().max(1000).optional(),
});
export type LocalBrowseInput = z.infer<typeof LocalBrowseInput>;

/** Create a new folder inside a local directory (folder picker "new folder" button). */
export const LocalMkdirInput = z.object({
	path: z.string().trim().min(1).max(1000),
	name: z.string().trim().min(1).max(200),
});
export type LocalMkdirInput = z.infer<typeof LocalMkdirInput>;

/** "以项目打开": open a sub-folder of an existing workspace as its own project (same machine / SSH credentials). */
export const OpenSubfolderInput = z.object({
	/** POSIX-style path relative to the workspace root, e.g. `packages/engine`. */
	path: z.string().trim().min(1).max(2000),
});
export type OpenSubfolderInput = z.infer<typeof OpenSubfolderInput>;

/** Rename a project (workspace display name). */
export const RenameWorkspaceInput = z.object({
	name: z.string().trim().min(1).max(100),
});
export type RenameWorkspaceInput = z.infer<typeof RenameWorkspaceInput>;

/** Update a project: display name and/or archive state. */
export const UpdateWorkspaceInput = z.object({
	name: z.string().trim().min(1).max(100).optional(),
	archived: z.boolean().optional(),
});
export type UpdateWorkspaceInput = z.infer<typeof UpdateWorkspaceInput>;

export interface LocalDirectoryListing {
	/** Current absolute directory, or "" for the Windows virtual drives view ("此电脑"). */
	path: string;
	/** Parent directory; "" (the Windows drives view) for a drive root, null only in the drives view or POSIX "/". */
	parent: string | null;
	directories: BrowseDirectoryEntry[];
	files: BrowseDirectoryEntry[];
	roots: { name: string; path: string }[];
}

/** Candidate local SSH private keys discovered under ~/.ssh. */
export interface SshPrivateKeyCandidate {
	name: string;
	path: string;
}

export interface SshPrivateKeyList {
	directory: string;
	keys: SshPrivateKeyCandidate[];
}

export interface FileEntry {
	name: string;
	/** Posix-style path relative to the workspace root. */
	path: string;
	kind: "file" | "dir";
	size?: number;
}

export interface FileContent {
	path: string;
	kind: "text" | "image" | "binary";
	size: number;
	content?: string;
	dataUrl?: string;
	truncated?: boolean;
}

/* ------------------------------------------------------------------ */
/* File manager (right sidebar files tab — absolute paths on the host)  */
/* ------------------------------------------------------------------ */

export interface FsEntry {
	name: string;
	/** Absolute path on the workspace host, canonicalised with forward slashes. */
	path: string;
	kind: "file" | "dir" | "drive";
	/** Dot-prefixed hidden entry (hidden unless "显示隐藏文件" is on). */
	hidden?: boolean;
	/** POSIX-style path relative to the workspace root when the entry lives inside it. */
	rel?: string;
	/** Search results only: path relative to the directory that was searched. */
	relToDir?: string;
}

export type FsPlaceId = "this-pc" | "home" | "root" | "downloads" | "desktop" | "documents";

export interface FsPlace {
	id: FsPlaceId;
	label: string;
	/** Absolute directory path; empty string is the virtual "此电脑" drives view. */
	path: string;
}

export interface FsListing {
	/** Current absolute directory, or "" for the virtual "此电脑" drives view. */
	dir: string;
	parent: string | null;
	entries: FsEntry[];
	places: FsPlace[];
	/** Absolute user home directory on the workspace host. */
	home: string;
	/** Absolute workspace root on the workspace host. */
	root: string;
	platform: "win32" | "posix";
}

export interface FsSearchResult {
	base: string;
	entries: FsEntry[];
	truncated?: boolean;
}

/** Open an absolute folder on the workspace host as its own project ("以项目打开" from the file manager). */
export const OpenDirectoryInput = z.object({
	path: z.string().trim().min(1).max(4000),
});
export type OpenDirectoryInput = z.infer<typeof OpenDirectoryInput>;

/* ------------------------------------------------------------------ */
/* Conversations                                                        */
/* ------------------------------------------------------------------ */

/**
 * Per-conversation permission mode:
 * - `full`: filesystem tools and shell may access paths outside the workspace;
 * - `workspace` (default): file tools are confined to the workspace root;
 * - `readonly`: only read-only tools are exposed/allowed (no writes, no shell/commands).
 */
export const CONVERSATION_PERMISSIONS = ["full", "workspace", "readonly"] as const;
export type ConversationPermission = (typeof CONVERSATION_PERMISSIONS)[number];
export const ConversationPermissionSchema = z.enum(CONVERSATION_PERMISSIONS);
export const DEFAULT_CONVERSATION_PERMISSION: ConversationPermission = "workspace";
export const CONVERSATION_KINDS = ["main", "acp"] as const;
export type ConversationKind = (typeof CONVERSATION_KINDS)[number];

export interface Conversation {
	id: string;
	title: string;
	workspaceId: string;
	/** "main" (default) for engine conversations; "acp" for external ACP worker chats sharing this table. */
	kind?: ConversationKind;
	/** ACP engine profile id when `kind === "acp"` (e.g. "claude", "codex"). */
	agent?: string;
	model: string | null;
	createdAt: number;
	updatedAt: number;
	/** Extra system prompt section injected for turns of this conversation (e.g. external channel origin). */
	extraSystemPrompt?: string;
	/** Missing on older records: treat as `workspace`. */
	permission?: ConversationPermission;
	/** Per-conversation thinking effort remembered across turns and switches (null/undefined = caller default). */
	thinkingLevel?: ThinkingLevel | null;
	forkedFrom?: string;
	/** Set when this conversation was created by a scheduled task run. */
	scheduleId?: string;
	/** Set when the conversation is archived (hidden from its project list, shown in the archive panel). */
	archivedAt?: number;
	/** Set when the conversation was created by importing an old/exported transcript. */
	importedFrom?: ConversationImportOrigin;
}

export interface ConversationSummary extends Conversation {
	preview: string;
	messageCount: number;
	/** True while a turn is running (or being prepared) for this conversation. */
	running?: boolean;
	/** True when the most recent turn ended via user abort or model/transport error. */
	interruptedTurn?: boolean;
}

/* ------------------------------------------------------------------ */
/* Background tasks (bg_task)                                           */
/* ------------------------------------------------------------------ */

export type BgTaskRunStatus = "running" | "exited" | "failed" | "stopped";

export interface BgTaskInfo {
	taskId: string;
	workspaceId: string;
	workspaceName: string;
	kind: "local" | "ssh";
	name: string;
	command: string;
	cwd: string;
	status: BgTaskRunStatus;
	exitCode?: number;
	pid?: number;
	error?: string;
	startedAt: number;
}

export interface BgTasksView {
	tasks: BgTaskInfo[];
}

export interface BgTaskOutputView {
	taskId: string;
	status: BgTaskRunStatus;
	exitCode?: number;
	output: string;
}

/** One message together with its transcript entry id (used for re-ask / fork / edit actions). */
export interface MessageEntry {
	id: string;
	message: ChatMessage;
	/** Monotonic transcript sequence number (server pages use it as the pagination cursor). */
	seq?: number;
	/**
	 * Client-only stable React/render key: when an optimistic/live entry is replaced by its persisted server
	 * entry (different transcript id), this keeps the DOM/flow keys intact so streaming does not remount or
	 * flicker the message flow. Falls back to `id` when absent.
	 */
	stableKey?: string;
}

/** A compaction node on the active branch, rendered as a divider in the transcript (summary is read-only). */
export interface CompactionMark {
	id: string;
	/** Transcript sequence number; used to position the divider relative to message entries. */
	seq: number;
	timestamp: number;
	/** Structured summary body (State / Pinned / Digest) without the `[Conversation Summary]` prefix. */
	summary: string;
	keepFromId: string | null;
}

export interface ConversationStats {
	contextTokens: number | null;
	responseMs: number | null;
	replyTokensPerSec: number | null;
	cacheHitRate: number | null;
	promptTokens: number;
	cacheReadTokens: number;
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheWriteTokens: number;
	totalCostUSD: number;
	hasUsage: boolean;
}

export interface ConversationDetail extends Conversation {
	messages: ChatMessage[];
	entries: MessageEntry[];
	/** Compaction nodes on the active branch (loaded page range), for transcript dividers. */
	compactions?: CompactionMark[];
	/** Matched summary preview (last human text message). */
	preview?: string;
	messageCount?: number;
	hasEarlier?: boolean;
	nextBeforeSeq?: number | null;
	totalEntries?: number;
	leafId?: string | null;
	stats?: ConversationStats | null;
	/** True while a turn is running (or being prepared) for this conversation. */
	running?: boolean;
	/** True when the most recent turn ended via user abort or model/transport error. */
	interruptedTurn?: boolean;
}

export interface ConversationEntriesPage {
	entries: MessageEntry[];
	/** Compaction nodes in the same seq range as the returned message entries. */
	compactions?: CompactionMark[];
	hasEarlier: boolean;
	nextBeforeSeq: number | null;
	totalEntries: number;
	leafId: string | null;
	messageCount: number;
	preview?: string;
	stats?: ConversationStats | null;
}

/* ------------------------------------------------------------------ */
/* Interactions: pending question / answers                            */
/* ------------------------------------------------------------------ */

export type InteractionStatus = "pending" | "answered" | "cancelled" | "approved" | "denied";

export interface ApprovalRequest {
	tool: string;
	/** Command or short summary of what will run. */
	command: string;
	reason: string;
	/** 内置规则理由代码（前端据此用当前语言渲染 approval.reason.<code>） */
	reasonCode?: string;
	args: Record<string, unknown>;
}

export interface QuestionOption {
	label: string;
}

export interface QuestionItem {
	id: string;
	question: string;
	options?: QuestionOption[];
	multiSelect?: boolean;
	allowCustom?: boolean;
}

/** Answers keyed by question id: single choice / custom text → string, multi-select → string[]. */
export type QuestionAnswers = Record<string, string | string[]>;

export interface InteractionView {
	id: string;
	conversationId: string;
	callId: string;
	kind: "question" | "approval";
	status: InteractionStatus;
	/** Empty for approval interactions. */
	questions: QuestionItem[];
	/** Present when kind === "approval". */
	approval?: ApprovalRequest;
	answers?: QuestionAnswers;
	createdAt: number;
	resolvedAt?: number;
}

export const InteractionRespondInput = z.object({
	answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])).optional(),
	cancel: z.boolean().optional(),
	/** Approval interactions: true = allow, false/omitted = deny. */
	approve: z.boolean().optional(),
});
export type InteractionRespondInput = z.infer<typeof InteractionRespondInput>;

/* ------------------------------------------------------------------ */
/* Prompt history (composer Up/Down navigation, text + references)     */
/* ------------------------------------------------------------------ */

export type PromptHistoryRefKind = "file" | "dir" | "lines" | "conversation" | "other";

export interface PromptHistoryRange {
	start: number;
	end: number;
}

export interface PromptHistoryRef {
	id: string;
	kind: PromptHistoryRefKind;
	path: string;
	label: string;
	ranges?: PromptHistoryRange[];
}

export interface PromptHistoryEntry {
	text: string;
	refs: PromptHistoryRef[];
	ts: number;
}

/** Append one submitted composer entry; references are optional and normalized server-side. */
export const PromptHistoryAppendInput = z.object({
	workspaceId: z.string().max(200).optional(),
	text: z.string().trim().min(1).max(100_000),
	refs: z
		.array(
			z.object({
				id: z.string().max(200).optional(),
				kind: z.enum(["file", "dir", "lines", "conversation", "other"]),
				path: z.string().max(4000),
				label: z.string().max(500).optional(),
				ranges: z
					.array(
						z.object({
							start: z.number().int().min(1).max(10_000_000),
							end: z.number().int().min(1).max(10_000_000),
						}),
					)
					.max(1000)
					.optional(),
			}),
		)
		.max(64)
		.optional(),
});
export type PromptHistoryAppendInput = z.infer<typeof PromptHistoryAppendInput>;

/* ------------------------------------------------------------------ */
/* Todos (conversation task checklist)                                  */
/* ------------------------------------------------------------------ */

export type TodoStatus = "pending" | "in_progress" | "completed";
export type TodoPriority = "high" | "medium" | "low";

export interface TodoItem {
	id: string;
	content: string;
	status: TodoStatus;
	priority?: TodoPriority;
}

/* ------------------------------------------------------------------ */
/* Subagents                                                            */
/* ------------------------------------------------------------------ */

export type SubagentStatus = "running" | "done" | "error" | "cancelled";

export interface SubagentUsage {
	inputTokens: number;
	outputTokens: number;
}

/** One subagent run (root conversation = `parentConversationId`; nested runs carry `parentSubagentId`). */
export interface SubagentRun {
	id: string;
	parentConversationId: string;
	/** Direct parent subagent when this run was spawned by another subagent (nested delegation). */
	parentSubagentId?: string;
	/** Tool call id of the `spawn_subagent` call in the parent (sub)transcript. */
	parentCallId: string;
	title: string;
	task: string;
	readOnly: boolean;
	background: boolean;
	model: string;
	depth: number;
	status: SubagentStatus;
	startedAt: number;
	finishedAt?: number;
	durationMs?: number;
	summary?: string;
	error?: string;
	steps?: number;
	usage?: SubagentUsage;
	/** Live human-readable last activity (e.g. `read src/app.ts`). */
	lastActivity?: string;
	currentTool?: string;
	/** Archived subagents are hidden from the sidebar tree and listed in the archive panel. */
	archivedAt?: number;
}

export interface SubagentDetail {
	run: SubagentRun;
	entries: MessageEntry[];
	hasEarlier?: boolean;
	nextBeforeSeq?: number | null;
	totalEntries?: number;
}

export interface SubagentEntriesPage {
	run: SubagentRun;
	entries: MessageEntry[];
	hasEarlier: boolean;
	nextBeforeSeq: number | null;
	totalEntries: number;
	leafId?: string | null;
	messageCount?: number;
}

/** Rename / archive a subagent run (same affordances as a normal conversation row). */
export const SubagentUpdateInput = z.object({
	title: z.string().trim().min(1).max(200).optional(),
	archived: z.boolean().optional(),
});
export type SubagentUpdateInput = z.infer<typeof SubagentUpdateInput>;

/** Follow-up message to a finished subagent (shown/used like a normal conversation turn). */
export const SubagentTurnInput = z.object({
	text: z.string().trim().min(1).max(200_000),
	model: z.string().min(1).nullable().optional(),
	thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).optional(),
});
export type SubagentTurnInput = z.infer<typeof SubagentTurnInput>;

/* ------------------------------------------------------------------ */
/* Inbox: async agent notifications (background subagents, link replies) */
/* ------------------------------------------------------------------ */

export type InboxItemKind = "subagent" | "link" | "link_reply";

export interface InboxItem {
	id: string;
	conversationId: string;
	kind: InboxItemKind;
	title: string;
	/** Full notice text injected into the conversation when delivered. */
	body: string;
	sourceId?: string;
	createdAt: number;
	deliveredAt?: number;
}

/* ------------------------------------------------------------------ */
/* Schedules                                                            */
/* ------------------------------------------------------------------ */

export type ScheduleRunStatus = "running" | "ok" | "error" | "skipped";

export interface Schedule {
	id: string;
	name: string;
	cron: string;
	timezone: string | null;
	prompt: string;
	workspaceId: string;
	model: string | null;
	/** Optional thinking level override for scheduled runs (null/undefined = engine default). */
	thinkingLevel?: ThinkingLevel | null;
	/** When true, all runs append to the same conversation instead of creating a new one each time. */
	reuseConversation?: boolean;
	/** The persistent conversation used by reuse mode (created lazily on the first run). */
	conversationId?: string;
	/** Minutes after a missed trigger during which a catch-up run may fire on startup (0/undefined = never catch up). */
	missedRunGraceMinutes?: number;
	enabled: boolean;
	createdAt: number;
	updatedAt: number;
	lastRunAt?: number;
	lastStatus?: ScheduleRunStatus;
	nextRunAt?: number;
}

export interface ScheduleRun {
	id: string;
	scheduleId: string;
	status: ScheduleRunStatus;
	conversationId?: string;
	startedAt: number;
	finishedAt?: number;
	error?: string;
}

/* ------------------------------------------------------------------ */
/* Magpie (model gateway)                                               */
/* ------------------------------------------------------------------ */

export interface MagpieModel {
	/** Full magpie model id, e.g. `auto/deepseek-v4.1-flash-free` or `opencode-go/...`. */
	id: string;
	provider: string;
	name: string;
	contextWindow: number;
	maxTokens: number;
	reasoning: boolean;
	reasoningLevels: string[];
	inputModalities: string[];
	/** Whether magpie reports this model as free to use. */
	free?: boolean;
	/** Per-token list prices; absent when the provider publishes none (unpriced model). */
	pricing?: MagpieModelPricing;
}

/**
 * Per-token prices (USD per token) exactly as magpie's `/v1/models` publishes them.
 * Missing keys mean "not published" and count as 0; magpie's own 30d usage accounting uses the same
 * four buckets, so `tokens × pricing` matches magpie's reported cost to the cent.
 */
export interface MagpieModelPricing {
	prompt?: number;
	completion?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

/** One quota window of a provider account, e.g. a 5-hour or monthly plan window. */
export interface MagpieQuotaWindow {
	/** Window label as the provider names it, e.g. `5 hours`, `Month`. */
	name: string;
	/** Percent already consumed (0-100). */
	used: number;
	/** Percent still available (0-100). */
	remaining: number;
	/** Absolute amount consumed inside the window, when the provider reports one. */
	amount: number | null;
	/** Absolute size of the window, when the provider reports one. */
	limit: number | null;
	/** Unit of `amount` / `limit`, e.g. `credits`, `USD`. */
	unit: string;
	/** Provider-formatted reading, e.g. `295.06 / 400` or `5%`. */
	display: string;
	/** ISO timestamp of the next reset, when known. */
	resetsAt: string | null;
	/** Informational window (extra credits, …) rather than the plan's main allowance. */
	aside: boolean;
}

/** Quota reading for one provider account; a provider may have several accounts. */
export interface MagpieQuotaCard {
	/** Provider id — matches `MagpieModel.provider`. */
	provider: string;
	/** Provider display name. */
	name: string;
	/** `subscription`, `credits`, … as reported by magpie. */
	kind: string;
	plan: string | null;
	/** Account label (a provider can have several accounts, each with its own card). */
	user: string;
	/** Stable account key, e.g. `workbuddy-ai/darg-claw-bot`. */
	pin: string;
	windows: MagpieQuotaWindow[];
	/** Error text when the provider could not be read. */
	error: string | null;
	/** Formatted account balance for balance-type providers (e.g. `¥0.63` or `$12.40`), when magpie reports one. */
	balance?: string | null;
}

/** Status of the magpie web UI that moor hosts behind its own `/magpie/` proxy. */
export interface MagpieWebStatus {
	/** True once the magpie web process answered and the proxy can forward to it. */
	ready: boolean;
	/** Browser-facing path of the embedded UI (`/magpie/`). */
	path: string;
	/** Last failure, when the UI could not be started. */
	error: string | null;
}

export interface MagpieStatus {
	installed: boolean;
	binaryPath: string | null;
	version: string | null;
	gatewayRunning: boolean;
	gatewayUrl: string;
	gatewayVersion: string | null;
	models: MagpieModel[];
	installing: boolean;
	installSupported: boolean;
	error: string | null;
}

export interface MagpieProvider {
	id: string;
	name: string;
	host: string;
	enabled: boolean;
	summary: string;
	usedBy: string;
}

export interface MagpiePreset {
	group: string;
	id: string;
	name: string;
}

/** A model known to a magpie provider (exposed or hidden in its catalog). */
export interface MagpieProviderModel {
	/** Provider-local model id (without the `<provider>/` prefix). */
	id: string;
	name: string;
	/** Whether this model is currently exposed by the provider. */
	exposed: boolean;
	reasoning: boolean;
	reasoningLevels: string[];
	inputModalities: string[];
	contextWindow?: number;
	maxTokens?: number;
}

/* ------------------------------------------------------------------ */
/* WebSocket events                                                     */
/* ------------------------------------------------------------------ */

/** A user message accepted while a turn is already running (steer = inject into the current turn, follow_up = run next). */
export interface PendingUserMessage {
	id: string;
	text: string;
	mode: "steer" | "follow_up";
	createdAt: number;
	/** Upload attachments referenced in `text` (images can be previewed inline; text retains `@path` refs). */
	attachments?: AttachmentMeta[];
}

export type ChatEventPayload =
	| { type: "queue_updated"; items: PendingUserMessage[] }
	| { type: "todos_updated"; todos: TodoItem[] }
	| { type: "turn_start"; step: number }
	| { type: "text_delta"; delta: string }
	| { type: "thinking_delta"; delta: string }
	| { type: "tool_call_delta"; callId: string; name: string; delta: string }
	| { type: "tool_exec_start"; callId: string; name: string; args: Record<string, unknown> }
	| {
			type: "tool_exec_end";
			callId: string;
			name: string;
			content: ContentBlock[];
			isError: boolean;
	  }
	| { type: "assistant_message"; message: AssistantMessage }
	| { type: "model_retry"; attempt: number; maxRetries: number; delayMs: number; errorMessage: string }
	| {
			/** Context was compacted (older history replaced by a structured summary); refresh the transcript for the divider. */
			type: "context_compacted";
			trigger: "model" | "auto" | "overflow" | "manual";
			keptCount: number;
			tokensBefore?: number;
			tokensAfter?: number;
	  }
	| { type: "turn_end"; aborted: boolean; steps: number; error?: string };

export type ChatEvent = ChatEventPayload & { conversationId: string; seq: number };

export * from "./plugin.js";

export type ServerEvent =
	| { channel: "plugin"; pluginId: string; epoch: number; type: string; payload: unknown }
	| ({ channel: "chat" } & ChatEvent)
	| { channel: "magpie"; type: "status_changed" }
	| { channel: "conversations"; type: "updated"; conversationId: string; model: string | null; thinkingLevel: ThinkingLevel | null }
	| { channel: "schedules"; type: "changed" }
	| { channel: "update"; type: "status_changed" }
	| { channel: "interaction"; conversationId: string; interaction: InteractionView }
	| { channel: "subagent"; parentConversationId: string; subagent: SubagentRun }
	| { channel: "links"; conversationId: string; type: "changed"; peerConversationId?: string }
	| { channel: "auto"; type: "changed"; runId: string; status?: AutoRunStatus; pauseReason?: AutoPauseReason | null; error?: string | null; goal?: string; applyStatus?: AutoApplyInfo["status"] | null };

export interface ClientWsMessage {
	type: "subscribe";
	conversationId: string;
}

/* ------------------------------------------------------------------ */
/* Request schemas                                                      */
/* ------------------------------------------------------------------ */

export const CreateConversationInput = z.object({
	title: z.string().trim().min(1).max(200).optional(),
	workspaceId: z.string().min(1),
	extraSystemPrompt: z.string().max(4000).optional(),
	model: z.string().nullable().optional(),
	thinkingLevel: ThinkingLevelSchema.nullable().optional(),
	permission: ConversationPermissionSchema.optional(),
	/** Internal/host schedule origin: marks the conversation as a scheduled-task run. */
	scheduleId: z.string().min(1).max(120).optional(),
});
export type CreateConversationInput = z.infer<typeof CreateConversationInput>;

export const CreateAcpConversationInput = z.object({
	agent: z.string().trim().min(1).max(80),
	workspaceId: z.string().min(1).optional(),
	cwd: z.string().min(1).optional(),
	prompt: z.string().optional(),
});
export type CreateAcpConversationInput = z.infer<typeof CreateAcpConversationInput>;

/** Shared ACP tool call shape used by both task viewer and ACP chat turns. */
export interface AcpToolCallRecord {
	toolCallId: string;
	title: string;
	name?: string | null;
	kind?: string | null;
	status?: string | null;
	rawInput?: unknown;
	rawOutput?: unknown;
	content?: unknown;
	locations?: unknown;
	updatedAt?: number;
}

export interface AcpTurnEvent {
	seq: number;
	at: number;
	kind: string;
	text?: string;
	toolCallId?: string;
	title?: string;
	status?: string;
	approvalId?: string;
	optionId?: string;
	raw?: unknown;
}

export interface AcpApprovalOption {
	optionId: string;
	name: string;
	kind: string;
}

export interface AcpChatApprovalView {
	id: string;
	chatId: string;
	turnId: string;
	sessionId: string;
	title: string;
	toolCall?: unknown;
	options: AcpApprovalOption[];
	warning?: string;
	createdAt: number;
	status: "pending" | "answered" | "cancelled" | "timeout";
	response?: { outcome: "selected"; optionId: string } | { outcome: "cancelled" };
}

export type AcpTurnStatus = "queued" | "running" | "done" | "error" | "cancelled";

export interface AcpTurnView {
	id: string;
	/** Monotonic 1-based turn number within its chat (cursor for keyset pagination). */
	seq: number;
	prompt: string;
	status: AcpTurnStatus;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	output: string;
	thinking: string;
	tools: AcpToolCallRecord[];
	plan?: unknown;
	usage?: unknown;
	events?: AcpTurnEvent[];
	stopReason?: string;
	error?: string;
	result?: string;
}

export interface AcpTurnConfigOptionValue {
	value: string;
	name: string;
	description?: string;
	group?: string;
}

export interface AcpTurnConfigOption {
	id: string;
	name: string;
	description?: string;
	category?: string;
	type: "select" | "boolean";
	currentValue: string | boolean;
	options?: AcpTurnConfigOptionValue[];
}

export interface AcpTurnsPage {
	/** Lightweight session metadata needed by the chat header and model picker (no turn bodies). */
	meta: {
		agent: string;
		title: string;
		cwd: string;
		sessionId?: string;
		model?: string;
		configOptions?: AcpTurnConfigOption[];
	};
	turns: AcpTurnView[];
	hasEarlier: boolean;
	nextBeforeSeq: number | null;
	totalTurns: number;
	/** Approvals belonging to turns on this page plus every still-pending approval of the chat. */
	approvals: AcpChatApprovalView[];
	pendingApprovals: AcpChatApprovalView[];
	running: boolean;
}

export const UpdateConversationInput = z.object({
	extraSystemPrompt: z.string().max(4000).nullable().optional(),
	title: z.string().trim().min(1).max(200).optional(),
	model: z.string().nullable().optional(),
	thinkingLevel: ThinkingLevelSchema.nullable().optional(),
	permission: ConversationPermissionSchema.optional(),
	archived: z.boolean().optional(),
});
export type UpdateConversationInput = z.infer<typeof UpdateConversationInput>;

export const ForkConversationInput = z.object({
	/** Transcript entry id to fork from; defaults to the current leaf. */
	leafId: z.string().optional(),
	title: z.string().trim().min(1).max(200).optional(),
});
export type ForkConversationInput = z.infer<typeof ForkConversationInput>;

export const StartTurnInput = z.object({
	text: z.string().trim().min(1).max(200_000),
	model: z.string().min(1).nullable().optional(),
	thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).optional(),
	/** Optional permission override: applied to and persisted on the conversation for this turn. */
	permission: ConversationPermissionSchema.optional(),
	/**
	 * When a turn is already running: `steer` injects the message into the current turn (after the current
	 * tool step), `queue` runs it as the next turn after the current one finishes. Omit to reject with 409.
	 */
	delivery: z.enum(["steer", "queue"]).optional(),
});
export type StartTurnInput = z.infer<typeof StartTurnInput>;

/** Rewind to a user message and run the turn again (optionally with edited text). */
export const ReaskInput = z.object({
	text: z.string().trim().min(1).max(200_000).optional(),
	model: z.string().min(1).nullable().optional(),
	thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).optional(),
	permission: ConversationPermissionSchema.optional(),
});
export type ReaskInput = z.infer<typeof ReaskInput>;

/** Re-answer a `question` tool call (questionnaire) and re-run the turn from that point on. */
export const QuestionReanswerInput = z.object({
	answers: z.record(z.string(), z.union([z.string(), z.array(z.string())])),
	model: z.string().min(1).nullable().optional(),
	thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).optional(),
	permission: ConversationPermissionSchema.optional(),
});
export type QuestionReanswerInput = z.infer<typeof QuestionReanswerInput>;

export const CreateWorkspaceInput = z.object({
	kind: z.enum(["local", "ssh"]).optional(),
	name: z.string().trim().min(1).max(100).optional(),
	/** Required for local workspaces; ignored for SSH (use ssh.remotePath). */
	path: z.string().trim().min(1).optional(),
	ssh: SshWorkspaceInput.optional(),
});
export type CreateWorkspaceInput = z.infer<typeof CreateWorkspaceInput>;

export const WriteFileInput = z.object({
	path: z.string().trim().min(1),
	content: z.string(),
});
export type WriteFileInput = z.infer<typeof WriteFileInput>;

export const MkdirInput = z.object({
	path: z.string().trim().min(1),
});
export type MkdirInput = z.infer<typeof MkdirInput>;

export const RenamePathInput = z.object({
	from: z.string().trim().min(1),
	to: z.string().trim().min(1),
});
export type RenamePathInput = z.infer<typeof RenamePathInput>;

export const CopyPathInput = z.object({
	from: z.string().trim().min(1),
	to: z.string().trim().min(1),
});
export type CopyPathInput = z.infer<typeof CopyPathInput>;

/** File manager single-path action input (compress / reveal in file explorer). Absolute host path. */
export const FsPathInput = z.object({
	path: z.string().trim().min(1),
});
export type FsPathInput = z.infer<typeof FsPathInput>;

/** Result of compressing a file/folder in place: the created `.tar.gz` archive next to the source. */
export interface FsArchiveResult {
	path: string;
	name: string;
}

export const ScheduleInput = z.object({
	name: z.string().trim().min(1).max(120),
	cron: z.string().trim().min(1).max(120),
	timezone: z.string().trim().min(1).max(80).nullable().optional(),
	prompt: z.string().trim().min(1).max(20_000),
	workspaceId: z.string().min(1),
	model: z.string().min(1).nullable().optional(),
	thinkingLevel: z.enum(["off", "minimal", "low", "medium", "high", "xhigh"]).nullable().optional(),
	reuseConversation: z.boolean().optional(),
	missedRunGraceMinutes: z.number().int().min(0).max(24 * 60).optional(),
	enabled: z.boolean().optional(),
});
export type ScheduleInput = z.infer<typeof ScheduleInput>;

/* ------------------------------------------------------------------ */
/* Settings: prompts, skills, MCP                                       */
/* ------------------------------------------------------------------ */

export interface ExtraPrompt {
	id: string;
	name: string;
	content: string;
	enabled: boolean;
}

/** Context-window strategy attached to a prompt profile (auto-compaction + what context gets injected). */
export interface PromptContextStrategy {
	/** Master switch for context compaction: automatic fallback, overflow retry, and model-initiated compaction. */
	autoCompact: boolean;
	/** Hard threshold: fraction of the model context window where automatic fallback compaction triggers (0.1 - 0.95). */
	compactThreshold: number;
	/** Enable model-initiated compaction: the `compact_context` tool plus budget reminders (default true). */
	modelCompaction: boolean;
	/** Soft threshold: fraction of the model context window where the model is nudged to consider compacting (0.1 - 0.9, < compactThreshold). */
	compactNudgeThreshold: number;
	/** Recent messages kept verbatim after compaction (0 - 50). */
	keepRecentMessages: number;
	/** Extra instructions appended to the compaction summary prompt. */
	compactInstructions: string;
	/** Microcompact: replace old (non-error) tool results with a placeholder in model requests. */
	microcompact: boolean;
	/** Number of most recent tool results kept verbatim when microcompact is on (0 - 50). */
	keepRecentToolResults: number;
	/** Max characters per tool result sent to the model; 0 = unlimited (0 - 500000). */
	toolResultMaxChars: number;
	/** Inject discovered project/global context files (AGENTS.md / CLAUDE.md / .pi). */
	includeContextFiles: boolean;
	/** Max total characters of context files injected into the prompt; 0 = unlimited (0 - 1000000). */
	contextFilesMaxChars: number;
	/** Inject persistent memory (global + current workspace). */
	includeMemory: boolean;
	/** Inject the available-skills list. */
	includeSkills: boolean;
}

/** One switchable prompt configuration: base system prompt + context strategy. */
export interface PromptProfile {
	id: string;
	name: string;
	description: string;
	builtin?: boolean;
	systemPrompt: string;
	context: PromptContextStrategy;
}

export type McpTransport = "stdio" | "http";

export interface McpServerRecord {
	id: string;
	name: string;
	enabled: boolean;
	transport: McpTransport;
	/** stdio: executable (e.g. `npx`, `node`, `uvx`). */
	command?: string;
	/** stdio: arguments as one shell-like line (quoted segments supported). */
	args?: string;
	/** stdio: extra environment variables, one `KEY=VALUE` per line. */
	env?: string;
	/** http: Streamable HTTP endpoint URL. */
	url?: string;
}

export interface McpToolInfo {
	name: string;
	description: string;
	inputSchema?: Record<string, unknown>;
}

export interface McpServerTestResult {
	ok: boolean;
	tools: McpToolInfo[];
	error?: string;
}

export interface SkillInfo {
	name: string;
	description: string;
	filePath: string;
	enabled: boolean;
	/** "project" | "global" | "remote" */
	source: string;
	/** SKILL.md body content (for viewing / editing in the skills manager). */
	content: string;
	/** True when the skill file lives inside the active workspace and can be edited / deleted from the manager. */
	editable: boolean;
}

/** Create or update a workspace skill (writes `.pi/skills/<slug>/SKILL.md`). */
export const SkillSaveInput = z.object({
	workspaceId: z.string().min(1),
	name: z.string().trim().min(1).max(80),
	description: z.string().max(500).optional(),
	content: z.string().max(200_000),
	/** Current name of the skill being edited (lets a rename find and remove the old file). */
	originalName: z.string().trim().min(1).max(120).optional(),
});
export type SkillSaveInput = z.infer<typeof SkillSaveInput>;

export const SkillDeleteInput = z.object({
	workspaceId: z.string().min(1),
	name: z.string().trim().min(1).max(120),
});

export interface PromptPreviewSection {
	id: string;
	title: string;
	priority: number;
	content: string;
}

export interface PromptPreview {
	workspaceId: string;
	workspaceName: string;
	remote: boolean;
	/** Active prompt profile that produced this preview. */
	profileId?: string;
	profileName?: string;
	sections: PromptPreviewSection[];
	fullPrompt: string;
}

/** One tool exposed by the chat runtime (built-in engine tool or MCP tool), as shown in Settings → 工具管理. */
export interface ToolInfo {
	/** Registered function name (e.g. `read`, `bash`, `mcp__filesystem__read_file`). */
	name: string;
	namespace: string;
	source: "builtin" | "mcp";
	serverId?: string;
	serverName?: string;
	description: string;
	/** JSON schema of the tool arguments. */
	parameters: Record<string, unknown>;
	/** Engine capability declarations (`fs:read`, `fs:write`, `exec`, `net`, `spawn`). */
	capabilities: string[];
	readOnly: boolean;
	enabled: boolean;
	/** Engine-declared default exposure (`direct`, `model-only`, `deferred`, …); MCP tools are `direct`. */
	exposure: "direct" | "model-only" | "deferred" | "codemode" | "hidden";
	/** True when the tool is currently loaded on demand (requires `tool_search` to activate). */
	deferred: boolean;
	/** Name + description + schema size in characters (used for context token estimates). */
	chars: number;
	promptGuideline?: string;
}

export interface ToolCatalogError {
	serverId: string;
	serverName: string;
	error: string;
}

export interface ToolsView {
	tools: ToolInfo[];
	disabledTools: string[];
	/** Effective list of tools loaded on demand (builtin + MCP names); all others are sent directly. */
	deferredTools: string[];
	/** Build-in default on-demand list (used by "恢复默认"). */
	defaultDeferredTools: string[];
	mcpErrors: ToolCatalogError[];
}

/** One configurable tool-approval rule: a regex matched against bash / bg_task start commands. */
export interface ApprovalRule {
	id: string;
	label: string;
	pattern: string;
	reason: string;
	/** Localization key suffix for built-in rule labels/reasons (approval.builtin.<reasonCode>.reason). */
	reasonCode?: string;
	enabled: boolean;
	/** True for built-in default rules (informational; editable/disable-able like any other rule). */
	builtin?: boolean;
}

export const ApprovalRuleInput = z.object({
	id: z.string().max(120).optional(),
	label: z.string().max(120).optional(),
	pattern: z.string().min(1).max(1000),
	reason: z.string().max(300).optional(),
	reasonCode: z.string().max(80).optional(),
	enabled: z.boolean().optional(),
	builtin: z.boolean().optional(),
});
export type ApprovalRuleInput = z.infer<typeof ApprovalRuleInput>;

/* ------------------------------------------------------------------ */
/* Settings: notification sounds & system notifications                 */
/* ------------------------------------------------------------------ */

/** Events that can play a sound and/or raise a system notification (Settings → 声音与通知). */
export const SOUND_EVENT_IDS = ["turnEnd", "question", "approval", "error", "aborted"] as const;
export type SoundEventId = (typeof SOUND_EVENT_IDS)[number];

/** Built-in sound presets, synthesized in the browser with Web Audio (no audio files). */
export const SOUND_PRESET_IDS = ["chime", "ding", "rise", "pulse", "alert", "drop"] as const;
export type SoundPresetId = (typeof SOUND_PRESET_IDS)[number];

export interface SoundEventSetting {
	enabled: boolean;
	preset: SoundPresetId;
}

export interface SoundSettings {
	/** Master switch for all notification sounds. */
	enabled: boolean;
	/** Playback volume (0 - 1). */
	volume: number;
	events: Record<SoundEventId, SoundEventSetting>;
}

export const DEFAULT_SOUND_SETTINGS: SoundSettings = {
	enabled: true,
	volume: 0.6,
	events: {
		turnEnd: { enabled: true, preset: "chime" },
		question: { enabled: true, preset: "rise" },
		approval: { enabled: true, preset: "pulse" },
		error: { enabled: true, preset: "alert" },
		aborted: { enabled: true, preset: "drop" },
	},
};

/** Coerce persisted/partial sound settings into a complete, valid shape (old settings.json lacks this field). */
export function normalizeSoundSettings(value: unknown): SoundSettings {
	const raw = value && typeof value === "object" ? (value as Partial<SoundSettings>) : {};
	const rawEvents =
		raw.events && typeof raw.events === "object"
			? (raw.events as Partial<Record<SoundEventId, Partial<SoundEventSetting>>>)
			: {};
	const volume =
		typeof raw.volume === "number" && Number.isFinite(raw.volume)
			? Math.round(Math.min(1, Math.max(0, raw.volume)) * 100) / 100
			: DEFAULT_SOUND_SETTINGS.volume;
	const events = {} as Record<SoundEventId, SoundEventSetting>;
	for (const id of SOUND_EVENT_IDS) {
		const fallback = DEFAULT_SOUND_SETTINGS.events[id];
		const candidate = rawEvents[id];
		const preset =
			typeof candidate?.preset === "string" && (SOUND_PRESET_IDS as readonly string[]).includes(candidate.preset)
				? (candidate.preset as SoundPresetId)
				: fallback.preset;
		events[id] = {
			enabled: typeof candidate?.enabled === "boolean" ? candidate.enabled : fallback.enabled,
			preset,
		};
	}
	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_SOUND_SETTINGS.enabled,
		volume,
		events,
	};
}

export const SoundEventSettingInput = z.object({
	enabled: z.boolean(),
	preset: z.enum(SOUND_PRESET_IDS),
});

export const SoundSettingsInput = z.object({
	enabled: z.boolean(),
	volume: z.number().min(0).max(1),
	events: z.object({
		turnEnd: SoundEventSettingInput,
		question: SoundEventSettingInput,
		approval: SoundEventSettingInput,
		error: SoundEventSettingInput,
		aborted: SoundEventSettingInput,
	}),
});

/** System notifications (browser Notification API) shown when the page is not in front. */
export interface NotificationSettings {
	/** Master switch; actual delivery also requires browser Notification permission. */
	enabled: boolean;
	/** Per-event switches, independent from sound toggles (a stage may notify without sound and vice versa). */
	events: Record<SoundEventId, boolean>;
}

export const DEFAULT_NOTIFICATION_SETTINGS: NotificationSettings = {
	enabled: false,
	events: {
		turnEnd: true,
		question: true,
		approval: true,
		error: true,
		aborted: true,
	},
};

/** Coerce persisted/partial notification settings into a complete, valid shape (old settings.json lacks this field). */
export function normalizeNotificationSettings(value: unknown): NotificationSettings {
	const raw = value && typeof value === "object" ? (value as Partial<NotificationSettings>) : {};
	const rawEvents =
		raw.events && typeof raw.events === "object" ? (raw.events as Partial<Record<SoundEventId, unknown>>) : {};
	const events = {} as Record<SoundEventId, boolean>;
	for (const id of SOUND_EVENT_IDS) {
		const candidate = rawEvents[id];
		events[id] = typeof candidate === "boolean" ? candidate : DEFAULT_NOTIFICATION_SETTINGS.events[id];
	}
	return {
		enabled: typeof raw.enabled === "boolean" ? raw.enabled : DEFAULT_NOTIFICATION_SETTINGS.enabled,
		events,
	};
}

export const NotificationSettingsInput = z.object({
	enabled: z.boolean(),
	events: z.object({
		turnEnd: z.boolean(),
		question: z.boolean(),
		approval: z.boolean(),
		error: z.boolean(),
		aborted: z.boolean(),
	}),
});

/**
 * Where a pending `question` / approval interaction shows up:
 * - `inline`  : only inside the conversation that raised it (card above the composer) — the original behavior.
 * - `global`  : a modal pops up in every open window for any conversation's pending interaction (the active
 *               conversation still uses its inline card, so the same question never shows twice at once).
 */
export type QuestionPopupMode = "inline" | "global";

export const DEFAULT_QUESTION_POPUP_MODE: QuestionPopupMode = "inline";

/** Coerce persisted/partial settings into a valid mode (old settings.json lacks this field → inline). */
export function normalizeQuestionPopupMode(value: unknown): QuestionPopupMode {
	return value === "global" ? "global" : DEFAULT_QUESTION_POPUP_MODE;
}

export const QuestionPopupModeInput = z.enum(["inline", "global"]);

/* ------------------------------------------------------------------ */
/* Settings: ACP model list & Magpie                                    */
/* ------------------------------------------------------------------ */

export type AcpMagpieModelMode = "native" | "override" | "append";

export interface AcpMagpieAgentModelSetting {
	/** native = 仅该 ACP 原生模型（默认）；override = Magpie 模型全部替换；append = 保留原生并选择性添加。 */
	mode: AcpMagpieModelMode;
	/** mode 为 append 时选择性添加的 Magpie 模型 ID。 */
	models: string[];
}

export type AcpMagpieSettings = Record<string, AcpMagpieAgentModelSetting>;

/**
 * How a model change is applied to a live ACP session:
 * - `always`: any model ID accepted by `session/set_config_option` / `session/set_model` switches hot.
 * - `listed-only`: hot switch works only for values advertised in the agent's `model` configOptions.
 * - `never`: the agent rejects non-advertised models on a live session.
 */
export type AcpModelHotSwitchSupport = "always" | "listed-only" | "never";

/** Fallback when hot switch is unsupported or rejected by the agent. */
export type AcpModelFallbackStrategy = "restart-worker" | "none";

export interface AcpModelSourceCapability {
	/** Whether this model source can be applied at all for the agent. */
	supported: boolean;
	/** Whether non-native (Magpie) model IDs are accepted at all (via `magpie` CLI binding or otherwise). */
	hotSwitch: AcpModelHotSwitchSupport;
	/** Whether changing a Magpie-bound model requires running `magpie <agent> <model>` before applying. */
	requiresMagpieBind: boolean;
	/** Fallback when hot switch is not possible. */
	fallback: AcpModelFallbackStrategy;
	/** Whether fallback restarts the ACP worker (drops the live ACP session and starts a fresh one). */
	fallbackResetsSession: boolean;
	/** Human-readable explanation for UI hints (fallback when noteCode is not localized). */
	note: string;
	/** Localization key suffix for UI hints (resolved by web catalog acp.note.<noteCode>). */
	noteCode?: string;
}

export interface AcpAgentCapabilities {
	agentId: string;
	agentName: string;
	/** Native model switching via ACP configOptions / session/set_model. */
	native: AcpModelSourceCapability;
	/** Magpie-supplied models. */
	magpie: AcpModelSourceCapability & {
		/** Whether Magpie CLI/config binding knows this agent. */
		magpieCliSupported: boolean;
	};
}

export interface AcpCapabilitiesResponse {
	agents: AcpAgentCapabilities[];
}

export const DEFAULT_ACP_MAGPIE_SETTINGS: AcpMagpieSettings = {};

function normalizeAcpMagpieAgentSetting(value: unknown): AcpMagpieAgentModelSetting {
	const raw = value && typeof value === "object" ? (value as Partial<AcpMagpieAgentModelSetting>) : {};
	const mode: AcpMagpieModelMode = raw.mode === "override" || raw.mode === "append" ? raw.mode : "native";
	const models = Array.isArray(raw.models)
		? Array.from(new Set(raw.models.filter((x): x is string => typeof x === "string").map((x) => x.trim()).filter(Boolean)))
		: [];
	return { mode, models };
}

/** Per-ACP model list setting; missing or legacy value falls back to native. */
export function acpMagpieSettingFor(settings: AcpMagpieSettings | undefined, agentId: string): AcpMagpieAgentModelSetting {
	return normalizeAcpMagpieAgentSetting(settings?.[agentId]);
}

export function normalizeAcpMagpieSettings(value: unknown): AcpMagpieSettings {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const out: AcpMagpieSettings = {};
	for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
		const agentId = key.trim();
		if (!agentId) continue;
		out[agentId] = normalizeAcpMagpieAgentSetting(val);
	}
	return out;
}

export const AcpMagpieSettingsInput = z.record(
	z.string(),
	z.object({
		mode: z.enum(["native", "override", "append"]),
		models: z.array(z.string()),
	}),
);

/* ------------------------------------------------------------------ */
/* Settings: keyboard shortcuts                                         */
/* ------------------------------------------------------------------ */

/** Actions that can be bound to a global keyboard shortcut (Settings → 快捷键). */
export const SHORTCUT_ACTION_IDS = ["conversation.previousRunning", "conversation.nextRunning"] as const;
export type ShortcutActionId = (typeof SHORTCUT_ACTION_IDS)[number];

/** A parsed shortcut chord: exact modifier state + normalized key name (e.g. "ArrowUp", "K", "F5"). */
export interface ShortcutChordParts {
	ctrl: boolean;
	alt: boolean;
	shift: boolean;
	meta: boolean;
	key: string;
}

export interface ShortcutSettings {
	/** Canonical chord string per action (e.g. "Ctrl+ArrowUp"); `null` = not bound / disabled. */
	bindings: Record<ShortcutActionId, string | null>;
}

export const DEFAULT_SHORTCUT_SETTINGS: ShortcutSettings = {
	bindings: {
		"conversation.previousRunning": "Ctrl+ArrowUp",
		"conversation.nextRunning": "Ctrl+ArrowDown",
	},
};

const SHORTCUT_KEY_ALIASES: Record<string, string> = {
	arrowup: "ArrowUp",
	arrowdown: "ArrowDown",
	arrowleft: "ArrowLeft",
	arrowright: "ArrowRight",
	enter: "Enter",
	return: "Enter",
	escape: "Escape",
	esc: "Escape",
	space: "Space",
	spacebar: "Space",
	" ": "Space",
	tab: "Tab",
	backspace: "Backspace",
	delete: "Delete",
	del: "Delete",
	insert: "Insert",
	ins: "Insert",
	home: "Home",
	end: "End",
	pageup: "PageUp",
	pgup: "PageUp",
	pagedown: "PageDown",
	pgdn: "PageDown",
	plus: "Plus",
	"+": "Plus",
	minus: "Minus",
	"-": "Minus",
};

/** Normalize a key name (from a stored chord or a KeyboardEvent.key) into its canonical token. */
export function normalizeShortcutKey(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const token = raw;
	if (!token) return null;
	const lower = token.toLowerCase();
	if (Object.prototype.hasOwnProperty.call(SHORTCUT_KEY_ALIASES, lower)) return SHORTCUT_KEY_ALIASES[lower]!;
	if (/^f([1-9]|1[0-2])$/i.test(token)) return token.toUpperCase();
	if (token.length === 1) {
		if (/[a-z]/i.test(token)) return token.toUpperCase();
		const code = token.charCodeAt(0);
		if (code > 0x20 && code < 0x7f) return token;
	}
	return null;
}

/**
 * Parse a chord string such as "Ctrl+ArrowUp", "ctrl+shift+k" or "F5".
 * Returns null for invalid chords, bare modifiers, unknown keys, or non-function keys without Ctrl/Alt/Meta
 * (Shift alone is not enough because Shift+letter is ordinary typing).
 */
export function parseShortcutChord(chord: unknown): ShortcutChordParts | null {
	if (typeof chord !== "string") return null;
	const raw = chord.trim();
	if (!raw || raw.length > 64) return null;
	let tokens: string[];
	let keyToken: string;
	if (raw.endsWith("++")) {
		// Support the literal "+" key written as "Ctrl++" / "Ctrl+Shift++".
		tokens = raw.slice(0, -2).split("+").map((part) => part.trim());
		keyToken = "Plus";
	} else {
		const parts = raw.split("+");
		keyToken = (parts.pop() ?? "").trim();
		tokens = parts.map((part) => part.trim());
	}
	if (!keyToken || tokens.some((part) => !part)) return null;
	let ctrl = false;
	let alt = false;
	let shift = false;
	let meta = false;
	for (const token of tokens) {
		switch (token.toLowerCase()) {
			case "ctrl":
			case "control":
				ctrl = true;
				break;
			case "alt":
			case "option":
			case "opt":
				alt = true;
				break;
			case "shift":
				shift = true;
				break;
			case "meta":
			case "cmd":
			case "command":
			case "win":
			case "super":
				meta = true;
				break;
			default:
				return null;
		}
	}
	const key = normalizeShortcutKey(keyToken);
	if (!key) return null;
	const isFunctionKey = /^F([1-9]|1[0-2])$/.test(key);
	if (!ctrl && !alt && !meta && !isFunctionKey) return null;
	return { ctrl, alt, shift, meta, key };
}

/** Format parsed chord parts into the canonical stored form (modifier order: Ctrl, Alt, Shift, Meta). */
export function formatShortcutChord(parts: ShortcutChordParts): string {
	const mods: string[] = [];
	if (parts.ctrl) mods.push("Ctrl");
	if (parts.alt) mods.push("Alt");
	if (parts.shift) mods.push("Shift");
	if (parts.meta) mods.push("Meta");
	mods.push(parts.key);
	return mods.join("+");
}

/** Canonicalize a chord string ("ctrl+arrowup" → "Ctrl+ArrowUp"); null when invalid. */
export function normalizeShortcutChord(raw: unknown): string | null {
	const parsed = parseShortcutChord(raw);
	return parsed ? formatShortcutChord(parsed) : null;
}

/** Coerce persisted/partial shortcut settings into a complete, valid shape (old settings.json lacks this field). */
export function normalizeShortcutSettings(value: unknown): ShortcutSettings {
	const raw = value && typeof value === "object" ? (value as { bindings?: unknown }).bindings : undefined;
	const rawBindings = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	const bindings = {} as Record<ShortcutActionId, string | null>;
	for (const id of SHORTCUT_ACTION_IDS) {
		const fallback = DEFAULT_SHORTCUT_SETTINGS.bindings[id];
		if (!Object.prototype.hasOwnProperty.call(rawBindings, id)) {
			bindings[id] = fallback;
			continue;
		}
		const candidate = rawBindings[id];
		if (candidate === null || candidate === "") {
			bindings[id] = null;
			continue;
		}
		bindings[id] = normalizeShortcutChord(candidate) ?? fallback;
	}
	return { bindings };
}

const ShortcutBindingInput = z.union([z.string().max(80), z.null()]);

export const ShortcutSettingsInput = z.object({
	bindings: z.object({
		"conversation.previousRunning": ShortcutBindingInput,
		"conversation.nextRunning": ShortcutBindingInput,
	}),
});

/* ------------------------------------------------------------------ */
/* Auto-mode defaults (settings): budget / iteration / timeout limits   */
/* ------------------------------------------------------------------ */

/** Effective defaults used when an auto-mode charter omits budget fields (new charters inherit these). */
/** Model spec helper: ACP agents are addressed as `acp:<profileId>` in model fields. */
export const ACP_MODEL_PREFIX = "acp:";
export function acpModelSpec(agentId: string): string {
	return `${ACP_MODEL_PREFIX}${agentId.trim()}`;
}
export function acpAgentFromModel(spec: string | null | undefined): string | null {
	const value = typeof spec === "string" ? spec.trim() : "";
	if (!value.startsWith(ACP_MODEL_PREFIX)) return null;
	const agent = value.slice(ACP_MODEL_PREFIX.length).trim();
	return agent || null;
}
export function isAcpModelSpec(spec: string | null | undefined): boolean {
	return acpAgentFromModel(spec) !== null;
}

/** Optional per-role model overrides (magpie model id or `acp:<agent>`); omitted roles fall back. */
export interface AutoModelOverrides {
	draft?: string;
	executor?: string;
	auditor?: string;
}

/** Default per-role models stored in Settings → 自动任务; null = follow the task's default model. */
export interface AutoRoleModelDefaults {
	draft: string | null;
	executor: string | null;
	auditor: string | null;
}

function cleanAutoModelSpec(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed || trimmed === "default" || trimmed === "none") return null;
	return trimmed.slice(0, 200);
}

export function normalizeAutoModelOverrides(value: unknown): AutoModelOverrides | null {
	if (!value || typeof value !== "object" || Array.isArray(value)) return null;
	const raw = value as Record<string, unknown>;
	const out: AutoModelOverrides = {};
	for (const role of ["draft", "executor", "auditor"] as const) {
		const clean = cleanAutoModelSpec(raw[role]);
		if (clean) out[role] = clean;
	}
	return Object.keys(out).length > 0 ? out : null;
}

export function normalizeAutoRoleModels(value: unknown): AutoRoleModelDefaults {
	const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	return {
		draft: cleanAutoModelSpec(raw.draft),
		executor: cleanAutoModelSpec(raw.executor),
		auditor: cleanAutoModelSpec(raw.auditor),
	};
}

/* ---- Auto layer pipeline (baseline v1: fixed single-model pipeline; multi-model/adaptive/templates deferred) ---- */

export type AutoLayerSlotId = "draft" | "executor" | "checks" | "review" | "finalReview" | "mutation" | "report";
export type AutoRiskBand = "low" | "medium" | "high";

export interface AutoModelLayerNode {
	kind: "model";
	/** magpie model id or `acp:<agent>`; omitted = resolve through the slot's role chain. */
	model?: string;
	thinkingLevel?: string;
	/** Optional extra guidance appended to this slot's prompt. */
	focus?: string;
	promptAppend?: string;
	timeoutMin?: number;
}

export interface AutoHostLayerNode {
	kind: "host";
	impl: string;
}

export interface AutoSkipLayerNode {
	kind: "skip";
}

/** Baseline v1 fixed pipeline: model nodes for draft/executor/review/finalReview, host nodes for checks/mutation/report, skip only for review/finalReview. */
export type AutoLayerNode = AutoModelLayerNode | AutoHostLayerNode | AutoSkipLayerNode;

export interface AutoPipeline {
	draft?: AutoLayerNode;
	executor?: AutoLayerNode;
	checks?: AutoLayerNode;
	review?: AutoLayerNode;
	finalReview?: AutoLayerNode;
	mutation?: AutoLayerNode;
	report?: AutoLayerNode;
}

export interface AutoSettings {
	/** Default models per auto-mode role (draft / executor / auditor); null = follow the task's model. */
	models: AutoRoleModelDefaults;
	maxIterationsPerMilestone: number;
	maxTotalIterations: number;
	/** Per-iteration wall-clock limit for executor sessions (minutes). */
	iterationTimeoutMin: number;
	maxWallClockMin: number;
	maxTokens: number;
	maxAuditsPerMilestone: number;
	/** Charter-drafting session timeout (minutes). */
	draftTimeoutMin: number;
	/** Auditor session timeout (minutes). */
	auditTimeoutMin: number;
	/** Default timeout for one acceptance check command (seconds). */
	checkTimeoutSec: number;
	/**
	 * When a run finishes `done` with all final checks passing and a `met` (or absent) final audit, apply the
	 * delivery to the real workspace automatically (same drift/clean checks + post-apply verification + rollback
	 * as the manual button). Off by default so the real workspace is never touched without an explicit opt-in.
	 */
	autoApply: boolean;
	/**
	 * After a successful apply (manual or automatic), create the next auto run from the closing handover's
	 * nextSteps (it still drafts a charter and waits for confirmation; never starts running by itself).
	 * Ignored when there are no nextSteps. Off by default.
	 */
	autoNextTask: boolean;
	/**
	 * Auto-confirm a freshly drafted charter (same validation as the human confirm button) and start running
	 * without waiting for the human to review it. Off by default; `review: "ask"` milestone confirmations and
	 * all other question cards still pause for a human.
	 */
	autoConfirmCharter: boolean;
	/**
	 * After a successful apply on a git workspace (auto/<id> branch + commit), push the branch to `origin`
	 * and try to open a PR with `gh pr create` (if the gh CLI is available). Off by default; failures are
	 * recorded in `run.apply.push` and never roll back the local application.
	 */
	autoPush: boolean;
	/** After a successful apply, delete the run's shadow workspace directory to free disk space. Off by default. */
	cleanupAfterApply: boolean;
	/** Baseline v1 delivery risk policy (protectedPaths/autoApplyMaxRisk/stabilityRuns/mutationProofMode/...). */
	deliveryPolicy: AutoDeliveryPolicy;
}

export const DEFAULT_DELIVERY_POLICY: AutoDeliveryPolicy = {
	protectedPaths: [
		".github/**",
		"**/package-lock.json",
		"**/pnpm-lock.yaml",
		"**/yarn.lock",
		"**/.gitlab-ci.yml",
		"**/Dockerfile*",
		"**/migrations/**",
		"**/auth/**",
		"**/crypto/**",
		"**/*.pem",
		"**/*.key",
	],
	autoApplyMaxRisk: "low",
	requireContainerForAutoApply: true,
	stabilityRuns: 2,
	mutationProofMode: "risk",
};

export function normalizeDeliveryPolicy(value: unknown): AutoDeliveryPolicy {
	const raw = value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
	const defaultPolicy = DEFAULT_DELIVERY_POLICY;
	const paths = Array.isArray(raw.protectedPaths)
		? [...new Set(raw.protectedPaths.filter((p): p is string => typeof p === "string").map((p) => p.trim()).filter((p) => p.length > 0 && p.length <= 200))].slice(0, 100)
		: [...defaultPolicy.protectedPaths];
	const autoApplyMaxRisk = raw.autoApplyMaxRisk === "medium" ? "medium" : "low";
	const requireContainerForAutoApply = typeof raw.requireContainerForAutoApply === "boolean" ? raw.requireContainerForAutoApply : defaultPolicy.requireContainerForAutoApply;
	const runsRaw = raw.stabilityRuns;
	const stabilityRuns: 1 | 2 | 3 = runsRaw === 1 || runsRaw === 2 || runsRaw === 3 ? runsRaw : defaultPolicy.stabilityRuns;
	const mode = raw.mutationProofMode === "always" || raw.mutationProofMode === "off" || raw.mutationProofMode === "risk" ? raw.mutationProofMode : defaultPolicy.mutationProofMode;
	return { protectedPaths: paths, autoApplyMaxRisk, requireContainerForAutoApply, stabilityRuns, mutationProofMode: mode };
}

export const DEFAULT_AUTO_SETTINGS: AutoSettings = {
	models: { draft: null, executor: null, auditor: null },
	deliveryPolicy: DEFAULT_DELIVERY_POLICY,
	maxIterationsPerMilestone: 12,
	maxTotalIterations: 100,
	iterationTimeoutMin: 60,
	maxWallClockMin: 1440,
	maxTokens: 20_000_000,
	maxAuditsPerMilestone: 3,
	draftTimeoutMin: 30,
	auditTimeoutMin: 20,
	checkTimeoutSec: 300,
	autoConfirmCharter: false,
	autoApply: false,
	autoNextTask: false,
	autoPush: false,
	cleanupAfterApply: false,
};

export type BooleanAutoSettingKey = "autoConfirmCharter" | "autoApply" | "autoNextTask" | "autoPush" | "cleanupAfterApply";
export type NumericAutoSettingKey = Exclude<keyof AutoSettings, BooleanAutoSettingKey | "models" | "deliveryPolicy">;

export const AUTO_SETTINGS_RANGES: Record<NumericAutoSettingKey, { min: number; max: number }> = {
	maxIterationsPerMilestone: { min: 1, max: 50 },
	maxTotalIterations: { min: 1, max: 500 },
	iterationTimeoutMin: { min: 1, max: 240 },
	maxWallClockMin: { min: 1, max: 10_080 },
	maxTokens: { min: 1_000, max: 500_000_000 },
	maxAuditsPerMilestone: { min: 0, max: 10 },
	draftTimeoutMin: { min: 1, max: 120 },
	auditTimeoutMin: { min: 1, max: 60 },
	checkTimeoutSec: { min: 10, max: 3_600 },
};

function clampAutoValue(key: NumericAutoSettingKey, value: unknown): number {
	const range = AUTO_SETTINGS_RANGES[key];
	if (typeof value !== "number" || !Number.isFinite(value)) return DEFAULT_AUTO_SETTINGS[key];
	return Math.round(Math.min(range.max, Math.max(range.min, value)));
}

export function normalizeAutoSettings(value: unknown): AutoSettings {
	const raw = value && typeof value === "object" ? (value as Partial<Record<keyof AutoSettings, unknown>>) : {};
	const out: AutoSettings = {
		...DEFAULT_AUTO_SETTINGS,
		models: normalizeAutoRoleModels(raw.models),
		deliveryPolicy: normalizeDeliveryPolicy(raw.deliveryPolicy),
	};
	for (const key of ["autoConfirmCharter", "autoApply", "autoNextTask", "autoPush", "cleanupAfterApply"] as const) {
		out[key] = typeof raw[key] === "boolean" ? (raw[key] as boolean) : DEFAULT_AUTO_SETTINGS[key];
	}
	for (const key of Object.keys(AUTO_SETTINGS_RANGES) as NumericAutoSettingKey[]) {
		out[key] = clampAutoValue(key, raw[key]);
	}
	return out;
}

export const AutoSettingsInput = z.object({
	deliveryPolicy: z.unknown().optional(),
	maxIterationsPerMilestone: z.number().int().min(1).max(50).optional(),
	maxTotalIterations: z.number().int().min(1).max(500).optional(),
	iterationTimeoutMin: z.number().int().min(1).max(240).optional(),
	maxWallClockMin: z.number().int().min(1).max(10_080).optional(),
	maxTokens: z.number().int().min(1_000).max(500_000_000).optional(),
	maxAuditsPerMilestone: z.number().int().min(0).max(10).optional(),
	draftTimeoutMin: z.number().int().min(1).max(120).optional(),
	auditTimeoutMin: z.number().int().min(1).max(60).optional(),
	checkTimeoutSec: z.number().int().min(10).max(3_600).optional(),
	models: z
		.object({
			draft: z.string().max(200).nullable().optional(),
			executor: z.string().max(200).nullable().optional(),
			auditor: z.string().max(200).nullable().optional(),
		})
		.optional(),
	autoConfirmCharter: z.boolean().optional(),
	autoApply: z.boolean().optional(),
	autoNextTask: z.boolean().optional(),
	autoPush: z.boolean().optional(),
	cleanupAfterApply: z.boolean().optional(),
});
export type AutoSettingsInput = z.infer<typeof AutoSettingsInput>;

/**
 * Normalize raw handover / report next steps into actionable follow-up steps.
 * Drops empty entries, "no further work" statements and duplicates.
 */
export function sanitizeAutoNextSteps(nextSteps: readonly string[] | null | undefined): string[] {
	const out: string[] = [];
	const seen = new Set<string>();
	for (const raw of nextSteps ?? []) {
		const step = String(raw ?? "").replace(/\s+/g, " ").trim();
		if (!step || step.length < 2) continue;
		if (/^(?:无|没有|暂无|无需|不用|不|none|n\/?a|nothing)\b/i.test(step)) continue;
		if (/^(?:无|没有|暂无|无需|不用|none|n\/?a)[：:，,。.\s]/i.test(step)) continue;
		if (/(?:无需继续|无需再做|没有后续|无后续|已全部完成|全部达成|验收全部达成|阶段验收全部达成|任务已完成|可以结束|无需进一步)/i.test(step)) continue;
		if (/^接续「.*」的后续工作/.test(step)) continue;
		const key = step.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(step);
	}
	return out;
}

/** Strip nested `接续「…」的后续工作：…` wrappers down to the root goal (old follow-up steps are superseded). */
export function stripAutoChainWrapper(goal: string): string {
	let text = String(goal ?? "").replace(/\s+/g, " ").trim();
	for (let i = 0; i < 8; i++) {
		const m = /^接续「(.*)」的后续工作[：:]\s*(.*)$/.exec(text);
		if (!m) break;
		text = stripAutoChainWrapper((m[1] ?? "").trim());
	}
	return text.replace(/…$/, "");
}

/** Build a follow-up goal from a finished run's goal and its closing "next steps" (handover / report). */
export function deriveAutoNextGoal(goal: string, nextSteps: readonly string[] | null | undefined): string {
	const steps = sanitizeAutoNextSteps(nextSteps);
	if (steps.length === 0) return "";
	const root = stripAutoChainWrapper(goal);
	const flat = root.replace(/\s+/g, " ").trim();
	const short = flat.length > 90 ? `${flat.slice(0, 90)}…` : flat;
	return `接续「${short}」的后续工作：${steps.join("；")}`;
}

export const LOCALE_SETTING_PATTERN = /^(system|[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*)$/;
export type LocalePreference = string;

export const LocalePreferenceInput = z.string().trim().max(35).regex(LOCALE_SETTING_PATTERN, "Invalid locale preference");
export function normalizeLocaleSetting(value: unknown, fallback = "system"): string {
	if (typeof value !== "string") return fallback;
	const v = value.trim();
	if (v.toLowerCase() === "system") return "system";
	if (!LOCALE_SETTING_PATTERN.test(v) || v.length > 35) return fallback;
	try {
		return Intl.getCanonicalLocales(v)[0] ?? v;
	} catch {
		return v;
	}
}

export interface LocalizedText {
	key: string;
	params?: Record<string, string | number | boolean | null>;
}
export const LocalizedTextSchema = z.object({
	key: z.string().min(1).max(200),
	params: z.record(z.union([z.string(), z.number(), z.boolean(), z.null()])).optional(),
});

export interface LocalizedError extends LocalizedText {
	code: string;
	message?: string;
}
export const LocalizedErrorSchema = LocalizedTextSchema.extend({
	code: z.string().min(1).max(120),
	message: z.string().optional(),
});

export interface SettingsView {
	/** Whether an access token/password has been configured (never exposes the secret itself). */
	accessTokenSet: boolean;
	/** Switchable prompt profiles (built-ins + user-created), with the currently active one. */
	promptProfiles: PromptProfile[];
	activePromptProfileId: string;
	/** Built-in profile definitions (used for "restore built-in default"). */
	defaultPromptProfiles: PromptProfile[];
	defaultSystemPrompt: string;
	extraPrompts: ExtraPrompt[];
	disabledSkills: string[];
	skills: SkillInfo[];
	mcpServers: McpServerRecord[];
	disabledTools: string[];
	/** Whether tool approval is enabled (default true). When off, risky commands run without approval. */
	approvalEnabled: boolean;
	/** Effective approval rules (stored custom list or the built-in defaults). */
	approvalRules: ApprovalRule[];
	/** Built-in default approval rules (used by "恢复默认规则"). */
	defaultApprovalRules: ApprovalRule[];
	/** Maximum subagent nesting depth (0 disables spawning; default 3). */
	subagentMaxDepth: number;
	/** Maximum tool-loop steps per subagent run (0 = unlimited; default 0). */
	subagentMaxSteps: number;
	/** Auto-continue the parent conversation when a background subagent finishes (default true). */
	subagentAutoContinue: boolean;
	/** Allow conversation-to-conversation messaging across different workspaces (default false). */
	linkCrossWorkspace: boolean;
	/** Auto-continue the caller conversation when a message initiated by another conversation arrives (default true). */
	linkAutoContinue: boolean;
	/** Auto-continue the caller conversation when an answer to its own outbound link question arrives (default true). */
	linkReplyAutoContinue: boolean;
	/** Whether incoming letters may interrupt a running turn (steer) instead of queueing (default true). */
	linkInterrupt: boolean;
	/** Send throttled progress lines back to the asker while a letter-driven turn is still working (default false). */
	linkProgress: boolean;
	/** Tools loaded on demand via `tool_search` (built-in and MCP tool names); empty = all visible directly. */
	deferredTools: string[];
	/** The default on-demand list. */
	defaultDeferredTools: string[];
	/** Notification sounds: master switch, volume and per-event preset (played by the browser). */
	sounds: SoundSettings;
	/** Browser system notifications: master switch and per-event toggles (shown only when page is not in front). */
	notifications: NotificationSettings;
	/** Whether pending questions/approvals stay inside their conversation or pop up globally (default inline). */
	questionPopup: QuestionPopupMode;
	/** UI locale: "system" or a BCP-47 tag (zh-CN, en, or a plugin locale). */
	locale: string;
	/** ACP 模型下拉中 Magpie 模型的展示方式（默认仅原生模型）。 */
	acpMagpie: AcpMagpieSettings;
	/** Global keyboard shortcuts (canonical chord per action; null = unbound). */
	shortcuts: ShortcutSettings;
	/** Auto-mode budget / timeout defaults applied to new charters and roles. */
	auto: AutoSettings;
	/** Custom terminal commands configured by the user. */
	terminalCommands: TerminalCommandDef[];
}

export const ExtraPromptInput = z.object({
	id: z.string().optional(),
	name: z.string().trim().min(1).max(80),
	content: z.string().max(20000),
	enabled: z.boolean().optional(),
});

export const PromptContextStrategyInput = z.object({
	autoCompact: z.boolean(),
	compactThreshold: z.number().min(0.1).max(0.95),
	/** Optional for backward compatibility with older clients; defaults are filled by normalizeContextStrategy. */
	modelCompaction: z.boolean().optional(),
	compactNudgeThreshold: z.number().min(0.1).max(0.9).optional(),
	keepRecentMessages: z.number().int().min(0).max(50),
	compactInstructions: z.string().max(4000),
	microcompact: z.boolean(),
	keepRecentToolResults: z.number().int().min(0).max(50),
	toolResultMaxChars: z.number().int().min(0).max(500000),
	includeContextFiles: z.boolean(),
	contextFilesMaxChars: z.number().int().min(0).max(1_000_000),
	includeMemory: z.boolean(),
	includeSkills: z.boolean(),
});

export const PromptProfileInput = z.object({
	id: z.string().min(1).max(120),
	name: z.string().trim().min(1).max(80),
	description: z.string().max(500).optional(),
	builtin: z.boolean().optional(),
	systemPrompt: z.string().max(40000),
	context: PromptContextStrategyInput,
});

export const McpServerInput = z.object({
	id: z.string().optional(),
	name: z.string().trim().min(1).max(80),
	enabled: z.boolean().optional(),
	transport: z.enum(["stdio", "http"]),
	command: z.string().max(500).optional(),
	args: z.string().max(5000).optional(),
	env: z.string().max(5000).optional(),
	url: z.string().max(1000).optional(),
});
export type McpServerInput = z.infer<typeof McpServerInput>;

export const TerminalCommandInput = z.object({
	name: z.string().trim().min(1).max(60),
	command: z.string().trim().min(1).max(500),
	cwd: z.string().trim().max(500).optional(),
});
export type TerminalCommandInput = z.infer<typeof TerminalCommandInput>;

export type TerminalCommandDef = z.infer<typeof TerminalCommandInput>;

/** Subagent tool-loop step limit: 0 means unlimited (default). Shared by storage, API and subagent runner. */
export const SUBAGENT_MAX_STEPS_RANGE = { min: 0, max: 10000 } as const;

/**
 * Normalize a configured subagent step limit to an integer in [0, 10000].
 * Non-numeric / non-finite values fall back to `fallback`; negative numbers clamp to 0 (unlimited).
 */
export function normalizeSubagentMaxSteps(value: unknown, fallback = 0): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.round(Math.min(SUBAGENT_MAX_STEPS_RANGE.max, Math.max(SUBAGENT_MAX_STEPS_RANGE.min, value)));
}

/**
 * Resolve the effective step limit for a subagent run: positive per-call limit wins,
 * then positive configured limit; returns undefined when unlimited.
 */
export function resolveSubagentMaxSteps(explicit: unknown, configured: unknown): number | undefined {
	for (const value of [explicit, configured]) {
		if (typeof value === "number" && Number.isFinite(value) && value > 0) {
			return Math.min(SUBAGENT_MAX_STEPS_RANGE.max, Math.floor(value));
		}
	}
	return undefined;
}

export const SettingsPatchInput = z.object({
	/** Set or change the access token/password (non-empty string), or pass null to clear it. */
	accessToken: z.union([z.string().max(128), z.null()]).optional(),
	promptProfiles: z.array(PromptProfileInput).max(50).optional(),
	activePromptProfileId: z.string().min(1).max(120).optional(),
	extraPrompts: z.array(ExtraPromptInput).max(50).optional(),
	disabledSkills: z.array(z.string().max(200)).max(200).optional(),
	mcpServers: z.array(McpServerInput).max(50).optional(),
	disabledTools: z.array(z.string().max(200)).max(300).optional(),
	approvalEnabled: z.boolean().optional(),
	/** Explicit approval rule list; null resets to the built-in defaults. */
	approvalRules: z.array(ApprovalRuleInput).max(200).nullable().optional(),
	subagentMaxDepth: z.number().int().min(0).max(6).optional(),
	subagentMaxSteps: z.number().min(SUBAGENT_MAX_STEPS_RANGE.min).max(SUBAGENT_MAX_STEPS_RANGE.max).optional(),
	subagentAutoContinue: z.boolean().optional(),
	linkCrossWorkspace: z.boolean().optional(),
	linkAutoContinue: z.boolean().optional(),
	linkReplyAutoContinue: z.boolean().optional(),
	linkInterrupt: z.boolean().optional(),
	linkProgress: z.boolean().optional(),
	/** Explicit on-demand tool list (builtin or MCP names); null resets to defaults. */
	deferredTools: z.array(z.string().max(200)).max(300).nullable().optional(),
	/** Notification sound preferences (master switch, volume, per-event preset). */
	sounds: SoundSettingsInput.optional(),
	/** System notification preferences (master switch, per-event toggles). */
	notifications: NotificationSettingsInput.optional(),
	/** Pending question/approval display mode (inline card vs global popup). */
	questionPopup: QuestionPopupModeInput.optional(),
	/** UI locale ("system" or BCP-47 tag). */
	locale: LocalePreferenceInput.optional(),
	/** ACP Magpie model display mode and extra model IDs. */
	acpMagpie: AcpMagpieSettingsInput.optional(),
	/** Global keyboard shortcuts (canonical chord per action; null = unbound). */
	shortcuts: ShortcutSettingsInput.optional(),
	/** Auto-mode budget / timeout defaults. */
	auto: AutoSettingsInput.optional(),
	/** Custom terminal commands shown in the terminal command menu. */
	terminalCommands: z.array(TerminalCommandInput).max(100).optional(),
});
export type SettingsPatchInput = z.infer<typeof SettingsPatchInput>;

/* ------------------------------------------------------------------ */
/* Terminal (WebSocket)                                                 */
/* ------------------------------------------------------------------ */

export interface TerminalSessionInfo {
	terminalId: string;
	workspaceId: string;
	cwd: string;
	title: string;
	command?: string;
	pid?: number;
	running: boolean;
	exitCode?: number;
	createdAt: number;
	cols: number;
	rows: number;
}

export type TerminalServerMessage =
	| { channel: "terminal"; terminalId: string; type: "ready"; replayed?: boolean }
	| { channel: "terminal"; terminalId: string; type: "replay"; data: string }
	| { channel: "terminal"; terminalId: string; type: "data"; data: string }
	| { channel: "terminal"; terminalId: string; type: "exit"; exitCode: number }
	| { channel: "terminal"; terminalId: string; type: "error"; message: string }
	| { channel: "terminal"; type: "sessions"; sessions: TerminalSessionInfo[] }
	| { channel: "terminal"; type: "session"; event: "created" | "updated" | "exited" | "closed"; session: TerminalSessionInfo };

export type TerminalClientMessage =
	| {
			type: "terminal_open";
			terminalId: string;
			workspaceId: string;
			cols: number;
			rows: number;
			/** Working directory (relative to the workspace root, or absolute inside it). */
			cwd?: string;
			/** Shell command to run once the shell is ready. */
			command?: string;
			title?: string;
	  }
	| { type: "terminal_attach"; terminalId: string; cols?: number; rows?: number }
	| { type: "terminal_detach"; terminalId: string }
	| { type: "terminal_list" }
	| { type: "terminal_input"; terminalId: string; data: string }
	| { type: "terminal_resize"; terminalId: string; cols: number; rows: number }
	| { type: "terminal_close"; terminalId: string };

/* ------------------------------------------------------------------ */
/* Git / SCM                                                            */
/* ------------------------------------------------------------------ */

export interface ScmFileChange {
	path: string;
	origPath?: string;
	/** Index (staged) status letter, space when unchanged. */
	index: string;
	/** Working tree status letter, space when unchanged. */
	working: string;
	/** Short label: M / A / D / R / C / U / ??. */
	status: string;
	staged: boolean;
	unstaged: boolean;
	/** Added lines in the shown side (staged wins over working tree); undefined for binary files. */
	additions?: number;
	deletions?: number;
}

export interface ScmStatus {
	isRepo: boolean;
	branch: string;
	upstream?: string;
	/** Default remote name (e.g. "origin"), empty when no remote is configured. */
	remote: string;
	/** Whether a local HEAD commit exists (false right after `git init`). */
	hasCommits: boolean;
	ahead: number;
	behind: number;
	files: ScmFileChange[];
	/** In-progress git operation: "" | "merge" | "rebase" | "cherry-pick" | "revert". */
	operation: string;
	/** Paths with unresolved merge conflicts. */
	conflicts: string[];
	/** True when HEAD is detached (no current branch checked out). */
	detached?: boolean;
	/** HEAD commit summary (empty right after `git init`). */
	headHash?: string;
	headSubject?: string;
	headDate?: string;
	/** Server-side counters so every view agrees on the same numbers. */
	stagedCount?: number;
	unstagedCount?: number;
	conflictCount?: number;
}

export interface ScmBranchInfo {
	name: string;
	current: boolean;
	/** Upstream remote name (e.g. "origin") when the branch tracks a remote. */
	remote?: string;
	/** Upstream short ref (e.g. "origin/main"). */
	upstream?: string;
	ahead?: number;
	behind?: number;
	hash?: string;
	subject?: string;
	date?: string;
}

export interface ScmStashDiff {
	ref: string;
	diff: string;
}

export interface ScmSyncResult {
	output: string;
	status: ScmStatus;
}

export interface ScmCommitFile {
	path: string;
	oldPath?: string;
	/** Single-letter status: A/M/D/R/C/T/U... */
	status: string;
}

export interface ScmCommitDetail {
	hash: string;
	parents: string[];
	author: string;
	date: string;
	subject: string;
	body: string;
	files: ScmCommitFile[];
	diff: string;
}

export interface ScmLogEntry {
	hash: string;
	shortHash: string;
	author: string;
	date: string;
	subject: string;
	/** Parent commit hashes (first parent = mainline), used to render the history graph. */
	parents: string[];
	/** Ref decorations without the outer parens, e.g. "HEAD -> main, origin/main, tag: v1". */
	refs: string;
}

export interface ScmDiffResult {
	path: string;
	diff: string;
}

export interface ScmStashEntry {
	/** Stash ref like "stash@{0}" */
	ref: string;
	hash: string;
	subject: string;
}

export const ScmHunkActionInput = z.object({
	path: z.string().min(1).max(1024),
	/** true = patch from `git diff --cached`, false = `git diff` */
	staged: z.boolean(),
	hunkIndex: z.number().int().min(0).max(100000),
	action: z.enum(["stage", "unstage", "discard"]),
});
export type ScmHunkActionInput = z.infer<typeof ScmHunkActionInput>;

export const ScmStashPushInput = z.object({
	message: z.string().max(500).optional(),
	includeUntracked: z.boolean().optional(),
});
export type ScmStashPushInput = z.infer<typeof ScmStashPushInput>;

export const ScmStashRefInput = z.object({
	ref: z.string().trim().regex(/^stash@\{\d+\}$/),
});
export type ScmStashRefInput = z.infer<typeof ScmStashRefInput>;

export const ScmPathsInput = z.object({ paths: z.array(z.string().min(1)).max(500) });
export type ScmPathsInput = z.infer<typeof ScmPathsInput>;

export const ScmResolveInput = z.object({
	path: z.string().min(1).max(1024),
	/** ours = 保留当前分支版本, theirs = 采用传入分支版本, both = 两边都保留（union 合并）, mark = 已手工解决直接标记 */
	resolution: z.enum(["ours", "theirs", "both", "mark"]),
});
export type ScmResolveInput = z.infer<typeof ScmResolveInput>;

export const ScmCommitInput = z.object({
	message: z.string().trim().min(1).max(5000),
	/** Amend the last commit (keeps its author date, replaces its message). */
	amend: z.boolean().optional(),
});
export type ScmCommitInput = z.infer<typeof ScmCommitInput>;

export const ScmBranchInput = z.object({ branch: z.string().trim().min(1).max(200) });
export type ScmBranchInput = z.infer<typeof ScmBranchInput>;

export const ScmBranchDeleteInput = z.object({
	branch: z.string().trim().min(1).max(200),
	/** Force-delete (`git branch -D`) even when unmerged. */
	force: z.boolean().optional(),
});
export type ScmBranchDeleteInput = z.infer<typeof ScmBranchDeleteInput>;

export const ScmBranchRenameInput = z.object({
	from: z.string().trim().min(1).max(200),
	to: z.string().trim().min(1).max(200),
});
export type ScmBranchRenameInput = z.infer<typeof ScmBranchRenameInput>;

export const ScmCommitRefInput = z.object({ hash: z.string().trim().min(4).max(40) });
export type ScmCommitRefInput = z.infer<typeof ScmCommitRefInput>;

export const ScmDiscardInput = z.object({
	paths: z.array(z.string().min(1)).max(500).optional(),
});
export type ScmDiscardInput = z.infer<typeof ScmDiscardInput>;

export const ScmSyncInput = z.object({
	remote: z.string().trim().min(1).max(200).optional(),
	branch: z.string().trim().min(1).max(200).optional(),
	/** Push only: `git push --force-with-lease` (never a bare `--force`). */
	force: z.boolean().optional(),
});
export type ScmSyncInput = z.infer<typeof ScmSyncInput>;

export const ScmPullInput = z.object({
	/** Pull with rebase instead of fast-forward only. */
	rebase: z.boolean().optional(),
});
export type ScmPullInput = z.infer<typeof ScmPullInput>;

/* ------------------------------------------------------------------ */
/* GitHub (hosted reviews, checks, issues)                              */
/* ------------------------------------------------------------------ */

export interface GitHubRepoInfo {
	nameWithOwner: string;
	owner: string;
	name: string;
	url: string;
	defaultBranch: string;
	viewerPermission?: string;
	isPrivate?: boolean;
	mergeCommitAllowed?: boolean;
	squashMergeAllowed?: boolean;
	rebaseMergeAllowed?: boolean;
	autoMergeAllowed?: boolean;
	mergeQueueEnabled?: boolean;
	hasIssuesEnabled?: boolean;
}

/** Connection state of the GitHub provider for a workspace. Never throws: failures become `code` + `reason`. */
export interface GitHubStatus {
	available: boolean;
	/** Stable machine code when unavailable: no_repo | no_remote | unsupported_host | gh_missing | gh_not_authed | gh_error. */
	code?: string;
	reason?: string;
	ghVersion?: string;
	login?: string;
	host?: string;
	remote?: string;
	repo?: GitHubRepoInfo;
	/** Host platform detected when `gh` is missing (drives the install command shown in the UI). */
	platform?: "windows" | "macos" | "linux" | "unknown";
	/** Copy-paste install command for `gh` on the workspace host (only when `gh_missing`). */
	installCommand?: string;
}

/** GitHub device-flow login (same OAuth device flow `gh auth login --web` uses): start → poll → connected. */
export interface GitHubLoginStart {
	sessionId: string;
	/** One-time code the user types at `verificationUri` (e.g. "ABCD-1234"). */
	userCode: string;
	verificationUri: string;
	expiresInSec: number;
	/** Minimum seconds between polls (GitHub's `interval`). */
	intervalSec: number;
}

export interface GitHubLoginPoll {
	status: "pending" | "connected" | "expired" | "denied" | "error";
	login?: string;
	message?: string;
	/** Updated poll interval when GitHub asks to slow down. */
	intervalSec?: number;
}

export const GitHubLoginPollInput = z.object({ sessionId: z.string().trim().min(1).max(120) });
export type GitHubLoginPollInput = z.infer<typeof GitHubLoginPollInput>;

export type GitHubCheckBucket = "pass" | "fail" | "pending" | "skipping" | "cancel";

export interface GitHubCheck {
	name: string;
	workflow?: string;
	state: string;
	bucket: GitHubCheckBucket;
	link?: string;
	description?: string;
	startedAt?: string;
	completedAt?: string;
}

export interface GitHubCheckSummary {
	passed: number;
	failed: number;
	pending: number;
	skipped: number;
	total: number;
	/** Aggregate bucket; "none" when the pull request has no checks at all. */
	bucket: "pass" | "fail" | "pending" | "none";
}

export interface GitHubReactionGroup {
	/** GitHub reaction content: +1 / -1 / laugh / hooray / confused / heart / rocket / eyes. */
	content: string;
	count: number;
	viewerHasReacted: boolean;
}

export interface GitHubComment {
	/** GraphQL node id (required for reactions and inline replies). */
	id: string;
	databaseId?: number;
	author: string;
	avatarUrl?: string;
	body: string;
	createdAt: string;
	url?: string;
	reactions: GitHubReactionGroup[];
}

export interface GitHubReviewThread {
	id: string;
	path: string;
	line?: number;
	resolved?: boolean;
	outdated?: boolean;
	comments: GitHubComment[];
}

export interface GitHubReview {
	author: string;
	state: string;
	body: string;
	submittedAt?: string;
}

export type GitHubPullState = "OPEN" | "CLOSED" | "MERGED";

export interface GitHubPullSummary {
	number: number;
	title: string;
	state: GitHubPullState;
	isDraft: boolean;
	url: string;
	headRefName: string;
	baseRefName: string;
	author: string;
	createdAt: string;
	updatedAt: string;
	reviewDecision?: string;
	mergeable?: string;
	checks: GitHubCheckSummary;
}

export interface GitHubPullDetail extends GitHubPullSummary {
	/** GraphQL node id of the pull request. */
	id?: string;
	body: string;
	headSha?: string;
	additions: number;
	deletions: number;
	changedFiles: number;
	commitsCount: number;
	labels: string[];
	mergeStateStatus?: string;
	autoMerge?: { enabled: boolean; method?: string } | null;
	viewerDidAuthor?: boolean;
	viewerReview?: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | null;
	reviews: GitHubReview[];
	threads: GitHubReviewThread[];
	comments: GitHubComment[];
	checkList: GitHubCheck[];
	files: ScmCommitFile[];
	/** Repo-level merge capabilities, copied here so the PR view can hide disallowed methods. */
	mergeQueueEnabled?: boolean;
	autoMergeAllowed?: boolean;
	mergeMethods?: string[];
}

export interface GitHubCheckLog {
	available: boolean;
	runId?: string;
	jobId?: string;
	link?: string;
	log: string;
	truncated?: boolean;
	message?: string;
}

export interface GitHubIssueSummary {
	number: number;
	title: string;
	state: "OPEN" | "CLOSED";
	author: string;
	labels: string[];
	assignees: string[];
	createdAt: string;
	updatedAt: string;
	comments: number;
	url: string;
}

export interface GitHubIssueDetail extends GitHubIssueSummary {
	body: string;
	commentList: GitHubComment[];
}

export interface GitHubActionResult {
	ok: true;
	message: string;
}

export const GITHUB_REACTION_CONTENTS = ["+1", "-1", "laugh", "hooray", "confused", "heart", "rocket", "eyes"] as const;

export const GitHubCreatePullInput = z.object({
	base: z.string().trim().min(1).max(200),
	head: z.string().trim().min(1).max(200),
	title: z.string().trim().min(1).max(256),
	body: z.string().max(60000).optional(),
	draft: z.boolean().optional(),
});
export type GitHubCreatePullInput = z.infer<typeof GitHubCreatePullInput>;

export const GitHubPullRefInput = z.object({ number: z.number().int().min(1).max(10_000_000) });
export type GitHubPullRefInput = z.infer<typeof GitHubPullRefInput>;

export const GitHubPullMergeInput = z.object({
	number: z.number().int().min(1).max(10_000_000),
	method: z.enum(["merge", "squash", "rebase"]),
	/** Enable auto-merge (or enqueue) instead of merging immediately. */
	auto: z.boolean().optional(),
	deleteBranch: z.boolean().optional(),
});
export type GitHubPullMergeInput = z.infer<typeof GitHubPullMergeInput>;

export const GitHubPullReviewInput = z.object({
	number: z.number().int().min(1).max(10_000_000),
	event: z.enum(["approve", "request_changes", "comment"]),
	body: z.string().max(60000).optional(),
});
export type GitHubPullReviewInput = z.infer<typeof GitHubPullReviewInput>;

export const GitHubPrCommentInput = z.object({
	number: z.number().int().min(1).max(10_000_000),
	body: z.string().trim().min(1).max(60000),
});
export type GitHubPrCommentInput = z.infer<typeof GitHubPrCommentInput>;

export const GitHubThreadReplyInput = z.object({
	number: z.number().int().min(1).max(10_000_000),
	/** Numeric REST id of the review comment being replied to. */
	commentId: z.number().int().min(1),
	body: z.string().trim().min(1).max(60000),
});
export type GitHubThreadReplyInput = z.infer<typeof GitHubThreadReplyInput>;

export const GitHubReactionInput = z.object({
	subjectId: z.string().trim().min(1).max(300),
	content: z.enum(GITHUB_REACTION_CONTENTS),
	remove: z.boolean().optional(),
});
export type GitHubReactionInput = z.infer<typeof GitHubReactionInput>;

export const GitHubCheckLogInput = z.object({ link: z.string().trim().min(1).max(500) });
export type GitHubCheckLogInput = z.infer<typeof GitHubCheckLogInput>;

export const GitHubIssueRefInput = z.object({ number: z.number().int().min(1).max(10_000_000) });
export type GitHubIssueRefInput = z.infer<typeof GitHubIssueRefInput>;

export const GitHubIssueCommentInput = z.object({
	number: z.number().int().min(1).max(10_000_000),
	body: z.string().trim().min(1).max(60000),
});
export type GitHubIssueCommentInput = z.infer<typeof GitHubIssueCommentInput>;

export const GitHubIssueStateInput = z.object({
	number: z.number().int().min(1).max(10_000_000),
	state: z.enum(["open", "closed"]),
});
export type GitHubIssueStateInput = z.infer<typeof GitHubIssueStateInput>;

export const GitHubIssueLabelsInput = z.object({
	number: z.number().int().min(1).max(10_000_000),
	add: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
	remove: z.array(z.string().trim().min(1).max(80)).max(20).optional(),
});
export type GitHubIssueLabelsInput = z.infer<typeof GitHubIssueLabelsInput>;

export const GitHubIssueCreateInput = z.object({
	title: z.string().trim().min(1).max(256),
	body: z.string().max(60000).optional(),
});
export type GitHubIssueCreateInput = z.infer<typeof GitHubIssueCreateInput>;

export const GitHubBranchFromIssueInput = z.object({
	number: z.number().int().min(1).max(10_000_000),
	/** Optional explicit branch name; defaults to issue-<number>-<slugified title>. */
	name: z.string().trim().min(1).max(200).optional(),
});
export type GitHubBranchFromIssueInput = z.infer<typeof GitHubBranchFromIssueInput>;

const MagpieCustomModelId = z.string().trim().min(1).max(200).regex(/^\S+$/, "model id cannot contain whitespace");

export const AddMagpieProviderInput = z
	.object({
		/** Preset provider id (e.g. `deepseek`); mutually exclusive with custom fields. */
		preset: z.string().trim().min(1).max(80).optional(),
		/** Custom provider display name. */
		name: z.string().trim().min(1).max(120).optional(),
		/** Custom provider base URL (OpenAI-compatible by default). */
		url: z.string().trim().min(1).max(1000).optional(),
		/** API key; omit for local providers that need none. Passed to magpie via stdin for presets. */
		key: z.string().trim().max(500).optional(),
		/** Model ids exposed by a custom provider; omit to let magpie fetch `/models`. */
		models: z.array(MagpieCustomModelId).max(500).optional(),
	})
	.superRefine((value, ctx) => {
		if (value.preset) {
			if (value.name || value.url || (value.models && value.models.length > 0)) {
				ctx.addIssue({ code: z.ZodIssueCode.custom, message: "preset cannot be combined with custom provider fields" });
			}
			return;
		}
		if (!value.name) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["name"], message: "custom provider name is required" });
		else if (/^-/.test(value.name)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["name"], message: "name cannot start with -" });
		if (!value.url) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["url"], message: "custom provider url is required" });
		else if (!/^https?:\/\//i.test(value.url)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["url"], message: "url must start with http:// or https://" });
	});
export type AddMagpieProviderInput = z.infer<typeof AddMagpieProviderInput>;

export const SetMagpieProviderModelInput = z.object({
	model: z
		.string()
		.trim()
		.min(1)
		.max(200)
		.regex(/^\S+$/, "model id cannot contain whitespace")
		.regex(/^[^+-]/, "model id cannot start with + or -"),
	exposed: z.boolean(),
});
export type SetMagpieProviderModelInput = z.infer<typeof SetMagpieProviderModelInput>;

export const MAX_FILE_READ_BYTES = 1_000_000;

/* ------------------------------------------------------------------ */
/* Health                                                               */
/* ------------------------------------------------------------------ */

export interface HealthStatus {
	ok: boolean;
	name: string;
	version: string;
	pid: number;
	uptimeMs: number;
	time: number;
}

/* ------------------------------------------------------------------ */
/* Attachments (phase 1.2)                                              */
/* ------------------------------------------------------------------ */

export type AttachmentKind = "image" | "file";

export interface AttachmentMeta {
	/** Workspace-relative POSIX path (for example `.app/uploads/paste-xxx.png`). */
	path: string;
	name: string;
	size: number;
	mimeType: string;
	kind: AttachmentKind;
}

export const AttachmentOcrInput = z.object({
	path: z.string().trim().min(1).max(1000),
	/** Optional vision-capable model id; defaults to the first vision-capable magpie model. */
	model: z.string().trim().min(1).max(200).optional(),
	/** Optional extra instruction appended to the built-in OCR / transcription prompt. */
	prompt: z.string().max(4000).optional(),
});
export type AttachmentOcrInput = z.infer<typeof AttachmentOcrInput>;

export interface AttachmentOcrResult {
	path: string;
	text: string;
	model: string;
	mimeType: string;
	size: number;
	cached?: boolean;
}

/* ------------------------------------------------------------------ */
/* Conversation import (phase 1.1)                                      */
/* ------------------------------------------------------------------ */

export const IMPORT_ENGINE_IDS = ["pi", "claude", "codex", "agy", "opencode", "dsh"] as const;
export type ImportEngineId = (typeof IMPORT_ENGINE_IDS)[number];
export type ImportOriginEngine = ImportEngineId | "neutral";

/** Where an imported conversation came from (used for de-duplication and re-imports). */
export interface ConversationImportOrigin {
	engine: ImportOriginEngine;
	externalId: string;
	cwd: string;
	sourcePath: string;
}

export interface ImportEngineInfo {
	engine: ImportEngineId;
	available: boolean;
}

export type ImportCandidateStatus = "new" | "behind" | "same";

export interface ImportCandidate {
	engine: ImportEngineId;
	externalId: string;
	title: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
	messageCount?: number;
	preview: string;
	sourcePath: string;
	importedId?: string;
	status: ImportCandidateStatus;
}

export interface ImportScanResult {
	engine: ImportEngineId;
	available: boolean;
	candidates: ImportCandidate[];
	warning?: string;
}

export const ImportScanInput = z.object({
	engine: z.enum(IMPORT_ENGINE_IDS),
	cwd: z.string().trim().max(4000).optional(),
	limit: z.number().int().min(1).max(200).optional(),
});
export type ImportScanInput = z.infer<typeof ImportScanInput>;

export const ImportApplyInput = z.object({
	engine: z.enum(IMPORT_ENGINE_IDS),
	externalIds: z.array(z.string().min(1).max(500)).min(1).max(100),
	workspaceId: z.string().min(1).optional(),
	model: z.string().min(1).nullable().optional(),
});
export type ImportApplyInput = z.infer<typeof ImportApplyInput>;

export interface ImportAppliedItem {
	externalId: string;
	id: string;
	title: string;
	workspaceId: string;
	/** new = created; behind = refreshed in place. */
	status: "new" | "behind";
	messages: number;
}

export interface ImportFailureItem {
	externalId: string;
	error: string;
}

export interface ImportRunRecord {
	id: string;
	at: number;
	engine: ImportOriginEngine;
	workspaceId?: string;
	applied: ImportAppliedItem[];
	skipped: ImportFailureItem[];
	failed: ImportFailureItem[];
}

export interface ImportRunsView {
	engines: ImportEngineInfo[];
	runs: ImportRunRecord[];
}

export const ImportNeutralInput = z.object({
	text: z.string().min(1).max(4 * 1024 * 1024),
	workspaceId: z.string().min(1),
	title: z.string().trim().min(1).max(200).optional(),
	model: z.string().min(1).nullable().optional(),
});
export type ImportNeutralInput = z.infer<typeof ImportNeutralInput>;

export interface ImportNeutralResult {
	id: string;
	title: string;
	workspaceId: string;
	messages: number;
}

/* ------------------------------------------------------------------ */
/* Auto mode (autonomous long-running runs)                             */
/* ------------------------------------------------------------------ */

export type AutoRole = "draft" | "executor" | "auditor" | "system";
export type AutoMilestoneReview = "auto" | "ask";
export type AutoRunPhase = "prepare" | "iterate" | "final_gates" | "artifact" | "clean_room";
export type AutoDeliveryRisk = "low" | "medium" | "high" | "critical";
export type AutoRiskCategory =
	| "deps"
	| "lockfile"
	| "ci"
	| "build"
	| "auth_crypto"
	| "migration"
	| "binary"
	| "network"
	| "infra"
	| "protected_path"
	| "core_code"
	| "config"
	| "docs"
	| "tests";
export type AutoDeliveryStatus = "draft_artifact" | "verified" | "verified_with_caveats" | "not_verified" | "environment_blocked" | "superseded";
export type AutoAssuranceLevel = "verified" | "verified_with_caveats";
export type AutoCheckClass = "acceptance-discriminating" | "regression" | "weak-static" | "flaky-unconfirmed" | "invalid";

export interface AutoRequirement {
	id: string;
	text: string;
	source?: "goal" | "brief" | "human";
}

export interface AutoAcceptanceItem {
	id: string;
	statement: string;
	requirementRefs: string[];
	checks: string[];
	reviewOnly?: boolean;
}

export interface AutoAcceptanceFile {
	path: string;
	content: string;
	kind: "test" | "script" | "config" | "fixture";
}

export interface AutoDeliveryRiskProfile {
	level: AutoDeliveryRisk;
	categories: AutoRiskCategory[];
	reasons: string[];
}

export interface AutoDeliveryPolicy {
	protectedPaths: string[];
	autoApplyMaxRisk: "low" | "medium";
	requireContainerForAutoApply: boolean;
	stabilityRuns: 1 | 2 | 3;
	mutationProofMode: "risk" | "always" | "off";
}

export interface AutoDeliveryArtifact {
	deliveryId: string;
	runId: string;
	baseCommit: string;
	baseTree: string;
	resultCommit: string;
	resultTree: string;
	patchSha256: string;
	changedFiles: Array<{ path: string; status: "added" | "modified" | "deleted"; sha256: string | null }>;
	format: "git_bundle" | "file_bundle";
	createdAt: number;
}

export interface AutoDeliveryRecord {
	deliveryId: string;
	runId: string;
	status: AutoDeliveryStatus;
	assurance: AutoAssuranceLevel | null;
	risk: AutoDeliveryRiskProfile;
	caveats: string[];
	reasons: string[];
	artifact: AutoDeliveryArtifact;
	manifestSha256: string | null;
	verifiedAt?: number | null;
	createdAt: number;
	/** Present for non-git workspaces when manual application is required. */
	manualApply?: { patchPath: string; bundlePath: string; instructions: string } | null;
}

export interface AutoDeliverySummary {
	deliveryId: string;
	status: AutoDeliveryStatus;
	assurance: AutoAssuranceLevel | null;
	riskLevel: AutoDeliveryRisk;
	resultTree: string;
	patchSha256: string;
	caveats: string[];
	verifiedAt?: number | null;
}

export interface AutoDeliveryManifest {
	manifestVersion: 1;
	/** Canonical JSON text of each section (so the manifest is self-contained and hash-verifiable). */
	sections: Record<string, string>;
	/** sha256 of each canonical section JSON. */
	sectionHashes: Record<string, string>;
	rootSha256: string;
}

export interface AutoVerificationRecord {
	id: string;
	runId: string;
	deliveryId: string | null;
	kind: "baseline" | "clean_room" | "apply_smoke";
	subjectTree: string;
	sandboxMode: "local-restricted" | "container";
	envFingerprint: Record<string, unknown>;
	ok: boolean;
	summary: Record<string, unknown>;
	startedAt: number;
	finishedAt: number | null;
}

export interface AutoReviewAnchor {
	concernIndex: number;
	raw: string;
	resolved: boolean;
	kind?: "path_line" | "check" | "commit" | "diff" | "session";
	target?: string;
	excerptSha256?: string;
}

export interface AutoAcceptanceMatrixEntry {
	itemId: string;
	statement: string;
	requirementRefs: string[];
	checks: Array<{ checkId: string; classification: AutoCheckClass | null; baselineOk: boolean | null; finalOk: boolean | null; evidenceId?: string | null }>;
	status: "verified" | "unverified" | "review_only" | "human_accepted";
}
export type AutoRunStatus =
	| "drafting"
	| "awaiting_confirm"
	| "running"
	| "needs_input"
	| "paused"
	| "done"
	| "failed"
	| "cancelled";
export type AutoMilestoneStatus = "pending" | "active" | "done";
export type AutoIterationStatus = "running" | "done" | "aborted" | "failed";
export type AutoPauseReason =
	| "user"
	| "needs_input"
	| "preflight"
	| "confirm_milestone"
	| "stagnant"
	| "audit_exhausted"
	| "audit_needs_human"
	| "budget"
	| "check_tampered"
	| "mutation_dirty"
	| "mutation_weak"
	| "error"
	| "final_checks"
	| "executor_lost"
	| "delivery_blocked";

export type AutoCheckFailureReason =
	| "exit_nonzero"
	| "zero_tests"
	| "too_few_tests"
	| "assertions_failed"
	| "marker_missing"
	| "reporter_parse_error"
	| "timeout"
	| "denied"
	| "aborted"
	| "assert_missing"
	| "assert_mismatch"
	| "error";

export interface AutoCheckExpect {
	file: string;
	/** File must contain this substring. */
	contains?: string;
	/** File must NOT contain this substring (for "stale content removed" doc checks; static, no mutation proof). */
	notContains?: string;
	jsonPath?: string[];
}

export type AutoCheckKind = "acceptance" | "regression" | "structural" | "metric";
export type AutoCheckBaselinePolicy = "red-to-green" | "keep-green" | "informational";
export type AutoCheckMutationPolicy = "required" | "optional" | "skip";
export type AutoCheckFreezePolicy = "immutable" | "review-on-change" | "mutable";

/** Host-evaluated metric check (e.g. line-count ratchet). Evaluated without a shell; target stays editable. */
export interface AutoCheckMetric {
	type: "file-lines" | "glob-lines";
	/** Workspace-relative file path (file-lines) or glob (glob-lines). */
	path: string;
	op: "le" | "lt" | "ge" | "gt" | "eq";
	value: number;
}

/**
 * One acceptance check. Exactly one of `cmd` (command with structured result), `expect` (static file
 * assertion) or `metric` (host-evaluated numeric metric) must be provided.
 */
export interface AutoCheck {
	id: string;
	desc: string;
	negative?: boolean;
	/**
	 * Optional explicit role of this check. When omitted the host infers it from the definition:
	 * structural commands (typecheck/lint/format/build/docs) → structural, metric → metric, others → acceptance.
	 */
	kind?: AutoCheckKind;
	/** What a baseline failure means. Structural checks default to keep-green; others to red-to-green. */
	baselinePolicy?: AutoCheckBaselinePolicy;
	/** Whether the final mutation counter-proof applies. Structural/metric/expect checks default to skip. */
	mutationPolicy?: AutoCheckMutationPolicy;
	/** Freeze semantics for files referenced by this check (default immutable). */
	freeze?: AutoCheckFreezePolicy;
	cmd?: string;
	/** `json`: test-framework JSON reporter; `assertions`: last `APP_CHECK_RESULT {assertions,passed}` stdout line. */
	reporter?: "json" | "assertions";
	minTests?: number;
	/** Only for `reporter: "assertions"`: minimum asserted count (default 1). */
	minAsserts?: number;
	successMarker?: string;
	timeoutMs?: number;
	expect?: AutoCheckExpect;
	/** Host-evaluated numeric metric; mutually exclusive with cmd/expect. */
	metric?: AutoCheckMetric;
	/** Files this check relies on (tests/scripts/config); hashed and frozen once it passes. */
	checkFiles?: string[];
}

export interface AutoMilestone {
	id: string;
	title: string;
	brief: string;
	checks: string[];
	review: AutoMilestoneReview;
	/** Host-enforced stage mode: readonly rejects (auto-reverts) any file change; write allows edits within writePaths. */
	mode?: "readonly" | "write";
	/** Optional write scope for write stages (file / dir/ / glob); empty = unrestricted within the shadow workspace. */
	writePaths?: string[];
	/** Baseline v1: requirements/acceptance mapping for this milestone (legacy charters may omit). */
	acceptance?: AutoAcceptanceItem[];
}

export interface AutoBudget {
	maxIterationsPerMilestone: number;
	maxTotalIterations: number;
	/** Per-iteration wall-clock cap (minutes); the executor gets a wrap-up reminder shortly before it is hit. */
	iterationTimeoutMin?: number;
	maxWallClockMin: number;
	maxTokens: number;
	maxAuditsPerMilestone: number;
}

export interface AutoCharter {
	version: 1;
	goal: string;
	constraints: string[];
	checks: AutoCheck[];
	milestones: AutoMilestone[];
	done: string[];
	budget: AutoBudget;
	/** Optional per-role overrides; values may be magpie model ids or `acp:<agent>`. */
	models?: AutoModelOverrides;
	/** Optional fixed layer pipeline (no edges; baseline v1 accepts model/host/skip only). */
	pipeline?: AutoPipeline;
	/** Structured requirements; with milestone.acceptance forms the traceability matrix (legacy charters may omit both). */
	requirements?: AutoRequirement[];
	/** Host-owned acceptance artifacts (tests/scripts/configs/fixtures) snapshotted at confirmation. */
	acceptanceFiles?: AutoAcceptanceFile[];
	/** Declared trusted verification input dirs/globs, frozen at confirmation (new matches are closure violations). */
	verificationInputs?: string[];
	/** Production code roots (paths relative to workspace); tests may import changed files here. */
	productionRoots?: string[];
}

/** Charter v3 normalized view: contract / plan / verification separated (accepted as input + returned as API view). */
export interface AutoCharterV3Contract {
	goal: string;
	constraints: string[];
	budget: AutoBudget;
	reviewPolicy: { default: "auto" | "ask"; askMilestones: string[] };
}

export interface AutoCharterV3PlanMilestone {
	id: string;
	title: string;
	brief: string;
	mode: "readonly" | "write";
	writePaths: string[];
	review: "auto" | "ask";
	checks: string[];
	acceptance: AutoAcceptanceItem[];
}

export interface AutoCharterV3Verification {
	requirements: AutoRequirement[];
	checks: AutoCheck[];
	done: string[];
	acceptanceFiles: AutoAcceptanceFile[];
	verificationInputs: string[];
	productionRoots: string[];
}

export interface AutoCharterV3 {
	version: 3;
	contract: AutoCharterV3Contract;
	plan: { milestones: AutoCharterV3PlanMilestone[] };
	verification: AutoCharterV3Verification;
	pipeline?: AutoPipeline;
	models?: AutoModelOverrides;
}

export interface AutoCheckResult {
	checkId: string;
	ok: boolean;
	exitCode?: number;
	passedTests?: number;
	failedTests?: number;
	totalTests?: number;
	reason?: AutoCheckFailureReason;
	summary: string;
	/** Truncated output excerpt for prompts and UI. */
	output: string;
	durationMs: number;
	evidenceId?: string;
	signature?: string;
	/** Host-derived check strength/classification (added to results by the authoritative runner; not model-supplied). */
	checkClass?: AutoCheckClass;
	basis?: "fresh" | "cached";
}

export type AutoHandoverStatus = "continue" | "milestone_ready" | "blocked";

export interface AutoHandover {
	status: AutoHandoverStatus;
	summary: string;
	decisions: string[];
	nextSteps: string[];
	openQuestions?: string[];
	updatedBy?: "executor" | "human";
}

export interface AutoQuestionOption {
	id: string;
	label: string;
	reversible: boolean;
	/**
	 * Optional charter amendment applied when the human explicitly selects this option on a blocking question.
	 * Must be a complete replacement `AutoCheck` with the same id as an existing charter check; the host
	 * validates it (including the command deny rules) before applying, so answers like "update C2 to ..."
	 * actually take effect instead of only being recorded as text. Never auto-applied by `defaultOptionId`.
	 */
	checkChange?: AutoCheck;
}

export interface AutoQuestionAnswer {
	optionId?: string;
	text?: string;
	answeredBy: "human" | "default";
}

export interface AutoQuestion {
	id: string;
	runId: string;
	milestoneId?: string | null;
	iterationIdx?: number | null;
	question: string;
	options: AutoQuestionOption[];
	defaultOptionId?: string | null;
	blocking: boolean;
	status: "open" | "answered" | "defaulted";
	answer?: AutoQuestionAnswer | null;
	meta?: Record<string, unknown>;
	createdAt: number;
	answeredAt?: number;
}

export interface AutoAuditConcern {
	item: string;
	/** Anchor: `path:line` / `check:<id>` / `commit:<sha>` / `diff:<path>` / `session:<id>` (or a bare check id). */
	evidence: string;
	kind?: "bug" | "missing" | "scope" | "risk" | "boundary";
	/** Acceptance item id this concern maps to (required for not_met on tracked charters). */
	acceptanceId?: string;
}

export interface AutoAuditMember {
	index: number;
	label: string;
	model?: string;
	focus?: string;
	status: "ok" | "failed" | "invalid";
	verdict?: "met" | "not_met" | "needs_human";
	concerns?: AutoAuditConcern[];
	outOfScope?: string[];
	summary?: string;
	sessionId?: string;
	error?: string;
	tokens?: AutoIterationTokens;
}

export interface AutoAuditCombine {
	by: "rule" | "model";
	policy?: string;
	model?: string;
	sessionId?: string;
	fallbackReason?: string;
}

export interface AutoSuggestedCheck {
	desc: string;
	rationale: string;
}

export interface AutoAuditResult {
	verdict: "met" | "not_met" | "needs_human";
	concerns: AutoAuditConcern[];
	outOfScope: string[];
	summary: string;
	/** For panel review layers: each member's independent conclusion (evidence preserved). */
	members?: AutoAuditMember[];
	combine?: AutoAuditCombine;
	/** True when a model-combined verdict is softer than the strict rule merge of the members. */
	dissent?: boolean;
	/** True when the review/finalReview slot was configured with `skip`. */
	skipped?: boolean;
	/** Advisory check suggestions from reviewers (never executed automatically). */
	suggestedChecks?: AutoSuggestedCheck[];
	/** Structured charter amendment proposal (complete replacement AutoChecks with existing ids + extra constraints). */
	suggestedCheckChanges?: AutoCheck[];
	constraintsAdd?: string[];
}

export interface AutoInvocationView {
	path: string;
	parentPath?: string | null;
	depth: number;
	slot: string;
	contract: string;
	kind: string;
	label?: string;
	model?: string | null;
	status: "running" | "done" | "failed" | "aborted" | "skipped";
	output?: unknown;
	error?: string | null;
	tokens?: AutoIterationTokens | null;
	sessionId?: string | null;
	fallbackReason?: string | null;
	meta?: Record<string, unknown> | null;
	startedAt: number;
	finishedAt?: number | null;
	children?: AutoInvocationView[];
}

export interface AutoIterationTokens {
	input: number;
	output: number;
}

export interface AutoIterationView {
	idx: number;
	role: AutoRole;
	milestoneId: string | null;
	status: AutoIterationStatus;
	handover?: AutoHandover | null;
	commitSha?: string | null;
	checks?: AutoCheckResult[] | null;
	audit?: AutoAuditResult | null;
	tokens?: AutoIterationTokens | null;
	error?: string | null;
	/** Coarse error taxonomy derived by the host (env/tamper/timeout/scope/protocol/model/...). */
	errorKind?: string | null;
	startedAt: number;
	finishedAt?: number | null;
	sessionId?: string | null;
	/** Every model session started for this iteration (panel members / combine / attempts). */
	sessionIds?: string[];
	/** Layer invocation tree for this iteration (flat rows / simple trace in baseline v1). */
	invocations?: AutoInvocationView[];
	/** Host-resolved review evidence anchors (baseline v1). */
	anchors?: AutoReviewAnchor[];
}

export interface AutoMilestoneView {
	id: string;
	title: string;
	position: number;
	status: AutoMilestoneStatus;
	iterations: number;
	audits: number;
	startCommit?: string | null;
	doneCommit?: string | null;
}

export type AutoApplyStatus = "applied" | "rolled_back" | "failed";
/**
 * Result of applying a finished run's shadow changes to the real workspace (`POST /api/auto/runs/:id/apply`).
 * Git workspaces receive a dedicated branch + one commit; non-git workspaces get files + a backup for undo.
 * Done checks are re-run in the real workspace after applying; if they fail the change is rolled back automatically.
 */
export interface AutoApplyInfo {
	status: AutoApplyStatus;
	strategy: "git_branch" | "files";
	at: number;
	/** Baseline v1: which verified delivery/artifact was applied (git branch apply). */
	deliveryId?: string;
	manifestSha256?: string;
	resultTree?: string;
	/** New branch in the real git workspace (left checked out with the applied commit). */
	branch?: string | null;
	commit?: string | null;
	/** Pre-apply backup directory (non-git workspaces), used by "undo apply". */
	backupPath?: string | null;
	/** Done-check results re-run inside the real workspace after applying. */
	checks?: AutoCheckResult[];
	message?: string | null;
	/** Pre-apply checkout, kept so the application can be undone from the UI. */
	originalBranch?: string | null;
	originalHead?: string | null;
	/** New auto run created from the closing handover's nextSteps when「应用成功后自动接续下一任务」is on. */
	nextRunId?: string | null;
	/** Push / PR attempt result (manual「推送并开 PR」button or autoPush setting). */
	push?: AutoApplyPushInfo | null;
	/** When set, the shadow workspace directory has been deleted after this successful apply. */
	cleanedAt?: number | null;
}

/** Result of pushing the applied auto branch to origin and (optionally) opening a PR with gh. */
export interface AutoApplyPushInfo {
	at: number;
	status: "pushed" | "pr_created" | "failed";
	remote?: string | null;
	branch?: string | null;
	prUrl?: string | null;
	message?: string | null;
}

export interface AutoRun {
	id: string;
	workspaceId: string;
	goal: string;
	docPaths: string[];
	status: AutoRunStatus;
	charterRev: number;
	currentMilestone: string | null;
	model: string | null;
	/** Baseline v1: current sub-phase while running (prepare/iterate/final_gates/artifact/clean_room). */
	phase?: AutoRunPhase | null;
	/** Latest delivery summary (delivery status / assurance / risk / caveats). */
	delivery?: AutoDeliverySummary | null;
	/** Per-role model overrides chosen when the run was created (magpie model id or `acp:<agent>`). */
	models?: AutoModelOverrides | null;
	/** Layer pipeline snapshot resolved at run creation (before the charter exists). */
	pipeline?: AutoPipeline | null;
	/** Template provenance label when the run was created from a layer template. */
	templateName?: string | null;
	thinkingLevel?: ThinkingLevel | null;
	pauseReason: AutoPauseReason | null;
	error?: string | null;
	baseline?: AutoCheckResult[] | null;
	finalChecks?: AutoCheckResult[] | null;
	apply?: AutoApplyInfo | null;
	createdAt: number;
	updatedAt: number;
	finishedAt?: number | null;
}

export interface AutoReportMilestone {
	id: string;
	title: string;
	status: AutoMilestoneStatus;
	iterations: number;
	audits: number;
}

export interface AutoReport {
	outcome: "done" | "failed" | "cancelled" | "paused";
	goal: string;
	charterRev: number;
	milestones: AutoReportMilestone[];
	doneChecks: AutoCheckResult[];
	advisories: string[];
	questions: AutoQuestion[];
	cost: {
		inputTokens: number;
		outputTokens: number;
		wallClockMs: number;
		/** Leaf/attempt invocation totals (avoids double counting parent slot + child try rows). */
		invocationTokens?: { input: number; output: number };
	};
	shadowPath: string;
	branch: string;
	applyHint: string;
	nextSteps: string[];
	finalAudit?: AutoAuditResult | null;
	mutationProofs?: { checkId: string; status: string; detail: string }[];
	generatedAt: number;
	/** Baseline v1: honest delivery reporting (done ≠ verified). */
	assurance?: AutoAssuranceLevel | null;
	delivery?: AutoDeliveryRecord | null;
	acceptanceMatrix?: AutoAcceptanceMatrixEntry[];
	residualRisks?: Array<{ kind: string; text: string; evidence?: string }>;
	caveats?: string[];
}

export interface AutoDecisionView {
	id: string;
	at: number;
	actor: "human" | "host";
	kind: "waiver" | "tamper_accept" | "restore" | "charter_amend" | "check_change" | "milestone_accept";
	type: string;
	summary: string;
	scope: { checkIds?: string[]; files?: string[]; milestoneId?: string };
	charterRev?: number;
}

export interface AutoRunDetail {
	run: AutoRun;
	charter: AutoCharter | null;
	/** Normalized v3 view (contract / plan / verification) derived from the stored charter. */
	charterV3?: AutoCharterV3 | null;
	charterError?: string;
	milestones: AutoMilestoneView[];
	iterations: AutoIterationView[];
	questions: AutoQuestion[];
	/** Typed DecisionLedger projection from append-only events (waivers, amendments, accepted restores). */
	decisions?: AutoDecisionView[];
	report?: AutoReport | null;
	shadowPath?: string | null;
	branch?: string | null;
}

export interface AutoSessionMessage {
	role: "user" | "assistant" | "tool";
	text: string;
	toolCalls?: { name: string; args?: string }[];
	toolName?: string;
}

export interface AutoSessionDetail {
	id: string;
	runId: string;
	iterationIdx: number;
	role: AutoRole;
	model: string | null;
	status: string;
	/** True while the session is still live (messages are a snapshot of the running turn and refresh on poll). */
	running?: boolean;
	usage?: AutoIterationTokens | null;
	messages: AutoSessionMessage[];
	/** Full transcript entries (same shape as chat/subagent transcripts) so the viewer can reuse the normal chat message components & display modes. */
	entries?: MessageEntry[];
	createdAt: number;
	finishedAt?: number | null;
}

export const CreateAutoRunInput = z.object({
	workspaceId: z.string().min(1),
	goal: z.string().trim().min(1).max(4000),
	docPaths: z.array(z.string().trim().min(1).max(400)).max(20).optional(),
	model: z.string().min(1).nullable().optional(),
	models: z
		.object({
			draft: z.string().min(1).max(200).nullable().optional(),
			executor: z.string().min(1).max(200).nullable().optional(),
			auditor: z.string().min(1).max(200).nullable().optional(),
		})
		.optional(),
	/** Per-slot override of the fixed baseline pipeline (validated by the host; only model/host/skip nodes are accepted). */
	pipeline: z.unknown().optional(),
	thinkingLevel: z.string().nullable().optional(),
});
export type CreateAutoRunInput = z.infer<typeof CreateAutoRunInput>;

/** Ask the model to turn a rough idea (and/or selected reference docs) into a concrete goal statement. */
export const SuggestAutoGoalInput = z.object({
	workspaceId: z.string().min(1),
	docPaths: z.array(z.string().trim().min(1).max(400)).max(20).optional(),
	hint: z.string().max(4000).optional(),
	model: z.string().min(1).nullable().optional(),
	models: z
		.object({
			draft: z.string().min(1).max(200).nullable().optional(),
		})
		.optional(),
});
export type SuggestAutoGoalInput = z.infer<typeof SuggestAutoGoalInput>;

export interface AutoGoalSuggestion {
	goal: string;
	rationale?: string;
}

export const ConfirmAutoRunInput = z.object({
	charter: z.unknown().optional(),
});
export type ConfirmAutoRunInput = z.infer<typeof ConfirmAutoRunInput>;

export const AutoOutcomeInput = z.object({
	type: z.enum(["defect_marked", "ci_failed", "note"]),
	text: z.string().trim().min(1).max(2000),
	evidence: z.string().max(500).optional(),
});
export type AutoOutcomeInput = z.infer<typeof AutoOutcomeInput>;

export const UpdateAutoCharterInput = z.object({
	charter: z.unknown(),
});
export type UpdateAutoCharterInput = z.infer<typeof UpdateAutoCharterInput>;

export const AnswerAutoQuestionInput = z.object({
	optionId: z.string().min(1).max(80).optional(),
	text: z.string().max(4000).optional(),
});
export type AnswerAutoQuestionInput = z.infer<typeof AnswerAutoQuestionInput>;

export const SteerAutoRunInput = z.object({
	text: z.string().trim().min(1).max(8000),
});
export type SteerAutoRunInput = z.infer<typeof SteerAutoRunInput>;

export const UpdateAutoHandoverInput = z.object({
	handover: z.unknown(),
});
export type UpdateAutoHandoverInput = z.infer<typeof UpdateAutoHandoverInput>;
