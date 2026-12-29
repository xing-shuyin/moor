import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import type { AcpChatRecord, ChatApprovalRecord, SanitizedProfile } from "@app/acp";
import { afterAll, describe, expect, it } from "vitest";
import { registerAcpChatRoutes } from "./routes.js";
import { AcpChatService, type AcpChatSource } from "./service.js";

const AGENTS: SanitizedProfile[] = [
	{ id: "claude", name: "Claude Code", description: "", permissionPolicy: "ask", maxConcurrent: 4, dialect: undefined } as unknown as SanitizedProfile,
	{ id: "codex", name: "Codex", description: "", permissionPolicy: "allow", maxConcurrent: 4 },
	{ id: "agy", name: "Antigravity", description: "", permissionPolicy: "ask", maxConcurrent: 4 },
];

function approval(overrides: Partial<ChatApprovalRecord> & Pick<ChatApprovalRecord, "id" | "status">): ChatApprovalRecord {
	return {
		chatId: "chat_1",
		turnId: "turn_1",
		sessionId: "sess_1",
		title: "Run command",
		options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
		createdAt: 1100,
		...overrides,
	};
}

const CHAT: AcpChatRecord = {
	id: "chat_1",
	agent: "claude",
	title: "Refactor project",
	cwd: "D:/workspace",
	createdAt: 1000,
	updatedAt: 2000,
	sessionId: "sess_1",
	protocolVersion: 1,
	configOptions: [
		{
			id: "model",
			name: "Model",
			category: "model",
			type: "select",
			currentValue: "claude-opus",
			options: [
				{ value: "claude-opus", name: "Opus" },
				{ value: "auto/deepseek-v4.1-flash", name: "DeepSeek" },
			],
		},
	],
	turns: [
		{ id: "turn_1", prompt: "First prompt", status: "done", createdAt: 1000, output: "First answer", thinking: "", tools: [], events: [] },
		{ id: "turn_2", prompt: "  Follow up\n with details", status: "running", createdAt: 2000, startedAt: 2001, output: "partial", thinking: "", tools: [], events: [] },
	],
	approvals: [approval({ id: "apr_1", status: "pending" }), approval({ id: "apr_2", status: "answered" })],
};

function fakeSource(overrides: Partial<AcpChatSource> = {}): AcpChatSource & { calls: Array<Record<string, unknown>> } {
	const calls: Array<Record<string, unknown>> = [];
	return {
		calls,
		async prepareChat(chatId: string) {
			calls.push({ method: "prepareChat", chatId });
			return CHAT;
		},
		async listProfiles() {
			calls.push({ method: "listProfiles" });
			return AGENTS;
		},
		async listChats(limit?: number) {
			calls.push({ method: "listChats", limit });
			return [CHAT];
		},
		async getChat(chatId: string) {
			calls.push({ method: "getChat", chatId });
			return chatId === CHAT.id ? CHAT : null;
		},
		async createChat(input) {
			calls.push({ method: "createChat", input });
			return { ...CHAT, id: "chat_new", title: input.prompt ?? "新 ACP 对话", agent: input.agent };
		},
		async sendChatPrompt(chatId, prompt) {
			calls.push({ method: "sendChatPrompt", chatId, prompt });
			return CHAT;
		},
		async cancelChat(chatId) {
			calls.push({ method: "cancelChat", chatId });
			return CHAT;
		},
		async respondChatApproval(chatId, approvalId, input) {
			calls.push({ method: "respondChatApproval", chatId, approvalId, input });
			return CHAT;
		},
		async setChatConfigOption(chatId, configId, value) {
			calls.push({ method: "setChatConfigOption", chatId, configId, value });
			return {
				...CHAT,
				configOptions: (CHAT.configOptions ?? []).map((option) =>
					option.id === configId ? { ...option, currentValue: value } : option,
				),
			};
		},
		async restartChatWorker(chatId, options) {
			calls.push({ method: "restartChatWorker", chatId, ...(options ? { model: options.model } : {}) });
			const { sessionId: _sessionId, ...rest } = CHAT;
			return { ...rest, model: options?.model, configOptions: undefined };
		},
		...overrides,
	};
}

describe("AcpChatService", () => {
	it("projects bounded summaries with derived status and pending approvals", async () => {
		const acp = fakeSource();
		const result = await new AcpChatService(acp).list(20);
		expect(result.chats).toHaveLength(1);
		expect(result.chats[0]).toEqual({
			id: "chat_1",
			agent: "claude",
			title: "Refactor project",
			cwd: "D:/workspace",
			createdAt: 1000,
			updatedAt: 2000,
			status: "running",
			preview: "Follow up with details",
			turnCount: 2,
			pendingApprovalCount: 1,
			sessionId: "sess_1",
		});
		expect(acp.calls).toContainEqual({ method: "listChats", limit: 20 });
	});

	it("derives idle/queued/error statuses and clips long previews", async () => {
		const base = { ...CHAT, approvals: [] };
		const acp = fakeSource({
			async listChats() {
				return [
					{ ...base, id: "chat_idle", turns: [] },
					{ ...base, id: "chat_error", turns: [{ ...CHAT.turns[0]!, id: "t", prompt: "x".repeat(300), status: "error" }] },
					{ ...base, id: "chat_queued", turns: [{ ...CHAT.turns[0]!, id: "t2", status: "queued" }] },
				];
			},
		});
		const result = await new AcpChatService(acp).list(5);
		expect(result.chats.map((chat) => chat.status)).toEqual(["idle", "error", "queued"]);
		expect(result.chats[1]!.preview).toBe(`${"x".repeat(160)}…`);
	});

	it("returns agents, detail and maps a missing chat to 404", async () => {
		const acp = fakeSource();
		const service = new AcpChatService(acp);
		expect((await service.agents()).agents.map((agent) => agent.id)).toEqual(["claude", "codex", "agy"]);
		expect((await service.get("chat_1")).chat).toBe(CHAT);
		await expect(service.get("chat_missing")).rejects.toMatchObject({ status: 404, code: "not_found" });
	});

	it("keeps the live ACP session when magpie's model is already a config option", async () => {
		const acp = fakeSource();
		const magpieCalls: Array<Record<string, unknown>> = [];
		const magpie = {
			supportsAgent: (agent: string) => agent === "claude" || agent === "codex",
			async listModels() {
				return [{ id: "auto/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", provider: "auto" }];
			},
			async getAgentModel(agent: string) {
				magpieCalls.push({ method: "getAgentModel", agent });
				return "auto/deepseek-v4.1-flash";
			},
			async setAgentModel(agent: string, model: string) {
				magpieCalls.push({ method: "setAgentModel", agent, model });
				return model;
			},
		};
		const service = new AcpChatService(acp, magpie);
		const info = await service.magpieAgent("claude");
		expect(info).toEqual({
			supported: true,
			agent: "claude",
			currentModel: "auto/deepseek-v4.1-flash",
			models: [{ id: "auto/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", provider: "auto", free: false }],
		});
		expect((await service.magpieAgent("agy")).supported).toBe(false);

		// Capability table endpoint
		const caps = await service.capabilities();
		expect(caps.agents.map((entry) => entry.agentId)).toEqual(["claude", "codex", "agy"]);
		const agyCap = caps.agents.find((entry) => entry.agentId === "agy")!;
		expect(agyCap.native.supported).toBe(true);
		expect(agyCap.magpie.supported).toBe(false);
		expect(agyCap.magpie.fallback).toBe("none");
		const claudeCap = caps.agents.find((entry) => entry.agentId === "claude")!;
		expect(claudeCap.magpie.supported).toBe(true);
		expect(claudeCap.magpie.fallbackResetsSession).toBe(true);

		const updated = await service.setMagpieModel("chat_1", "auto/deepseek-v4.1-flash");
		expect(updated.chat.configOptions?.find((option) => option.id === "model")?.currentValue).toBe("auto/deepseek-v4.1-flash");
		expect(magpieCalls).toContainEqual({ method: "setAgentModel", agent: "claude", model: "auto/deepseek-v4.1-flash" });
		expect(acp.calls).toContainEqual({
			method: "setChatConfigOption",
			chatId: "chat_1",
			configId: "model",
			value: "auto/deepseek-v4.1-flash",
		});
		expect(acp.calls.some((call) => call.method === "restartChatWorker")).toBe(false);
	});

	it("restarts the ACP worker when the magpie model is not a listed config option", async () => {
		const acp = fakeSource({
			async setChatConfigOption() {
				throw new Error("should not apply an unlisted model in-session");
			},
		});
		const service = new AcpChatService(acp, {
			supportsAgent: (agent: string) => agent === "claude",
			async listModels() {
				return [];
			},
			async getAgentModel() {
				return null;
			},
			async setAgentModel(_agent: string, model: string) {
				return model;
			},
		});
		await service.setMagpieModel("chat_1", "opencode-go/big-pickle");
		expect(acp.calls).toContainEqual({ method: "restartChatWorker", chatId: "chat_1", model: "opencode-go/big-pickle" });
		expect(acp.calls.some((call) => call.method === "setChatConfigOption")).toBe(false);
	});

	it("rejects non-native Magpie models for agy according to its capability entry and never runs magpie bind", async () => {
		const agyChat = { ...CHAT, agent: "agy", configOptions: [{ id: "model", name: "Model", type: "select" as const, currentValue: "gemini-4-neon", options: [{ value: "gemini-4-neon", name: "Neon" }] }] };
		const acp = fakeSource({ async getChat() { return agyChat; } });
		let bound = 0;
		const service = new AcpChatService(acp, {
			supportsAgent: (agent) => agent === "agy" || agent === "claude",
			async listModels() { return []; },
			async getAgentModel() { return null; },
			async setAgentModel(_agent, model) { bound += 1; return model; },
		});
		await expect(service.setMagpieModel("chat_1", "opencode-go/hy4-flash-free")).rejects.toMatchObject({ status: 400 });
		expect(bound).toBe(0);
		expect(acp.calls.some((call) => call.method === "restartChatWorker")).toBe(false);

		// Native model listed in configOptions still switches hot.
		await service.setMagpieModel("chat_1", "gemini-4-neon");
		expect(acp.calls).toContainEqual({ method: "setChatConfigOption", chatId: "chat_1", configId: "model", value: "gemini-4-neon" });
	});

	it("rejects magpie replacement for unsupported agents", async () => {
		const acp = fakeSource();
		const service = new AcpChatService(acp, {
			supportsAgent: () => false,
			async listModels() {
				return [];
			},
			async getAgentModel() {
				return null;
			},
			async setAgentModel(_agent: string, model: string) {
				return model;
			},
		});
		await expect(service.setMagpieModel("chat_1", "auto/deepseek-v4.1-flash")).rejects.toMatchObject({ status: 400 });
	});
});

describe("ACP chat routes", () => {
	const acp = fakeSource();
	const app = express();
	app.use(express.json());
	registerAcpChatRoutes(app, acp);
	const server = createServer(app);
	let baseUrl = "";

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("validates input and forwards create / follow-up / cancel / approval calls", async () => {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

		const agents = await (await fetch(`${baseUrl}/api/acp/agents`)).json();
		expect(agents.agents).toHaveLength(3);

		const capabilities = await (await fetch(`${baseUrl}/api/acp/capabilities`)).json();
		expect(capabilities.agents).toHaveLength(3);
		expect(capabilities.agents.find((entry: { agentId: string }) => entry.agentId === "agy").magpie.supported).toBe(false);

		const agyCapabilities = await (await fetch(`${baseUrl}/api/acp/agents/agy/capabilities`)).json();
		expect(agyCapabilities.agentId).toBe("agy");
		expect(agyCapabilities.magpie.supported).toBe(false);

		const list = await (await fetch(`${baseUrl}/api/acp/chats?limit=9999`)).json();
		expect(list.chats[0].id).toBe("chat_1");
		expect(acp.calls).toContainEqual({ method: "listChats", limit: 500 });

		const detail = await (await fetch(`${baseUrl}/api/acp/chats/chat_1`)).json();
		expect(detail.chat.id).toBe("chat_1");
		const missing = await fetch(`${baseUrl}/api/acp/chats/chat_missing`);
		expect(missing.status).toBe(404);
		expect(await missing.json()).toMatchObject({ error: { code: "not_found" } });

		const invalid = await fetch(`${baseUrl}/api/acp/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ prompt: "hi" }),
		});
		expect(invalid.status).toBe(400);

		const prewarm = await fetch(`${baseUrl}/api/acp/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ agent: "claude" }),
		});
		expect(prewarm.status).toBe(201);
		const prepared = await fetch(`${baseUrl}/api/acp/chats/chat_new/prepare`, { method: "POST" });
		expect(prepared.status).toBe(200);
		expect(acp.calls).toContainEqual({ method: "prepareChat", chatId: "chat_new" });

		const created = await fetch(`${baseUrl}/api/acp/chats`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ agent: "claude", prompt: "Hello", cwd: "D:/workspace" }),
		});
		expect(created.status).toBe(201);
		expect((await created.json()).chat.id).toBe("chat_new");
		expect(acp.calls).toContainEqual({ method: "createChat", input: { agent: "claude", prompt: "Hello", cwd: "D:/workspace" } });

		const turnRes = await fetch(`${baseUrl}/api/acp/chats/chat_1/turns`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ prompt: "Next" }),
		});
		expect(turnRes.status).toBe(200);
		expect(acp.calls).toContainEqual({ method: "sendChatPrompt", chatId: "chat_1", prompt: "Next" });

		await fetch(`${baseUrl}/api/acp/chats/chat_1/cancel`, { method: "POST" });
		expect(acp.calls).toContainEqual({ method: "cancelChat", chatId: "chat_1" });

		const respond = await fetch(`${baseUrl}/api/acp/chats/chat_1/approvals/apr_1/respond`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ optionId: "allow" }),
		});
		expect(respond.status).toBe(200);
		expect(acp.calls).toContainEqual({ method: "respondChatApproval", chatId: "chat_1", approvalId: "apr_1", input: { optionId: "allow" } });

		const badRespond = await fetch(`${baseUrl}/api/acp/chats/chat_1/approvals/apr_1/respond`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ cancel: "yes" }),
		});
		expect(badRespond.status).toBe(400);

		const config = await fetch(`${baseUrl}/api/acp/chats/chat_1/config`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ configId: "model", value: "auto/deepseek-v4.1-flash" }),
		});
		expect(config.status).toBe(200);
		expect(acp.calls).toContainEqual({ method: "setChatConfigOption", chatId: "chat_1", configId: "model", value: "auto/deepseek-v4.1-flash" });

		const badConfig = await fetch(`${baseUrl}/api/acp/chats/chat_1/config`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ configId: "model", value: { nested: true } }),
		});
		expect(badConfig.status).toBe(400);
	});
});
