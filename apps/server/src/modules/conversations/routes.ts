import type { Express } from "express";
import { CreateConversationInput, ForkConversationInput, UpdateConversationInput } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import { badRequest } from "../../infra/errors.js";
import type { ConversationsService } from "./service.js";

/** Optional liveness probe (ChatRuntime.isBusy) so the sidebar can show running status for every conversation. */
export interface ConversationRouteDeps {
	readonly isBusy?: (conversationId: string) => boolean;
	readonly wasInterrupted?: (conversationId: string) => boolean;
}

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

export function registerConversationRoutes(app: Express, conversations: ConversationsService, deps: ConversationRouteDeps = {}): void {
	app.get("/api/conversations", handle(async (req, res) => {
		// Always fetch fresh summaries — never serve from browser cache / 304.
		res.setHeader("Cache-Control", "no-store");
		const workspaceId = typeof req.query.workspaceId === "string" && req.query.workspaceId ? req.query.workspaceId : undefined;
		const limit = req.query.limit !== undefined ? parseLimit(req.query.limit, 5) : undefined;
		const excludeArchived = req.query.excludeArchived === "1" || workspaceId !== undefined;
		const list = await conversations.list({
			...(workspaceId ? { workspaceId } : {}),
			...(limit !== undefined ? { limit } : {}),
			...(excludeArchived ? { excludeArchived } : {}),
		});
		if (!deps.isBusy) return list;
		return list.map((c) => ({ ...c, running: deps.isBusy!(c.id) }));
	}));

	app.post("/api/conversations", handle(async (req) => conversations.create(CreateConversationInput.parse(req.body))));

	app.get("/api/conversations/:id", handle(async (req) => {
		const id = param(req, "id");
		const includeEntries = req.query.includeEntries === "1" || req.query.slim !== undefined;
		if (includeEntries) {
			const page = conversations.getDetailPage(id, {
				limit: parseLimit(req.query.limit),
				beforeSeq: parseBeforeSeq(req.query.beforeSeq),
			});
			const payload = page;
			if (!deps.isBusy) return payload;
			return { ...payload, running: deps.isBusy(page.id) };
		}
		const meta = await conversations.require(id);
		const summary = conversations.getDetailPage(id, { limit: 1 });
		const payload = {
			...meta,
			messages: [],
			entries: [],
			preview: summary.preview ?? "",
			messageCount: summary.messageCount ?? 0,
			hasEarlier: false,
			nextBeforeSeq: null,
			totalEntries: summary.totalEntries ?? 0,
			leafId: summary.leafId ?? null,
			stats: summary.stats ?? null,
		};
		if (!deps.isBusy) return payload;
		return { ...payload, running: deps.isBusy(id) };
	}));

	app.get("/api/conversations/:id/entries", handle(async (req) => {
		const id = param(req, "id");
		await conversations.require(id);
		const page = conversations.transcripts.getEntryPage(id, {
			limit: parseLimit(req.query.limit),
			beforeSeq: parseBeforeSeq(req.query.beforeSeq),
		});
		const row = conversations.transcripts.getConversationRow(id);
		return {
			entries: page.entries,
			compactions: page.compactions,
			hasEarlier: page.hasEarlier,
			nextBeforeSeq: page.nextBeforeSeq,
			totalEntries: page.totalEntries,
			leafId: page.leafId,
			messageCount: page.messageCount,
			preview: typeof row?.preview === "string" ? row.preview : "",
			stats: page.stats,
		};
	}));

	app.get("/api/conversations/:id/entries/:entryId/images/:index", handle(async (req, res) => {
		const image = await conversations.getEntryImage(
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
	}));

	// Full-text search over user/assistant message text (SQLite FTS5 trigram, LIKE fallback).
	app.get("/api/search/messages", handle(async (req) => {
		const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
		if (!q) return { query: "", results: [] };
		const workspaceId = typeof req.query.workspaceId === "string" && req.query.workspaceId ? req.query.workspaceId : undefined;
		const conversationId = typeof req.query.conversationId === "string" && req.query.conversationId ? req.query.conversationId : undefined;
		const results = conversations.transcripts.searchMessages({
			query: q,
			...(workspaceId ? { workspaceId } : {}),
			...(conversationId ? { conversationId } : {}),
			limit: parseLimit(req.query.limit, 30),
			beforeSeq: parseBeforeSeq(req.query.beforeSeq),
		});
		return { query: q, results };
	}));

	app.patch("/api/conversations/:id", handle(async (req) =>
		conversations.update(param(req, "id"), UpdateConversationInput.parse(req.body)),
	));

	app.post("/api/conversations/:id/fork", handle(async (req) =>
		conversations.fork(param(req, "id"), ForkConversationInput.parse(req.body ?? {})),
	));

	app.delete("/api/conversations/:id", handle(async (req) => {
		await conversations.remove(param(req, "id"));
		return { ok: true };
	}));
}
