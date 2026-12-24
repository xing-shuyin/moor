import type { Express } from "express";
import { ScmBranchInput, ScmCommitInput, ScmPathsInput } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import { badRequest } from "../../infra/errors.js";
import type { ScmService } from "./service.js";

function queryString(value: unknown, name: string): string {
	if (typeof value === "string") return value;
	if (value === undefined) throw badRequest(`${name} is required`);
	throw badRequest(`${name} must be a string`);
}

export function registerScmRoutes(app: Express, scm: ScmService): void {
	app.get("/api/workspaces/:wid/scm/status", handle(async (req) => scm.status(param(req, "wid"))));

	app.get("/api/workspaces/:wid/scm/diff", handle(async (req) =>
		scm.diff(param(req, "wid"), queryString(req.query.path, "path"), req.query.staged === "1"),
	));

	app.get("/api/workspaces/:wid/scm/show", handle(async (req) =>
		scm.showCommit(param(req, "wid"), queryString(req.query.hash, "hash")),
	));

	app.post("/api/workspaces/:wid/scm/stage", handle(async (req) => {
		const input = ScmPathsInput.parse(req.body ?? {});
		return scm.stage(param(req, "wid"), input.paths);
	}));

	app.post("/api/workspaces/:wid/scm/unstage", handle(async (req) => {
		const input = ScmPathsInput.parse(req.body ?? {});
		return scm.unstage(param(req, "wid"), input.paths);
	}));

	app.post("/api/workspaces/:wid/scm/commit", handle(async (req) => {
		const input = ScmCommitInput.parse(req.body);
		return scm.commit(param(req, "wid"), input.message);
	}));

	app.get("/api/workspaces/:wid/scm/log", handle(async (req) => scm.log(param(req, "wid"))));

	app.get("/api/workspaces/:wid/scm/branches", handle(async (req) => scm.branches(param(req, "wid"))));

	app.post("/api/workspaces/:wid/scm/checkout", handle(async (req) => {
		const input = ScmBranchInput.parse(req.body);
		return scm.checkout(param(req, "wid"), input.branch);
	}));

	app.post("/api/workspaces/:wid/scm/branch", handle(async (req) => {
		const input = ScmBranchInput.parse(req.body);
		return scm.createBranch(param(req, "wid"), input.branch);
	}));
}
