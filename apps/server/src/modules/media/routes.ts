import { pipeline } from "node:stream/promises";
import type { Express } from "express";
import { handle, param } from "../../http/handle.js";
import { badRequest } from "../../infra/errors.js";
import type { MediaService } from "./service.js";

function queryPath(value: unknown): string {
	if (value === undefined) return "";
	if (typeof value === "string") return value;
	throw badRequest("path must be a string");
}

/**
 * `GET /api/workspaces/:wid/media?path=` — inline-playable bytes for a workspace file
 * (`<img>` / `<video>` / `<audio>`). Supports `Range` so video/audio can seek.
 */
export function registerMediaRoutes(app: Express, media: MediaService): void {
	app.get("/api/workspaces/:wid/media", handle(async (req, res) => {
		const headOnly = req.method === "HEAD";
		const payload = await media.open(param(req, "wid"), queryPath(req.query.path), req.headers.range, headOnly);

		res.setHeader("Accept-Ranges", "bytes");
		res.setHeader("Content-Type", payload.contentType);
		res.setHeader("Cache-Control", "private, max-age=0, must-revalidate");
		res.setHeader("X-Content-Type-Options", "nosniff");
		if (payload.unsatisfiable) {
			res.status(416);
			res.setHeader("Content-Range", `bytes */${payload.size}`);
			res.end();
			return;
		}
		if (payload.range) {
			res.status(206);
			res.setHeader("Content-Range", `bytes ${payload.range.start}-${payload.range.end}/${payload.size}`);
		}
		res.setHeader("Content-Length", String(payload.bodyLength));
		if (headOnly) {
			res.end();
			return;
		}
		if (payload.stream) {
			const stream = payload.stream;
			res.on("close", () => {
				if (!stream.destroyed) stream.destroy();
			});
			await pipeline(stream, res).catch((error: unknown) => {
				// Client aborts (seeking / closing the tab) are normal; anything else before headers go out is a real error.
				if (!res.headersSent) throw error;
			});
			return;
		}
		res.end(payload.buffer ?? undefined);
	}));
}
