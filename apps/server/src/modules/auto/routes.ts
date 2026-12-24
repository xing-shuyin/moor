import type { Express } from "express";
import {
	AnswerAutoQuestionInput,
	AutoOutcomeInput,
	ConfirmAutoRunInput,
	CreateAutoRunInput,
	SteerAutoRunInput,
	SuggestAutoGoalInput,
	UpdateAutoCharterInput,
	UpdateAutoHandoverInput,
} from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import type { AutoService } from "./service.js";

export function registerAutoRoutes(app: Express, auto: AutoService): void {
	app.get(
		"/api/auto/runs",
		handle(async (req) => auto.listRuns(typeof req.query.workspaceId === "string" && req.query.workspaceId ? req.query.workspaceId : undefined)),
	);
	app.post(
		"/api/auto/runs",
		handle(async (req) => auto.createRun(CreateAutoRunInput.parse(req.body))),
	);
	app.post(
		"/api/auto/goal-suggestion",
		handle(async (req) => auto.suggestGoal(SuggestAutoGoalInput.parse(req.body))),
	);
	app.get(
		"/api/auto/runs/:id/delivery",
		handle(async (req) => auto.getDelivery(param(req, "id"))),
	);
	app.get(
		"/api/auto/runs/:id/manifest",
		handle(async (req) => auto.getManifest(param(req, "id"))),
	);
	app.post(
		"/api/auto/runs/:id/outcomes",
		handle(async (req) => auto.recordOutcome(param(req, "id"), AutoOutcomeInput.parse(req.body))),
	);
	app.get(
		"/api/auto/runs/:id",
		handle(async (req) => auto.getDetail(param(req, "id"))),
	);
	app.delete(
		"/api/auto/runs/:id",
		handle(async (req) =>
			auto.discard(param(req, "id"), { keepShadow: req.query.keepShadow === "1" || req.query.keepShadow === "true" }),
		),
	);
	app.post(
		"/api/auto/runs/:id/confirm",
		handle(async (req) => auto.confirm(param(req, "id"), ConfirmAutoRunInput.parse(req.body ?? {}))),
	);
	app.patch(
		"/api/auto/runs/:id/charter",
		handle(async (req) => auto.updateCharter(param(req, "id"), UpdateAutoCharterInput.parse(req.body).charter)),
	);
	app.patch(
		"/api/auto/runs/:id/handover",
		handle(async (req) => auto.updateHandover(param(req, "id"), UpdateAutoHandoverInput.parse(req.body).handover)),
	);
	app.post(
		"/api/auto/runs/:id/steer",
		handle(async (req) => auto.steer(param(req, "id"), SteerAutoRunInput.parse(req.body).text)),
	);
	app.post(
		"/api/auto/runs/:id/pause",
		handle(async (req) => auto.pause(param(req, "id"))),
	);
	app.post(
		"/api/auto/runs/:id/resume",
		handle(async (req) => auto.resume(param(req, "id"))),
	);
	app.post(
		"/api/auto/runs/:id/boost-resume",
		handle(async (req) => auto.boostAndResume(param(req, "id"))),
	);
	app.post(
		"/api/auto/runs/:id/apply",
		handle(async (req) => auto.applyRun(param(req, "id"))),
	);
	app.post(
		"/api/auto/runs/:id/undo-apply",
		handle(async (req) => auto.undoApply(param(req, "id"))),
	);
	app.post(
		"/api/auto/runs/:id/push",
		handle(async (req) => auto.pushRun(param(req, "id"))),
	);
	app.post(
		"/api/auto/runs/:id/cancel",
		handle(async (req) => auto.cancel(param(req, "id"))),
	);
	app.post(
		"/api/auto/runs/:id/questions/:qid/answer",
		handle(async (req) =>
			auto.answerQuestion(param(req, "id"), param(req, "qid"), AnswerAutoQuestionInput.parse(req.body ?? {})),
		),
	);
	app.get(
		"/api/auto/runs/:id/sessions/:sid",
		handle(async (req) => auto.getSession(param(req, "id"), param(req, "sid"))),
	);
}
