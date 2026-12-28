import type http from "node:http";
import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ChatManager, type CreateChatInput, type RespondChatApprovalInput } from "./chat-manager.js";
import { loadConfig } from "./config.js";
import { GatewayError, errorMessage } from "./errors.js";
import { GatewayManager, type SanitizedProfile } from "./manager.js";
import { resolvePresetProfile } from "./presets.js";
import { createGatewayServer, stopGatewayServer } from "./server.js";
import {
	ACP_TOOL_DEFINITIONS,
	ACP_TOOL_NAMES,
	booleanArg,
	compactTask,
	numberArg,
	stringArg,
	summarizeTask,
	type AcpToolContext,
	type AcpToolDefinition,
	type AcpToolResult,
} from "./tools.js";
import type { AcpChatRecord, ApprovalRecord, GatewayConfig, PublicTask } from "./types.js";

export interface AcpComponentOptions {
	/** Directory holding config.json / tasks.json / approvals.json (App passes <dataDir>/acp). */
	dataDir?: string;
	/** Test/embedding override: use this config instead of loading config.json from dataDir. */
	config?: GatewayConfig;
	/** Auto-detect and add claude/codex/agy presets when a fresh config has no profiles (default true). */
	seedDefaultPresets?: boolean;
	/** Loopback host for the private worker delegate callback server (default 127.0.0.1). */
	callbackHost?: string;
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
		const chatManager = new ChatManager(config, this.dataDir);
		await chatManager.init();

		const server = createGatewayServer(manager);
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
			const text = await this.executeDirect(toolName, args, context);
			return { text };
		} catch (error) {
			return { text: `Error: ${errorMessage(error)}`, isError: true };
		}
	}

	private async pendingForTask(manager: GatewayManager, taskId: string): Promise<ApprovalRecord[]> {
		return manager.listApprovals({ kind: "main" }, { status: "pending", taskId });
	}

	private async respondTask(manager: GatewayManager, task: PublicTask, args: Record<string, unknown>): Promise<string> {
		const pending = await this.pendingForTask(manager, task.id);
		const summary = summarizeTask(task, pending, {
			cursor: numberArg(args, "cursor"),
			includeEvents: booleanArg(args, "includeEvents"),
			maxEvents: numberArg(args, "maxEvents"),
		});
		return JSON.stringify({ task: summary }, null, 2);
	}

	private async executeDirect(toolName: string, args: Record<string, unknown>, context: AcpToolContext): Promise<string> {
		const manager = this.manager;
		if (!manager) throw new Error("ACP component is not initialized");
		const main = { kind: "main" } as const;

		switch (toolName) {
			case "acp_list_agents": {
				return JSON.stringify({ profiles: manager.listProfiles() }, null, 2);
			}
			case "acp_start": {
				const agent = stringArg(args, "agent")!;
				const prompt = stringArg(args, "prompt")!;
				const cwdArg = stringArg(args, "cwd", false);
				let cwd: string | undefined;
				if (cwdArg) {
					const base = context.defaultCwd ?? manager.config.cwd;
					cwd = isAbsolute(cwdArg) ? cwdArg : resolve(base, cwdArg);
				} else if (context.defaultCwd) {
					cwd = resolve(context.defaultCwd);
				}
				const task = manager.startTask(main, { agent, prompt, ...(cwd ? { cwd } : {}) });
				return this.respondTask(manager, task, { includeEvents: false });
			}
			case "acp_wait": {
				const taskId = stringArg(args, "taskId")!;
				const rawTimeout = numberArg(args, "timeoutSec");
				const maxWait = manager.config.limits.waitMaxSec;
				const timeoutSec = rawTimeout === undefined ? maxWait : Math.min(Math.max(rawTimeout, 0), maxWait);
				const task = await manager.waitTask(main, taskId, timeoutSec);
				return this.respondTask(manager, task, args);
			}
			case "acp_status": {
				const taskId = stringArg(args, "taskId")!;
				const task = manager.getTask(main, taskId);
				return this.respondTask(manager, task, args);
			}
			case "acp_cancel": {
				const taskId = stringArg(args, "taskId")!;
				const cascade = booleanArg(args, "cascade") ?? true;
				const task = manager.cancelTask(main, taskId, cascade);
				return this.respondTask(manager, task, { includeEvents: false });
			}
			case "acp_list_tasks": {
				const limit = Math.min(Math.max(Math.floor(numberArg(args, "limit") ?? 20), 1), 200);
				return JSON.stringify({ tasks: manager.listTasks(main, limit).map(compactTask) }, null, 2);
			}
			case "acp_approvals": {
				const status = stringArg(args, "status", false) ?? "pending";
				const taskId = stringArg(args, "taskId", false);
				const approvals = manager.listApprovals(main, { ...(status !== "all" ? { status } : {}), ...(taskId ? { taskId } : {}) });
				return JSON.stringify({ approvals }, null, 2);
			}
			case "acp_respond": {
				const approvalId = stringArg(args, "approvalId")!;
				const cancel = booleanArg(args, "cancel") ?? false;
				const optionId = stringArg(args, "optionId", false);
				if (!cancel && !optionId) throw new Error('Provide "optionId" or set "cancel": true');
				const approval = manager.respondApproval(approvalId, cancel ? { outcome: "cancelled" } : { outcome: "selected", optionId });
				return JSON.stringify({ approval }, null, 2);
			}
			default:
				throw new Error(`Unknown ACP tool: ${toolName}`);
		}
	}

	// ---------------------------------------------------------------------
	// Read-only ledger views (host viewers/adapters; no control-plane side effects)

	/** Recent tasks visible to the App host, newest first (bounded by the manager's limit). */
	async listTasks(limit = 100): Promise<PublicTask[]> {
		await this.init();
		const manager = this.manager;
		if (!manager) throw new Error("ACP component is not initialized");
		return manager.listTasks({ kind: "main" }, limit);
	}

	/** One host-visible task snapshot, or null when the id does not exist. */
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

	/** Create a new independent ACP chat and start its first turn. */
	async createChat(input: CreateChatInput): Promise<AcpChatRecord> {
		const chats = await this.readyChatManager();
		return chats.createChat(input);
	}

	/** Start the chat's worker/session without sending a prompt so configOptions are reported immediately. */
	async prepareChat(chatId: string): Promise<AcpChatRecord> {
		const chats = await this.readyChatManager();
		const chat = chats.getChat(chatId);
		if (!chat) throw new GatewayError(404, `chat ${chatId} not found`);
		return chats.prepareChat(chat);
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

	/** Change one ACP session config option (model / effort / mode ...) on a live session. */
	async setChatConfigOption(chatId: string, configId: string, value: string | boolean): Promise<AcpChatRecord> {
		const chats = await this.readyChatManager();
		return chats.setConfigOption(chatId, configId, value);
	}

	/** Drop the live worker so the next turn starts a fresh session (e.g. after a magpie model switch). */
	async restartChatWorker(chatId: string): Promise<AcpChatRecord> {
		const chats = await this.readyChatManager();
		return chats.restartWorker(chatId);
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
