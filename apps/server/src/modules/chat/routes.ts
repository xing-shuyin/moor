import type { Express } from "express";
import { QuestionReanswerInput, ReaskInput, StartTurnInput } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import { badRequest } from "../../infra/errors.js";
import type { ChatRuntime } from "./runtime.js";

export function registerChatRoutes(app: Express, chat: ChatRuntime, isAcpConversation?: (id: string) => boolean): void {
	app.post("/api/conversations/:id/turns", handle(async (req) => {
		if (isAcpConversation?.(param(req, "id"))) throw badRequest("ACP conversations use /api/acp/chats/:id/turns");
		const input = StartTurnInput.parse(req.body);
		return chat.startTurn(param(req, "id"), input);
	}));

	app.post("/api/conversations/:id/messages/:entryId/reask", handle(async (req) => {
		if (isAcpConversation?.(param(req, "id"))) throw badRequest("ACP conversations do not support engine reask");
		const input = ReaskInput.parse(req.body ?? {});
		return chat.reaskTurn(param(req, "id"), param(req, "entryId"), input);
	}));

	app.post("/api/conversations/:id/questions/:callId/reanswer", handle(async (req) => {
		if (isAcpConversation?.(param(req, "id"))) throw badRequest("ACP conversations do not support question reanswer");
		const input = QuestionReanswerInput.parse(req.body ?? {});
		return chat.reanswerQuestion(param(req, "id"), param(req, "callId"), input);
	}));

	app.get("/api/conversations/:id/queue", handle(async (req) => chat.getQueue(param(req, "id"))));

	app.delete("/api/conversations/:id/queue/:itemId", handle(async (req) => {
		if (isAcpConversation?.(param(req, "id"))) throw badRequest("ACP conversations do not support this queue");
		return chat.mutateQueuedMessage(param(req, "id"), param(req, "itemId"), "delete");
	}));

	app.post("/api/conversations/:id/queue/:itemId/withdraw", handle(async (req) => {
		if (isAcpConversation?.(param(req, "id"))) throw badRequest("ACP conversations do not support this queue");
		return chat.mutateQueuedMessage(param(req, "id"), param(req, "itemId"), "withdraw");
	}));

	app.post("/api/conversations/:id/continue", handle(async (req) => {
		if (isAcpConversation?.(param(req, "id"))) throw badRequest("ACP conversations use /api/acp/chats/:id/turns");
		return chat.continueTurn(param(req, "id"));
	}));

	app.post("/api/conversations/:id/abort", handle(async (req) => {
		if (isAcpConversation?.(param(req, "id"))) throw badRequest("ACP conversations use /api/acp/chats/:id/cancel");
		return chat.abort(param(req, "id"));
	}));

	app.post("/api/conversations/:id/bash/:callId/cancel", handle(async (req) =>
		chat.cancelBashTool(param(req, "id"), param(req, "callId")),
	));
}
