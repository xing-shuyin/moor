import type { Express } from "express";
import { InteractionRespondInput } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import type { InteractionService } from "./service.js";

export function registerInteractionRoutes(app: Express, interactions: InteractionService): void {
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
