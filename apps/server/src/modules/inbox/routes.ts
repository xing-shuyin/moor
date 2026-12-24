import type { Express } from "express";
import { handle, param } from "../../http/handle.js";
import type { ChatRuntime } from "../chat/index.js";
import type { InboxService } from "./service.js";

export function registerInboxRoutes(app: Express, inbox: InboxService, chat: ChatRuntime): void {
	app.get(
		"/api/conversations/:id/inbox",
		handle(async (req) => inbox.undelivered(param(req, "id"))),
	);

	app.post(
		"/api/conversations/:id/inbox/deliver",
		handle(async (req) => chat.deliverInboxNow(param(req, "id"))),
	);

	app.get(
		"/api/inbox/counts",
		handle(async () => ({ counts: await inbox.counts() })),
	);
}
