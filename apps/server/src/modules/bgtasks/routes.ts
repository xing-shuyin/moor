import type { Express } from "express";
import type { BgTasksView } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import { notFound } from "../../infra/errors.js";
import type { BgTaskService } from "./service.js";

/** Host routes for the top-bar 后台任务 modal: list every background task across workspaces. */
export function registerBgTaskRoutes(app: Express, bgTasks: BgTaskService): void {
	app.get("/api/bg-tasks", handle(async (): Promise<BgTasksView> => ({ tasks: await bgTasks.listAll() })));

	app.get("/api/bg-tasks/:id/output", handle(async (req) => {
		const lines = Number(req.query.lines ?? 200);
		const out = await bgTasks.outputAny(param(req, "id"), Number.isFinite(lines) ? lines : 200);
		if (!out) throw notFound("Background task");
		return out;
	}));

	app.post("/api/bg-tasks/:id/stop", handle(async (req) => {
		const res = await bgTasks.stopAny(param(req, "id"));
		if (!res.ok) throw notFound(res.error ?? "Background task");
		return { ok: true };
	}));

	app.post("/api/bg-tasks/clear", handle(async () => {
		bgTasks.clearFinished();
		return { ok: true };
	}));
}
