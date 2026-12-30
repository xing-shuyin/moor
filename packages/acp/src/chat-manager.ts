import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import type * as acp from "@agentclientprotocol/sdk";
import { startAcpChatWorker, type ChatWorkerHandle, type StartChatWorkerOptions } from "./chat-runner.js";
import { defaultHome } from "./config.js";
import { extractPermissionWarning, normalizeDialectUpdate } from "./dialects.js";
import { defaultChatBridgeMcpScript } from "./manager.js";
import { GatewayError, errorMessage } from "./errors.js";
import type { RunOutcome } from "./runner.js";
import { normalizeChatConfigOptions } from "./session-config.js";
import { JsonStore } from "./store.js";
import type { ChatPersistence } from "./chat-persistence.js";
import type {
	AcpChatRecord,
	ApprovalOption,
	ChatApprovalRecord,
	ChatPromptOptions,
	ChatReplyTarget,
	ChatTurnRecord,
	GatewayConfig,
	PermissionPolicy,
	ProfileConfig,
	TaskEvent,
	TaskStatus,
	ToolCallRecord,
} from "./types.js";

export interface CreateChatInput {
	agent: string;
	/** Omit to pre-create the session (start worker + session/new) without running a first turn. */
	prompt?: string;
	cwd?: string;
	/** Optional host project (workspace) id for unified sidebar grouping. */
	workspaceId?: string;
	/** Optional per-chat turn timeout override (ms); defaults to config.limits.taskTimeoutMs. */
	timeoutMs?: number;
	/** Optional permission policy override for this chat; defaults to the profile's permissionPolicy. */
	permissionPolicy?: PermissionPolicy;
	/** Model to select on the ACP session before the first prompt is sent. */
	model?: string;
	originConversationId?: string;
}

export interface RespondChatApprovalInput {
	optionId?: string;
	cancel?: boolean;
}

export interface ChatManagerOptions {
	/** Test/embedding seam: replace the persistent worker factory. */
	workerFactory?: (options: StartChatWorkerOptions) => ChatWorkerHandle;
	/** Callback URL for worker-injected chat bridge MCP (set by AcpComponent). */
	chatBridge?: { baseUrl: () => string | null; registerToken: (chatId: string) => string };
	/** Invoked when a turn with a replyTo target completes successfully (or errors). */
	onTurnReply?: (chat: AcpChatRecord, turn: ChatTurnRecord, target: ChatReplyTarget) => void | Promise<void>;
	/** Optional host persistence (e.g. SQLite). When set, chats.json is not read or written. */
	persistence?: ChatPersistence;
}

interface ActiveTurnState {
	chatId: string;
	turnId: string;
	cancelReason: "user" | "timeout" | "shutdown" | "steer" | null;
	timeout: NodeJS.Timeout | null;
	timeoutMs: number;
}

interface ApprovalWaiter {
	resolve: (response: acp.RequestPermissionResponse) => void;
	timer: NodeJS.Timeout;
}

/** Listener for every turn event of one chat (text/tool deltas, approvals, terminal transitions). */
export type ChatTurnObserver = (chat: AcpChatRecord, turn: ChatTurnRecord, event: TaskEvent) => void;

export interface WaitForChatTurnOptions {
	/** Give up after this many ms (omit to wait indefinitely). */
	timeoutMs?: number;
	/** Abort the wait (resolves with `aborted: true`). */
	signal?: AbortSignal;
}

export interface ChatTurnWaitResult {
	/** Live chat record at resolution time; `null` when the chat was deleted or never existed. */
	chat: AcpChatRecord | null;
	timedOut: boolean;
	aborted: boolean;
}

interface ChatWaiter {
	/** True when the current chat state satisfies this wait. */
	check: (chat: AcpChatRecord | null) => boolean;
	/** Resolve the pending promise and detach (idempotent). */
	finish: (result: ChatTurnWaitResult) => void;
}

/** Mirrors `isBusy(chat)` for the latest turn: a chat is waiting while its newest turn is queued/running. */
function isLatestTurnBusy(chat: AcpChatRecord | null): boolean {
	const last = chat?.turns[chat.turns.length - 1];
	return last?.status === "queued" || last?.status === "running";
}

const CHAT_LIMIT_MAX = 500;
const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set(["done", "error", "cancelled"]);

function isTerminal(status: TaskStatus): boolean {
	return TERMINAL_STATUSES.has(status);
}

function newId(prefix: string): string {
	return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asString(value: unknown): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function titleFromPrompt(prompt: string): string {
	const line = (prompt.trim().split(/\r?\n/, 1)[0] ?? "").replace(/\s+/g, " ").trim();
	if (!line) return "ACP 对话";
	return line.length > 72 ? `${line.slice(0, 72)}…` : line;
}

function autoPermissionResponse(options: ApprovalOption[], policy: "allow" | "deny"): acp.RequestPermissionResponse {
	const prefs = policy === "allow" ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
	const prefix = policy === "allow" ? "allow" : "reject";
	let picked: ApprovalOption | undefined;
	for (const kind of prefs) {
		picked = options.find((option) => option.kind === kind);
		if (picked) break;
	}
	if (!picked) picked = options.find((option) => option.kind.startsWith(prefix));
	if (!picked) return { outcome: { outcome: "cancelled" } };
	return { outcome: { outcome: "selected", optionId: picked.optionId } };
}

function appendCapped(current: string, addition: string, max: number): string {
	if (!addition) return current;
	if (addition.length >= max) return addition.slice(-max);
	const next = current + addition;
	return next.length > max ? next.slice(-max) : next;
}

/**
 * Independent ACP chat manager: persistent worker session per chat, multi-turn transcripts, native
 * approvals and its own ledger (`chats.json`). It never touches GatewayManager tasks, ChatRuntime,
 * the App engine, the event bus or the user's normal conversation transcripts.
 */
export class ChatManager {
	private readonly chats = new Map<string, AcpChatRecord>();
	private readonly workers = new Map<string, ChatWorkerHandle>();
	private readonly chatPolicies = new Map<string, PermissionPolicy>();
	private readonly chatTimeouts = new Map<string, number>();
	private readonly activeTurns = new Map<string, ActiveTurnState>();
	private readonly steeringTurns = new Set<string>();
	private readonly approvalWaiters = new Map<string, ApprovalWaiter>();
	private readonly turnObservers = new Map<string, Set<ChatTurnObserver>>();
	private readonly chatWaiters = new Map<string, Set<ChatWaiter>>();
	private readonly pendingChatNotify = new Set<string>();
	private readonly store: JsonStore<AcpChatRecord[]> | null;
	private readonly persistence?: ChatPersistence;
	private readonly dirtyIds = new Set<string>();
	private readonly deletedIds = new Set<string>();
	private readonly workerFactory: (options: StartChatWorkerOptions) => ChatWorkerHandle;
	private readonly chatBridge?: ChatManagerOptions["chatBridge"];
	private readonly onTurnReply?: ChatManagerOptions["onTurnReply"];
	private saveTimer: NodeJS.Timeout | null = null;
	private saveChain: Promise<void> = Promise.resolve();
	private initialized = false;
	private shuttingDown = false;

	constructor(
		public readonly config: GatewayConfig,
		home = defaultHome(),
		options: ChatManagerOptions = {},
	) {
		this.workerFactory = options.workerFactory ?? startAcpChatWorker;
		this.chatBridge = options.chatBridge;
		this.onTurnReply = options.onTurnReply;
		this.persistence = options.persistence;
		this.store = options.persistence ? null : new JsonStore<AcpChatRecord[]>(resolve(home, "chats.json"), () => []);
	}

	async init(): Promise<void> {
		const saved = await (this.persistence ? this.persistence.load() : this.store!.read()).catch((error) => {
			console.warn(`[acp-gateway] failed to read chat ledger: ${errorMessage(error)}`);
			return [] as AcpChatRecord[];
		});
		const now = Date.now();
		let changed = false;
		if (Array.isArray(saved)) {
			for (const raw of saved) {
				const chat = this.normalizeStoredChat(raw, now);
				if (!chat || this.chats.has(chat.id)) continue;
				this.chats.set(chat.id, chat);
				if (chat.permissionPolicy) this.chatPolicies.set(chat.id, chat.permissionPolicy);
				if (chat.timeoutMs !== undefined) this.chatTimeouts.set(chat.id, chat.timeoutMs);
				for (const turn of chat.turns) {
					if (isTerminal(turn.status)) continue;
					turn.status = "error";
					turn.error = "service restarted before turn completed";
					turn.finishedAt = now;
					turn.result = turn.output;
					this.emitTurn(chat, turn, { kind: "task_failed", status: "error", text: turn.error });
					changed = true;
				}
				for (const approval of chat.approvals) {
					if (approval.status !== "pending") continue;
					approval.status = "cancelled";
					approval.response = { outcome: "cancelled" };
					changed = true;
				}
			}
		}
		this.initialized = true;
		if (changed) await this.flushSave();
	}

	private normalizeTurn(raw: Record<string, unknown>, now: number): ChatTurnRecord | null {
		if (typeof raw.id !== "string") return null;
		const status: TaskStatus = raw.status === "queued" || raw.status === "running" || raw.status === "done" || raw.status === "error" || raw.status === "cancelled" ? raw.status : "error";
		const turn: ChatTurnRecord = {
			id: raw.id,
			...(asNumber(raw.seq) !== undefined && asNumber(raw.seq)! > 0 ? { seq: Math.floor(asNumber(raw.seq)!) } : {}),
			prompt: asString(raw.prompt) ?? "",
			status,
			createdAt: asNumber(raw.createdAt) ?? now,
			output: asString(raw.output) ?? "",
			thinking: asString(raw.thinking) ?? "",
			tools: Array.isArray(raw.tools) ? (raw.tools.filter(isRecord) as unknown as ToolCallRecord[]) : [],
			events: Array.isArray(raw.events) ? (raw.events as TaskEvent[]).filter((event) => event && typeof event === "object" && typeof event.seq === "number") : [],
		};
		const startedAt = asNumber(raw.startedAt);
		const finishedAt = asNumber(raw.finishedAt);
		const stopReason = asString(raw.stopReason);
		const error = asString(raw.error);
		const result = asString(raw.result);
		if (startedAt !== undefined) turn.startedAt = startedAt;
		if (finishedAt !== undefined) turn.finishedAt = finishedAt;
		if (raw.plan !== undefined) turn.plan = raw.plan;
		if (raw.usage !== undefined) turn.usage = raw.usage;
		if (stopReason !== undefined) turn.stopReason = stopReason;
		if (error !== undefined) turn.error = error;
		if (result !== undefined) turn.result = result;
		return turn;
	}

	private normalizeApproval(raw: Record<string, unknown>, chatId: string): ChatApprovalRecord | null {
		if (typeof raw.id !== "string") return null;
		const status: ChatApprovalRecord["status"] =
			raw.status === "pending" || raw.status === "answered" || raw.status === "cancelled" || raw.status === "timeout" ? raw.status : "cancelled";
		const options: ApprovalOption[] = Array.isArray(raw.options)
			? raw.options
					.filter(isRecord)
					.map((item) => ({ optionId: String(item.optionId ?? ""), name: String(item.name ?? item.optionId ?? ""), kind: String(item.kind ?? "") }))
					.filter((option) => option.optionId.length > 0)
			: [];
		const approval: ChatApprovalRecord = {
			id: raw.id,
			chatId,
			turnId: asString(raw.turnId) ?? "",
			sessionId: asString(raw.sessionId) ?? "",
			title: asString(raw.title) ?? "Permission request",
			options,
			createdAt: asNumber(raw.createdAt) ?? Date.now(),
			status,
		};
		if (raw.toolCall !== undefined) approval.toolCall = raw.toolCall;
		const warning = asString(raw.warning);
		if (warning && warning.trim()) approval.warning = warning;
		if (raw.response && typeof raw.response === "object") approval.response = raw.response as ChatApprovalRecord["response"];
		return approval;
	}

	private normalizeStoredChat(raw: unknown, now: number): AcpChatRecord | null {
		if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.agent !== "string") return null;
		const turns = Array.isArray(raw.turns)
			? raw.turns
					.filter(isRecord)
					.map((turn) => this.normalizeTurn(turn, now))
					.filter((turn): turn is ChatTurnRecord => Boolean(turn))
			: [];
		const approvals = Array.isArray(raw.approvals)
			? raw.approvals
					.filter(isRecord)
					.map((approval) => this.normalizeApproval(approval, raw.id as string))
					.filter((approval): approval is ChatApprovalRecord => Boolean(approval))
			: [];
		// Ensure monotonic 1-based seq for paging (legacy records lack it).
		turns.forEach((turn, index) => {
			if (typeof turn.seq !== "number" || !Number.isFinite(turn.seq)) turn.seq = index + 1;
		});
		const chat: AcpChatRecord = {
			id: raw.id,
			agent: raw.agent,
			title: asString(raw.title)?.trim() || "ACP 对话",
			cwd: asString(raw.cwd) ?? this.config.cwd,
			createdAt: asNumber(raw.createdAt) ?? now,
			updatedAt: asNumber(raw.updatedAt) ?? now,
			turns,
			approvals,
		};
		const workspaceId = asString(raw.workspaceId);
		if (workspaceId) chat.workspaceId = workspaceId;
		if (raw.permissionPolicy === "ask" || raw.permissionPolicy === "allow" || raw.permissionPolicy === "deny") {
			chat.permissionPolicy = raw.permissionPolicy;
		}
		const timeoutMs = asNumber(raw.timeoutMs);
		if (timeoutMs !== undefined && timeoutMs > 0) chat.timeoutMs = timeoutMs;
		const model = asString(raw.model);
		if (model) chat.model = model;
		const originConversationId = asString(raw.originConversationId);
		if (originConversationId) chat.originConversationId = originConversationId;
		const sessionId = asString(raw.sessionId);
		const protocolVersion = asNumber(raw.protocolVersion);
		const configOptions = normalizeChatConfigOptions(raw.configOptions);
		if (sessionId) chat.sessionId = sessionId;
		if (protocolVersion !== undefined) chat.protocolVersion = protocolVersion;
		if (configOptions.length > 0) chat.configOptions = configOptions;
		return chat;
	}

	private getProfile(agent: string): ProfileConfig | undefined {
		return this.config.profiles.find((profile) => profile.id === agent);
	}

	private requireChat(chatId: string): AcpChatRecord {
		const chat = this.chats.get(chatId);
		if (!chat) throw new GatewayError(404, `chat not found: ${chatId}`);
		return chat;
	}

	private assignMissingSeqs(chat: AcpChatRecord): void {
		let maxSeq = 0;
		for (const turn of chat.turns) {
			if (typeof turn.seq === "number" && turn.seq > maxSeq) maxSeq = turn.seq;
		}
		for (const turn of chat.turns) {
			if (typeof turn.seq !== "number" || turn.seq <= 0) {
				maxSeq += 1;
				turn.seq = maxSeq;
			}
		}
	}

	private isBusy(chat: AcpChatRecord): boolean {
		return chat.turns.some((turn) => turn.status === "queued" || turn.status === "running");
	}

	// ---------------------------------------------------------------------
	// Public read / control API

	listChats(limit = 100): AcpChatRecord[] {
		const max = Math.min(Math.max(Math.floor(Number.isFinite(limit) ? limit : 100), 1), CHAT_LIMIT_MAX);
		return [...this.chats.values()]
			.filter((chat) => chat.turns.length > 0)
			.sort((a, b) => b.updatedAt - a.updatedAt)
			.slice(0, max);
	}

	listAllChats(): AcpChatRecord[] {
		return [...this.chats.values()];
	}

	getChat(chatId: string): AcpChatRecord | null {
		return this.chats.get(chatId) ?? null;
	}

	/**
	 * Subscribe to every turn event of one chat (text/tool deltas, approvals, terminal transitions).
	 * Events are dispatched on a microtask, so subscribers may call back into ChatManager (e.g. answer
	 * an approval) without re-entering `emitTurn`. Returns an unsubscribe function.
	 */
	observeChat(chatId: string, observer: ChatTurnObserver): () => void {
		let set = this.turnObservers.get(chatId);
		if (!set) {
			set = new Set();
			this.turnObservers.set(chatId, set);
		}
		set.add(observer);
		return () => {
			const current = this.turnObservers.get(chatId);
			if (!current) return;
			current.delete(observer);
			if (current.size === 0) this.turnObservers.delete(chatId);
		};
	}

	/**
	 * Event-driven wait for a chat's latest turn to finish (`queued`/`running` → terminal). Wakes from
	 * `emitTurn` — no polling, no sleep. Resolves immediately when the chat is already idle; reports
	 * `timedOut` / `aborted` when the wait is cut short, and resolves with `chat: null` if the chat
	 * was deleted while waiting.
	 */
	waitForChatTurn(chatId: string, options: WaitForChatTurnOptions = {}): Promise<ChatTurnWaitResult> {
		const current = this.chats.get(chatId) ?? null;
		if (!isLatestTurnBusy(current)) return Promise.resolve({ chat: current, timedOut: false, aborted: false });
		if (options.signal?.aborted) return Promise.resolve({ chat: current, timedOut: false, aborted: true });
		return new Promise<ChatTurnWaitResult>((resolvePromise) => {
			let set = this.chatWaiters.get(chatId);
			if (!set) {
				set = new Set();
				this.chatWaiters.set(chatId, set);
			}
			const waiters = set;
			let timer: NodeJS.Timeout | null = null;
			let waiter: ChatWaiter | undefined;
			let settled = false;
			const settle = (result: ChatTurnWaitResult) => {
				if (settled) return;
				settled = true;
				if (timer) {
					clearTimeout(timer);
					timer = null;
				}
				options.signal?.removeEventListener("abort", onAbort);
				if (waiter) waiters.delete(waiter);
				if (waiters.size === 0) this.chatWaiters.delete(chatId);
				resolvePromise(result);
			};
			const onAbort = () => settle({ chat: this.chats.get(chatId) ?? null, timedOut: false, aborted: true });
			waiter = { check: (chat) => !isLatestTurnBusy(chat), finish: settle };
			if (typeof options.timeoutMs === "number" && Number.isFinite(options.timeoutMs) && options.timeoutMs >= 0) {
				const timeoutMs = options.timeoutMs;
				timer = setTimeout(() => settle({ chat: this.chats.get(chatId) ?? null, timedOut: true, aborted: false }), timeoutMs);
			}
			options.signal?.addEventListener("abort", onAbort, { once: true });
			waiters.add(waiter);
		});
	}

	/** Wake waiters whose predicate now holds (microtask-coalesced after any turn state change). */
	private flushChatWaiters(chatId: string): void {
		const waiters = this.chatWaiters.get(chatId);
		if (!waiters) return;
		const chat = this.chats.get(chatId) ?? null;
		for (const waiter of [...waiters]) {
			if (waiter.check(chat)) waiter.finish({ chat, timedOut: false, aborted: false });
		}
	}

	private scheduleChatNotify(chatId: string): void {
		if (this.pendingChatNotify.has(chatId)) return;
		this.pendingChatNotify.add(chatId);
		queueMicrotask(() => {
			this.pendingChatNotify.delete(chatId);
			this.flushChatWaiters(chatId);
		});
	}

	createChat(input: CreateChatInput & { replyTo?: ChatReplyTarget; mode?: "steer" | "queue"; hops?: number }): AcpChatRecord {
		if (this.shuttingDown) throw new GatewayError(503, "chat service is shutting down");
		const agent = typeof input.agent === "string" ? input.agent.trim() : "";
		const prompt = typeof input.prompt === "string" ? input.prompt : "";
		if (!agent) throw new GatewayError(400, 'missing required field "agent"');
		const profile = this.getProfile(agent);
		if (!profile) {
			const ids = this.config.profiles.map((item) => item.id).join(", ") || "none configured";
			throw new GatewayError(400, `unknown agent profile "${agent}" (available: ${ids})`);
		}

		const base = resolve(this.config.cwd);
		const requested = typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : profile.cwd ? profile.cwd : base;
		const cwd = resolve(base, requested);
		if (!existsSync(cwd)) throw new GatewayError(400, `working directory does not exist: ${cwd}`);
		let isDirectory = false;
		try {
			isDirectory = statSync(cwd).isDirectory();
		} catch {}
		if (!isDirectory) throw new GatewayError(400, `working directory is not a directory: ${cwd}`);

		const rawTimeout = input.timeoutMs;
		let timeoutMs: number | undefined;
		if (rawTimeout !== undefined && rawTimeout !== null) {
			if (typeof rawTimeout !== "number" || !Number.isFinite(rawTimeout)) {
				throw new GatewayError(400, 'field "timeoutMs" must be a positive number');
			}
			timeoutMs = Math.min(Math.max(Math.round(rawTimeout), 1_000), 24 * 60 * 60 * 1000);
		}
		const policy = input.permissionPolicy;
		if (policy !== undefined && policy !== "ask" && policy !== "allow" && policy !== "deny") {
			throw new GatewayError(400, 'field "permissionPolicy" must be "ask" | "allow" | "deny"');
		}

		const now = Date.now();
		const chat: AcpChatRecord = {
			id: newId("chat"),
			agent: profile.id,
			title: prompt.trim() ? titleFromPrompt(prompt) : "新 ACP 对话",
			cwd,
			createdAt: now,
			updatedAt: now,
			...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
			...(policy !== undefined ? { permissionPolicy: policy } : {}),
			...(timeoutMs !== undefined ? { timeoutMs } : {}),
			...(input.model ? { model: input.model } : {}),
			...(input.originConversationId ? { originConversationId: input.originConversationId } : {}),
			turns: [],
			approvals: [],
		};
		this.chats.set(chat.id, chat);
		if (policy !== undefined) this.chatPolicies.set(chat.id, policy);
		if (timeoutMs !== undefined) this.chatTimeouts.set(chat.id, timeoutMs);
		if (prompt.trim()) this.enqueueTurn(chat, prompt, input.replyTo ? { replyTo: input.replyTo, mode: input.mode, hops: input.hops } : {});
		return chat;
	}

	/** Pre-start the chat's worker so `session/new` configOptions (model picker) arrive before the first prompt. */
	async prepareChat(chat: AcpChatRecord, timeoutMs = 30_000): Promise<AcpChatRecord> {
		const profile = this.getProfile(chat.agent);
		if (!profile) throw new GatewayError(400, `unknown agent profile "${chat.agent}"`);
		const worker = this.ensureWorker(chat, profile);
		const deadline = Date.now() + timeoutMs;
		let sessionSeenAt: number | undefined;
		await new Promise<void>((resolve) => {
			const check = () => {
				if (chat.sessionId && sessionSeenAt === undefined) sessionSeenAt = Date.now();
				const graceElapsed = sessionSeenAt !== undefined && Date.now() - sessionSeenAt >= 1500;
				if ((chat.configOptions && chat.configOptions.length > 0) || graceElapsed || Date.now() >= deadline) {
					resolve();
					return;
				}
				setTimeout(check, 100);
			};
			void worker.closed.then(() => resolve());
			check();
		});
		chat.updatedAt = Date.now();
		this.scheduleSave();
		return chat;
	}

	sendPrompt(chatId: string, promptRaw: string, options: ChatPromptOptions = {}): AcpChatRecord {
		if (this.shuttingDown) throw new GatewayError(503, "chat service is shutting down");
		const chat = this.requireChat(chatId);
		const prompt = typeof promptRaw === "string" ? promptRaw : "";
		if (!prompt.trim()) throw new GatewayError(400, 'missing required field "prompt"');
		if (chat.turns.length === 0 && chat.title === "新 ACP 对话") chat.title = titleFromPrompt(prompt);

		const mode = options.mode ?? "steer";
		if (mode === "queue") {
			this.enqueueTurn(chat, prompt, options);
			return chat;
		}
		// steer: run right after the currently running turn (interrupting it); jump ahead of other queued prompts.
		const running = chat.turns.find((item) => item.status === "running");
		this.enqueueTurn(chat, prompt, options, true);
		if (running) this.cancelTurnForSteer(chat, running);
		return chat;
	}

	private cancelTurnForSteer(chat: AcpChatRecord, turn: ChatTurnRecord): void {
		const state = this.activeTurns.get(turn.id);
		if (!state || state.cancelReason) return;
		state.cancelReason = "steer";
		this.steeringTurns.add(turn.id);
		this.cancelPendingApprovalsForTurn(chat, turn);
		this.emitTurn(chat, turn, { kind: "cancel_requested", status: "cancelling", text: "steer: interrupted by newer message" });
		this.workers.get(chat.id)?.cancel();
		this.scheduleSave();
	}

	cancelChat(chatId: string): AcpChatRecord {
		const chat = this.requireChat(chatId);
		const turn = [...chat.turns].reverse().find((item) => item.status === "running") ?? [...chat.turns].reverse().find((item) => item.status === "queued");
		if (!turn) return chat;
		if (turn.status === "queued") {
			turn.status = "cancelled";
			turn.stopReason = "cancelled";
			turn.finishedAt = Date.now();
			turn.result = turn.output;
			this.emitTurn(chat, turn, { kind: "task_cancelled", status: "cancelled", text: "queued turn cancelled" });
			this.scheduleSave();
			this.pumpChatQueue(chat.id);
			return chat;
		}
		const state = this.activeTurns.get(turn.id);
		if (!state || state.cancelReason) return chat;
		state.cancelReason = "user";
		this.cancelPendingApprovalsForTurn(chat, turn);
		this.emitTurn(chat, turn, { kind: "cancel_requested", status: "cancelling", text: "cancel requested" });
		this.workers.get(chat.id)?.cancel();
		this.scheduleSave();
		return chat;
	}

	/** Change one ACP session config option (model / effort / mode ...) on the live session. */
	async setConfigOption(chatId: string, configId: string, value: string | boolean): Promise<AcpChatRecord> {
		if (this.shuttingDown) throw new GatewayError(503, "chat service is shutting down");
		const chat = this.requireChat(chatId);
		const id = typeof configId === "string" ? configId.trim() : "";
		if (!id) throw new GatewayError(400, 'missing required field "configId"');
		if (typeof value !== "string" && typeof value !== "boolean") {
			throw new GatewayError(400, 'field "value" must be a string or boolean');
		}
		if (this.isBusy(chat)) throw new GatewayError(409, "chat is busy; wait for the current turn to finish before changing settings");
		const profile = this.getProfile(chat.agent);
		if (!profile) throw new GatewayError(400, `agent profile "${chat.agent}" no longer exists`);
		const worker = this.ensureWorker(chat, profile);
		let rawOptions: unknown;
		try {
			rawOptions = await worker.setConfigOption(id, value);
		} catch (error) {
			throw new GatewayError(400, `failed to set config option "${id}": ${errorMessage(error)}`);
		}
		const normalized = normalizeChatConfigOptions(rawOptions);
		if (normalized.length > 0) chat.configOptions = normalized;
		if (typeof value === "string" && (id === "model" || normalized.find((o) => o.id === id)?.category === "model")) {
			chat.model = value;
		}
		chat.updatedAt = Date.now();
		this.scheduleSave();
		return chat;
	}

	/**
	 * Drop the live worker/session so the next turn starts a fresh agent session. Used after magpie
	 * rewrites an agent's model configuration (the new process picks it up; the chat ledger is kept).
	 */
	restartWorker(chatId: string, options?: { model?: string }): AcpChatRecord {
		if (this.shuttingDown) throw new GatewayError(503, "chat service is shutting down");
		const chat = this.requireChat(chatId);
		if (this.isBusy(chat)) throw new GatewayError(409, "chat is busy; wait for the current turn to finish");
		if (options && "model" in options) {
			chat.model = options.model?.trim() || undefined;
		}
		const worker = this.workers.get(chat.id);
		if (worker) {
			this.workers.delete(chat.id);
			worker.close();
		}
		delete chat.sessionId;
		chat.updatedAt = Date.now();
		this.scheduleSave();
		return chat;
	}

	/** Remove a chat from the ledger and close its worker (used for ephemeral host-driven sessions). */
	deleteChat(chatId: string): boolean {
		const chat = this.chats.get(chatId);
		if (!chat) return false;
		if (chat.turns.some((turn) => turn.status === "queued" || turn.status === "running")) this.cancelChat(chatId);
		for (const turn of chat.turns) this.cancelPendingApprovalsForTurn(chat, turn);
		const worker = this.workers.get(chatId);
		if (worker) {
			this.workers.delete(chatId);
			worker.close();
		}
		this.chats.delete(chatId);
		this.chatPolicies.delete(chatId);
		this.chatTimeouts.delete(chatId);
		this.dirtyIds.delete(chatId);
		this.deletedIds.add(chatId);
		this.flushChatWaiters(chatId);
		this.scheduleSave();
		return true;
	}

	/**
	 * Drop an in-memory chat and close its worker WITHOUT writing to persistence.
	 * Used when the host store has already cascade-deleted the rows (avoids re-upserting deleted rows).
	 */
	forgetChat(chatId: string): void {
		const chat = this.chats.get(chatId);
		if (chat) {
			for (const turn of chat.turns) this.cancelPendingApprovalsForTurn(chat, turn);
		}
		const worker = this.workers.get(chatId);
		if (worker) {
			this.workers.delete(chatId);
			worker.close();
		}
		for (const [id, state] of this.activeTurns) {
			if (state.chatId === chatId) {
				if (state.timeout) clearTimeout(state.timeout);
				this.activeTurns.delete(id);
			}
		}
		this.chats.delete(chatId);
		this.chatPolicies.delete(chatId);
		this.chatTimeouts.delete(chatId);
		this.dirtyIds.delete(chatId);
		this.flushChatWaiters(chatId);
	}

	/** Update display title from host metadata rename (without touching turns or starting a worker). */
	renameChat(chatId: string, title: string): AcpChatRecord | null {
		const chat = this.chats.get(chatId);
		if (!chat) return null;
		chat.title = title.trim().slice(0, 200) || chat.title;
		chat.updatedAt = Date.now();
		this.dirtyIds.add(chatId);
		this.scheduleSave();
		return chat;
	}

	/** Update workspace binding (host metadata move). */
	setChatWorkspace(chatId: string, workspaceId: string): void {
		const chat = this.chats.get(chatId);
		if (!chat) return;
		chat.workspaceId = workspaceId;
		this.dirtyIds.add(chatId);
		this.scheduleSave();
	}

	respondApproval(chatId: string, approvalId: string, input: RespondChatApprovalInput): AcpChatRecord {
		if (this.shuttingDown) throw new GatewayError(503, "chat service is shutting down");
		const chat = this.requireChat(chatId);
		const approval = chat.approvals.find((item) => item.id === approvalId);
		if (!approval) throw new GatewayError(404, `approval not found: ${approvalId}`);
		if (approval.status !== "pending") throw new GatewayError(409, `approval is already ${approval.status}`);
		let response: acp.RequestPermissionResponse;
		let selectedOptionId: string | undefined;
		if (input.cancel) {
			response = { outcome: { outcome: "cancelled" } };
		} else {
			const optionId = typeof input.optionId === "string" ? input.optionId : "";
			if (!optionId) throw new GatewayError(400, 'missing required field "optionId" (or set "cancel": true)');
			if (!approval.options.some((option) => option.optionId === optionId)) {
				throw new GatewayError(400, `unknown optionId "${optionId}" for approval ${approvalId}`);
			}
			selectedOptionId = optionId;
			response = { outcome: { outcome: "selected", optionId } };
		}
		approval.status = "answered";
		approval.response = selectedOptionId !== undefined ? { outcome: "selected", optionId: selectedOptionId } : { outcome: "cancelled" };
		const waiter = this.approvalWaiters.get(approval.id);
		if (waiter) {
			clearTimeout(waiter.timer);
			this.approvalWaiters.delete(approval.id);
			waiter.resolve(response);
		}
		const turn = chat.turns.find((item) => item.id === approval.turnId);
		if (turn) {
			this.emitTurn(chat, turn, {
				kind: "approval_resolved",
				approvalId: approval.id,
				title: approval.title,
				status: selectedOptionId !== undefined ? "answered" : "cancelled",
				...(selectedOptionId !== undefined ? { optionId: selectedOptionId } : {}),
			});
		}
		this.scheduleSave();
		return chat;
	}

	// ---------------------------------------------------------------------
	// Turn execution

	private enqueueTurn(chat: AcpChatRecord, prompt: string, options: ChatPromptOptions = {}, front = false): void {
		const now = Date.now();
		const turn: ChatTurnRecord = {
			id: newId("turn"),
			prompt,
			status: "queued",
			createdAt: now,
			output: "",
			thinking: "",
			tools: [],
			events: [],
			...(options.replyTo ? { replyTo: options.replyTo } : {}),
			...(options.hops !== undefined ? { hops: options.hops } : {}),
			...(options.mode ? { deliveryMode: options.mode } : {}),
		};
		this.assignMissingSeqs(chat);
		const maxSeq = chat.turns.reduce((max, item) => Math.max(max, item.seq ?? 0), 0);
		turn.seq = maxSeq + 1;
		chat.turns.push(turn);
		if (front) {
			// Place before any other queued turns (but after completed/running ones).
			chat.turns = chat.turns.filter((t) => t.id !== turn.id);
			const firstQueued = chat.turns.findIndex((t) => t.status === "queued");
			if (firstQueued < 0) chat.turns.push(turn);
			else chat.turns.splice(firstQueued, 0, turn);
		}
		chat.updatedAt = now;
		this.scheduleSave();
		this.pumpChatQueue(chat.id);
	}

	private pumpChatQueue(chatId: string): void {
		const chat = this.chats.get(chatId);
		if (!chat || this.shuttingDown) return;
		if (chat.turns.some((t) => t.status === "running")) return;
		const next = chat.turns.find((t) => t.status === "queued");
		if (!next) return;
		const now = Date.now();
		next.status = "running";
		next.startedAt = now;
		this.emitTurn(chat, next, { kind: "task_started", status: "running", text: `started on ${chat.agent}` });

		const timeoutMs = this.chatTimeouts.get(chat.id) ?? this.config.limits.taskTimeoutMs;
		const state: ActiveTurnState = { chatId: chat.id, turnId: next.id, cancelReason: null, timeout: null, timeoutMs };
		state.timeout = setTimeout(() => {
			const current = this.activeTurns.get(next.id);
			if (!current || current.cancelReason) return;
			current.cancelReason = "timeout";
			this.cancelPendingApprovalsForTurn(chat, next);
			this.workers.get(chat.id)?.cancel();
		}, timeoutMs);
		state.timeout.unref?.();
		this.activeTurns.set(next.id, state);
		this.scheduleSave();
		void this.runTurn(chat, next).catch((error) => console.error(`[acp-gateway] chat turn failed: ${errorMessage(error)}`));
	}

	private ensureWorker(chat: AcpChatRecord, profile: ProfileConfig, turn?: ChatTurnRecord): ChatWorkerHandle {
		const existing = this.workers.get(chat.id);
		if (existing) return existing;
		const bridgeToken = this.chatBridge?.registerToken(chat.id);
		const bridgeBase = this.chatBridge?.baseUrl();
		const bridgeScript = defaultChatBridgeMcpScript();
		const seaBridge = Boolean(process.env.MOOR_CHAT_BRIDGE_MCP_SCRIPT?.trim());
		const extraMcpServers = bridgeToken && bridgeBase
			? [{
					name: "acp-bridge",
					command: seaBridge ? (process.env.MOOR_NODE_BIN?.trim() || "node") : process.execPath,
					args: [bridgeScript],
					env: [
						{ name: "ACP_CHAT_BRIDGE_URL", value: bridgeBase },
						{ name: "ACP_CHAT_BRIDGE_TOKEN", value: bridgeToken },
					],
				}]
			: undefined;
		const worker = this.workerFactory({
			agent: profile.id,
			profile,
			cwd: chat.cwd,
			...(chat.model ? { model: chat.model } : {}),
			...(extraMcpServers ? { extraMcpServers } : {}),
			onInit: (info) => {
				chat.protocolVersion = info.protocolVersion;
				if (turn) {
					this.emitTurn(chat, turn, {
						kind: "agent_initialized",
						raw: { protocolVersion: info.protocolVersion, agentInfo: info.agentInfo, authMethods: info.authMethods },
					});
				}
				this.scheduleSave();
			},
			onSession: (sessionId) => {
				chat.sessionId = sessionId;
				if (turn) this.emitTurn(chat, turn, { kind: "session_created", text: sessionId });
				this.scheduleSave();
			},
			onConfigOptions: (rawOptions) => {
				const configOptions = normalizeChatConfigOptions(rawOptions);
				if (configOptions.length > 0) chat.configOptions = configOptions;
				if (turn && chat.turns.includes(turn)) {
					this.emitTurn(chat, turn, {
						kind: "config_option_update",
						text: configOptions.map((option) => `${option.id}=${String(option.currentValue)}`).join(", "),
					});
				}
				this.scheduleSave();
			},
		});
		this.workers.set(chat.id, worker);
		const cleanup = () => {
			if (this.workers.get(chat.id) === worker) this.workers.delete(chat.id);
		};
		worker.closed.then(cleanup, cleanup);
		return worker;
	}

	private async runTurn(chat: AcpChatRecord, turn: ChatTurnRecord): Promise<void> {
		try {
			const state = this.activeTurns.get(turn.id);
			if (!state || state.cancelReason) {
				this.completeTurn(chat, turn, { ok: false, error: "turn cancelled before start" });
				return;
			}
			const profile = this.getProfile(chat.agent);
			if (!profile) throw new Error(`agent profile "${chat.agent}" no longer exists`);
			const worker = this.ensureWorker(chat, profile, turn);
			const outcome = await worker.prompt({
				prompt: turn.prompt,
				onUpdate: (update) => this.applyUpdate(chat, turn, update),
				onPermission: (params) => this.requestPermission(chat, turn, params),
			});
			this.completeTurn(chat, turn, { ok: true, outcome });
		} catch (error) {
			this.completeTurn(chat, turn, { ok: false, error: errorMessage(error) });
		}
	}

	private completeTurn(chat: AcpChatRecord, turn: ChatTurnRecord, result: { ok: true; outcome: RunOutcome } | { ok: false; error: string }): void {
		const state = this.activeTurns.get(turn.id);
		if (!state) return;
		if (state.timeout) clearTimeout(state.timeout);
		this.activeTurns.delete(turn.id);
		this.cancelPendingApprovalsForTurn(chat, turn);
		const reason = state.cancelReason;
		const now = Date.now();
		turn.finishedAt = now;
		chat.updatedAt = now;

		if (reason === "timeout") {
			turn.status = "error";
			turn.error = `turn timed out after ${state.timeoutMs}ms`;
			if (result.ok) turn.stopReason = result.outcome.stopReason;
			turn.result = turn.output;
			this.emitTurn(chat, turn, { kind: "task_failed", status: "error", text: turn.error });
		} else if (reason === "user" || reason === "steer") {
			turn.status = "cancelled";
			turn.stopReason = reason === "steer" ? "steer" : result.ok ? result.outcome.stopReason : "cancelled";
			turn.result = turn.output;
			this.emitTurn(chat, turn, { kind: "task_cancelled", status: "cancelled", text: reason === "steer" ? "turn interrupted by steer message" : "turn cancelled" });
		} else if (reason === "shutdown") {
			turn.status = "cancelled";
			turn.stopReason = "cancelled";
			turn.result = turn.output;
			this.emitTurn(chat, turn, { kind: "task_cancelled", status: "cancelled", text: "service shut down" });
		} else if (!result.ok) {
			turn.status = "error";
			turn.error = result.error;
			turn.result = turn.output;
			this.emitTurn(chat, turn, { kind: "task_failed", status: "error", text: result.error });
		} else {
			turn.status = "done";
			turn.stopReason = result.outcome.stopReason;
			if (result.outcome.protocolVersion) chat.protocolVersion = result.outcome.protocolVersion;
			turn.result = turn.output;
			this.emitTurn(chat, turn, { kind: "task_finished", status: "done", text: `stopReason=${result.outcome.stopReason}` });
		}
		this.scheduleSave();
		this.pumpChatQueue(chat.id);
		this.dispatchTurnReply(chat, turn);
	}

	private dispatchTurnReply(chat: AcpChatRecord, turn: ChatTurnRecord): void {
		const target = turn.replyTo;
		if (!target || !this.onTurnReply) return;
		const wasSteered = turn.status === "cancelled" && turn.stopReason === "steer";
		this.steeringTurns.delete(turn.id);
		if (wasSteered) return;
		const replyText = (turn.result || turn.output || "").trim();
		if (!replyText && turn.status === "done") return;
		const body = replyText || (turn.error ? `(peer error: ${turn.error})` : "(peer finished without a text reply)");
		Promise.resolve(this.onTurnReply(chat, { ...turn, result: body }, target)).catch((error) => {
			console.warn(`[acp-gateway] auto-reply delivery failed: ${errorMessage(error)}`);
		});
	}

	// ---------------------------------------------------------------------
	// ACP update normalization (per chat turn; mirrors the task ledger's event shapes)

	private emitTurn(chat: AcpChatRecord, turn: ChatTurnRecord, event: Omit<TaskEvent, "seq" | "at">): TaskEvent {
		const lastSeq = turn.events.length > 0 ? turn.events[turn.events.length - 1]!.seq : 0;
		const next: TaskEvent = { seq: lastSeq + 1, at: Date.now(), ...event };
		if (typeof next.text === "string" && next.text.length > 8000) next.text = `${next.text.slice(0, 8000)}…`;
		turn.events.push(next);
		const maxEvents = Math.max(1, this.config.limits.maxEvents);
		if (turn.events.length > maxEvents) turn.events.splice(0, turn.events.length - maxEvents);
		chat.updatedAt = Date.now();
		if (this.persistence) this.scheduleSave();
		this.publishTurnEvent(chat, turn, next);
		return next;
	}

	/** Dispatch one turn event to observers (microtask) and wake idle waiters. Never throws into emitTurn. */
	private publishTurnEvent(chat: AcpChatRecord, turn: ChatTurnRecord, event: TaskEvent): void {
		const observers = this.turnObservers.get(chat.id);
		if (observers && observers.size > 0) {
			const listeners = [...observers];
			queueMicrotask(() => {
				for (const listener of listeners) {
					try {
						listener(chat, turn, event);
					} catch (error) {
						console.warn(`[acp-gateway] chat observer failed: ${errorMessage(error)}`);
					}
				}
			});
		}
		this.scheduleChatNotify(chat.id);
	}

	private upsertTool(turn: ChatTurnRecord, update: Record<string, unknown>): ToolCallRecord {
		const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : `tool_${turn.tools.length + 1}`;
		let record = turn.tools.find((tool) => tool.toolCallId === toolCallId);
		if (!record) {
			record = { toolCallId, title: typeof update.title === "string" ? update.title : toolCallId };
			turn.tools.push(record);
		}
		if (typeof update.title === "string") record.title = update.title;
		if ("name" in update && (typeof update.name === "string" || update.name === null)) record.name = typeof update.name === "string" ? update.name : undefined;
		if ("kind" in update && (typeof update.kind === "string" || update.kind === null)) record.kind = typeof update.kind === "string" ? update.kind : undefined;
		if ("status" in update && (typeof update.status === "string" || update.status === null)) record.status = typeof update.status === "string" ? update.status : undefined;
		if ("content" in update) record.content = update.content ?? undefined;
		if ("locations" in update) record.locations = update.locations ?? undefined;
		if ("rawInput" in update) record.rawInput = update.rawInput;
		if ("rawOutput" in update) record.rawOutput = update.rawOutput;
		record.updatedAt = Date.now();
		return record;
	}

	private applyUpdate(chat: AcpChatRecord, turn: ChatTurnRecord, rawUpdate: acp.SessionUpdate): void {
		const profile = this.getProfile(chat.agent);
		const update = normalizeDialectUpdate(profile?.dialect, rawUpdate as unknown as Record<string, unknown>);
		const kind = typeof update?.sessionUpdate === "string" ? update.sessionUpdate : "unknown_update";
		const limits = this.config.limits;
		try {
			switch (kind) {
				case "agent_message_chunk": {
					const content = update.content as Record<string, unknown> | undefined;
					if (content && content.type === "text" && typeof content.text === "string") {
						turn.output = appendCapped(turn.output, content.text, limits.maxOutputChars);
						this.emitTurn(chat, turn, { kind, text: content.text });
					} else {
						this.emitTurn(chat, turn, { kind, raw: rawUpdate });
					}
					break;
				}
				case "agent_thought_chunk": {
					const content = update.content as Record<string, unknown> | undefined;
					if (content && content.type === "text" && typeof content.text === "string") {
						turn.thinking = appendCapped(turn.thinking, content.text, limits.maxOutputChars);
						this.emitTurn(chat, turn, { kind, text: content.text });
					} else {
						this.emitTurn(chat, turn, { kind, raw: rawUpdate });
					}
					break;
				}
				case "user_message_chunk": {
					const content = update.content as Record<string, unknown> | undefined;
					const text = content && content.type === "text" && typeof content.text === "string" ? content.text : undefined;
					this.emitTurn(chat, turn, { kind, ...(text !== undefined ? { text } : { raw: rawUpdate }) });
					break;
				}
				case "tool_call":
				case "tool_call_update": {
					const record = this.upsertTool(turn, update);
					this.emitTurn(chat, turn, {
						kind,
						toolCallId: record.toolCallId,
						title: record.title,
						...(record.status ? { status: record.status } : {}),
					});
					break;
				}
				case "plan": {
					turn.plan = update.entries ?? null;
					this.emitTurn(chat, turn, { kind, text: `plan (${Array.isArray(update.entries) ? update.entries.length : 0} entries)` });
					break;
				}
				case "plan_update": {
					const plan = isRecord(update.plan) ? update.plan : undefined;
					if (plan?.type === "items" && Array.isArray(plan.entries)) {
						turn.plan = plan.entries;
						this.emitTurn(chat, turn, { kind, text: `plan_update (${plan.entries.length} entries)` });
					} else {
						this.emitTurn(chat, turn, { kind, raw: rawUpdate });
					}
					break;
				}
				case "plan_removed": {
					turn.plan = null;
					this.emitTurn(chat, turn, { kind, text: "plan removed" });
					break;
				}
				case "usage_update": {
					const { sessionUpdate: _ignored, ...usage } = update;
					turn.usage = usage;
					this.emitTurn(chat, turn, { kind, raw: usage });
					break;
				}
				case "config_option_update": {
					const configOptions = normalizeChatConfigOptions(update.configOptions);
					if (configOptions.length > 0) chat.configOptions = configOptions;
					this.emitTurn(chat, turn, {
						kind,
						text: configOptions.map((option) => `${option.id}=${String(option.currentValue)}`).join(", "),
						raw: rawUpdate,
					});
					this.scheduleSave();
					break;
				}
				default: {
					this.emitTurn(chat, turn, { kind, raw: rawUpdate });
					break;
				}
			}
		} catch (error) {
			this.emitTurn(chat, turn, { kind: "update_normalization_error", text: errorMessage(error), raw: rawUpdate });
		}
	}

	// ---------------------------------------------------------------------
	// Approvals

	private async requestPermission(chat: AcpChatRecord, turn: ChatTurnRecord, params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
		const cancelled: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
		const state = this.activeTurns.get(turn.id);
		if (!state || turn.status !== "running" || state.cancelReason || this.shuttingDown) return cancelled;

		const options: ApprovalOption[] = Array.isArray(params.options)
			? params.options
					.map((option) => ({ optionId: String(option?.optionId ?? ""), name: String(option?.name ?? option?.optionId ?? ""), kind: String(option?.kind ?? "") }))
					.filter((option) => option.optionId.length > 0)
			: [];
		if (options.length === 0) return cancelled;

		const profile = this.getProfile(chat.agent);
		const warning = extractPermissionWarning(profile?.dialect, params);
		const approval: ChatApprovalRecord = {
			id: newId("apr"),
			chatId: chat.id,
			turnId: turn.id,
			sessionId: params.sessionId || chat.sessionId || "",
			title: params.toolCall?.title || "Permission request",
			...(params.toolCall ? { toolCall: params.toolCall } : {}),
			options,
			...(warning ? { warning } : {}),
			createdAt: Date.now(),
			status: "pending",
		};
		chat.approvals.push(approval);
		this.emitTurn(chat, turn, { kind: "approval_requested", approvalId: approval.id, title: approval.title, status: "pending" });
		this.scheduleSave();

		const policy = this.chatPolicies.get(chat.id) ?? profile?.permissionPolicy ?? "ask";
		if (policy === "allow" || policy === "deny") {
			const response = autoPermissionResponse(options, policy);
			approval.status = "answered";
			approval.response = response.outcome.outcome === "selected" ? { outcome: "selected", optionId: response.outcome.optionId } : { outcome: "cancelled" };
			this.emitTurn(chat, turn, {
				kind: "approval_resolved",
				approvalId: approval.id,
				title: approval.title,
				status: "answered",
				...(approval.response.outcome === "selected" ? { optionId: approval.response.optionId } : {}),
			});
			this.scheduleSave();
			return response;
		}

		return new Promise<acp.RequestPermissionResponse>((resolvePromise) => {
			const timer = setTimeout(() => {
				if (approval.status !== "pending") return;
				approval.status = "timeout";
				this.approvalWaiters.delete(approval.id);
				this.emitTurn(chat, turn, { kind: "approval_resolved", approvalId: approval.id, title: approval.title, status: "timeout" });
				this.scheduleSave();
				resolvePromise(cancelled);
			}, this.config.limits.permissionTimeoutMs);
			timer.unref?.();
			this.approvalWaiters.set(approval.id, { resolve: resolvePromise, timer });
		});
	}

	private cancelPendingApprovalsForTurn(chat: AcpChatRecord, turn: ChatTurnRecord): void {
		for (const approval of chat.approvals) {
			if (approval.turnId !== turn.id || approval.status !== "pending") continue;
			approval.status = "cancelled";
			approval.response = { outcome: "cancelled" };
			const waiter = this.approvalWaiters.get(approval.id);
			if (waiter) {
				clearTimeout(waiter.timer);
				this.approvalWaiters.delete(approval.id);
				waiter.resolve({ outcome: { outcome: "cancelled" } });
			}
		}
	}

	// ---------------------------------------------------------------------
	// Persistence / lifecycle


	private scheduleSave(): void {
		if (!this.initialized) return;
		this.markAllDirty();
		if (this.saveTimer) return;
		this.saveTimer = setTimeout(() => {
			this.saveTimer = null;
			void this.saveNow().catch((error) => console.error(`[acp-gateway] failed to persist chat ledger: ${errorMessage(error)}`));
		}, 200);
		this.saveTimer.unref?.();
	}

	private markAllDirty(): void {
		// ChatManager mutates turn objects in place; track dirty chat ids at every scheduleSave call site.
		// Only chats present in the map and touched since the last flush are upserted.
		for (const chat of this.chats.values()) {
			if (this.activeTurns.has(chat.turns[chat.turns.length - 1]?.id ?? "") || chat.updatedAt >= (this.lastSaveAt || 0) - 250) {
				this.dirtyIds.add(chat.id);
			}
		}
	}

	private lastSaveAt = 0;

	private pruneLocked(): void {
		// With host persistence, conversations are user-owned rows in `conversations`: never auto-evict them.
		if (this.persistence) return;
		const limit = Math.max(50, this.config.limits.retainTasks);
		if (this.chats.size <= limit) return;
		const candidates = [...this.chats.values()]
			.filter((chat) => !chat.turns.some((turn) => turn.status === "queued" || turn.status === "running"))
			.sort((a, b) => a.updatedAt - b.updatedAt);
		while (this.chats.size > limit && candidates.length > 0) {
			const removed = candidates.shift()!;
			this.chats.delete(removed.id);
			const worker = this.workers.get(removed.id);
			if (worker) {
				this.workers.delete(removed.id);
				worker.close();
			}
		}
	}

	private saveNow(): Promise<void> {
		const run = this.saveChain.then(() => this.saveBatch());
		this.saveChain = run.catch(() => undefined);
		return run;
	}

	private async saveBatch(): Promise<void> {
		if (!this.initialized) return;
		if (this.persistence) {
			const deleted = [...this.deletedIds];
			const ids = [...this.dirtyIds];
			this.deletedIds.clear();
			this.dirtyIds.clear();
			try {
				const chats = ids.map((id) => this.chats.get(id)).filter((c): c is AcpChatRecord => Boolean(c));
				if (deleted.length > 0) await this.persistence.deleteChats(deleted);
				if (chats.length > 0) await this.persistence.saveChats(chats);
				this.lastSaveAt = Date.now();
			} catch (error) {
				for (const id of ids) this.dirtyIds.add(id);
				for (const id of deleted) this.deletedIds.add(id);
				throw error;
			}
			return;
		}
		this.pruneLocked();
		await this.store!.write([...this.chats.values()]);
	}

	async flushSave(): Promise<void> {
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		if (this.persistence) {
			for (const chat of this.chats.values()) this.dirtyIds.add(chat.id);
		}
		await this.saveNow();
	}

	async shutdown(): Promise<void> {
		if (this.shuttingDown) return;
		this.shuttingDown = true;
		for (const state of this.activeTurns.values()) {
			if (!state.cancelReason) state.cancelReason = "shutdown";
		}
		const workers = [...this.workers.values()];
		for (const chat of this.chats.values()) {
			for (const turn of chat.turns) {
				if (turn.status === "queued" || turn.status === "running") this.cancelPendingApprovalsForTurn(chat, turn);
			}
		}
		if (workers.length > 0) {
			await Promise.race([Promise.allSettled(workers.map((worker) => worker.closed)), new Promise((resolvePromise) => setTimeout(resolvePromise, 700))]);
			for (const worker of workers) worker.close();
			await Promise.race([Promise.allSettled(workers.map((worker) => worker.closed)), new Promise((resolvePromise) => setTimeout(resolvePromise, 300))]);
		}
		for (const state of [...this.activeTurns.values()]) {
			const chat = this.chats.get(state.chatId);
			const turn = chat?.turns.find((item) => item.id === state.turnId);
			if (chat && turn) this.completeTurn(chat, turn, { ok: false, error: "service shut down" });
		}
		for (const waiter of this.approvalWaiters.values()) clearTimeout(waiter.timer);
		this.approvalWaiters.clear();
		// Release every pending wait so host drivers never hang after shutdown.
		for (const [chatId, waiters] of [...this.chatWaiters]) {
			const chat = this.chats.get(chatId) ?? null;
			for (const waiter of [...waiters]) waiter.finish({ chat, timedOut: false, aborted: false });
		}
		this.chatWaiters.clear();
		this.turnObservers.clear();
		await this.flushSave();
	}
}
