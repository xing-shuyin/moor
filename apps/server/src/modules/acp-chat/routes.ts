import type { Express, Request } from "express";
import { CreateAcpConversationInput } from "@app/protocol";
import { badRequest } from "../../infra/errors.js";
import { handle, param } from "../../http/handle.js";
import { AcpChatService, type AcpChatMagpieBridge, type AcpChatSource } from "./service.js";
import type { SqliteAcpChatStore } from "./store.js";

const CHAT_LIMIT_MAX = 500;

function parseLimit(raw: unknown, fallback = 100): number {
	if (raw === undefined || raw === "") return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value)) return fallback;
	return Math.min(Math.max(Math.floor(value), 1), CHAT_LIMIT_MAX);
}

function parseBeforeSeq(raw: unknown): number | null {
	if (raw === undefined || raw === "") return null;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) throw badRequest("Invalid beforeSeq");
	return Math.floor(value);
}

function bodyObject(req: Request): Record<string, unknown> {
	const body = req.body as unknown;
	if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("request body must be a JSON object");
	return body as Record<string, unknown>;
}

function requiredString(body: Record<string, unknown>, key: string): string {
	const value = body[key];
	if (typeof value !== "string" || !value.trim()) throw badRequest(`missing required field "${key}"`);
	return value;
}

function optionalString(body: Record<string, unknown>, key: string): string | undefined {
	const value = body[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "string") throw badRequest(`field "${key}" must be a string`);
	return value;
}

function optionalBoolean(body: Record<string, unknown>, key: string): boolean | undefined {
	const value = body[key];
	if (value === undefined || value === null) return undefined;
	if (typeof value !== "boolean") throw badRequest(`field "${key}" must be a boolean`);
	return value;
}

/**
 * ACP chat API (create / follow-up / cancel / approvals + paginated turns).
 * `store` is supplied by the server composition root so ACP rows persist into `conversations` (kind='acp').
 */
export function registerAcpChatRoutes(
	app: Express,
	acp: AcpChatSource,
	magpie?: AcpChatMagpieBridge,
	store?: SqliteAcpChatStore,
): void {
	const chat = new AcpChatService(acp, magpie, store);

	app.get(
		"/api/acp/agents",
		handle(async () => chat.agents()),
	);

	app.get(
		"/api/acp/capabilities",
		handle(async () => chat.capabilities()),
	);

	app.get(
		"/api/acp/agents/:agent/capabilities",
		handle(async (req) => chat.agentCapabilities(param(req, "agent"))),
	);

	app.get(
		"/api/acp/agents/:agent/magpie",
		handle(async (req) => chat.magpieAgent(param(req, "agent"))),
	);

	app.get(
		"/api/acp/chats",
		handle(async (req) => chat.list(parseLimit(req.query.limit))),
	);

	app.get(
		"/api/acp/chats/:id",
		handle(async (req) => chat.get(param(req, "id"))),
	);

	app.get(
		"/api/acp/chats/:id/turns",
		handle(async (req) =>
			chat.turnsPage(param(req, "id"), {
				limit: parseLimit(req.query.limit, 20),
				beforeSeq: parseBeforeSeq(req.query.beforeSeq),
			}),
		),
	);

	app.get(
		"/api/acp/chats/:id/summary",
		handle(async (req) => chat.summary(param(req, "id"))),
	);

	app.post(
		"/api/acp/chats",
		handle(async (req, res) => {
			const parsed = CreateAcpConversationInput.parse(bodyObject(req));
			const result = await chat.create({
				agent: parsed.agent,
				...(parsed.cwd !== undefined ? { cwd: parsed.cwd } : {}),
				...(parsed.workspaceId !== undefined ? { workspaceId: parsed.workspaceId } : {}),
				...(parsed.prompt !== undefined ? { prompt: parsed.prompt } : {}),
			});
			res.status(201);
			return result;
		}),
	);

	app.post(
		"/api/acp/chats/:id/prepare",
		handle(async (req) => chat.prepare(param(req, "id"))),
	);

	app.post(
		"/api/acp/chats/:id/turns",
		handle(async (req) => {
			const body = bodyObject(req);
			return chat.sendPrompt(param(req, "id"), requiredString(body, "prompt"));
		}),
	);

	app.post(
		"/api/acp/chats/:id/cancel",
		handle(async (req) => chat.cancel(param(req, "id"))),
	);

	app.post(
		"/api/acp/chats/:id/config",
		handle(async (req) => {
			const body = bodyObject(req);
			const configId = requiredString(body, "configId");
			const value = body.value;
			if (typeof value !== "string" && typeof value !== "boolean") {
				throw badRequest('field "value" must be a string or boolean');
			}
			return chat.setConfigOption(param(req, "id"), configId, value);
		}),
	);

	app.post(
		"/api/acp/chats/:id/magpie-model",
		handle(async (req) => {
			const body = bodyObject(req);
			return chat.setMagpieModel(param(req, "id"), requiredString(body, "model"));
		}),
	);

	app.post(
		"/api/acp/chats/:id/approvals/:approvalId/respond",
		handle(async (req) => {
			const body = bodyObject(req);
			const optionId = optionalString(body, "optionId");
			const cancel = optionalBoolean(body, "cancel");
			return chat.respond(param(req, "id"), param(req, "approvalId"), {
				...(optionId !== undefined ? { optionId } : {}),
				...(cancel !== undefined ? { cancel } : {}),
			});
		}),
	);
}
