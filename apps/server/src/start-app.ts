import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpComponent } from "@app/acp";
import type { Express, Request } from "express";
import { EventBus } from "./infra/events.js";
import { openAppDatabase } from "./infra/db/index.js";
import { acquireInstanceLock, type InstanceLock } from "./infra/lock.js";
import { loadConfig, APP_VERSION, type AppConfig } from "./config.js";
import { createHttpApp } from "./http/app.js";
import { PluginManager, registerPluginRoutes } from "./modules/plugins/index.js";
import { createPluginStudioPluginDef } from "./modules/plugins/studio.tool.js";
import { attachWsHub, type WsClientHandle } from "./ws/hub.js";
import { registerAcpChatRoutes, SqliteAcpChatStore } from "./modules/acp-chat/index.js";
import { registerAcpViewerRoutes } from "./modules/acp-viewer/index.js";
import { BgTaskService, registerBgTaskRoutes } from "./modules/bgtasks/index.js";
import { ChatRuntime, registerChatRoutes } from "./modules/chat/index.js";
import { recoverInterruptedToolCalls } from "./modules/chat/recovery.js";
import { ConversationsService, registerConversationRoutes } from "./modules/conversations/index.js";
import { FilesService, registerFileRoutes } from "./modules/files/index.js";
import { MediaService, registerMediaRoutes } from "./modules/media/index.js";
import { InboxService, registerInboxRoutes } from "./modules/inbox/index.js";
import { ImportService, registerImportRoutes } from "./modules/import/index.js";
import { AttachmentsService, registerAttachmentRoutes } from "./modules/attachments/index.js";
import { AutoService, registerAutoRoutes } from "./modules/auto/index.js";
import { registerInteractionRoutes } from "./modules/interactions/index.js";
import { ConversationLinkService } from "./modules/links/index.js";
import { FileClaimService, ParallelWorkCoordinator } from "./modules/claims/index.js";
import { MagpieService, MagpieWebHost, registerMagpieRoutes, registerMagpieWebProxy } from "./modules/magpie/index.js";
import { McpService } from "./modules/mcp/index.js";
import { MemoryService } from "./modules/memory/index.js";
import { PromptHistoryService, registerPromptHistoryRoutes } from "./modules/prompt-history/index.js";
import { SchedulesService, registerScheduleRoutes } from "./modules/schedules/index.js";
import { ScmService, registerScmRoutes } from "./modules/scm/index.js";
import { GitHubService, registerGitHubRoutes } from "./modules/github/index.js";
import { AccessAuth, AUTH_COOKIE, SettingsService, extractRequestToken, registerSettingsRoutes } from "./modules/settings/index.js";
import { SubagentManager, registerSubagentRoutes } from "./modules/subagents/index.js";
import { TerminalService, type TerminalClient } from "./modules/terminal/index.js";
import { TodoService, registerTodoRoutes } from "./modules/todos/index.js";
import { WorkspaceService, registerWorkspaceRoutes } from "./modules/workspaces/index.js";
import { registerTerminalRoutes } from "./modules/terminal/routes.js";
import { ServiceRestartManager } from "./modules/terminal/restart.js";
import { UpdateService } from "./modules/update/service.js";
import { registerUpdateRoutes } from "./modules/update/routes.js";


export interface StartAppOptions {
	/** 覆盖 loadConfig 的配置项（未传时按生产默认值读取） */
	config?: Partial<AppConfig>;
	port?: number;
	host?: string;
	dataDir?: string;
	/** 可选：注入自定义 MagpieService 实例（默认内部 new；测试可传 FakeMagpieService） */
	magpie?: MagpieService;
	/** 默认 true（生产行为）；测试传 false 时不后台启动 magpie 安装与 ACP 初始化 */
	autostartExternal?: boolean;
	/** 默认 true（生产行为）；测试传 false 跳过跨进程文件锁 */
	acquireLock?: boolean;
}

export interface AppHandle {
	readonly baseUrl: string;
	readonly dataDir: string;
	readonly config: AppConfig;
	readonly close: () => Promise<void>;
	readonly services: {
		readonly conversations: ConversationsService;
		readonly chat: ChatRuntime;
		readonly magpie: MagpieService;
		readonly workspaces: WorkspaceService;
		readonly database: ReturnType<typeof openAppDatabase>["db"];
	};
}

export async function startApp(options: StartAppOptions = {}): Promise<AppHandle> {
	const base = options.config ? { ...loadConfig(process.env, []), ...options.config } : loadConfig(process.env, options.dataDir ? [] : process.argv.slice(2));
	const config: AppConfig = {
		...base,
		...(options.dataDir ? { dataDir: options.dataDir } : {}),
		// 隔离硬约束：显式传入隔离 dataDir 且未显式指定 pluginsDir 时，绝不继承宿主 APP_PLUGINS_DIR。
		...(options.dataDir && !options.config?.pluginsDir ? { pluginsDir: resolve(options.dataDir, "plugins") } : {}),
		...(options.port !== undefined ? { port: options.port } : {}),
		...(options.host !== undefined ? { host: options.host } : {}),
	};

	let lock: InstanceLock | null = null;
	if (options.acquireLock !== false) {
		lock = await acquireInstanceLock(config.dataDir, { host: config.host, port: config.port, version: APP_VERSION });
	}

	const events = new EventBus();
	const { db: database, migrated } = openAppDatabase(config.dataDir);
	if (migrated) console.log(`[app] migrated legacy JSON/JSONL data to SQLite: ${database.path}`);

	// Composition root: every dependency is wired here; modules never construct each other.
	const settings = new SettingsService(database);
	const accessAuth = new AccessAuth(settings);
	await accessAuth.init();
	const inbox = new InboxService(database);
	const todos = new TodoService(database);
	const promptHistory = new PromptHistoryService(database);
	const memory = new MemoryService(database);
	const mcp = new McpService(settings);
	const workspaces = new WorkspaceService({ dataDir: config.dataDir, db: database, defaultWorkspace: config.defaultWorkspace });
	await workspaces.init();
	const files = new FilesService(workspaces);
	const media = new MediaService(workspaces);
	const scm = new ScmService(workspaces);
	const github = new GitHubService(workspaces);
	const terminals = new TerminalService(workspaces);
	const bgTasks = new BgTaskService(workspaces);
	const conversations = new ConversationsService(database, workspaces, undefined, (conversation) => {
		events.publish({ channel: "conversations", type: "updated", conversationId: conversation.id, model: conversation.model ?? null, thinkingLevel: conversation.thinkingLevel ?? null });
	});
	const acpStore = new SqliteAcpChatStore(database);
	const acpHome = resolve(config.dataDir, "acp");
	// Import legacy chats.json before AcpComponent (re)loads chats so shared `conversations` is complete.
	// For existing DBs where chats were already imported, `load()` hydrates from SQLite directly.
	acpStore.migrateLegacyChatsJson(acpHome);
	const importService = new ImportService({ dataDir: config.dataDir, db: database, conversations, workspaces });
	const magpie = options.magpie ?? new MagpieService(events);
	const attachments = new AttachmentsService({ workspaces, magpie });
	const acp = new AcpComponent({
		dataDir: acpHome,
		chatPersistence: acpStore,
		notifyConversation: async (conversationId, message) => {
			await chat.notifyConversation(conversationId, { kind: "link", title: message.title, body: message.body });
		},
		claimFiles: async (input, actor) => {
			const workspaceId = actor.workspaceId || "default";
			const res = await parallel.claimFiles({ id: actor.id, title: actor.title, workspaceId, root: actor.root }, input);
			const text = res.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
			return { text };
		},
		resolveWorkspaceId: async (root) => {
			const list = await workspaces.list();
			const norm = (value: string) => value.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
			return list.find((w) => norm(w.path) === norm(root))?.id;
		},
	});
	const claims = new FileClaimService();
	const parallel = new ParallelWorkCoordinator(claims);
	const plugins = new PluginManager({
		dataDir: config.dataDir,
		pluginsDir: config.pluginsDir,
		eventBus: events,
		db: database,
		magpie,
	});
	const externalSessionPlugins = [
		plugins.sessionBridge.pluginDef,
		createPluginStudioPluginDef({ manager: plugins, pluginsDir: plugins.pluginsDir }),
	];
	const chat = new ChatRuntime({ conversations, workspaces, magpie, events, settings, mcp, acp, inbox, todos, memory, bgTasks, attachments, claims, parallel, extraSessionPlugins: externalSessionPlugins });
	plugins.attachRuntime({ chat, conversations, workspaces });

	// Agent collaboration: host-managed subagents (own hosts/transcripts, nested up to settings depth)
	// and conversation-to-conversation messaging. Both depend on the runtime, so they attach afterwards.
	const subagents = new SubagentManager({
		dataDir: config.dataDir,
		db: database,
		chat,
		conversations,
		workspaces,
		magpie,
		settings,
		mcp,
		acp,
		memory,
		events,
		parallel,
		extraSessionPlugins: externalSessionPlugins,
	});
	await subagents.init();
	const links = new ConversationLinkService({
		dataDir: config.dataDir,
		db: database,
		chat,
		conversations,
		workspaces,
		settings,
		events,
	});
	chat.attachAgents({ subagents, links });
	links.recoverInterruptedLetters();

	conversations.onDeleted(async (id) => {
		chat.release(id);
		// ACP rows are already cascade-deleted by SQLite FK: just close the live worker and forget in memory.
		acp.forgetChat(id);
		// Permanent delete: stop live subagents and remove their runs/transcripts first, then drop dependent data.
		await subagents.removeForConversation(id);
		await Promise.allSettled([inbox.removeForConversation(id), todos.removeForConversation(id)]);
	});

	const schedules = new SchedulesService({ dataDir: config.dataDir, db: database, conversations, workspaces, chat, events });
	await schedules.init();
	chat.attachSchedules(schedules);

	// Auto mode: host-driven long-running runs over a shadow workspace (charter + handover iterations + milestone audits).
	const auto = new AutoService({ dataDir: config.dataDir, db: database, settings, workspaces, magpie, events, acp });
	await recoverInterruptedToolCalls(database)
		.then((n) => {
			if (n > 0) console.log(`[chat] closed ${n} interrupted tool call(s) from a previous process`);
		})
		.catch((err) => console.warn("[chat] failed to recover interrupted tool calls:", err));
	await auto.init();
	await plugins.init();

	// magpie 的网页界面随 moor 服务启动，只监听回环地址，浏览器侧一律走 /magpie/ 反向代理
	const magpieWeb = new MagpieWebHost({ dataDir: config.dataDir });
	const authorizeRequest = (req: Request): boolean => {
		const path = (req.originalUrl || req.url).split("?")[0];
		if (path === "/api/health" || path === "/api/auth/login" || path === "/api/auth/status" || path === "/api/auth/logout") {
			return true;
		}
		return accessAuth.verify(extractRequestToken(req.headers));
	};

	const registerRoutes = (app: Express) => {
		app.get("/api/auth/status", (_req, res) => {
			res.json({ enabled: accessAuth.isEnabled(), authenticated: !accessAuth.isEnabled() || accessAuth.verify(extractRequestToken(_req.headers)) });
		});
		app.post("/api/auth/login", (req, res) => {
			const body = (req.body ?? {}) as { token?: unknown };
			const token = typeof body.token === "string" ? body.token : "";
			if (!accessAuth.isEnabled()) {
				res.json({ ok: true, enabled: false });
				return;
			}
			if (!accessAuth.verify(token)) {
				res.status(401).json({ error: { code: "unauthorized", message: "密码不正确" } });
				return;
			}
			res.setHeader(
				"Set-Cookie",
				`${AUTH_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=2592000`,
			);
			res.json({ ok: true });
		});
		app.post("/api/auth/logout", (_req, res) => {
			res.setHeader("Set-Cookie", `${AUTH_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`);
			res.json({ ok: true });
		});
		plugins.getLocalePreference = () => settings.getSyncLocale();
	registerPluginRoutes(app, plugins, plugins.pluginsDir);
		// Standalone ACP conversation UI/API (read-only task viewer + independent multi-turn chats):
		// both depend only on the ACP component, not on ChatRuntime/conversations/engine/WS.
		registerAcpViewerRoutes(app, acp);
		registerAcpChatRoutes(app, {
			listProfiles: () => acp.listProfiles(),
			listChats: (limit?: number) => acp.listChats(limit),
			getChat: (id: string) => acp.getChat(id),
			createChat: (input: Parameters<AcpComponent["createChat"]>[0]) => acp.createChat(input),
			prepareChat: (id: string) => acp.prepareChat(id),
			sendChatPrompt: (id: string, prompt: string) => acp.sendChatPrompt(id, prompt),
			cancelChat: (id: string) => acp.cancelChat(id),
			respondChatApproval: (id: string, aid: string, input: Parameters<AcpComponent["respondChatApproval"]>[2]) => acp.respondChatApproval(id, aid, input),
			setChatConfigOption: (id: string, configId: string, value: string | boolean) => acp.setChatConfigOption(id, configId, value),
			restartChatWorker: (id: string, options?: { model?: string }) => acp.restartChatWorker(id, options),
			getCachedChat: (id: string) => acp.getCachedChat(id),
			renameChat: (id: string, title: string) => acp.renameChat(id, title),
		}, {
			supportsAgent: (agent) => magpie.supportsAgent(agent),
			listModels: () => magpie.listModels(false),
			getAgentModel: (agent) => magpie.getAgentModel(agent),
			setAgentModel: (agent, model) => magpie.setAgentModel(agent, model),
		}, acpStore);
		registerWorkspaceRoutes(app, workspaces);
		registerFileRoutes(app, files);
		registerMediaRoutes(app, media);
		registerScmRoutes(app, scm);
		registerGitHubRoutes(app, github);
		registerConversationRoutes(app, conversations, {
			isBusy: (id) => chat.isBusy(id) || Boolean(acp.getCachedChat(id)?.turns.some((t) => t.status === "queued" || t.status === "running")),
			wasInterrupted: (id) => chat.wasInterrupted(id),
			onRenamed: (id, title) => {
				acpStore.setManualTitle(id, title);
				void acp.renameChat(id, title).catch(() => {});
			},
		});
		registerImportRoutes(app, importService);
		registerAttachmentRoutes(app, attachments);
		registerChatRoutes(app, chat, (id) => !conversations.isMainSync(id));
		registerInteractionRoutes(app, chat.interactions);
		registerSubagentRoutes(app, subagents);
		registerInboxRoutes(app, inbox, chat);
		registerTodoRoutes(app, todos, { clearTodos: (id) => chat.clearTodos(id) });
		registerPromptHistoryRoutes(app, promptHistory);
		registerMagpieRoutes(app, magpie, magpieWeb);
		registerScheduleRoutes(app, schedules);
		registerAutoRoutes(app, auto);
		registerBgTaskRoutes(app, bgTasks);
		registerSettingsRoutes(app, { settings, workspaces, mcp, acp, memory, auth: accessAuth });
		registerTerminalRoutes(app, { settings, workspaces, restart: restartManager, dataDir: config.dataDir, terminals });
		registerUpdateRoutes(app, { update });
	};
	const rootHere = dirname(fileURLToPath(import.meta.url));
	const restartManager = new ServiceRestartManager({
		rootDir: resolve(rootHere, "../../.."),
		dataDir: config.dataDir,
		taskName: process.env.APP_SERVICE_TASK || "MoorServer",
		port: config.port,
	});
	// 安装版自更新：每 15 分钟检查一次，检测到新版本后由前端「更新」按钮触发后台安装并自动重启。
	const update = new UpdateService({ dataDir: config.dataDir, events, restart: restartManager });
	const app = createHttpApp({
		webDist: config.webDist,
		appName: config.appName,
		registerRoutes,
		preRoutes: (app) => registerMagpieWebProxy(app, magpieWeb, authorizeRequest),
		authorizeApi: authorizeRequest,
	});
	const server = createServer(app);
	const hub = attachWsHub(server, events, {
		verifyClient: (req) => accessAuth.verify(extractRequestToken(req.headers)),
		onClientMessage: (client: WsClientHandle, message: unknown) => {
			const terminalClient: TerminalClient = { id: client.id, send: (msg) => client.send(msg) };
			terminals.handleMessage(terminalClient, message);
		},
		onClientClose: (clientId: string) => terminals.closeClient(clientId),
	});


	try {
		await new Promise<void>((resolveListen, rejectListen) => {
			const onError = (error: Error) => rejectListen(error);
			server.once("error", onError);
			server.listen(config.port, config.host, () => {
				server.off("error", onError);
				resolveListen();
			});
		});
	} catch (err) {
		// 启动失败（如端口被占用）：回收已装配的资源与文件锁，避免残留锁文件和打开的数据库句柄
		await plugins.disposeAll().catch(() => {});
		hub.close();
		terminals.shutdown();
		mcp.shutdown();
		bgTasks.shutdown();
		auto.shutdown();
		await Promise.allSettled([schedules.shutdown(), subagents.shutdown(), acp.dispose(), chat.shutdown()]);
		workspaces.close();
		database.close();
		await lock?.release().catch(() => {});
		throw err;
	}
	const addr = server.address();
	const actualPort = typeof addr === "object" && addr ? addr.port : config.port;
	const baseUrl = `http://${config.host}:${actualPort}`;

	if (options.autostartExternal !== false) {
		void magpie.init();
		void magpieWeb.start();
		void acp.init().catch((error) => console.warn(`[app] ACP component unavailable: ${error instanceof Error ? error.message : String(error)}`));
		update.start();
	}

	let closePromise: Promise<void> | null = null;
	const close = (): Promise<void> => {
		if (closePromise) return closePromise;
		closePromise = (async () => {
			// 先停止接收新的 HTTP 连接；再断掉存量长连接（含 WS/SSE）防止 server.close 死等
			const serverClosed = new Promise<void>((resolveClose) => {
				if (!server.listening) return resolveClose();
				server.close(() => resolveClose());
			});
			const closeServer = (server as typeof server & { closeAllConnections?: () => void }).closeAllConnections;
			closeServer?.call(server);
			// 插件回收必须在 MCP/WS/会话关闭之前执行
			await plugins.disposeAll().catch(() => {});
			update.stop();
			hub.close();
			terminals.shutdown();
			mcp.shutdown();
			bgTasks.shutdown();
			auto.shutdown();
			await Promise.allSettled([
				schedules.shutdown(),
				subagents.shutdown(),
				acp.dispose(),
				chat.shutdown(),
			]).catch(() => {});
			magpieWeb.stop();
			workspaces.close();
			database.close();
			await lock?.release().catch(() => {});
			// 给 HTTP server 关闭最多 2 秒宽限，避免极端句柄残留导致 close 永不返回
			await Promise.race([
				serverClosed,
				new Promise<void>((r) => { const t = setTimeout(r, 2000); t.unref?.(); }),
			]);
		})();
		return closePromise;
	};

	server.on("error", (error) => {
		console.error(`[app] server error: ${error instanceof Error ? error.message : String(error)}`);
	});

	return {
		baseUrl,
		dataDir: config.dataDir,
		config: { ...config, port: actualPort },
		close,
		services: { conversations, chat, magpie, workspaces, database },
	};
}
