import type { Express } from "express";
import { ScheduleInput } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import type { SchedulesService } from "./service.js";

export function registerScheduleRoutes(app: Express, schedules: SchedulesService): void {
	app.get("/api/schedules", handle(async () => schedules.list()));

	app.post("/api/schedules", handle(async (req) => schedules.create(ScheduleInput.parse(req.body))));

	app.patch("/api/schedules/:id", handle(async (req) =>
		schedules.update(param(req, "id"), ScheduleInput.partial().parse(req.body)),
	));

	app.delete("/api/schedules/:id", handle(async (req) => {
		await schedules.remove(param(req, "id"));
		return { ok: true };
	}));

	app.post("/api/schedules/:id/run", handle(async (req) => schedules.runNow(param(req, "id"))));

	app.get("/api/schedules/:id/runs", handle(async (req) => {
		const limit = Number(req.query.limit) || 30;
		return schedules.listRuns(param(req, "id"), limit);
	}));

	app.get("/api/schedule-runs", handle(async (req) => {
		const limit = Number(req.query.limit) || 30;
		const scheduleId = typeof req.query.scheduleId === "string" ? req.query.scheduleId : undefined;
		return schedules.listRuns(scheduleId, limit);
	}));
}
