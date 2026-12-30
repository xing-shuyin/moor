import type { AcpChatRecord, AcpChatStatus, AcpComponent, SanitizedProfile } from "@app/acp";
import type { AcpAgentCapabilities, AcpCapabilitiesResponse, AcpTurnsPage } from "@app/protocol";
import { badRequest, notFound } from "../../infra/errors.js";
import { getAcpAgentCapabilities, getAcpCapabilities, planMagpieModelSwitch } from "./capabilities.js";
import type { SqliteAcpChatStore } from "./store.js";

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
> & {
	getCachedChat?: AcpComponent["getCachedChat"];
	renameChat?: AcpComponent["renameChat"];
};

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
	free?: boolean;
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

export type { AcpAgentCapabilities, AcpCapabilitiesResponse };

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
		private readonly store?: SqliteAcpChatStore,
	) {}

	/** Paginated turn history (DB page + live overlay of recent turns/approvals). */
	async turnsPage(chatId: string, options: { limit?: number; beforeSeq?: number | null } = {}): Promise<AcpTurnsPage> {
		const id = chatId.trim();
		if (!id) throw notFound("ACP chat");
		if (!this.store) throw badRequest("ACP SQLite store is not configured");
		const live = await this.acp.getChat(id).catch(() => null);
		const page = this.store.getTurnPage(id, {
			limit: options.limit,
			beforeSeq: options.beforeSeq,
			...(live ? { overlayTurns: live.turns, overlayApprovals: live.approvals } : {}),
		});
		const meta = live
			? {
					agent: live.agent,
					title: live.title,
					cwd: live.cwd,
					...(live.sessionId ? { sessionId: live.sessionId } : {}),
					...(live.model ? { model: live.model } : {}),
					...(live.configOptions?.length ? { configOptions: live.configOptions } : {}),
				}
			: (this.store.getChatMeta?.(id) ?? { agent: "", title: "", cwd: "" });
		return {
			meta,
			turns: page.turns,
			hasEarlier: page.hasEarlier,
			nextBeforeSeq: page.nextBeforeSeq,
			totalTurns: page.totalTurns,
			approvals: page.approvals,
			pendingApprovals: page.pendingApprovals,
			running: live ? live.turns.some((t) => t.status === "queued" || t.status === "running") : page.turns.some((t) => t.status === "queued" || t.status === "running"),
		};
	}

	/** Live chat metadata for sidebar/status polling without returning the full turn history. */
	async summary(chatId: string): Promise<AcpChatSummary> {
		const chat = await this.acp.getChat(chatId.trim());
		if (!chat) throw notFound(`ACP chat ${chatId}`);
		return toSummary(chat);
	}

	/** Lightweight busy probe over already-initialized ACP chats (never forces component init). */
	isChatBusy(chatId: string): boolean {
		const chat = this.acp.getCachedChat ? this.acp.getCachedChat(chatId) : null;
		if (!chat) return false;
		return chat.turns.some((t: { status: string }) => t.status === "queued" || t.status === "running");
	}

	async agents(): Promise<AcpAgentListResult> {
		return { agents: await this.acp.listProfiles() };
	}

	/** Per-agent model capability table — single source of truth for backend switching and frontend UI. */
	async capabilities(): Promise<AcpCapabilitiesResponse> {
		const agents = await this.acp.listProfiles();
		const magpieSource = { supportsAgent: (id: string) => Boolean(this.magpie?.supportsAgent(id)) };
		return { agents: getAcpCapabilities(agents.map((agent) => ({ id: agent.id, name: agent.name })), magpieSource) };
	}

	async agentCapabilities(agentId: string): Promise<AcpAgentCapabilities> {
		const id = agentId.trim();
		if (!id) throw badRequest('missing required field "agent"');
		const profiles = await this.acp.listProfiles();
		const found = profiles.find((profile) => profile.id === id);
		return getAcpAgentCapabilities(
			{ id, ...(found?.name ? { name: found.name } : {}) },
			{ supportsAgent: (agent) => Boolean(this.magpie?.supportsAgent(agent)) },
		);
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

	async create(input: { agent: string; prompt?: string; cwd?: string; workspaceId?: string }): Promise<AcpChatDetailResult> {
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
		const capabilities = id ? await this.agentCapabilities(id).catch(() => null) : null;
		if (!id || !capabilities?.magpie.supported || !this.magpie || !this.magpie.supportsAgent(id)) {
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
			models: models.map((model) => ({ id: model.id, name: model.name, provider: model.provider, free: model.free === true })),
		};
	}

	/**
	 * Switch model via Magpie / native restart according to the agent's capability table:
	 * - Listed model IDs hot-switch via ACP config options (bind via `magpie` first when required).
	 * - Unlisted Magpie models fall back per `capabilities.magpie` (restart worker with the model recorded so
	 *   the fresh session applies it, or reject when the agent does not support Magpie models).
	 */
	async setMagpieModel(chatId: string, model: string): Promise<AcpChatDetailResult> {
		const id = chatId.trim();
		if (!id) throw notFound("ACP chat");
		const chat = await this.acp.getChat(id);
		if (!chat) throw notFound(`ACP chat ${id}`);
		const value = model.trim();
		if (!value) throw badRequest('missing required field "model"');

		const capabilities = await this.agentCapabilities(chat.agent);
		const plan = planMagpieModelSwitch({ capabilities, model: value, configOptions: chat.configOptions });
		if (plan.method === "unsupported") {
			throw badRequest(
				capabilities.magpie.supported
					? `agent "${chat.agent}" cannot switch to model "${value}"`
					: `${capabilities.magpie.note} 请改用该 Agent 的原生模型。`,
			);
		}
		if (plan.bindViaCli) {
			if (!this.magpie || !this.magpie.supportsAgent(chat.agent)) {
				throw badRequest(`agent "${chat.agent}" does not support magpie model replacement`);
			}
			await this.magpie.setAgentModel(chat.agent, value);
		}
		if (plan.method === "hot-config") {
			const configId = plan.configId ?? "model";
			try {
				return { chat: await this.acp.setChatConfigOption(chat.id, configId, value) };
			} catch (err) {
				if (capabilities.magpie.fallback !== "restart-worker") throw err;
			}
		}
		return { chat: await this.acp.restartChatWorker(chat.id, { model: value }) };
	}
}
