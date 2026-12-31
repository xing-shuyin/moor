import { describe, expect, it, vi } from "vitest";
import type { ExecutionBackend } from "@app/engine";
import type { WorkspaceService } from "../workspaces/index.js";
import {
	describeGhFailure,
	GitHubService,
	mapChecksCli,
	mapIssueComments,
	mapIssueDetail,
	mapIssueSummary,
	mapPullDetail,
	mapPullSummary,
	mapRepoInfo,
	mapReviewThreads,
	mapRollupChecks,
	ghInstallCommand,
	normalizeCheckBucket,
	parseHostPlatform,
	parseActionsUrl,
	parseGhJson,
	parseGitRemote,
	slugifyBranchName,
	summarizeChecks,
} from "./service.js";

describe("parseGitRemote", () => {
	it("parses https, ssh and scp-like GitHub remotes", () => {
		expect(parseGitRemote("https://github.com/acme/demo.git")).toMatchObject({
			host: "github.com",
			owner: "acme",
			name: "demo",
			nameWithOwner: "acme/demo",
			isGitHub: true,
		});
		expect(parseGitRemote("git@github.com:acme/demo.git")).toMatchObject({ nameWithOwner: "acme/demo", isGitHub: true });
		expect(parseGitRemote("ssh://git@github.com/acme/demo")).toMatchObject({ host: "github.com", nameWithOwner: "acme/demo" });
		expect(parseGitRemote("https://gitlab.com/acme/demo.git")).toMatchObject({ host: "gitlab.com", isGitHub: false });
	});

	it("rejects local paths and incomplete remotes", () => {
		expect(parseGitRemote("/tmp/bare.git")).toBeNull();
		expect(parseGitRemote("https://github.com/only-owner")).toBeNull();
		expect(parseGitRemote("")).toBeNull();
	});
});

describe("check mapping", () => {
	it("normalizes buckets from conclusions and states", () => {
		expect(normalizeCheckBucket("COMPLETED", "SUCCESS")).toBe("pass");
		expect(normalizeCheckBucket("COMPLETED", "SKIPPED")).toBe("skipping");
		expect(normalizeCheckBucket("COMPLETED", "CANCELLED")).toBe("cancel");
		expect(normalizeCheckBucket("COMPLETED", "FAILURE")).toBe("fail");
		expect(normalizeCheckBucket("IN_PROGRESS")).toBe("pending");
		expect(normalizeCheckBucket("FAILURE")).toBe("fail");
	});

	it("summarizes rollup entries and CLI rows", () => {
		const checks = mapRollupChecks([
			{ __typename: "CheckRun", name: "build", workflowName: "CI", status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: "https://github.com/acme/demo/actions/runs/11/job/22" },
			{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "FAILURE", detailsUrl: "https://github.com/acme/demo/actions/runs/11/job/33" },
			{ __typename: "StatusContext", context: "lint", state: "PENDING", targetUrl: "https://ci.example.com/1" },
		]);
		expect(checks.map((c) => c.bucket)).toEqual(["pass", "fail", "pending"]);
		expect(checks[0]).toMatchObject({ name: "build", workflow: "CI", link: "https://github.com/acme/demo/actions/runs/11/job/22" });
		expect(summarizeChecks(checks)).toEqual({ passed: 1, failed: 1, pending: 1, skipped: 0, total: 3, bucket: "fail" });
		expect(summarizeChecks([])).toEqual({ passed: 0, failed: 0, pending: 0, skipped: 0, total: 0, bucket: "none" });
		expect(summarizeChecks(checks.slice(0, 1)).bucket).toBe("pass");
		expect(summarizeChecks(checks.slice(2)).bucket).toBe("pending");

		const cli = mapChecksCli([{ name: "build", state: "SUCCESS", bucket: "pass", link: "https://x", workflow: "CI" }]);
		expect(cli[0]).toMatchObject({ name: "build", bucket: "pass", workflow: "CI" });
	});

	it("parses Actions run/job ids from details URLs", () => {
		expect(parseActionsUrl("https://github.com/acme/demo/actions/runs/777/job/888")).toEqual({ runId: "777", jobId: "888" });
		expect(parseActionsUrl("https://github.com/acme/demo/actions/runs/777")).toEqual({ runId: "777" });
		expect(parseActionsUrl("https://circleci.com/gh/acme/demo/1")).toEqual({});
		expect(parseActionsUrl(undefined)).toEqual({});
	});
});

describe("pull / issue mapping", () => {
	const prJson = {
		id: "PR_kwDO123",
		number: 42,
		title: "Add git panel",
		state: "OPEN",
		isDraft: true,
		url: "https://github.com/acme/demo/pull/42",
		body: "body text",
		headRefName: "feature/git",
		headRefOid: "abc123",
		baseRefName: "main",
		author: { login: "octocat" },
		createdAt: "2026-12-01T00:00:00Z",
		updatedAt: "2026-12-02T00:00:00Z",
		reviewDecision: "REVIEW_REQUIRED",
		mergeable: "MERGEABLE",
		mergeStateStatus: "CLEAN",
		additions: 10,
		deletions: 2,
		changedFiles: 1,
		labels: [{ name: "enhancement" }],
		reviews: [
			{ author: { login: "reviewer" }, state: "CHANGES_REQUESTED", body: "fix typo", submittedAt: "2026-12-03T00:00:00Z" },
			{ author: { login: "octocat" }, state: "COMMENTED", body: "done", submittedAt: "2026-12-04T00:00:00Z" },
		],
		files: [{ path: "src/a.ts", changeType: "ADDED" }, { path: "src/b.ts", changeType: "MODIFIED" }],
		statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
		autoMergeRequest: { mergeMethod: "SQUASH" },
		commits: [{ oid: "a" }, { oid: "b" }],
	};

	it("maps list rows and detail rows", () => {
		const summary = mapPullSummary(prJson);
		expect(summary).toMatchObject({ number: 42, state: "OPEN", isDraft: true, headRefName: "feature/git", author: "octocat" });
		expect(summary.checks).toMatchObject({ passed: 1, total: 1, bucket: "pass" });

		const detail = mapPullDetail(prJson, {
			login: "octocat",
			threads: [],
			comments: [],
			repo: {
				nameWithOwner: "acme/demo",
				owner: "acme",
				name: "demo",
				url: "https://github.com/acme/demo",
				defaultBranch: "main",
				mergeCommitAllowed: true,
				squashMergeAllowed: true,
				rebaseMergeAllowed: false,
				autoMergeAllowed: true,
			},
		});
		expect(detail).toMatchObject({
			commitsCount: 2,
			viewerDidAuthor: true,
			viewerReview: "COMMENTED",
			labels: ["enhancement"],
			autoMerge: { enabled: true, method: "SQUASH" },
			autoMergeAllowed: true,
			mergeMethods: ["merge", "squash"],
		});
		expect(detail.files).toEqual([
			{ path: "src/a.ts", status: "A" },
			{ path: "src/b.ts", status: "M" },
		]);
		expect(detail.reviews[0]).toMatchObject({ author: "reviewer", state: "CHANGES_REQUESTED" });
		expect(mapPullSummary({ ...prJson, state: "MERGED" }).state).toBe("MERGED");
	});

	it("maps GraphQL comment threads and issue comments", () => {
		const payload = {
			data: {
				repository: {
					pullRequest: {
						comments: {
							nodes: [
								{
									id: "IC_1",
									databaseId: 5,
									author: { login: "alice", avatarUrl: "https://a" },
									body: "looks good",
									createdAt: "2026-12-01T10:00:00Z",
									url: "https://github.com/acme/demo/pull/42#issuecomment-5",
									reactionGroups: [
										{ content: "THUMBS_UP", viewerHasReacted: true, reactors: { totalCount: 2 } },
										{ content: "HEART", viewerHasReacted: false, reactors: { totalCount: 0 } },
									],
								},
							],
						},
						reviewThreads: {
							nodes: [
								{
									id: "PRRT_1",
									isResolved: false,
									isOutdated: true,
									path: "src/a.ts",
									line: 12,
									comments: {
										nodes: [
											{ id: "PRRC_1", databaseId: 9, author: { login: "bob" }, body: "nit", createdAt: "2026-12-01T11:00:00Z", reactionGroups: [] },
										],
									},
								},
							],
						},
					},
				},
			},
		};
		const mapped = mapReviewThreads(payload);
		expect(mapped.comments).toHaveLength(1);
		expect(mapped.comments[0]).toMatchObject({ id: "IC_1", databaseId: 5, author: "alice", body: "looks good" });
		expect(mapped.comments[0]!.reactions).toEqual([{ content: "+1", count: 2, viewerHasReacted: true }]);
		expect(mapped.threads[0]).toMatchObject({ id: "PRRT_1", path: "src/a.ts", line: 12, resolved: false, outdated: true });
		expect(mapped.threads[0]!.comments[0]).toMatchObject({ id: "PRRC_1", databaseId: 9, author: "bob" });

		const issueComments = mapIssueComments({
			data: { repository: { issue: { comments: { nodes: [{ id: "IC_2", author: { login: "carol" }, body: "hi", createdAt: "x" }] } } } },
		});
		expect(issueComments).toHaveLength(1);
		expect(issueComments[0]).toMatchObject({ id: "IC_2", author: "carol", body: "hi" });
		expect(mapIssueComments(null)).toEqual([]);
	});

	it("maps issues and repo info", () => {
		const issue = {
			number: 7,
			title: "Crash on start",
			state: "CLOSED",
			body: "steps",
			author: { login: "alice" },
			labels: [{ name: "bug" }],
			assignees: [{ login: "bob" }],
			createdAt: "a",
			updatedAt: "b",
			url: "https://github.com/acme/demo/issues/7",
			comments: [{}, {}],
		};
		expect(mapIssueSummary(issue)).toMatchObject({ number: 7, state: "CLOSED", labels: ["bug"], assignees: ["bob"], comments: 2 });
		expect(mapIssueDetail(issue, []).body).toBe("steps");

		const repo = mapRepoInfo({
			data: {
				repository: {
					nameWithOwner: "acme/demo",
					name: "demo",
					owner: { login: "acme" },
					url: "https://github.com/acme/demo",
					isPrivate: true,
					defaultBranchRef: { name: "main" },
					viewerPermission: "WRITE",
					mergeCommitAllowed: true,
					squashMergeAllowed: false,
					rebaseMergeAllowed: true,
					autoMergeAllowed: false,
					hasIssuesEnabled: true,
				},
			},
		});
		expect(repo).toMatchObject({
			nameWithOwner: "acme/demo",
			owner: "acme",
			defaultBranch: "main",
			squashMergeAllowed: false,
			hasIssuesEnabled: true,
		});
		expect(mapRepoInfo({ data: { repository: null } })).toBeNull();
	});
});

describe("gh helpers", () => {
	it("tolerantly parses JSON even with warning prefixes", () => {
		expect(parseGhJson('{"a":1}')).toEqual({ a: 1 });
		expect(parseGhJson('warning: something\n[{"number":1}]')).toEqual([{ number: 1 }]);
		expect(parseGhJson("not json")).toBeNull();
		expect(parseGhJson("")).toBeNull();
	});

	it("maps gh failures to stable codes", () => {
		expect(describeGhFailure({ code: 127, stdout: "", stderr: "bash: gh: command not found" }, "gh --version").code).toBe("gh_missing");
		expect(describeGhFailure({ code: 1, stdout: "", stderr: "To get started with GitHub CLI, please run: gh auth login" }, "status").code).toBe("gh_not_authed");
		expect(describeGhFailure({ code: 1, stdout: "", stderr: "API rate limit exceeded" }, "pr list").code).toBe("rate_limited");
		expect(describeGhFailure({ code: 1, stdout: "", stderr: "Could not resolve to a PullRequest" }, "pr view").code).toBe("not_found");
		expect(describeGhFailure({ code: 1, stdout: "", stderr: "HTTP 403: Must be a collaborator" }, "merge").code).toBe("forbidden");
		expect(describeGhFailure({ code: 1, stdout: "", stderr: "boom" }, "x")).toEqual({ code: "gh_failed", message: "boom" });
	});

	it("slugifies issue titles into branch-safe names", () => {
		expect(slugifyBranchName("Fix login bug")).toBe("fix-login-bug");
		expect(slugifyBranchName("  Hello, World!! ")).toBe("hello-world");
		expect(slugifyBranchName("修复 登录 问题")).toBe("issue");
		expect(slugifyBranchName("")).toBe("issue");
	});
});

/* ------------------------------------------------------------------ */
/* Service orchestration with a recording fake execution backend        */
/* ------------------------------------------------------------------ */

interface FakeReply {
	exitCode?: number;
	stdout?: string;
	stderr?: string;
}

function makeService(handler: (command: string) => FakeReply): { service: GitHubService; commands: string[] } {
	const commands: string[] = [];
	const backend: ExecutionBackend = {
		kind: "local",
		cwd: "/repo",
		readFile: async () => "",
		writeFile: async () => {},
		listDir: async () => [],
		exec: async (command) => {
			// shellQuote wraps every argument in single quotes; record the bare form so assertions stay readable.
			const bare = command.replace(/'/g, "");
			commands.push(bare);
			const reply = handler(bare);
			return {
				exitCode: reply.exitCode ?? 0,
				stdout: reply.stdout ?? "",
				stderr: reply.stderr ?? "",
				timedOut: false,
				aborted: false,
			};
		},
	};
	const workspaces = { getBackend: async () => backend } as unknown as WorkspaceService;
	return { service: new GitHubService(workspaces), commands };
}

const REPO_GQL =
	'{"data":{"repository":{"nameWithOwner":"acme/demo","name":"demo","owner":{"login":"acme"},"url":"https://github.com/acme/demo","isPrivate":false,"defaultBranchRef":{"name":"main"},"viewerPermission":"WRITE","mergeCommitAllowed":true,"squashMergeAllowed":true,"rebaseMergeAllowed":false,"autoMergeAllowed":true,"hasIssuesEnabled":true}}}';

/** Standard handler covering repo detection + gh auth. */
function baseHandler(extra: (command: string) => FakeReply | null) {
	return (command: string): FakeReply => {
		const specific = extra(command);
		if (specific) return specific;
		if (command.startsWith("git rev-parse --is-inside-work-tree")) return { stdout: "true\n" };
		if (command === "git remote") return { stdout: "origin\n" };
		if (command.startsWith("git remote get-url origin")) return { stdout: "git@github.com:acme/demo.git\n" };
		if (command.includes("gh --version")) return { stdout: "gh version 2.60.0 (2026-01-01)\n" };
		if (command.includes("gh auth status")) return { exitCode: 0, stdout: "Logged in to github.com as octocat\n" };
		if (command.includes("gh api user --jq .login")) return { stdout: "octocat\n" };
		if (command.includes("gh api graphql") && command.includes("repository(owner:$owner")) return { stdout: REPO_GQL };
		return { exitCode: 1, stderr: `unexpected command: ${command}` };
	};
}

describe("GitHubService", () => {
	it("reports connection status, login and repo capabilities", async () => {
		const { service, commands } = makeService(baseHandler(() => null));
		const status = await service.status("w1");
		expect(status).toMatchObject({ available: true, login: "octocat", host: "github.com", remote: "origin" });
		expect(status.ghVersion).toContain("gh version 2.60.0");
		expect(status.repo).toMatchObject({ nameWithOwner: "acme/demo", defaultBranch: "main", autoMergeAllowed: true });
		expect(commands.some((c) => c.includes("GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 NO_COLOR=1 gh api graphql"))).toBe(true);
	});

	it("degrades with stable codes instead of throwing", async () => {
		const missing = makeService(baseHandler((c) => (c.includes("gh --version") ? { exitCode: 127, stderr: "bash: gh: command not found" } : null)));
		expect(await missing.service.status("w1")).toMatchObject({ available: false, code: "gh_missing" });

		const notGithub = makeService((command) => {
			if (command.startsWith("git rev-parse --is-inside-work-tree")) return { stdout: "true\n" };
			if (command === "git remote") return { stdout: "origin\n" };
			if (command.startsWith("git remote get-url origin")) return { stdout: "https://gitlab.com/acme/demo.git\n" };
			return { exitCode: 1, stderr: "unexpected" };
		});
		expect(await notGithub.service.status("w1")).toMatchObject({ available: false, code: "unsupported_host" });

		const notRepo = makeService((command) =>
			command.startsWith("git rev-parse --is-inside-work-tree") ? { exitCode: 128, stderr: "fatal: not a git repository" } : { exitCode: 1 },
		);
		expect(await notRepo.service.status("w1")).toMatchObject({ available: false, code: "no_repo" });
	});

	it("lists pull requests, finds the PR for a branch and parses checks with a non-zero exit code", async () => {
		const prRow = {
			number: 42,
			title: "Add git panel",
			state: "OPEN",
			isDraft: false,
			url: "https://github.com/acme/demo/pull/42",
			headRefName: "feature/git",
			baseRefName: "main",
			author: { login: "octocat" },
			createdAt: "a",
			updatedAt: "b",
			reviewDecision: "APPROVED",
			mergeable: "MERGEABLE",
			statusCheckRollup: [{ name: "ci", status: "COMPLETED", conclusion: "SUCCESS" }],
		};
		const { service, commands } = makeService(
			baseHandler((command) => {
				if (command.includes("gh pr list") && command.includes("--head feature/git")) return { stdout: JSON.stringify([prRow]) };
				if (command.includes("gh pr list") && command.includes("--state open")) return { stdout: "[]" };
				if (command.includes("gh pr checks 42")) {
					return {
						exitCode: 8,
						stdout: JSON.stringify([
							{ name: "ci", state: "FAILURE", bucket: "fail", link: "https://github.com/acme/demo/actions/runs/7/job/8" },
							{ name: "lint", state: "SUCCESS", bucket: "pass" },
						]),
					};
				}
				return null;
			}),
		);
		const pulls = await service.listPulls("w1", { state: "open", head: "feature/git" });
		expect(pulls).toHaveLength(1);
		expect(pulls[0]).toMatchObject({ number: 42, checks: { passed: 1, bucket: "pass" } });
		const forBranch = await service.pullForBranch("w1", "feature/git");
		expect(forBranch?.number).toBe(42);
		expect(commands.some((c) => c.includes("--head feature/git"))).toBe(true);

		const checks = await service.listChecks("w1", 42);
		expect(checks.map((c) => c.bucket)).toEqual(["fail", "pass"]);
	});

	it("creates a pull request, resolves its detail and maps comments/threads", async () => {
		const detailJson = {
			id: "PR_1",
			number: 42,
			title: "Add git panel",
			state: "OPEN",
			isDraft: true,
			url: "https://github.com/acme/demo/pull/42",
			body: "desc",
			headRefName: "feature/git",
			headRefOid: "sha",
			baseRefName: "main",
			author: { login: "octocat" },
			createdAt: "a",
			updatedAt: "b",
			additions: 1,
			deletions: 0,
			changedFiles: 1,
			labels: [],
			reviews: [],
			files: [{ path: "a.ts", changeType: "ADDED" }],
			statusCheckRollup: [],
			commits: [],
		};
		const graph = JSON.stringify({
			data: {
				repository: {
					pullRequest: {
						comments: { nodes: [{ id: "IC_1", author: { login: "bob" }, body: "nice", createdAt: "c" }] },
						reviewThreads: { nodes: [] },
					},
				},
			},
		});
		const { service, commands } = makeService(
			baseHandler((command) => {
				if (command.includes("gh pr create")) return { stdout: "https://github.com/acme/demo/pull/42\n" };
				if (command.includes("gh pr view 42")) return { stdout: JSON.stringify(detailJson) };
				if (command.includes("gh api graphql") && command.includes("reviewThreads")) return { stdout: graph };
				if (command.includes("gh pr list") || command.includes("gh pr view 42 --json id")) return { stdout: "{}" };
				return null;
			}),
		);
		const created = await service.createPull("w1", { base: "main", head: "feature/git", title: "Add git panel", body: "desc", draft: true });
		expect(created.number).toBe(42);
		expect(created.comments).toHaveLength(1);
		expect(created.comments[0]).toMatchObject({ id: "IC_1", author: "bob", body: "nice" });
		const createCmd = commands.find((c) => c.includes("gh pr create")) ?? "";
		expect(createCmd).toContain("--draft");
		expect(createCmd).toContain("--base main");
		expect(commands.some((c) => c.includes("gh pr view 42 --json"))).toBe(true);
	});

	it("sends JSON bodies over stdin (base64) and guards review requirements", async () => {
		const { service, commands } = makeService(
			baseHandler((command) => {
				if (command.includes("base64 -d") && command.includes("/issues/42/comments")) return { stdout: '{"id":1}' };
				if (command.includes("gh pr review 42")) return { stdout: "Reviewed\n" };
				if (command.includes("gh pr close 42")) return { exitCode: 1, stderr: "not logged in to any GitHub hosts" };
				return null;
			}),
		);
		const result = await service.commentPull("w1", 42, "hello from moor");
		expect(result.message).toContain("已评论");
		const pipeCmd = commands.find((c) => c.includes("base64 -d")) ?? "";
		expect(pipeCmd).toContain("--input -");
		const encoded = pipeCmd.match(/printf %s ([A-Za-z0-9+/=]+)/)?.[1] ?? "";
		expect(Buffer.from(encoded, "base64").toString("utf8")).toBe(JSON.stringify({ body: "hello from moor" }));

		await expect(service.submitReview("w1", { number: 42, event: "request_changes", body: "  " })).rejects.toThrow(/评审说明/);
		const review = await service.submitReview("w1", { number: 42, event: "approve", body: "" });
		expect(review.message).toContain("已批准");
		expect(commands.some((c) => c.includes("gh pr review 42 --approve"))).toBe(true);

		await expect(service.closePull("w1", 42)).rejects.toMatchObject({ status: 503 });
	});

	it("loads failed check logs and handles non-Actions checks", async () => {
		const longLog = `${"x".repeat(10)}\nERROR boom\n`;
		const { service, commands } = makeService(
			baseHandler((command) => {
				if (command.includes("gh run view 777 --job 888 --log")) return { stdout: longLog };
				return null;
			}),
		);
		const log = await service.checkLog("w1", "https://github.com/acme/demo/actions/runs/777/job/888");
		expect(log).toMatchObject({ available: true, runId: "777", jobId: "888" });
		expect(log.log).toContain("ERROR boom");
		expect(commands.some((c) => c.includes("gh run view 777 --job 888 --log"))).toBe(true);

		const other = await service.checkLog("w1", "https://circleci.com/gh/acme/demo/1");
		expect(other.available).toBe(false);
		expect(other.message).toContain("不是 GitHub Actions");
	});

	it("lists issues, comments, toggles state and creates a branch from an issue", async () => {
		const issueRow = {
			number: 5,
			title: "Fix login bug",
			state: "OPEN",
			author: { login: "alice" },
			labels: [{ name: "bug" }],
			assignees: [],
			createdAt: "a",
			updatedAt: "b",
			url: "https://github.com/acme/demo/issues/5",
			comments: [],
		};
		const { service, commands } = makeService(
			baseHandler((command) => {
				if (command.includes("gh issue list")) return { stdout: JSON.stringify([issueRow]) };
				if (command.includes("gh issue view 5 --json number,title")) return { stdout: JSON.stringify({ number: 5, title: "Fix login bug" }) };
				if (command.includes("gh issue view 5 --json number,title,state")) return { stdout: JSON.stringify(issueRow) };
				if (command.includes("gh issue close 5")) return { stdout: "Closed\n" };
				if (command.startsWith("git checkout -b issue-5-fix-login-bug")) return { stdout: "Switched to a new branch\n" };
				if (command.includes("gh api graphql") && command.includes("issue(number:$number)")) return { stdout: '{"data":{"repository":{"issue":{"comments":{"nodes":[]}}}}}' };
				return null;
			}),
		);
		const list = await service.listIssues("w1", { state: "open", search: "login" });
		expect(list).toHaveLength(1);
		expect(list[0]).toMatchObject({ number: 5, labels: ["bug"] });
		expect(commands.some((c) => c.includes("--search login"))).toBe(true);

		const detail = await service.issue("w1", 5);
		expect(detail.number).toBe(5);
		expect(detail.commentList).toEqual([]);

		const closed = await service.setIssueState("w1", 5, "closed");
		expect(closed.message).toContain("已关闭");

		const branch = await service.branchFromIssue("w1", { number: 5 });
		expect(branch.message).toContain("issue-5-fix-login-bug");
		expect(commands.some((c) => c.startsWith("git checkout -b issue-5-fix-login-bug"))).toBe(true);
	});

	it("merges with the requested method and disables auto-merge via GraphQL", async () => {
		const { service, commands } = makeService(
			baseHandler((command) => {
				if (command.includes("gh pr merge 42 --squash --auto")) return { stdout: "merged\n" };
				if (command.includes("gh pr view 42 --json id")) return { stdout: JSON.stringify({ id: "PR_1" }) };
				if (command.includes("disablePullRequestAutoMerge")) return { stdout: '{"data":{}}' };
				return null;
			}),
		);
		const merged = await service.mergePull("w1", { number: 42, method: "squash", auto: true, deleteBranch: true });
		expect(merged.message).toContain("自动合并");
		const cmd = commands.find((c) => c.includes("gh pr merge 42")) ?? "";
		expect(cmd).toContain("--squash");
		expect(cmd).toContain("--auto");
		expect(cmd).toContain("--delete-branch");

		const disabled = await service.disableAutoMerge("w1", 42);
		expect(disabled.message).toContain("已取消");
		expect(commands.some((c) => c.includes("disablePullRequestAutoMerge") && c.includes("id=PR_1"))).toBe(true);
	});

	it("rejects unsafe subject ids for reactions", async () => {
		const { service } = makeService(baseHandler(() => null));
		await expect(service.setReaction("w1", "IC_1; rm -rf /", "THUMBS_UP", false)).rejects.toThrow(/无效的评论节点 ID/);
	});
	it("keeps adjacent GraphQL field names separated (regression: 'viewerPermissionmergeCommitAllowed')", async () => {
		const { service, commands } = makeService(baseHandler(() => null));
		await service.status("w1");
		const repoQuery = commands.find((c) => c.includes("gh api graphql") && c.includes("repository(owner:$owner,name:$name)")) ?? "";
		expect(repoQuery).toContain("viewerPermission mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed hasIssuesEnabled");
		expect(repoQuery).not.toContain("viewerPermissionmergeCommitAllowed");
		// camelCase field names are fine; only glued field names (missing separator) are the bug.
		expect(repoQuery).not.toContain("viewerPermissionmerge");
	});

	it("reports the host platform and an install command when gh is missing", async () => {
		const make = (uname: string) =>
			makeService((command) => {
				if (command.includes("gh --version")) return { exitCode: 127, stderr: "bash: gh: command not found" };
				if (command.includes("uname -s")) return { stdout: uname };
				if (command.startsWith("git rev-parse --is-inside-work-tree")) return { stdout: "true\n" };
				if (command === "git remote") return { stdout: "origin\n" };
				if (command.startsWith("git remote get-url origin")) return { stdout: "git@github.com:acme/demo.git\n" };
				return { exitCode: 1, stderr: "unexpected" };
			});
		const win = await make("Windows_NT\r\nMINGW64_NT-10.0\r\n").service.status("w1");
		expect(win).toMatchObject({ available: false, code: "gh_missing", platform: "windows" });
		expect(win.installCommand).toContain("winget install --id GitHub.cli");
		const mac = await make("Darwin\r\n").service.status("w1");
		expect(mac).toMatchObject({ platform: "macos" });
		expect(mac.installCommand).toBe("brew install gh");
		const linux = await make("Linux\r\n").service.status("w1");
		expect(linux).toMatchObject({ platform: "linux" });
		expect(linux.installCommand).toContain("apt install gh");
		expect(parseHostPlatform("")).toBe("unknown");
		expect(ghInstallCommand("unknown")).toBeUndefined();
	});
});

describe("GitHubService device-flow login", () => {
	const deviceOk = {
		device_code: "dev-secret-code",
		user_code: "ABCD-1234",
		verification_uri: "https://github.com/login/device",
		expires_in: 900,
		interval: 5,
	};

	it("starts the flow with the CLI client id and keeps the device code server-side", async () => {
		const fetchMock = vi.fn(async () => new Response(JSON.stringify(deviceOk), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const { service } = makeService(baseHandler(() => null));
		const start = await service.startLogin("w1");
		expect(start).toMatchObject({ userCode: "ABCD-1234", verificationUri: "https://github.com/login/device", intervalSec: 5, expiresInSec: 900 });
		expect(start.sessionId).toBeTruthy();
		expect(JSON.stringify(start)).not.toContain("dev-secret-code");
		const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
		expect(url).toBe("https://github.com/login/device/code");
		expect(String(init.body)).toContain("client_id=178c6fc778ccc68e1d6a");
		expect(String(init.body)).toContain("scope=repo+read%3Aorg+gist");
		vi.unstubAllGlobals();
	});

	it("refuses to start when gh is not installed", async () => {
		const { service } = makeService(
			baseHandler((command) => (command.includes("gh --version") ? { exitCode: 127, stderr: "bash: gh: command not found" } : null)),
		);
		await expect(service.startLogin("w1")).rejects.toMatchObject({ status: 503, code: "gh_missing" });
	});

	it("polls pending → connected, installs the token through stdin and never leaks it into the command", async () => {
		const replies = [
			{ body: deviceOk },
			{ body: { error: "authorization_pending" } },
			{ body: { access_token: "gho_test_token_123" } },
		];
		const fetchMock = vi.fn(async () => new Response(JSON.stringify(replies.shift()?.body), { status: 200 }));
		vi.stubGlobal("fetch", fetchMock);
		const { service, commands } = makeService(
			baseHandler((command) => (command.includes("gh auth login --hostname github.com") ? { stdout: "" } : null)),
		);
		const start = await service.startLogin("w1");

		const pending = await service.pollLogin("w1", start.sessionId);
		expect(pending).toMatchObject({ status: "pending", intervalSec: 5 });
		const tokenBody = String((fetchMock.mock.calls[1] as unknown as [string, RequestInit])[1].body);
		expect(tokenBody).toContain("device_code=dev-secret-code");
		expect(tokenBody).toContain("grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code");

		const connected = await service.pollLogin("w1", start.sessionId);
		expect(connected.status).toBe("connected");
		expect(connected.login).toBe("octocat");

		const authCmd = commands.find((c) => c.includes("gh auth login --hostname github.com --git-protocol https --with-token")) ?? "";
		expect(authCmd).toContain("base64 -d |");
		expect(authCmd).not.toContain("gho_test_token_123");
		const encoded = authCmd.match(/printf %s ([A-Za-z0-9+/=]+)/)?.[1] ?? "";
		expect(Buffer.from(encoded, "base64").toString("utf8")).toBe("gho_test_token_123");
		// session is single-use
		expect((await service.pollLogin("w1", start.sessionId)).status).toBe("expired");
		vi.unstubAllGlobals();
	});

	it("maps denial / expiry and unknown sessions", async () => {
		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(deviceOk), { status: 200 })));
		const { service } = makeService(baseHandler(() => null));
		const start = await service.startLogin("w1");
		expect((await service.pollLogin("w1", "nope")).status).toBe("expired");

		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "access_denied" }), { status: 200 })));
		expect(await service.pollLogin("w1", start.sessionId)).toMatchObject({ status: "denied" });

		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(deviceOk), { status: 200 })));
		const start2 = await service.startLogin("w1");
		vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ error: "expired_token" }), { status: 200 })));
		expect(await service.pollLogin("w1", start2.sessionId)).toMatchObject({ status: "expired" });
		vi.unstubAllGlobals();
	});
});
