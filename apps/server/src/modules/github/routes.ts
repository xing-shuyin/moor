import type { Express } from "express";
import {
	GitHubBranchFromIssueInput,
	GitHubCheckLogInput,
	GitHubCreatePullInput,
	GitHubIssueCommentInput,
	GitHubIssueCreateInput,
	GitHubIssueLabelsInput,
	GitHubIssueStateInput,
	GitHubLoginPollInput,
	GitHubPrCommentInput,
	GitHubPullMergeInput,
	GitHubPullReviewInput,
	GitHubReactionInput,
	GitHubThreadReplyInput,
} from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import { badRequest } from "../../infra/errors.js";
import type { GitHubService } from "./service.js";

function queryString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function queryNumber(value: unknown, fallback: number): number {
	if (typeof value !== "string" || !value.trim()) return fallback;
	const n = Number(value);
	if (!Number.isFinite(n) || n < 0) throw badRequest("Invalid numeric query parameter");
	return Math.floor(n);
}

/** Parse `:number` route params (pull request / issue numbers). */
function numberParam(req: Parameters<typeof param>[0], name = "number"): number {
	const raw = param(req, name);
	if (!/^\d{1,9}$/.test(raw)) throw badRequest("Invalid number");
	const n = Number(raw);
	if (n < 1) throw badRequest("Invalid number");
	return n;
}

export function registerGitHubRoutes(app: Express, github: GitHubService): void {
	app.get("/api/workspaces/:wid/github/status", handle(async (req) => github.status(param(req, "wid"), { refresh: req.query.refresh === "1" })));

	// Device-flow login ("一键登录 GitHub"): start returns the one-time code, poll installs the token.
	app.post("/api/workspaces/:wid/github/login/start", handle(async (req) => github.startLogin(param(req, "wid"))));
	app.post("/api/workspaces/:wid/github/login/poll", handle(async (req) => {
		const input = GitHubLoginPollInput.parse(req.body ?? {});
		return github.pollLogin(param(req, "wid"), input.sessionId);
	}));

	// Pull requests -----------------------------------------------------
	app.get("/api/workspaces/:wid/github/pulls", handle(async (req) => {
		const state = queryString(req.query.state);
		return github.listPulls(param(req, "wid"), {
			...(state === "open" || state === "closed" || state === "merged" || state === "all" ? { state } : {}),
			head: queryString(req.query.head),
			search: queryString(req.query.q),
			limit: queryNumber(req.query.limit, 20),
		});
	}));

	app.get("/api/workspaces/:wid/github/pull-for-branch", handle(async (req) => {
		const branch = queryString(req.query.branch);
		if (!branch) throw badRequest("branch is required");
		// Wrapped in an object: `handle()` swaps a bare `null` result for `{ ok: true }`.
		return { pull: await github.pullForBranch(param(req, "wid"), branch) };
	}));

	app.get("/api/workspaces/:wid/github/pulls/:number", handle(async (req) =>
		github.pull(param(req, "wid"), numberParam(req)),
	));

	app.post("/api/workspaces/:wid/github/pulls", handle(async (req) => {
		const input = GitHubCreatePullInput.parse(req.body);
		return github.createPull(param(req, "wid"), input);
	}));

	app.post("/api/workspaces/:wid/github/pulls/:number/close", handle(async (req) =>
		github.closePull(param(req, "wid"), numberParam(req)),
	));

	app.post("/api/workspaces/:wid/github/pulls/:number/reopen", handle(async (req) =>
		github.reopenPull(param(req, "wid"), numberParam(req)),
	));

	app.post("/api/workspaces/:wid/github/pulls/:number/ready", handle(async (req) =>
		github.markPullReady(param(req, "wid"), numberParam(req)),
	));

	app.post("/api/workspaces/:wid/github/pulls/:number/merge", handle(async (req) => {
		const input = GitHubPullMergeInput.parse({ ...(req.body ?? {}), number: numberParam(req) });
		return github.mergePull(param(req, "wid"), input);
	}));

	app.post("/api/workspaces/:wid/github/pulls/:number/auto-merge/disable", handle(async (req) =>
		github.disableAutoMerge(param(req, "wid"), numberParam(req)),
	));

	app.post("/api/workspaces/:wid/github/pulls/:number/review", handle(async (req) => {
		const input = GitHubPullReviewInput.parse({ ...(req.body ?? {}), number: numberParam(req) });
		return github.submitReview(param(req, "wid"), input);
	}));

	app.post("/api/workspaces/:wid/github/pulls/:number/comments", handle(async (req) => {
		const input = GitHubPrCommentInput.parse({ ...(req.body ?? {}), number: numberParam(req) });
		return github.commentPull(param(req, "wid"), input.number, input.body);
	}));

	app.post("/api/workspaces/:wid/github/pulls/:number/replies", handle(async (req) => {
		const input = GitHubThreadReplyInput.parse({ ...(req.body ?? {}), number: numberParam(req) });
		return github.replyThread(param(req, "wid"), input.number, input.commentId, input.body);
	}));

	app.post("/api/workspaces/:wid/github/reactions", handle(async (req) => {
		const input = GitHubReactionInput.parse(req.body);
		return github.setReaction(param(req, "wid"), input.subjectId, input.content, Boolean(input.remove));
	}));

	app.get("/api/workspaces/:wid/github/pulls/:number/diff", handle(async (req) =>
		github.pullDiff(param(req, "wid"), numberParam(req)),
	));

	app.get("/api/workspaces/:wid/github/pulls/:number/checks", handle(async (req) =>
		github.listChecks(param(req, "wid"), numberParam(req)),
	));

	app.post("/api/workspaces/:wid/github/checks/log", handle(async (req) => {
		const input = GitHubCheckLogInput.parse(req.body);
		return github.checkLog(param(req, "wid"), input.link);
	}));

	// Issues ------------------------------------------------------------
	app.get("/api/workspaces/:wid/github/issues", handle(async (req) => {
		const state = queryString(req.query.state);
		return github.listIssues(param(req, "wid"), {
			...(state === "open" || state === "closed" || state === "all" ? { state } : {}),
			search: queryString(req.query.q),
			limit: queryNumber(req.query.limit, 20),
		});
	}));

	app.post("/api/workspaces/:wid/github/issues", handle(async (req) => {
		const input = GitHubIssueCreateInput.parse(req.body);
		return github.createIssue(param(req, "wid"), input);
	}));

	app.get("/api/workspaces/:wid/github/issues/:number", handle(async (req) =>
		github.issue(param(req, "wid"), numberParam(req)),
	));

	app.post("/api/workspaces/:wid/github/issues/:number/comments", handle(async (req) => {
		const input = GitHubIssueCommentInput.parse({ ...(req.body ?? {}), number: numberParam(req) });
		return github.commentIssue(param(req, "wid"), input.number, input.body);
	}));

	app.post("/api/workspaces/:wid/github/issues/:number/state", handle(async (req) => {
		const input = GitHubIssueStateInput.parse({ ...(req.body ?? {}), number: numberParam(req) });
		return github.setIssueState(param(req, "wid"), input.number, input.state);
	}));

	app.post("/api/workspaces/:wid/github/issues/:number/labels", handle(async (req) => {
		const input = GitHubIssueLabelsInput.parse({ ...(req.body ?? {}), number: numberParam(req) });
		return github.editIssueLabels(param(req, "wid"), input);
	}));

	app.post("/api/workspaces/:wid/github/issues/:number/branch", handle(async (req) => {
		const input = GitHubBranchFromIssueInput.parse({ ...(req.body ?? {}), number: numberParam(req) });
		return github.branchFromIssue(param(req, "wid"), input);
	}));
}
