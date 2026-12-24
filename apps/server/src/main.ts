import { existsSync, mkdirSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { AcpComponent } from "@app/acp";
import type { Express } from "express";
import { APP_VERSION, parseCli, usageText } from "./config.js";
import { configureAppName } from "./identity.js";
import { EventBus } from "./infra/events.js";
import { appDbPath, openAppDatabase } from "./infra/db/index.js";
import { InstanceLockError, acquireInstanceLock, inspectInstance, type InstanceLock } from "./infra/lock.js";
import { createHttpApp } from "./http/app.js";
import { attachWsHub, type WsClientHandle } from "./ws/hub.js";
import { registerAcpChatRoutes } from "./modules/acp-chat/index.js";
import { registerAcpViewerRoutes } from "./modules/acp-viewer/index.js";
import { BgTaskService, registerBgTaskRoutes } from "./modules/bgtasks/index.js";
import { ChatRuntime, registerChatRoutes } from "./modules/chat/index.js";
import { ConversationsService, registerConversationRoutes } from "./modules/conversations/index.js";
import { FilesService, registerFileRoutes } from "./modules/files/index.js";
import { InboxService, registerInboxRoutes } from "./modules/inbox/index.js";
import { ImportService, registerImportRoutes } from "./modules/import/index.js";
import { AttachmentsService, registerAttachmentRoutes } from "./modules/attachments/index.js";
import { AutoService, registerAutoRoutes } from "./modules/auto/index.js";
import { registerInteractionRoutes } from "./modules/interactions/index.js";
import { ConversationLinkService } from "./modules/links/index.js";
import { FileClaimService } from "./modules/claims/index.js";
import { MagpieService, registerMagpieRoutes } from "./modules/magpie/index.js";
import { McpService } from "./modules/mcp/index.js";
import { MemoryService } from "./modules/memory/index.js";
import { PromptHistoryService, registerPromptHistoryRoutes } from "./modules/prompt-history/index.js";
import { SchedulesService, registerScheduleRoutes } from "./modules/schedules/index.js";
import { ScmService, registerScmRoutes } from "./modules/scm/index.js";
import { SettingsService, registerSettingsRoutes } from "./modules/settings/index.js";
import { SubagentManager, registerSubagentRoutes } from "./modules/subagents/index.js";
import { TerminalService, type TerminalClient } from "./modules/terminal/index.js";
import { TodoService, registerTodoRoutes } from "./modules/todos/index.js";
import { WorkspaceService, registerWorkspaceRoutes } from "./modules/workspaces/index.js";
import { registerTerminalRoutes } from "./modules/terminal/routes.js";
import { ServiceRestartManager } from "./modules/terminal/restart.js";
import { applyGlobalExecEnv } from "./infra/exec-env.js";

async function main(): Promise<void> {
	applyGlobalExecEnv();
	const cli = parseCli();
	configureAppName(cli.config.appName);
	if (cli.help) {
		console.log(usageText(cli.config.appName));
		return;
	}
	if (cli.version) {
		console.log(APP_VERSION);
		return;
	}
	if (cli.command === "status") {
		const status = await inspectInstance(cli.config.dataDir);
		console.log(JSON.stringify(status, null, 2));
		if (!status.running) process.exitCode = 1;
		return;
	}
	if (cli.command === "migrate") {
		const { db, migrated } = openAppDatabase(cli.config.dataDir);
		const count = (sql: string) => Number((db.prepare(sql).get() as { c?: number } | undefined)?.c ?? 0);
		console.log(
			JSON.stringify(
				{
					migrated,
					database: db.path,
					conversations: count("SELECT COUNT(*) AS c FROM conversations"),
					entries: count("SELECT COUNT(*) AS c FROM transcript_entries"),
					blobs: count("SELECT COUNT(*) AS c FROM blobs"),
				},
				null,
				2,
			),
		);
		db.close();
		return;
	}
	if (cli.command === "backup") {
		const dbPath = appDbPath(cli.config.dataDir);
		if (!existsSync(dbPath)) {
			console.error(`[app] no SQLite database found at ${dbPath}`);
			process.exitCode = 1;
			return;
		}
		const outDir = join(cli.config.dataDir, "backups");
		mkdirSync(outDir, { recursive: true });
		const out = join(outDir, `${cli.config.appName}-${new Date().toISOString().replace(/[:.]/g, "-")}.db`);
		const { db } = openAppDatabase(cli.config.dataDir, { migrate: false });
		try {
			db.exec(`VACUUM INTO '${out.replace(/'/g, "''")}'`);
		} finally {
			db.close();
		}
		console.log(out);
		return;
	}
	const config = cli.config;

	let lock: InstanceLock;
	try {
		lock = await acquireInstanceLock(config.dataDir, { host: config.host, port: config.port, version: APP_VERSION });
	} catch (error) {
		if (error instanceof InstanceLockError) {
			console.error(`[app] ${error.message}`);
			process.exitCode = 1;
			return;
		}
		throw error;
	}

	const events = new EventBus();
	const { db: database, migrated } = openAppDatabase(config.dataDir);
	if (migrated) console.log(`[app] migrated legacy JSON/JSONL data to SQLite: ${database.path}`);

	// Composition root: every dependency is wired here; modules never construct each other.
	const settings = new SettingsService(database);
	const inbox = new InboxService(database);
	const todos = new TodoService(database);
	const promptHistory = new PromptHistoryService(database);
	const memory = new MemoryService(database);
	const mcp = new McpService(settings);
	const workspaces = new WorkspaceService({ dataDir: config.dataDir, db: database, defaultWorkspace: config.defaultWorkspace });
	await workspaces.init();
	const files = new FilesService(workspaces);
	const scm = new ScmService(workspaces);
	const terminals = new TerminalService(workspaces);
	const bgTasks = new BgTaskService(workspaces);
	const conversations = new ConversationsService(database, workspaces);
	const importService = new ImportService({ dataDir: config.dataDir, db: database, conversations, workspaces });
	const magpie = new MagpieService(events);
	const attachments = new AttachmentsService({ workspaces, magpie });
	const acp = new AcpComponent({ dataDir: resolve(config.dataDir, "acp") });
	const claims = new FileClaimService();
	const chat = new ChatRuntime({ conversations, workspaces, magpie, events, settings, mcp, acp, inbox, todos, memory, bgTasks, attachments, claims });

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

	conversations.onDeleted(async (id) => {
		chat.release(id);
		// Permanent delete: stop live subagents and remove their runs/transcripts first, then drop dependent data.
		await subagents.removeForConversation(id);
		await Promise.allSettled([inbox.removeForConversation(id), todos.removeForConversation(id)]);
	});
	const schedules = new SchedulesService({ dataDir: config.dataDir, db: database, conversations, workspaces, chat, events });
	await schedules.init();
	chat.attachSchedules(schedules);

	// Auto mode: host-driven long-running runs over a shadow workspace (charter + handover iterations + milestone audits).
	const auto = new AutoService({ dataDir: config.dataDir, db: database, settings, workspaces, magpie, events, acp });
	await auto.init();

	const registerRoutes = (app: Express) => {
		// Standalone ACP conversation UI/API (read-only task viewer + independent multi-turn chats):
		// both depend only on the ACP component, not on ChatRuntime/conversations/engine/WS.
		registerAcpViewerRoutes(app, acp);
		registerAcpChatRoutes(app, acp, {
			supportsAgent: (agent) => magpie.supportsAgent(agent),
			listModels: () => magpie.listModels(false),
			getAgentModel: (agent) => magpie.getAgentModel(agent),
			setAgentModel: (agent, model) => magpie.setAgentModel(agent, model),
		});
		registerWorkspaceRoutes(app, workspaces);
		registerFileRoutes(app, files);
		registerScmRoutes(app, scm);
		registerConversationRoutes(app, conversations, { isBusy: (id) => chat.isBusy(id) });
		registerImportRoutes(app, importService);
		registerAttachmentRoutes(app, attachments);
		registerChatRoutes(app, chat);
		registerInteractionRoutes(app, chat.interactions);
		registerSubagentRoutes(app, subagents);
		registerInboxRoutes(app, inbox, chat);
		registerTodoRoutes(app, todos, { clearTodos: (id) => chat.clearTodos(id) });
		registerPromptHistoryRoutes(app, promptHistory);
		registerMagpieRoutes(app, magpie);
		registerScheduleRoutes(app, schedules);
		registerAutoRoutes(app, auto);
		registerBgTaskRoutes(app, bgTasks);
		registerSettingsRoutes(app, { settings, workspaces, mcp, acp, memory });
		registerTerminalRoutes(app, { settings, workspaces, restart: restartManager });
	};
	const rootHere = dirname(fileURLToPath(import.meta.url));
	const restartManager = new ServiceRestartManager({
		rootDir: resolve(rootHere, "../../.."),
		dataDir: config.dataDir,
		taskName: process.env.APP_SERVICE_TASK || "KeelServer",
		port: config.port,
	});
	const app = createHttpApp({ webDist: config.webDist, appName: config.appName, registerRoutes });
	const server = createServer(app);
	const hub = attachWsHub(server, events, {
		onClientMessage: (client: WsClientHandle, message: unknown) => {
			const terminalClient: TerminalClient = { id: client.id, send: (msg) => client.send(msg) };
			terminals.handleMessage(terminalClient, message);
		},
		onClientClose: (clientId: string) => terminals.closeClient(clientId),
	});

	server.listen(config.port, config.host, () => {
		console.log(`[app] server listening on http://${config.host}:${config.port}`);
		console.log(`[app] data dir: ${config.dataDir}`);
	});

	// Detect magpie, auto-install when missing, start its gateway — in the background.
	void magpie.init();
	// Warm up the built-in ACP component (loads data/acp/config.json, seeds claude/codex/agy presets, starts the private delegate callback server).
	void acp.init().catch((error) => console.warn(`[app] ACP component unavailable: ${error instanceof Error ? error.message : String(error)}`));

	let shuttingDown = false;
	const shutdown = async () => {
		if (shuttingDown) return;
		shuttingDown = true;
		hub.close();
		terminals.shutdown();
		mcp.shutdown();
		bgTasks.shutdown();
		auto.shutdown();
		await Promise.allSettled([schedules.shutdown(), subagents.shutdown(), acp.dispose()]);
		await chat.shutdown().catch(() => {});
		workspaces.close();
		database.close();
		await lock.release().catch(() => {});
		server.close(() => process.exit(0));
		setTimeout(() => process.exit(0), 1500).unref();
	};
	process.on("SIGINT", () => void shutdown());
	process.on("SIGTERM", () => void shutdown());
	server.on("error", (error) => {
		console.error(`[app] server error: ${error instanceof Error ? error.message : String(error)}`);
		void lock.release().finally(() => process.exit(1));
	});
}

main().catch((error) => {
	console.error("[app] failed to start:", error);
	process.exit(1);
});
