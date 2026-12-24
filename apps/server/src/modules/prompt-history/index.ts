import type { Express } from "express";
import { PromptHistoryAppendInput } from "@app/protocol";
import { handle } from "../../http/handle.js";
import { badRequest } from "../../infra/errors.js";
import type { PromptHistoryService } from "./service.js";

export { PromptHistoryService, PROMPT_HISTORY_MAX } from "./service.js";

function queryWorkspaceId(value: unknown): string | undefined {
	if (value === undefined || value === "") return undefined;
	if (typeof value === "string") return value;
	throw badRequest("workspaceId must be a string");
}

export function registerPromptHistoryRoutes(app: Express, history: PromptHistoryService): void {
	app.get(
		"/api/prompt-history",
		handle(async (req) => history.get(queryWorkspaceId(req.query.workspaceId))),
	);
	app.post(
		"/api/prompt-history",
		handle(async (req) => history.append(PromptHistoryAppendInput.parse(req.body))),
	);
	app.delete(
		"/api/prompt-history",
		handle(async (req) => {
			await history.clear(queryWorkspaceId(req.query.workspaceId));
			return { ok: true };
		}),
	);
}
