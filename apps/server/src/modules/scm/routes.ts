import type { Express } from "express";
import {
	ScmBranchDeleteInput,
	ScmBranchInput,
	ScmBranchRenameInput,
	ScmCommitInput,
	ScmCommitRefInput,
	ScmDiscardInput,
	ScmHunkActionInput,
	ScmPathsInput,
	ScmPullInput,
	ScmResolveInput,
	ScmStashPushInput,
	ScmStashRefInput,
	ScmSyncInput,
} from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import { badRequest } from "../../infra/errors.js";
import type { ScmService } from "./service.js";

function queryString(value: unknown, name: string): string {
	if (typeof value === "string") return value;
	if (value === undefined) throw badRequest(`${name} is required`);
	throw badRequest(`${name} must be a string`);
}

function queryNumber(value: unknown, fallback: number): number {
	if (typeof value !== "string" || !value.trim()) return fallback;
	const n = Number(value);
	if (!Number.isFinite(n) || n < 0) throw badRequest("Invalid numeric query parameter");
	return Math.floor(n);
}

export function registerScmRoutes(app: Express, scm: ScmService): void {
	app.get("/api/workspaces/:wid/scm/status", handle(async (req) => scm.status(param(req, "wid"))));

	app.post("/api/workspaces/:wid/scm/init", handle(async (req) => scm.init(param(req, "wid"))));

	app.get("/api/workspaces/:wid/scm/diff", handle(async (req) =>
		scm.diff(param(req, "wid"), queryString(req.query.path, "path"), req.query.staged === "1", {
			context: typeof req.query.context === "string" && req.query.context.trim() ? queryNumber(req.query.context, 3) : undefined,
			ignoreWhitespace: req.query.ignoreWhitespace === "1",
		}),
	));

	app.get("/api/workspaces/:wid/scm/show", handle(async (req) =>
		scm.showCommit(param(req, "wid"), queryString(req.query.hash, "hash")),
	));

	app.get("/api/workspaces/:wid/scm/commit", handle(async (req) =>
		scm.commitDetail(
			param(req, "wid"),
			queryString(req.query.hash, "hash"),
			typeof req.query.path === "string" && req.query.path ? req.query.path : undefined,
		),
	));

	app.get("/api/workspaces/:wid/scm/commit/file", handle(async (req) =>
		scm.commitFileDiff(
			param(req, "wid"),
			queryString(req.query.hash, "hash"),
			queryString(req.query.path, "path"),
		),
	));

	app.post("/api/workspaces/:wid/scm/stage", handle(async (req) => {
		const input = ScmPathsInput.parse(req.body ?? {});
		return scm.stage(param(req, "wid"), input.paths);
	}));

	app.post("/api/workspaces/:wid/scm/unstage", handle(async (req) => {
		const input = ScmPathsInput.parse(req.body ?? {});
		return scm.unstage(param(req, "wid"), input.paths);
	}));

	app.post("/api/workspaces/:wid/scm/discard", handle(async (req) => {
		const input = ScmDiscardInput.parse(req.body ?? {});
		return scm.discard(param(req, "wid"), input.paths ?? []);
	}));

	app.post("/api/workspaces/:wid/scm/commit", handle(async (req) => {
		const input = ScmCommitInput.parse(req.body);
		return scm.commit(param(req, "wid"), input.message, { amend: input.amend });
	}));

	app.post("/api/workspaces/:wid/scm/undo-commit", handle(async (req) => scm.undoLastCommit(param(req, "wid"))));

	app.post("/api/workspaces/:wid/scm/revert", handle(async (req) => {
		const input = ScmCommitRefInput.parse(req.body);
		return scm.revert(param(req, "wid"), input.hash);
	}));

	app.post("/api/workspaces/:wid/scm/cherry-pick", handle(async (req) => {
		const input = ScmCommitRefInput.parse(req.body);
		return scm.cherryPick(param(req, "wid"), input.hash);
	}));

	app.get("/api/workspaces/:wid/scm/log", handle(async (req) =>
		scm.log(param(req, "wid"), {
			limit: queryNumber(req.query.limit, 30),
			skip: queryNumber(req.query.skip, 0),
			query: typeof req.query.q === "string" ? req.query.q : undefined,
			path: typeof req.query.path === "string" && req.query.path ? req.query.path : undefined,
		}),
	));

	app.get("/api/workspaces/:wid/scm/branches", handle(async (req) => scm.branches(param(req, "wid"))));

	app.get("/api/workspaces/:wid/scm/branch-info", handle(async (req) => scm.branchInfo(param(req, "wid"))));

	app.post("/api/workspaces/:wid/scm/branch/delete", handle(async (req) => {
		const input = ScmBranchDeleteInput.parse(req.body);
		return scm.deleteBranch(param(req, "wid"), input.branch, input.force);
	}));

	app.post("/api/workspaces/:wid/scm/branch/rename", handle(async (req) => {
		const input = ScmBranchRenameInput.parse(req.body);
		return scm.renameBranch(param(req, "wid"), input.from, input.to);
	}));

	app.post("/api/workspaces/:wid/scm/checkout", handle(async (req) => {
		const input = ScmBranchInput.parse(req.body);
		return scm.checkout(param(req, "wid"), input.branch);
	}));

	app.post("/api/workspaces/:wid/scm/branch", handle(async (req) => {
		const input = ScmBranchInput.parse(req.body);
		return scm.createBranch(param(req, "wid"), input.branch);
	}));

	app.post("/api/workspaces/:wid/scm/fetch", handle(async (req) => {
		const input = ScmSyncInput.parse(req.body ?? {});
		return scm.fetch(param(req, "wid"), input.remote);
	}));

	app.post("/api/workspaces/:wid/scm/pull", handle(async (req) => {
		const input = ScmPullInput.parse(req.body ?? {});
		return scm.pull(param(req, "wid"), { rebase: input.rebase });
	}));

	app.post("/api/workspaces/:wid/scm/push", handle(async (req) => {
		const input = ScmSyncInput.parse(req.body ?? {});
		return scm.push(param(req, "wid"), input);
	}));

	app.get("/api/workspaces/:wid/scm/remote-branches", handle(async (req) => scm.remoteBranches(param(req, "wid"))));

	app.post("/api/workspaces/:wid/scm/checkout-remote", handle(async (req) => {
		const input = ScmBranchInput.parse(req.body);
		return scm.checkoutRemote(param(req, "wid"), input.branch);
	}));

	app.get("/api/workspaces/:wid/scm/stash", handle(async (req) => scm.stashList(param(req, "wid"))));

	app.post("/api/workspaces/:wid/scm/stash", handle(async (req) => {
		const input = ScmStashPushInput.parse(req.body ?? {});
		return scm.stashPush(param(req, "wid"), input);
	}));

	app.post("/api/workspaces/:wid/scm/stash/pop", handle(async (req) => {
		const input = ScmStashRefInput.parse(req.body);
		return scm.stashAction(param(req, "wid"), "pop", input.ref);
	}));

	app.post("/api/workspaces/:wid/scm/stash/apply", handle(async (req) => {
		const input = ScmStashRefInput.parse(req.body);
		return scm.stashAction(param(req, "wid"), "apply", input.ref);
	}));

	app.post("/api/workspaces/:wid/scm/stash/drop", handle(async (req) => {
		const input = ScmStashRefInput.parse(req.body);
		return scm.stashAction(param(req, "wid"), "drop", input.ref);
	}));

	app.get("/api/workspaces/:wid/scm/stash/show", handle(async (req) => {
		const ref = queryString(req.query.ref, "ref");
		ScmStashRefInput.parse({ ref });
		return scm.stashShow(param(req, "wid"), ref);
	}));

	app.post("/api/workspaces/:wid/scm/hunk", handle(async (req) => {
		const input = ScmHunkActionInput.parse(req.body);
		return scm.applyHunk(param(req, "wid"), input);
	}));

	app.post("/api/workspaces/:wid/scm/merge", handle(async (req) => {
		const input = ScmBranchInput.parse(req.body);
		return scm.merge(param(req, "wid"), input.branch);
	}));

	app.post("/api/workspaces/:wid/scm/merge/abort", handle(async (req) => scm.mergeAbort(param(req, "wid"))));

	app.post("/api/workspaces/:wid/scm/rebase", handle(async (req) => {
		const input = ScmBranchInput.parse(req.body);
		return scm.rebase(param(req, "wid"), input.branch);
	}));

	app.post("/api/workspaces/:wid/scm/rebase/continue", handle(async (req) => scm.rebaseContinue(param(req, "wid"))));
	app.post("/api/workspaces/:wid/scm/rebase/abort", handle(async (req) => scm.rebaseAbort(param(req, "wid"))));
	app.post("/api/workspaces/:wid/scm/rebase/skip", handle(async (req) => scm.rebaseSkip(param(req, "wid"))));

	app.post("/api/workspaces/:wid/scm/op/continue", handle(async (req) => scm.continueOperation(param(req, "wid"))));
	app.post("/api/workspaces/:wid/scm/op/skip", handle(async (req) => scm.skipOperation(param(req, "wid"))));
	app.post("/api/workspaces/:wid/scm/op/abort", handle(async (req) => scm.abortOperation(param(req, "wid"))));

	app.post("/api/workspaces/:wid/scm/resolve", handle(async (req) => {
		const input = ScmResolveInput.parse(req.body);
		return scm.resolveConflict(param(req, "wid"), input.path, input.resolution);
	}));
}
