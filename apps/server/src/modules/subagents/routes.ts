import type { Express } from "express";
import { SubagentTurnInput, SubagentUpdateInput } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import { badRequest } from "../../infra/errors.js";
import type { SubagentManager } from "./service.js";

function parseImageIndex(raw: string): number {
	const index = Number(raw);
	if (!Number.isInteger(index) || index < 0) throw badRequest("Invalid image index");
	return index;
}

function parseLimit(raw: unknown, fallback = 80): number {
	if (raw === undefined || raw === "") return fallback;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) throw badRequest("Invalid limit");
	return Math.min(500, Math.floor(value));
}

function parseBeforeSeq(raw: unknown): number | null {
	if (raw === undefined || raw === "") return null;
	const value = Number(raw);
	if (!Number.isFinite(value) || value <= 0) throw badRequest("Invalid beforeSeq");
	return Math.floor(value);
}

export function registerSubagentRoutes(app: Express, subagents: SubagentManager): void {
	app.get(
		"/api/conversations/:id/subagents",
		handle(async (req) => subagents.listForConversation(param(req, "id"))),
	);

	// "Delete all subagents" from the parent conversation's context menu.
	app.delete(
		"/api/conversations/:id/subagents",
		handle(async (req) => ({ ok: true, removed: await subagents.removeForConversation(param(req, "id")) })),
	);

	// All runs (nested trees under their owning conversation) — used by the sidebar tree view.
	app.get(
		"/api/subagents",
		handle(async () => subagents.listAll()),
	);

	app.get(
		"/api/subagents/:id",
		handle(async (req) => {
			const page = subagents.getEntryPage(param(req, "id"), {
				limit: parseLimit(req.query.limit),
				beforeSeq: parseBeforeSeq(req.query.beforeSeq),
			});
			return {
				run: page.run,
				entries: page.entries,
				hasEarlier: page.hasEarlier,
				nextBeforeSeq: page.nextBeforeSeq,
				totalEntries: page.totalEntries,
			};
		}),
	);

	app.get(
		"/api/subagents/:id/entries",
		handle(async (req) =>
			subagents.getEntryPage(param(req, "id"), {
				limit: parseLimit(req.query.limit),
				beforeSeq: parseBeforeSeq(req.query.beforeSeq),
			}),
		),
	);

	app.get(
		"/api/subagents/:id/entries/:entryId/images/:index",
		handle(async (req, res) => {
			const image = await subagents.getEntryImage(
				param(req, "id"),
				param(req, "entryId"),
				parseImageIndex(param(req, "index")),
			);
			const etag = `"${image.sha256}"`;
			res.setHeader("ETag", etag);
			res.setHeader("Cache-Control", "private, max-age=31536000, immutable");
			if (req.headers["if-none-match"] === etag) {
				res.status(304).end();
				return;
			}
			res.setHeader("Content-Type", image.mimeType);
			res.send(image.data);
		}),
	);

	app.patch(
		"/api/subagents/:id",
		handle(async (req) => subagents.updateRun(param(req, "id"), SubagentUpdateInput.parse(req.body ?? {}))),
	);

	app.delete(
		"/api/subagents/:id",
		handle(async (req) => subagents.removeRun(param(req, "id"))),
	);

	app.post(
		"/api/subagents/:id/fork",
		handle(async (req) => subagents.forkRun(param(req, "id"))),
	);

	app.post(
		"/api/subagents/:id/cancel",
		handle(async (req) => subagents.cancelById(param(req, "id"))),
	);

	// Continue a finished subagent with a follow-up message (subagents behave like normal conversations).
	app.post(
		"/api/subagents/:id/turns",
		handle(async (req) => subagents.continueRun(param(req, "id"), SubagentTurnInput.parse(req.body ?? {}))),
	);
}
