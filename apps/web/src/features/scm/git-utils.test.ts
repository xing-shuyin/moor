import { describe, expect, it } from "vitest";
import type { GitHubCheck, GitHubCheckSummary, GitHubIssueSummary, GitHubPullDetail, GitHubPullSummary, ScmFileChange, ScmStatus } from "@app/protocol";
import {
	allowedMergeMethods,
	canMergePull,
	checkSummaryText,
	checkSummaryTone,
	filterIssues,
	groupStatusFiles,
	lineDeltaLabel,
	mergeBlocker,
	pullStateBadge,
	reactionEmoji,
	relativeTime,
	reviewDecisionLabel,
	statusBadge,
	suggestPullTitle,
	viewerReviewLabel,
} from "./git-utils";

function file(path: string, over: Partial<ScmFileChange> = {}): ScmFileChange {
	return { path, index: " ", working: "M", status: "M", staged: false, unstaged: true, ...over };
}

describe("status helpers", () => {
	it("buckets conflicted / staged / unstaged files", () => {
		const status: ScmStatus = {
			isRepo: true,
			branch: "main",
			remote: "origin",
			hasCommits: true,
			ahead: 0,
			behind: 0,
			files: [
				file("a.ts", { staged: true, unstaged: false, index: "M", working: " " }),
				file("b.ts"),
				file("c.ts", { status: "??", index: "?", working: "?", unstaged: true }),
				file("d.ts", { status: "U", index: "U", working: "U", staged: false, unstaged: true }),
			],
			operation: "merge",
			conflicts: ["d.ts"],
		};
		const groups = groupStatusFiles(status);
		expect(groups.conflicted.map((f) => f.path)).toEqual(["d.ts"]);
		expect(groups.staged.map((f) => f.path)).toEqual(["a.ts"]);
		expect(groups.unstaged.map((f) => f.path)).toEqual(["b.ts", "c.ts"]);
		expect(groupStatusFiles(null)).toEqual({ conflicted: [], staged: [], unstaged: [] });
	});

	it("renders badges, colors and line deltas", () => {
		expect(statusBadge(file("x", { status: "??" }))).toBe("U");
		expect(statusBadge(file("x", { status: "R" }))).toBe("R");
		expect(lineDeltaLabel(3, 2)).toBe("+3 -2");
		expect(lineDeltaLabel(0, 4)).toBe("-4");
		expect(lineDeltaLabel(undefined, undefined)).toBe("");
		expect(lineDeltaLabel(0, 0)).toBe("");
	});
});

describe("time formatting", () => {
	const now = Date.parse("2026-12-31T12:00:00Z");
	it("formats relative timestamps", () => {
		expect(relativeTime("2026-12-31T11:59:40Z", now)).toBe("刚刚");
		expect(relativeTime("2026-12-31T11:30:00Z", now)).toBe("30 分钟前");
		expect(relativeTime("2026-12-31T09:00:00Z", now)).toBe("3 小时前");
		expect(relativeTime("2026-12-20T12:00:00Z", now)).toBe("11 天前");
		expect(relativeTime("2026-01-01T00:00:00Z", now)).toBe("2026-01-01");
		expect(relativeTime(undefined, now)).toBe("");
		expect(relativeTime("not-a-date", now)).toBe("not-a-date");
	});
});

describe("pull request presentation", () => {
	const base: GitHubPullSummary = {
		number: 1,
		title: "t",
		state: "OPEN",
		isDraft: false,
		url: "https://github.com/acme/demo/pull/1",
		headRefName: "feature/x",
		baseRefName: "main",
		author: "octocat",
		createdAt: "a",
		updatedAt: "b",
		checks: { passed: 0, failed: 0, pending: 0, skipped: 0, total: 0, bucket: "none" },
	};

	it("derives state badges", () => {
		expect(pullStateBadge(base)).toEqual({ label: "开放", tone: "green" });
		expect(pullStateBadge({ ...base, isDraft: true })).toEqual({ label: "草稿", tone: "muted" });
		expect(pullStateBadge({ ...base, state: "MERGED" })).toEqual({ label: "已合并", tone: "purple" });
		expect(pullStateBadge({ ...base, state: "CLOSED" })).toEqual({ label: "已关闭", tone: "red" });
	});

	it("summarizes checks with text and tone", () => {
		const pass: GitHubCheckSummary = { passed: 3, failed: 0, pending: 0, skipped: 0, total: 3, bucket: "pass" };
		const fail: GitHubCheckSummary = { passed: 1, failed: 2, pending: 1, skipped: 0, total: 4, bucket: "fail" };
		const pending: GitHubCheckSummary = { passed: 0, failed: 0, pending: 2, skipped: 1, total: 3, bucket: "pending" };
		expect(checkSummaryText(pass)).toBe("3 项检查全部通过");
		expect(checkSummaryTone(pass)).toBe("green");
		expect(checkSummaryText(fail)).toBe("2 失败 · 1 进行中 · 1 通过");
		expect(checkSummaryTone(fail)).toBe("red");
		expect(checkSummaryText(pending)).toBe("2 进行中 · 1 跳过");
		expect(checkSummaryTone(pending)).toBe("amber");
		expect(checkSummaryText(base.checks)).toBe("无检查");
		expect(checkSummaryTone(base.checks)).toBe("muted");
	});

	it("explains merge readiness and blockers", () => {
		const detail: GitHubPullDetail = {
			...base,
			body: "",
			additions: 1,
			deletions: 0,
			changedFiles: 1,
			commitsCount: 1,
			labels: [],
			reviews: [],
			threads: [],
			comments: [],
			checkList: [] as GitHubCheck[],
			files: [],
		};
		expect(canMergePull({ ...detail, mergeable: "MERGEABLE" })).toBe(true);
		expect(canMergePull({ ...detail, isDraft: true, mergeable: "MERGEABLE" })).toBe(false);
		expect(canMergePull({ ...detail, state: "CLOSED", mergeable: "MERGEABLE" })).toBe(false);
		expect(mergeBlocker({ ...detail, mergeable: "CONFLICTING" })).toContain("冲突");
		expect(mergeBlocker({ ...detail, mergeable: "UNKNOWN" })).toContain("稍后刷新");
		expect(mergeBlocker({ ...detail, mergeable: "MERGEABLE", mergeStateStatus: "BLOCKED" })).toContain("分支保护");
		expect(mergeBlocker({ ...detail, mergeable: "MERGEABLE", mergeStateStatus: "BEHIND" })).toContain("落后");
		expect(mergeBlocker({ ...detail, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN" })).toBe("");
		expect(mergeBlocker({ ...detail, state: "MERGED", mergeable: "MERGEABLE" })).toBe("已合并");
	});

	it("filters merge methods by repo capabilities", () => {
		expect(allowedMergeMethods({ mergeMethods: ["squash", "rebase"] })).toEqual(["squash", "rebase"]);
		expect(allowedMergeMethods({ mergeMethods: [] })).toEqual(["merge", "squash", "rebase"]);
		expect(allowedMergeMethods(null)).toEqual(["merge", "squash", "rebase"]);
	});

	it("labels review states and suggests titles", () => {
		expect(reviewDecisionLabel("APPROVED")).toBe("已批准");
		expect(reviewDecisionLabel("CHANGES_REQUESTED")).toBe("要求修改");
		expect(reviewDecisionLabel("REVIEW_REQUIRED")).toBe("等待评审");
		expect(reviewDecisionLabel("")).toBe("");
		expect(viewerReviewLabel("APPROVED")).toBe("你已批准");
		expect(viewerReviewLabel("CHANGES_REQUESTED")).toBe("你要求修改");
		expect(viewerReviewLabel(null)).toBe("");
		expect(suggestPullTitle("feature/git-panel", "Add git panel")).toBe("Add git panel");
		expect(suggestPullTitle("feature/git_panel")).toBe("feature git panel");
		expect(suggestPullTitle("feature/x", "  ")).toBe("feature x");
		expect(suggestPullTitle("x", "a".repeat(200)).length).toBeLessThanOrEqual(200);
	});

	it("maps reaction emojis and filters issues", () => {
		expect(reactionEmoji("+1")).toBe("👍");
		expect(reactionEmoji("heart")).toBe("❤️");
		expect(reactionEmoji("unknown")).toBe("👍");
		const issues: GitHubIssueSummary[] = [
			{ number: 12, title: "Fix login bug", state: "OPEN", author: "alice", labels: ["bug"], assignees: [], createdAt: "", updatedAt: "", comments: 0, url: "" },
			{ number: 7, title: "Docs typo", state: "OPEN", author: "bob", labels: ["docs"], assignees: [], createdAt: "", updatedAt: "", comments: 0, url: "" },
		];
		expect(filterIssues(issues, "login").map((i) => i.number)).toEqual([12]);
		expect(filterIssues(issues, "12").map((i) => i.number)).toEqual([12]);
		expect(filterIssues(issues, "docs").map((i) => i.number)).toEqual([7]);
		expect(filterIssues(issues, "  ").length).toBe(2);
		expect(filterIssues(issues, "zzz")).toEqual([]);
	});
});
