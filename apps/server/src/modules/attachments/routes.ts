import type { Express } from "express";
import { AttachmentOcrInput } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import { badRequest } from "../../infra/errors.js";
import type { AttachmentsService } from "./service.js";

function queryPath(value: unknown): string {
	if (value === undefined) return "";
	if (typeof value === "string") return value;
	throw badRequest("path must be a string");
}

export function registerAttachmentRoutes(app: Express, attachments: AttachmentsService): void {
	app.get("/api/workspaces/:wid/attachments", handle(async (req) => attachments.list(param(req, "wid"))));

	app.get("/api/workspaces/:wid/attachments/meta", handle(async (req) =>
		attachments.meta(param(req, "wid"), queryPath(req.query.path)),
	));

	// Inline image preview: existing `files/upload` & `.app/uploads/` stay the single upload chain.
	app.get("/api/workspaces/:wid/attachments/raw", handle(async (req, res) => {
		const { data, mimeType, name } = await attachments.raw(param(req, "wid"), queryPath(req.query.path));
		res.setHeader("Content-Type", mimeType);
		res.setHeader("Content-Length", String(data.length));
		res.setHeader("Cache-Control", "private, max-age=60");
		res.setHeader("Content-Disposition", `inline; filename*=UTF-8''${encodeURIComponent(name)}`);
		res.send(data);
	}));

	app.post("/api/workspaces/:wid/attachments/ocr", handle(async (req, res) => {
		const input = AttachmentOcrInput.parse(req.body ?? {});
		const controller = new AbortController();
		res.on("close", () => {
			if (!res.writableEnded) controller.abort();
		});
		return attachments.ocr(param(req, "wid"), input, controller.signal);
	}));
}
