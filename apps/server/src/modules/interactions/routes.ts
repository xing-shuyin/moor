import type { Express } from "express";
import { InteractionRespondInput } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import type { InteractionService } from "./service.js";

export function registerInteractionRoutes(app: Express, interactions: InteractionService): void {
	// Every pending interaction across all conversations (global popup mode catch-up on load/reconnect).
	app.get(
		"/api/interactions/pending",
		handle(async () => interactions.listPending()),
	);

	app.get(
		"/api/conversations/:id/pending-interaction",
		handle(async (req) => interactions.pendingFor(param(req, "id"))),
	);

	app.post(
		"/api/interactions/:id/respond",
		handle(async (req) => {
			const input = InteractionRespondInput.parse(req.body ?? {});
			return { ok: true, interaction: interactions.respond(param(req, "id"), input) };
		}),
	);
}
