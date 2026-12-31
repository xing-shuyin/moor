import type {
	GitHubCheck,
	GitHubCheckSummary,
	GitHubIssueSummary,
	GitHubPullDetail,
	GitHubPullSummary,
	ScmFileChange,
	ScmStatus,
} from "@app/protocol";

/** Pure helpers for the Git / GitHub views (no React, unit-testable). */

export const STATUS_COLOR: Record<string, string> = {
	M: "var(--amber)",
	A: "var(--green)",
	D: "var(--red)",
	R: "var(--blue)",
	C: "var(--blue)",
	U: "var(--red)",
	"??": "var(--green)",
};

/** Compact status letter shown in file rows (untracked renders as U). */
export function statusBadge(file: ScmFileChange): string {
	return file.status === "??" ? "U" : file.status;
}

export function statusColor(file: ScmFileChange): string {
	return STATUS_COLOR[file.status] ?? "var(--text-dim)";
}

export interface StatusGroups {
	conflicted: ScmFileChange[];
	staged: ScmFileChange[];
	unstaged: ScmFileChange[];
}

/** Split changed files into conflicted / staged / unstaged buckets (conflicts win). */
export function groupStatusFiles(status: ScmStatus | null | undefined): StatusGroups {
	const conflicts = new Set(status?.conflicts ?? []);
	const files = status?.files ?? [];
	return {
		conflicted: files.filter((f) => conflicts.has(f.path)),
		staged: files.filter((f) => f.staged && !conflicts.has(f.path)),
		unstaged: files.filter((f) => (f.unstaged || f.status === "??") && !conflicts.has(f.path)),
	};
}

/** "+12 −3" label, or an empty string when the file has no line statistics (untracked / binary). */
export function lineDeltaLabel(additions?: number, deletions?: number): string {
	const parts: string[] = [];
	if (typeof additions === "number" && additions > 0) parts.push(`+${additions}`);
	if (typeof deletions === "number" && deletions > 0) parts.push(`-${deletions}`);
	return parts.join(" ");
}

/** Human relative time for ISO timestamps ("刚刚" / "N 分钟前" / "N 小时前" / "N 天前" / date). */
export function relativeTime(iso: string | undefined, now = Date.now()): string {
	if (!iso) return "";
	const time = Date.parse(iso);
	if (!Number.isFinite(time)) return iso;
	const diff = Math.max(0, now - time);
	const minute = 60_000;
	const hour = 60 * minute;
	const day = 24 * hour;
	if (diff < minute) return "刚刚";
	if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
	if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
	if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`;
	return new Date(time).toISOString().slice(0, 10);
}

export type Tone = "green" | "blue" | "amber" | "red" | "purple" | "muted";

export interface PullStateBadge {
	label: string;
	tone: Tone;
}

/** Badge describing a pull request's state (draft / merged / closed / open). */
export function pullStateBadge(pull: Pick<GitHubPullSummary, "state" | "isDraft">): PullStateBadge {
	if (pull.state === "MERGED") return { label: "已合并", tone: "purple" };
	if (pull.state === "CLOSED") return { label: "已关闭", tone: "red" };
	if (pull.isDraft) return { label: "草稿", tone: "muted" };
	return { label: "开放", tone: "green" };
}

/** Short Chinese label for a review decision value from GitHub. */
export function reviewDecisionLabel(decision: string | undefined): string {
	switch ((decision ?? "").toUpperCase()) {
		case "APPROVED":
			return "已批准";
		case "CHANGES_REQUESTED":
			return "要求修改";
		case "REVIEW_REQUIRED":
			return "等待评审";
		default:
			return "";
	}
}

/** Reviewer-facing label for the current user's standing review. */
export function viewerReviewLabel(state: GitHubPullDetail["viewerReview"]): string {
	if (state === "APPROVED") return "你已批准";
	if (state === "CHANGES_REQUESTED") return "你要求修改";
	if (state === "COMMENTED") return "你已评论";
	return "";
}

export function checkSummaryText(summary: GitHubCheckSummary | undefined): string {
	if (!summary || summary.total === 0) return "无检查";
	if (summary.bucket === "pass") return `${summary.total} 项检查全部通过`;
	const parts: string[] = [];
	if (summary.failed > 0) parts.push(`${summary.failed} 失败`);
	if (summary.pending > 0) parts.push(`${summary.pending} 进行中`);
	if (summary.skipped > 0) parts.push(`${summary.skipped} 跳过`);
	if (summary.passed > 0) parts.push(`${summary.passed} 通过`);
	return parts.join(" · ");
}

export function checkSummaryTone(summary: GitHubCheckSummary | undefined): Tone {
	if (!summary || summary.total === 0) return "muted";
	if (summary.bucket === "fail") return "red";
	if (summary.bucket === "pending") return "amber";
	return "green";
}

export function checkBucketTone(bucket: GitHubCheck["bucket"]): Tone {
	if (bucket === "pass") return "green";
	if (bucket === "fail" || bucket === "cancel") return "red";
	if (bucket === "skipping") return "muted";
	return "amber";
}

/** Merging is only offered for open, non-draft pull requests GitHub reports as mergeable. */
export function canMergePull(pull: Pick<GitHubPullDetail, "state" | "isDraft" | "mergeable">): boolean {
	return pull.state === "OPEN" && !pull.isDraft && pull.mergeable === "MERGEABLE";
}

/** Why merging is unavailable (shown as a hint), or "" when it is available. */
export function mergeBlocker(pull: Pick<GitHubPullDetail, "state" | "isDraft" | "mergeable" | "mergeStateStatus">): string {
	if (pull.state === "MERGED") return "已合并";
	if (pull.state === "CLOSED") return "已关闭";
	if (pull.isDraft) return "草稿 PR 不能合并，先标记为可评审";
	if (pull.mergeable === "CONFLICTING") return "存在冲突，先在本地解决";
	if (pull.mergeable === "UNKNOWN") return "GitHub 正在计算可合并性，稍后刷新";
	if (pull.mergeStateStatus === "BLOCKED") return "分支保护规则阻止合并（检查或评审未通过）";
	if (pull.mergeStateStatus === "BEHIND") return "分支落后于目标分支，需要先更新";
	if (pull.mergeStateStatus === "DIRTY") return "存在冲突";
	return "";
}

export const MERGE_METHOD_LABEL: Record<string, string> = {
	merge: "创建合并提交",
	squash: "压缩合并（Squash）",
	rebase: "变基合并（Rebase）",
};

/** Methods the repository allows (defaults to all three when capability info is missing). */
export function allowedMergeMethods(detail: Pick<GitHubPullDetail, "mergeMethods"> | null | undefined): string[] {
	const methods = detail?.mergeMethods?.filter((m) => m === "merge" || m === "squash" || m === "rebase");
	return methods && methods.length > 0 ? methods : ["merge", "squash", "rebase"];
}

export interface ReactionOption {
	content: string;
	emoji: string;
	label: string;
}

/** GitHub's eight reactions (REST style content ids used by the API contract). */
export const REACTION_OPTIONS: readonly ReactionOption[] = [
	{ content: "+1", emoji: "👍", label: "赞" },
	{ content: "-1", emoji: "👎", label: "踩" },
	{ content: "laugh", emoji: "😄", label: "笑" },
	{ content: "hooray", emoji: "🎉", label: "庆祝" },
	{ content: "confused", emoji: "😕", label: "困惑" },
	{ content: "heart", emoji: "❤️", label: "喜欢" },
	{ content: "rocket", emoji: "🚀", label: "火箭" },
	{ content: "eyes", emoji: "👀", label: "在看" },
];

export function reactionEmoji(content: string): string {
	return REACTION_OPTIONS.find((r) => r.content === content)?.emoji ?? "👍";
}

export function reactionLabel(content: string): string {
	return REACTION_OPTIONS.find((r) => r.content === content)?.label ?? content;
}

/** Suggested PR title when the composer opens: last commit subject beats the branch name. */
export function suggestPullTitle(branch: string, headSubject?: string): string {
	const subject = headSubject?.trim();
	if (subject && subject.length > 0 && subject.length <= 120) return subject;
	return branch.replace(/[-_/]+/g, " ").trim();
}

/** Filter issue rows by state + free text (client-side narrowing on top of the server list). */
export function filterIssues(issues: readonly GitHubIssueSummary[], query: string): GitHubIssueSummary[] {
	const q = query.trim().toLowerCase();
	if (!q) return [...issues];
	return issues.filter((issue) =>
		`${issue.number} ${issue.title} ${issue.labels.join(" ")} ${issue.author}`.toLowerCase().includes(q),
	);
}

export type { GitHubCheck, GitHubCheckSummary };
