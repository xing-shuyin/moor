import type { Express } from "express";
import { ReaskInput, StartTurnInput } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import type { ChatRuntime } from "./runtime.js";

export function registerChatRoutes(app: Express, chat: ChatRuntime): void {
	app.post("/api/conversations/:id/turns", handle(async (req) => {
		const input = StartTurnInput.parse(req.body);
		return chat.startTurn(param(req, "id"), input);
	}));

	app.post("/api/conversations/:id/messages/:entryId/reask", handle(async (req) => {
		const input = ReaskInput.parse(req.body ?? {});
		return chat.reaskTurn(param(req, "id"), param(req, "entryId"), input);
	}));

	app.get("/api/conversations/:id/queue", handle(async (req) => chat.getQueue(param(req, "id"))));

	app.post("/api/conversations/:id/continue", handle(async (req) =>
		chat.continueTurn(param(req, "id")),
	));

	app.post("/api/conversations/:id/abort", handle(async (req) => chat.abort(param(req, "id"))));

	app.post("/api/conversations/:id/bash/:callId/cancel", handle(async (req) =>
		chat.cancelBashTool(param(req, "id"), param(req, "callId")),
	));
}
