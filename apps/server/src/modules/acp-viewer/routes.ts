import type { Express } from "express";
import { handle, param } from "../../http/handle.js";
import { AcpViewerService, parseViewerLimit, type AcpViewerSource } from "./service.js";

/**
 * Read-only ACP conversation viewer API. Mounted only with the AcpComponent instance:
 * no ChatRuntime, conversation service, engine, WebSocket or event bus is involved.
 */
export function registerAcpViewerRoutes(app: Express, acp: AcpViewerSource): void {
	const viewer = new AcpViewerService(acp);

	app.get(
		"/api/acp/tasks",
		handle(async (req) => viewer.list(parseViewerLimit(req.query.limit))),
	);

	app.get(
		"/api/acp/tasks/:id",
		handle(async (req) => viewer.get(param(req, "id"))),
	);
}
