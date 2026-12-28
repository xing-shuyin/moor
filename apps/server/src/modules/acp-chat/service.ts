import type { AcpChatRecord, AcpChatStatus, AcpComponent, SanitizedProfile } from "@app/acp";
import { badRequest, notFound } from "../../infra/errors.js";

/** The independent ACP chat slice of AcpComponent (no task ledger or main-engine dependencies). */
export type AcpChatSource = Pick<
	AcpComponent,
	| "listProfiles"
	| "listChats"
	| "getChat"
	| "createChat"
	| "prepareChat"
	| "sendChatPrompt"
	| "cancelChat"
	| "respondChatApproval"
	| "setChatConfigOption"
	| "restartChatWorker"
>;

/** Minimal magpie facade injected from the composition root (keeps this module decoupled from MagpieService). */
export interface AcpChatMagpieBridge {
	supportsAgent(agent: string): boolean;
	listModels(): Promise<AcpMagpieModel[]>;
	getAgentModel(agent: string): Promise<string | null>;
	setAgentModel(agent: string, model: string): Promise<string>;
}

export interface AcpMagpieModel {
	id: string;
	name: string;
	provider: string;
}

export interface AcpMagpieAgentResult {
	supported: boolean;
	agent: string;
	currentModel: string | null;
	models: AcpMagpieModel[];
}

export interface AcpChatSummary {
	id: string;
	agent: string;
	title: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
	status: AcpChatStatus;
	/** Latest user message preview (falls back to the title). */
	preview: string;
	turnCount: number;
	pendingApprovalCount: number;
	sessionId?: string;
}

export interface AcpChatListResult {
	chats: AcpChatSummary[];
}

export interface AcpChatDetailResult {
	chat: AcpChatRecord;
}

export interface AcpAgentListResult {
	agents: SanitizedProfile[];
}

function clipPreview(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function toSummary(chat: AcpChatRecord): AcpChatSummary {
	const last = chat.turns[chat.turns.length - 1];
	return {
		id: chat.id,
		agent: chat.agent,
		title: chat.title,
		cwd: chat.cwd,
		createdAt: chat.createdAt,
		updatedAt: chat.updatedAt,
		status: last ? last.status : "idle",
		preview: clipPreview(last?.prompt || chat.title, 160),
		turnCount: chat.turns.length,
		pendingApprovalCount: chat.approvals.filter((approval) => approval.status === "pending").length,
		...(chat.sessionId ? { sessionId: chat.sessionId } : {}),
	};
}

/**
 * Independent ACP chat service: projection + control methods over AcpComponent's chat manager.
 * It never touches ChatRuntime, normal conversations, the engine, protocol types or the WS bus.
 */
export class AcpChatService {
	constructor(
		private readonly acp: AcpChatSource,
		private readonly magpie?: AcpChatMagpieBridge,
	) {}

	async agents(): Promise<AcpAgentListResult> {
		return { agents: await this.acp.listProfiles() };
	}

	async list(limit = 100): Promise<AcpChatListResult> {
		const chats = await this.acp.listChats(limit);
		return { chats: chats.map(toSummary) };
	}

	async get(chatId: string): Promise<AcpChatDetailResult> {
		const id = chatId.trim();
		if (!id) throw notFound("ACP chat");
		const chat = await this.acp.getChat(id);
		if (!chat) throw notFound(`ACP chat ${id}`);
		return { chat };
	}

	async create(input: { agent: string; prompt?: string; cwd?: string }): Promise<AcpChatDetailResult> {
		return { chat: await this.acp.createChat(input) };
	}

	async prepare(chatId: string): Promise<AcpChatDetailResult> {
		return { chat: await this.acp.prepareChat(chatId.trim()) };
	}

	async sendPrompt(chatId: string, prompt: string): Promise<AcpChatDetailResult> {
		return { chat: await this.acp.sendChatPrompt(chatId.trim(), prompt) };
	}

	async cancel(chatId: string): Promise<AcpChatDetailResult> {
		return { chat: await this.acp.cancelChat(chatId.trim()) };
	}

	async respond(chatId: string, approvalId: string, input: { optionId?: string; cancel?: boolean }): Promise<AcpChatDetailResult> {
		return { chat: await this.acp.respondChatApproval(chatId.trim(), approvalId.trim(), input) };
	}

	/** Change one ACP session config option (model / effort / mode ...). */
	async setConfigOption(chatId: string, configId: string, value: string | boolean): Promise<AcpChatDetailResult> {
		return { chat: await this.acp.setChatConfigOption(chatId.trim(), configId.trim(), value) };
	}

	/** Magpie status + model catalog for an agent profile (used by the ACP chat model menu). */
	async magpieAgent(agent: string): Promise<AcpMagpieAgentResult> {
		const id = agent.trim();
		if (!id || !this.magpie || !this.magpie.supportsAgent(id)) {
			return { supported: false, agent: id, currentModel: null, models: [] };
		}
		const [currentModel, models] = await Promise.all([
			this.magpie.getAgentModel(id).catch(() => null),
			this.magpie.listModels().catch(() => []),
		]);
		return {
			supported: true,
			agent: id,
			currentModel,
			models: models.map((model) => ({ id: model.id, name: model.name, provider: model.provider })),
		};
	}

	/**
	 * Replace the chat agent's model through magpie (`magpie <agent> <model>`). When the live ACP session
	 * already lists that model as a config option (e.g. Codex reading magpie's catalog), apply it in-session;
	 * otherwise drop the worker so the next turn starts an agent process with magpie's new configuration.
	 */
	async setMagpieModel(chatId: string, model: string): Promise<AcpChatDetailResult> {
		const id = chatId.trim();
		if (!id) throw notFound("ACP chat");
		const chat = await this.acp.getChat(id);
		if (!chat) throw notFound(`ACP chat ${id}`);
		if (!this.magpie) throw badRequest("magpie integration is not configured");
		if (!this.magpie.supportsAgent(chat.agent)) {
			throw badRequest(`agent "${chat.agent}" does not support magpie model replacement`);
		}
		const value = model.trim();
		if (!value) throw badRequest('missing required field "model"');
		await this.magpie.setAgentModel(chat.agent, value);
		const modelOption = chat.configOptions?.find((option) => option.type === "select" && (option.category === "model" || option.id === "model"));
		const listed =
			modelOption?.type === "select" && (modelOption.options ?? []).some((option) => option.value === value);
		if (listed && modelOption) {
			try {
				return { chat: await this.acp.setChatConfigOption(chat.id, modelOption.id, value) };
			} catch {
				// Fall through to a fresh worker/session when the live session refuses the switch.
			}
		}
		return { chat: await this.acp.restartChatWorker(chat.id) };
	}
}
