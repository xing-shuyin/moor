import type { Request, Response } from "express";
import { ZodError } from "zod";
import { PathBoundaryError } from "../modules/workspaces/index.js";
import { describeError, HttpError } from "../infra/errors.js";

/** Extract a single route parameter (Express 5 types params as string | string[]). */
export function param(req: Request, name: string): string {
	const raw = (req.params as Record<string, string | string[] | undefined>)[name];
	return Array.isArray(raw) ? (raw[0] ?? "") : (raw ?? "");
}

/** Wrap a route handler: JSON result on success, uniform `{ error: { code, message } }` on failure. */
export function handle(fn: (req: Request, res: Response) => Promise<unknown> | unknown) {
	return async (req: Request, res: Response): Promise<void> => {
		try {
			const result = await fn(req, res);
			if (!res.headersSent) res.json(result ?? { ok: true });
		} catch (error) {
			const mapped = mapError(error);
			if (!res.headersSent) res.status(mapped.status).json({ error: { code: mapped.code, message: mapped.message, ...(mapped.params ? { params: mapped.params } : {}) } });
		}
	};
}

function mapError(error: unknown): { status: number; code: string; message: string; params?: Record<string, string | number> } {
	if (error instanceof HttpError) return { status: error.status, code: error.code, message: error.message, ...(error.params ? { params: error.params } : {}) };
	if (error instanceof PathBoundaryError) return { status: 400, code: error.code, message: error.message };
	if (error instanceof ZodError) {
		const detail = error.issues.map((i) => `${i.path.join(".") || "body"}: ${i.message}`).join("; ");
		return { status: 400, code: "invalid_input", message: `Invalid request parameters: ${detail}`, params: { detail } };
	}
	if (error && typeof error === "object" && "status" in error && typeof (error as { status?: unknown }).status === "number") {
		const status = (error as { status: number }).status;
		if (status >= 400 && status < 600) {
			return {
				status,
				code: String((error as { code?: unknown }).code ?? "error"),
				message: describeError(error),
			};
		}
	}
	return { status: 500, code: "internal_error", message: describeError(error) };
}
