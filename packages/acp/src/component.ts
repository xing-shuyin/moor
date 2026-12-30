import { randomBytes } from "node:crypto";
import type http from "node:http";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ChatManager, type ChatTurnObserver, type ChatTurnWaitResult, type CreateChatInput, type RespondChatApprovalInput, type WaitForChatTurnOptions } from "./chat-manager.js";
import type { ChatPersistence } from "./chat-persistence.js";
import { loadConfig } from "./config.js";
import { GatewayError, errorMessage } from "./errors.js";
import { GatewayManager, type SanitizedProfile } from "./manager.js";
import { resolvePresetProfile } from "./presets.js";
import { resolveModelConfigOption } from "./session-config.js";
import { createGatewayServer, stopGatewayServer } from "./server.js";
import { ACP_TOOL_DEFINITIONS, ACP_TOOL_NAMES, booleanArg, numberArg, stringArg, summarizeTask, type AcpToolContext, type AcpToolDefinition, type AcpToolResult } from "./tools.js";
import type { AcpChatRecord, ApprovalRecord, ChatTurnRecord, GatewayConfig, PublicTask } from "./types.js";

export interface AcpComponentOptions {
	/** Directory holding config.json / tasks.json / approvals.json (App passes <dataDir>/acp). */
	dataDir?: string;
	/** Test/embedding override: use this config instead of loading config.json from dataDir. */
	config?: GatewayConfig;
	/** Auto-detect and add claude/codex/agy presets when a fresh config has no profiles (default true). */
	seedDefaultPresets?: boolean;
	/** Loopback host for the private worker delegate callback server (default 127.0.0.1). */
	callbackHost?: string;
	/** Host callback for delivering ACP replies into a main conversation's inbox (auto-continue enabled). */
	notifyConversation?: (conversationId: string, input: { title: string; body: string }) => Promise<void>;
	resolveWorkspaceId?: (root: string) => Promise<string | undefined>;
	/** Host callback for claim_files originating from an ACP worker. */
	claimFiles?: (input: { action: "claim" | "release" | "list"; paths?: string[]; note?: string }, actor: { id: string; title: string; root: string; workspaceId?: string }) => Promise<{ text: string }>;
	/** Optional host persistence for ACP chats (e.g. server SQLite store sharing `conversations`). */
	chatPersistence?: ChatPersistence;
}

const DEFAULT_PRESETS = ["claude", "codex", "agy", "kimi", "opencode"] as const;

/** Default data directory: `data/acp` under the App repository root. */
export function defaultAcpDataDir(): string {
	const envDir = process.env.APP_ACP_DATA_DIR?.trim();
	if (envDir) return resolve(envDir);
	const repoRoot = fileURLToPath(new URL("../../../", import.meta.url));
	return resolve(repoRoot, "data", "acp");
}

/**
 * Built-in, in-process ACP multi-agent component.
 *
 * Hosts talk to it through direct method calls / `executeTool` — no MCP control plane and no
 * daemon. A private loopback-only HTTP server is started for ACP workers' injected delegate MCP
 * bridge (per-task tokens); the host itself never uses that HTTP API.
 */
export class AcpComponent {
	private readonly dataDir: string;
	private readonly options: AcpComponentOptions;
	private manager: GatewayManager | null = null;
	private chatManager: ChatManager | null = null;
	private server: http.Server | null = null;
	private callbackPort: number | null = null;
	private readonly chatBridgeTokens = new Map<string, string>();
	private readonly modelCache = new Map<string, { models: Array<{ value: string; name: string }>; defaultModel?: string; error?: string }>();
	private initPromise: Promise<void> | null = null;
	private closed = false;

	constructor(options: AcpComponentOptions = {}) {
		this.options = options;
		this.dataDir = resolve(options.dataDir ?? defaultAcpDataDir());
	}

	/** Tool metadata for host registration (static; safe before init). */
	get toolDefinitions(): readonly AcpToolDefinition[] {
		return ACP_TOOL_DEFINITIONS;
	}

	get dataDirectory(): string {
		return this.dataDir;
	}

	/** Loopback port of the worker delegate callback server once initialized. */
	get delegateCallbackPort(): number | null {
		return this.callbackPort;
	}

	/** Idempotent lazy initialization: load config, recover ledger, start private callback server. */
	init(): Promise<void> {
		if (this.closed) return Promise.reject(new Error("ACP component has been disposed"));
		if (!this.initPromise) {
			this.initPromise = this.initialize().catch((error) => {
				this.initPromise = null;
				throw error;
			});
		}
		return this.initPromise;
	}

	private async loadConfig(): Promise<GatewayConfig> {
		const config = this.options.config ?? (await loadConfig(this.dataDir));
		if (this.options.seedDefaultPresets === false) return config;
		// Auto-detect installed ACP agents on every startup so newly installed CLIs appear in
		// profile lists (dropdown + acp_list_agents) without hand-editing command paths.
		// Explicit profiles in config.json always win; auto-detected additions stay in memory only.
		for (const preset of DEFAULT_PRESETS) {
			try {
				const resolved = resolvePresetProfile(preset, { policy: "ask" });
				if (config.profiles.some((profile) => profile.id === resolved.profile.id)) continue;
				config.profiles.push(resolved.profile);
			} catch {
				// Agent CLI not installed locally; skip quietly. Other profiles can still be configured manually.
			}
		}
		return config;
	}

	private async initialize(): Promise<void> {
		const config = await this.loadConfig();
		const manager = new GatewayManager(config, this.dataDir);
		await manager.init();
		const component = this;
		const chatManager = new ChatManager(config, this.dataDir, {
			...(this.options.chatPersistence ? { persistence: this.options.chatPersistence } : {}),
			chatBridge: {
				baseUrl: () => (component.callbackPort ? `http://${component.options.callbackHost || "127.0.0.1"}:${component.callbackPort}` : null),
				registerToken: (chatId: string) => {
					let token = component.chatBridgeTokens.get(chatId);
					if (!token) {
						token = `chb_${randomBytes(24).toString("hex")}`;
						component.chatBridgeTokens.set(chatId, token);
					}
					return token;
				},
			},
			onTurnReply: async (sourceChat, turn, target) => {
				const preview = (turn.result || "").trim();
				const hops = (turn.hops ?? 0) + 1;
				if (hops > 12) {
					console.warn(`[acp] auto-reply hop limit reached (${hops}), dropping reply from ${sourceChat.id}`);
					return;
				}
				const text = `[来自 ACP 会话 ${sourceChat.id}（${sourceChat.agent}）的回复 / turn ${turn.id} / hop ${hops}]
${preview}

（如需继续沟通，用 acp_chat 的 send 回发给 chatId="${sourceChat.id}"；对方忙时默认 steer 打断、mode="queue" 排队。）`;
				if (target.kind === "chat") {
					const targetChat = await component.getChat(target.chatId);
					if (!targetChat) return;
					// Deliver peer reply into target chat without re-chaining an automatic reply to avoid loops.
					const chats = await component.readyChatManager();
					chats.sendPrompt(target.chatId, text, { mode: "queue" });
				} else if (target.kind === "conversation" && component.options.notifyConversation) {
					await component.options.notifyConversation(target.conversationId, {
						title: `ACP ${sourceChat.agent} 回复`,
						body: text,
					});
				}
			},
		});
		await chatManager.init();

		const server = createGatewayServer(manager, async ({ res, pathname, token, readBody }) => {
			if (pathname !== "/acp-chat-bridge") return false;
			try {
				const senderChatId = token ? this.chatIdByBridgeToken(token) : null;
				if (!senderChatId) {
					this.sendJsonPayload(res, 401, { error: "invalid chat bridge token" });
					return true;
				}
				const body = await readBody();
				const result = await this.handleBridgeToolCall(senderChatId, body);
				this.sendJsonPayload(res, 200, result);
			} catch (error) {
				this.sendJsonPayload(res, 400, { error: errorMessage(error) });
			}
			return true;
		});
		const host = this.options.callbackHost?.trim() || "127.0.0.1";
		try {
			await new Promise<void>((resolvePromise, rejectPromise) => {
				const onError = (error: Error) => rejectPromise(error);
				server.once("error", onError);
				server.listen(0, host, () => {
					server.off("error", onError);
					resolvePromise();
				});
			});
		} catch (error) {
			await manager.shutdown().catch(() => {});
			await chatManager.shutdown().catch(() => {});
			throw new Error(`failed to start private ACP callback server: ${errorMessage(error)}`);
		}

		const address = server.address();
		const port = typeof address === "object" && address ? address.port : 0;
		if (!port) {
			await manager.shutdown().catch(() => {});
			await chatManager.shutdown().catch(() => {});
			throw new Error("private ACP callback server did not report a port");
		}
		const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
		manager.setDelegateBaseUrl(`http://${formattedHost}:${port}`);

		this.manager = manager;
		this.chatManager = chatManager;
		this.server = server;
		this.callbackPort = port;
	}

	/**
	 * Execute one of the ACP tools directly. Never throws for tool-level errors: failures are
	 * returned as `{ text: "Error: ...", isError: true }` so host adapters can forward them to the model.
	 */
	async execute(toolName: string, args: Record<string, unknown> = {}, context: AcpToolContext = {}): Promise<AcpToolResult> {
		if (!ACP_TOOL_NAMES.includes(toolName)) {
			return { text: `Unknown ACP tool: ${toolName}`, isError: true };
		}
		try {
			await this.init();
			if (!this.manager) throw new Error("ACP component is not initialized");
			const text = await this.executeChatTool({ ...args, action: stringArg(args, "action") ?? "" }, context);
			return { text };
		} catch (error) {
			return { text: `Error: ${errorMessage(error)}`, isError: true };
		}
	}

	async getTask(taskId: string): Promise<PublicTask | null> {
		await this.init();
		const manager = this.manager;
		if (!manager) throw new Error("ACP component is not initialized");
		try {
			return manager.getTask({ kind: "main" }, taskId);
		} catch (error) {
			if (error instanceof GatewayError && error.status === 404) return null;
			throw error;
		}
	}

	/** Host-visible approval records, optionally filtered by status / task. */
	async listTasks(limit = 100): Promise<PublicTask[]> {
		await this.init();
		const manager = this.manager;
		if (!manager) throw new Error("ACP component is not initialized");
		return manager.listTasks({ kind: "main" }, limit);
	}

	async listApprovals(filter: { status?: string; taskId?: string } = {}): Promise<ApprovalRecord[]> {
		await this.init();
		const manager = this.manager;
		if (!manager) throw new Error("ACP component is not initialized");
		return manager.listApprovals({ kind: "main" }, filter);
	}

	// ---------------------------------------------------------------------
	// Independent ACP chats (persistent session per chat; no main-engine/chat-runtime involvement)

	private async readyChatManager(): Promise<ChatManager> {
		await this.init();
		const chats = this.chatManager;
		if (!chats) throw new Error("ACP chat manager is not initialized");
		return chats;
	}

	/** Sanitized agent profiles selectable for an independent ACP chat. */
	async listProfiles(): Promise<SanitizedProfile[]> {
		await this.init();
		const manager = this.manager;
		if (!manager) throw new Error("ACP component is not initialized");
		return manager.listProfiles();
	}

	async listChats(limit = 100): Promise<AcpChatRecord[]> {
		const chats = await this.readyChatManager();
		return chats.listChats(limit);
	}

	async getChat(chatId: string): Promise<AcpChatRecord | null> {
		const chats = await this.readyChatManager();
		return chats.getChat(chatId);
	}

	/** Synchronous read from already-initialized memory only (returns null when ACP is not initialized yet). */
	getCachedChat(chatId: string): AcpChatRecord | null {
		return this.chatManager?.getChat(chatId) ?? null;
	}

	/** Create a new independent ACP chat and start its first turn. */
	async createChat(input: CreateChatInput & { replyTo?: import("./types.js").ChatReplyTarget; mode?: "steer" | "queue"; hops?: number }): Promise<AcpChatRecord> {
		const chats = await this.readyChatManager();
		return chats.createChat(input);
	}

	/** Start the chat's worker/session without sending a prompt so configOptions are reported immediately. */
	async prepareChat(chatId: string, timeoutMs?: number): Promise<AcpChatRecord> {
		const chats = await this.readyChatManager();
		const chat = chats.getChat(chatId);
		if (!chat) throw new GatewayError(404, `chat ${chatId} not found`);
		return chats.prepareChat(chat, timeoutMs);
	}

	/** Send a follow-up message to the same persistent ACP session (one turn at a time). */
	async sendChatPrompt(chatId: string, prompt: string): Promise<AcpChatRecord> {
		const chats = await this.readyChatManager();
		return chats.sendPrompt(chatId, prompt);
	}

	async cancelChat(chatId: string): Promise<AcpChatRecord> {
		const chats = await this.readyChatManager();
		return chats.cancelChat(chatId);
	}

	async respondChatApproval(chatId: string, approvalId: string, input: RespondChatApprovalInput): Promise<AcpChatRecord> {
		const chats = await this.readyChatManager();
		return chats.respondApproval(chatId, approvalId, input);
	}

	async deleteChat(chatId: string): Promise<boolean> {
		const chats = await this.readyChatManager();
		return chats.deleteChat(chatId);
	}

	/** Close a chat's worker and drop it from memory after the host DB already deleted its rows. */
	forgetChat(chatId: string): void {
		this.chatManager?.forgetChat(chatId);
	}

	/** Sync a host-side title rename into the in-memory chat ledger. */
	renameChat(chatId: string, title: string): Promise<AcpChatRecord | null> {
		return this.readyChatManager().then((chats) => chats.renameChat(chatId, title));
	}

	/** Change one ACP session config option (model / effort / mode ...) on a live session. */
	async setChatConfigOption(chatId: string, configId: string, value: string | boolean): Promise<AcpChatRecord> {
		const chats = await this.readyChatManager();
		return chats.setConfigOption(chatId, configId, value);
	}

	/** Drop the live worker so the next turn starts a fresh session (e.g. after a magpie model switch). */
	async restartChatWorker(chatId: string, options?: { model?: string }): Promise<AcpChatRecord> {
		const chats = await this.readyChatManager();
		return chats.restartWorker(chatId, options);
	}

	private async workspaceIdForRoot(root: string): Promise<string | undefined> {
		if (!this.options.resolveWorkspaceId) return undefined;
		return this.options.resolveWorkspaceId(root);
	}

	private chatIdByBridgeToken(token: string): string | null {
		for (const [chatId, value] of this.chatBridgeTokens) {
			if (value === token) return chatId;
		}
		return null;
	}

	private sendJsonPayload(res: import("node:http").ServerResponse, status: number, payload: unknown): void {
		const body = JSON.stringify(payload);
		res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
		res.end(body);
	}

	/** Tool bridge exposed to persistent ACP workers (and claim_files) with the caller's identity bound. */
	private async handleBridgeToolCall(senderChatId: string, args: Record<string, unknown>): Promise<{ text: string }> {
		if (args.tool === "claim_files" || (!args.action && args.claimAction)) {
			if (!this.options.claimFiles) throw new GatewayError(501, "claim_files is not supported by this host");
			const chat = await this.getChat(senderChatId);
			const actor = { id: senderChatId, title: chat?.title || senderChatId, root: chat?.cwd || process.cwd() };
			const workspaceId = await this.workspaceIdForRoot(actor.root);
			const input = (args.input ?? args) as { action: "claim" | "release" | "list"; paths?: string[]; note?: string };
			return this.options.claimFiles(input, workspaceId ? { ...actor, workspaceId } : actor);
		}
		const action = stringArg(args, "action");
		const senderChat = await this.getChat(senderChatId);
		const context: AcpToolContext & { conversationId?: string } = { defaultCwd: senderChat?.cwd, ...(senderChat?.originConversationId ? { conversationId: senderChat.originConversationId } : {}) };
		const bridgeArgs: Record<string, unknown> = { ...args, _fromChatId: senderChatId, ...(senderChat?.originConversationId ? { _originConversationId: senderChat.originConversationId } : {}), _hops: numberArg(args, "hops") ?? 1 };
		// Peer-to-peer bridge sends default to non-interrupting queue delivery.
		if (action === "send" && !args.targetConversation && args.chatId !== "main" && bridgeArgs.mode === undefined) {
			bridgeArgs.mode = "queue";
		}
		if (action === "start" || action === "send") bridgeArgs.wait = booleanArg(args, "wait") ?? false;
		// Always route replies back to the sending chat when no explicit target was passed and it's a send/start.
		if ((action === "send" || action === "start") && bridgeArgs.replyTo === undefined && !args.noReply) {
			bridgeArgs.replyTo = { kind: "chat", chatId: senderChatId };
		}
		return { text: await this.executeChatTool(bridgeArgs, context) };
	}

	private extractModelSummary(configOptions: AcpChatRecord["configOptions"]): { models: Array<{ value: string; name: string }>; defaultModel?: string } {
		const opt = configOptions?.find((o) => o.type === "select" && (o.id === "model" || o.category === "model"));
		if (!opt || opt.type !== "select") return { models: [] };
		return {
			models: (opt.options ?? []).map((v) => ({ value: v.value, name: v.name })),
			...(typeof opt.currentValue === "string" ? { defaultModel: opt.currentValue } : {}),
		};
	}

	/**
	 * Collect model lists for profiles: prefer configOptions already reported by existing persistent
	 * chats; otherwise spawn a temporary zero-prompt session to read session/new configOptions and
	 * immediately dispose of it. Results are cached in-memory unless refreshModels is set.
	 */
	private async collectAgentModels(profiles: Array<{ id: string }>, refresh: boolean) {
		const existing = await this.listChats(500);
		const results = await Promise.all(profiles.map(async (profile) => {
			const agent = profile.id;
			if (!refresh) {
				const known = this.modelCache.get(agent);
				if (known) return { ...known, source: "cache" as const };
			}
			// Reuse an existing non-busy chat for this agent if it already reported model configOptions.
			for (const chat of existing) {
				if (chat.agent !== agent) continue;
				const summary = this.extractModelSummary(chat.configOptions);
				if (summary.models.length > 0) {
					this.modelCache.set(agent, summary);
					return { ...summary, source: "existing_chat" as const };
				}
			}
			let tempId: string | undefined;
			try {
				const temp = await this.createChat({ agent, prompt: "" });
				tempId = temp.id;
				const prepared = await this.prepareChat(tempId, 15_000);
				const summary = this.extractModelSummary(prepared.configOptions);
				if (summary.models.length > 0) {
					this.modelCache.set(agent, summary);
					return { ...summary, source: "probed" as const };
				}
				const fallback = this.modelCache.get(agent);
				return { ...(fallback ?? summary), source: "probed" as const, ...(fallback ? {} : { note: "agent did not report model configOptions on session/new" }) };
			} catch (error) {
				const fallback = this.modelCache.get(agent);
				return { ...(fallback ?? { models: [] }), ...(fallback ? {} : { error: error instanceof Error ? error.message : String(error) }) };
			} finally {
				if (tempId) await this.deleteChat(tempId).catch(() => undefined);
			}
		}));
		return results;
	}

	private chatIdArg(args: Record<string, unknown>): string {
		const raw = stringArg(args, "chatId", false) ?? stringArg(args, "taskId", false) ?? "";
		return raw.startsWith("acp:") ? raw.slice("acp:".length) : raw;
	}

	private compactChat(chat: AcpChatRecord) {
		return {
			id: chat.id,
			ref: `acp:${chat.id}`,
			temporary: false,
			agent: chat.agent,
			...(this.currentChatModel(chat) ? { currentModel: this.currentChatModel(chat) } : {}),
			title: chat.title,
			cwd: chat.cwd,
			status: this.chatStatus(chat),
			turnCount: chat.turns.length,
			pendingApprovals: chat.approvals
				.filter((approval) => approval.status === "pending")
				.map((approval) => ({
					approvalId: approval.id,
					chatId: chat.id,
					temporary: false,
					title: approval.title,
					options: approval.options.map((option) => ({
						optionId: option.optionId,
						name: option.name,
					})),
				})),
			updatedAt: chat.updatedAt,
			createdAt: chat.createdAt,
		};
	}

	private currentChatModel(chat: AcpChatRecord): string | undefined {
		const opt = chat.configOptions?.find((o) => o.type === "select" && (o.id === "model" || o.category === "model"));
		return opt && "currentValue" in opt ? String(opt.currentValue) : undefined;
	}

	private async applyChatModel(chat: AcpChatRecord, model: string): Promise<void> {
		const prepared = await this.prepareChat(chat.id);
		const resolved = resolveModelConfigOption(prepared.configOptions ?? [], model);
		if (resolved.currentValue !== resolved.value) {
			await this.setChatConfigOption(prepared.id, resolved.configId, resolved.value);
		} else {
			// Persist the requested model onto the chat record even if it already matches the default.
			prepared.model = resolved.value;
		}
	}

	private chatStatus(chat: AcpChatRecord): string {
		if (chat.approvals.some((approval) => approval.status === "pending")) return "waiting_approval";
		const last = chat.turns[chat.turns.length - 1];
		return last?.status ?? "idle";
	}

	private compactChatDetail(chat: AcpChatRecord, limit: number) {
		const turns = chat.turns.slice(-limit).map((turn) => this.compactChatTurn(turn));
		const latest = chat.turns[chat.turns.length - 1];
		return {
			...this.compactChat(chat),
			...(latest ? { reply: latest.result || latest.output || "", replyStatus: latest.status } : {}),
			returnedTurns: turns.length,
			hasMoreTurns: chat.turns.length > turns.length,
			turns,
		};
	}

	private compactChatTurn(turn: ChatTurnRecord) {
		return {
			id: turn.id,
			status: turn.status,
			prompt: turn.prompt,
			result: turn.result || turn.output || "",
			...(turn.error ? { error: turn.error } : {}),
			...(turn.stopReason ? { stopReason: turn.stopReason } : {}),
			createdAt: turn.createdAt,
			...(turn.finishedAt !== undefined ? { finishedAt: turn.finishedAt } : {}),
		};
	}

	private compactOneShotTask(task: PublicTask, args: Record<string, unknown>, temporary = true) {
		const pending = this.manager ? this.manager.listApprovals({ kind: "main" }, { status: "pending", taskId: task.id }) : [];
		return {
			...summarizeTask(task, pending, {
				cursor: numberArg(args, "cursor"),
				includeEvents: booleanArg(args, "includeEvents"),
				maxEvents: numberArg(args, "maxEvents"),
			}),
			ref: task.id,
			temporary,
			title: task.prompt.slice(0, 80),
			pendingApprovals: pending.map((approval) => ({
				approvalId: approval.id,
				taskId: task.id,
				temporary,
				title: approval.title,
				options: approval.options.map((option) => ({
					optionId: option.optionId,
					name: option.name,
				})),
			})),
			updatedAt: task.finishedAt ?? task.startedAt ?? task.createdAt,
		};
	}

	/** Resolve whether an id or approval belongs to a one-shot task or a persistent chat. */
	private resolveTargetKind(args: Record<string, unknown>, chat?: AcpChatRecord | null, task?: PublicTask | null): "chat" | "task" {
		if (stringArg(args, "taskId", false)) return "task";
		const chatArg = stringArg(args, "chatId", false);
		if (chatArg?.startsWith("acp:")) return "chat";
		if (task && !chat) return "task";
		if (chat && !task) return "chat";
		if (chat && task) throw new GatewayError(400, "ambiguous id: pass taskId or chatId explicitly");
		throw new GatewayError(404, "target not found; use action=list to discover chat/task ids");
	}

	private async findTarget(args: Record<string, unknown>): Promise<{
		kind?: "chat" | "task";
		chat?: AcpChatRecord;
		task?: PublicTask;
	}> {
		const manager = this.requireTaskManager();
		const findTask = (id: string): PublicTask | undefined => {
			try {
				return manager.getTask({ kind: "main" }, id);
			} catch {
				return undefined;
			}
		};
		const taskId = stringArg(args, "taskId", false);
		if (taskId) {
			const task = findTask(taskId);
			return task ? { kind: "task", task } : {};
		}
		const chatId = this.chatIdArg(args);
		if (chatId) {
			const isChatRef = stringArg(args, "chatId", false)?.startsWith("acp:");
			const chat = isChatRef ? await this.getChat(chatId) : null;
			if (chat) return { kind: "chat", chat };
			const task = findTask(chatId);
			if (task) return { kind: "task", task };
			const byChat = await this.getChat(chatId);
			if (byChat) return { kind: "chat", chat: byChat };
			return {};
		}
		const approvalId = stringArg(args, "approvalId", false);
		if (approvalId) {
			const taskApproval = manager.listApprovals({ kind: "main" }, {}).find((item) => item.id === approvalId);
			if (taskApproval) return { kind: "task", task: findTask(taskApproval.taskId) };
			for (const candidate of await this.listChats(200)) {
				if (candidate.approvals.some((item) => item.id === approvalId)) {
					const chat = await this.getChat(candidate.id);
					if (chat) return { kind: "chat", chat };
				}
			}
		}
		return {};
	}

	private requireTaskManager(): GatewayManager {
		if (!this.manager) throw new Error("ACP component is not initialized");
		return this.manager;
	}

	/**
	 * Wait (event-driven, no polling) until a chat's latest turn leaves `queued`/`running`.
	 * `timeoutMs` bounds the wait; `signal` aborts it. See `ChatManager.waitForChatTurn`.
	 */
	async waitForChatTurn(chatId: string, options: WaitForChatTurnOptions = {}): Promise<ChatTurnWaitResult> {
		const chats = await this.readyChatManager();
		return chats.waitForChatTurn(chatId, options);
	}

	/**
	 * Subscribe to a chat's turn events (text/tool deltas, approvals, terminal transitions) so host
	 * drivers can follow progress and answer approvals without polling. Returns an unsubscribe function.
	 */
	async observeChat(chatId: string, observer: ChatTurnObserver): Promise<() => void> {
		const chats = await this.readyChatManager();
		return chats.observeChat(chatId, observer);
	}

	/** Event-driven wait for a turn to finish, returning the compacted chat state (partial on timeout). */
	private async waitForChatTurnPayload(chatId: string, timeoutMs: number) {
		const result = await this.waitForChatTurn(chatId, { timeoutMs: Math.max(0, timeoutMs) });
		const chat = result.chat;
		if (!chat) throw new GatewayError(404, `chat not found: ${chatId}`);
		return {
			...this.compactChatDetail(chat, 5),
			...(result.timedOut
				? {
						timedOut: true,
						note: "Turn is still running (or waiting on approval); use acp_chat wait/read to poll or respond to pending approvals.",
					}
				: {}),
		};
	}

	private defaultReplyTo(context: AcpToolContext): import("./types.js").ChatReplyTarget | undefined {
		const convId = (context as AcpToolContext & { conversationId?: string }).conversationId;
		return convId && this.options.notifyConversation ? { kind: "conversation", conversationId: convId } : undefined;
	}

	private chatWaitTimeoutMs(args: Record<string, unknown>): number {
		const raw = numberArg(args, "timeoutSec");
		const max = this.manager?.config.limits.waitMaxSec ?? 85;
		const sec = raw === undefined ? Math.min(85, max) : Math.min(Math.max(raw, 0), max);
		return sec * 1000;
	}

	private async executeChatTool(args: Record<string, unknown>, context: AcpToolContext): Promise<string> {
		const action = stringArg(args, "action")!;
		const manager = this.requireTaskManager();
		const main = { kind: "main" } as const;
		let payload: unknown;
		switch (action) {
			case "agents": {
				const all = manager.listProfiles();
				const filterAgent = stringArg(args, "agent", false)?.trim();
				const profiles = filterAgent ? all.filter((p) => p.id === filterAgent) : all;
				if (profiles.length === 0) {
					payload = { profiles: [] };
					break;
				}
				if (booleanArg(args, "includeModels") === false) {
					payload = { profiles };
					break;
				}
				const models = await this.collectAgentModels(profiles, booleanArg(args, "refreshModels") ?? false);
				payload = { profiles: profiles.map((p, i) => ({ ...p, ...models[i] })) };
				break;
			}
			case "list": {
				const limit = Math.min(Math.max(Math.floor(numberArg(args, "limit") ?? 20), 1), 200);
				const persistentFilter = booleanArg(args, "persistent");
				const items: Array<Record<string, unknown>> = [];
				if (persistentFilter !== true) {
					for (const task of manager.listTasks(main, 200)) items.push(this.compactOneShotTask(task, { includeEvents: false }));
				}
				if (persistentFilter !== false) {
					for (const chat of await this.listChats(200)) items.push(this.compactChat(chat));
				}
				items.sort((a, b) => Number(b.updatedAt ?? 0) - Number(a.updatedAt ?? 0));
				const sliced = items.slice(0, limit);
				payload = { items: sliced, count: sliced.length };
				break;
			}
			case "read": {
				const target = await this.findTarget(args);
				if (this.resolveTargetKind(args, target.chat, target.task) === "task") {
					payload = this.compactOneShotTask(target.task!, args);
				} else {
					const limit = Math.min(Math.max(Math.floor(numberArg(args, "limit") ?? 10), 1), 50);
					payload = this.compactChatDetail(target.chat!, limit);
				}
				break;
			}
			case "start": {
				const agent = stringArg(args, "agent")!;
				const prompt = stringArg(args, "prompt")!;
				const cwdArg = stringArg(args, "cwd", false);
				const base = context.defaultCwd ?? manager.config.cwd;
				const cwd = cwdArg ? (isAbsolute(cwdArg) ? cwdArg : resolve(base, cwdArg)) : base;
				const persistent = booleanArg(args, "persistent") ?? true;
				const model = stringArg(args, "model", false)?.trim() || undefined;
				if (!persistent) {
					const task = manager.startTask(main, {
						agent,
						prompt,
						...(cwd ? { cwd } : {}),
						...(model ? { model } : {}),
					});
					const shouldWait = booleanArg(args, "wait") ?? false;
					const convReplyTo = (args.replyTo as import("./types.js").ChatReplyTarget | undefined) ?? this.defaultReplyTo(context);
					if (!shouldWait && convReplyTo?.kind === "conversation" && this.options.notifyConversation) {
						const notifyConv = this.options.notifyConversation;
						void manager.waitTask(main, task.id, Math.min(30 * 60, manager.config.limits.taskTimeoutMs + 60_000) / 1000).then((done) => {
							const body = (done.result || done.error || "(no output)").slice(0, 12000);
							return notifyConv(convReplyTo.conversationId, {
								title: `并行任务完成：${agent}`,
								body: `[一次性并行任务 ${done.id}（${agent}）已${done.status === "done" ? "完成" : "结束"}]\n${body}`,
							});
						}).catch((error) => console.warn(`[acp] one-shot task completion notify failed: ${errorMessage(error)}`));
					}
					const finished = shouldWait ? await manager.waitTask(main, task.id, this.chatWaitTimeoutMs(args) / 1000) : task;
					const stillRunning = finished.status === "queued" || finished.status === "running";
					payload = {
						...this.compactOneShotTask(finished, args),
						...(stillRunning && shouldWait ? { timedOut: true } : {}),
					};
				} else {
					// Default: do NOT block the calling conversation. With wait=false the reply is delivered
					// back to the caller (conversation inbox -> steered into its running turn, or auto-continue).
					const wantWait = booleanArg(args, "wait") ?? false;
					const replyTo = wantWait ? (args.replyTo as import("./types.js").ChatReplyTarget | undefined) : ((args.replyTo as import("./types.js").ChatReplyTarget | undefined) ?? this.defaultReplyTo(context));
					const mode = (stringArg(args, "mode", false) as "steer" | "queue" | undefined) ?? undefined;
					const hops = numberArg(args, "_hops");
					if (model) {
						// Create an idle session first so we can select + verify the model before any prompt runs.
						const created = await this.createChat({ agent, prompt: "", ...(cwd ? { cwd } : {}), ...(context.conversationId ? { originConversationId: context.conversationId } : {}) });
						try {
							await this.applyChatModel(created, model);
						} catch (error) {
							await this.deleteChat(created.id).catch(() => undefined);
							throw error;
						}
						const chats = await this.readyChatManager();
						chats.sendPrompt(created.id, prompt, { mode: mode ?? "queue", ...(replyTo ? { replyTo } : {}), ...(hops !== undefined ? { hops } : {}) });
						payload = wantWait ? await this.waitForChatTurnPayload(created.id, this.chatWaitTimeoutMs(args)) : { ...this.compactChatDetail(created, 5), replyTo: replyTo ?? null, note: replyTo ? "Peer reply will be delivered automatically when the peer finishes its turn. Continue working meanwhile; use read to check history." : null };
					} else {
						const created = await this.createChat({
							agent,
							prompt,
							...(cwd ? { cwd } : {}),
							...(context.conversationId ? { originConversationId: context.conversationId } : {}),
							...(replyTo ? { replyTo } : {}),
							mode,
							hops,
						});
						payload = wantWait ? await this.waitForChatTurnPayload(created.id, this.chatWaitTimeoutMs(args)) : { ...this.compactChatDetail(created, 5), replyTo: replyTo ?? null, note: replyTo ? "Peer reply will be delivered automatically when the peer finishes its turn. Continue working meanwhile; use read to check history." : null };
					}
				}
				break;
			}
			case "send": {
				const chatId = this.chatIdArg(args);
				const prompt = stringArg(args, "prompt")!;
				const senderId = stringArg(args, "_fromChatId", false);
				if (senderId && (chatId === senderId || (args.targetConversation && args._conversationId === senderId))) {
					throw new GatewayError(400, "cannot send a message to yourself");
				}
				const sendWait = booleanArg(args, "wait") ?? false;
				const replyTo = args.noReply || sendWait ? undefined : ((args.replyTo as import("./types.js").ChatReplyTarget | undefined) ?? (senderId ? { kind: "chat" as const, chatId: senderId } : this.defaultReplyTo(context)));
				const mode = (stringArg(args, "mode", false) as "steer" | "queue" | undefined) ?? undefined;
				// targetConversation=true sends straight into a main conversation inbox (like a parallel task message injection).
				const targetConvFallback = stringArg(args, "conversationId", false) || context.conversationId || stringArg(args, "_originConversationId", false);
				if (args.targetConversation || (chatId === "main" && targetConvFallback)) {
					const targetConversationId = targetConvFallback;
					if (!targetConversationId) throw new GatewayError(400, "conversationId is required to target a main conversation");
					if (!this.options.notifyConversation) throw new GatewayError(501, "targeting main conversations is not enabled by host");
					await this.options.notifyConversation(targetConversationId, {
						title: senderId ? `来自 ACP 会话 ${senderId} 的消息` : "来自 ACP 对话的消息",
						body: prompt,
					});
					payload = { delivered: true, conversationId: targetConversationId, note: "Message injected into the main conversation inbox (auto-continue wakes it if idle)." };
					break;
				}
				const chats = await this.readyChatManager();
				const updated = chats.sendPrompt(chatId, prompt, { mode, ...(replyTo ? { replyTo } : {}), hops: numberArg(args, "_hops") });
				const shouldWait = sendWait;
				if (shouldWait) payload = await this.waitForChatTurnPayload(updated.id, this.chatWaitTimeoutMs(args));
				else payload = { ...this.compactChatDetail(updated, 5), replyTo: replyTo ?? null, note: replyTo ? "Reply will be delivered automatically when peer finishes. Continue working meanwhile." : null };
				break;
			}
			case "wait": {
				const target = await this.findTarget(args);
				if (this.resolveTargetKind(args, target.chat, target.task) === "task") {
					const task = await manager.waitTask(main, target.task!.id, this.chatWaitTimeoutMs(args) / 1000);
					payload = this.compactOneShotTask(task, args);
				} else {
					payload = await this.waitForChatTurnPayload(target.chat!.id, this.chatWaitTimeoutMs(args));
				}
				break;
			}
			case "cancel": {
				const target = await this.findTarget(args);
				if (this.resolveTargetKind(args, target.chat, target.task) === "task") {
					const cancelled = manager.cancelTask(main, target.task!.id, booleanArg(args, "cascade") ?? true);
					const finished = await manager.waitTask(main, cancelled.id, Math.min(15, this.chatWaitTimeoutMs(args) / 1000));
					payload = this.compactOneShotTask(finished, args);
				} else {
					await this.cancelChat(target.chat!.id);
					payload = await this.waitForChatTurnPayload(target.chat!.id, 15_000);
				}
				break;
			}
			case "config": {
				const chatId = this.chatIdArg(args);
				if (!chatId) throw new GatewayError(400, "action=config requires chatId (persistent chat)");
				const chat = await this.findTarget({ chatId });
				if (!chat.chat) throw new GatewayError(404, "config action currently supports persistent ACP chats (chatId); for one-shot tasks pass model at start");
				const chatIdResolved = chat.chat.id;
				const model = stringArg(args, "model", false)?.trim();
				const configId = stringArg(args, "configId", false)?.trim();
				const value = args.value;
				if (model) {
					await this.applyChatModel(chat.chat, model);
				} else if (configId && (typeof value === "string" || typeof value === "boolean")) {
					await this.setChatConfigOption(chatIdResolved, configId, value);
				} else {
					const prepared = await this.prepareChat(chatIdResolved);
					payload = { chatId: chatIdResolved, configOptions: prepared.configOptions ?? [] };
					break;
				}
				const after = (await this.listChats(500)).find((item) => item.id === chatIdResolved);
				payload = { ...(after ? this.compactChatDetail(after, 1) : { chatId: chatIdResolved }), configOptions: (await this.prepareChat(chatIdResolved)).configOptions ?? [] };
				break;
			}
			case "approvals": {
				const status = stringArg(args, "status", false) ?? "pending";
				const taskId = stringArg(args, "taskId", false);
				const approvals: Array<Record<string, unknown>> = manager
					.listApprovals(main, {
						...(status !== "all" ? { status } : {}),
						...(taskId ? { taskId } : {}),
					})
					.map((approval) => ({ ...approval, temporary: true }));
				if (!taskId) {
					for (const chat of await this.listChats(200)) {
						for (const approval of chat.approvals) {
							if (status !== "all" && approval.status !== status) continue;
							approvals.push({
								...approval,
								chatId: chat.id,
								temporary: false,
							});
						}
					}
				}
				payload = { approvals };
				break;
			}
			case "respond": {
				const approvalId = stringArg(args, "approvalId")!;
				const optionId = stringArg(args, "optionId", false);
				const cancel = booleanArg(args, "cancel") ?? false;
				if (!cancel && !optionId) throw new GatewayError(400, 'Provide "optionId" or set "cancel": true');
				const target = await this.findTarget(args);
				const kind =
					target.kind ??
					(() => {
						throw new GatewayError(404, `approval not found: ${approvalId}`);
					})();
				const shouldWait = booleanArg(args, "wait") ?? false;
				if (kind === "task") {
					manager.respondApproval(approvalId, cancel ? { outcome: "cancelled" } : { outcome: "selected", optionId });
					const taskId = target.task!.id;
					payload = shouldWait
						? this.compactOneShotTask(await manager.waitTask(main, taskId, this.chatWaitTimeoutMs(args) / 1000), args)
						: this.compactOneShotTask(manager.getTask(main, taskId), args);
				} else {
					const updated = await this.respondChatApproval(target.chat!.id, approvalId, cancel ? { cancel: true } : { optionId });
					payload = shouldWait ? await this.waitForChatTurnPayload(updated.id, this.chatWaitTimeoutMs(args)) : this.compactChatDetail(updated, 5);
				}
				break;
			}
			default:
				throw new GatewayError(400, `unknown acp_chat action "${action}"`);
		}
		return JSON.stringify(payload, null, 2);
	}
	async dispose(): Promise<void> {
		if (this.closed) return;
		this.closed = true;
		const pending = this.initPromise;
		if (pending) await pending.catch(() => {});
		const manager = this.manager;
		const chatManager = this.chatManager;
		const server = this.server;
		this.manager = null;
		this.chatManager = null;
		this.server = null;
		this.callbackPort = null;
		this.initPromise = null;
		await Promise.allSettled([chatManager?.shutdown(), manager?.shutdown()]);
		if (server) await stopGatewayServer(server).catch(() => {});
	}
}
