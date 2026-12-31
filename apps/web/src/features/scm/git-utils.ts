import type {
	GitHubCheck,
	GitHubCheckSummary,
	GitHubIssueSummary,
	GitHubPullDetail,
	GitHubPullSummary,
	ScmFileChange,
	ScmStatus,
} from "@app/protocol";
import { t } from "../../i18n";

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
	if (diff < minute) return t("scm.time.justNow");
	if (diff < hour) return t("scm.time.minutesAgo", { count: Math.floor(diff / minute) });
	if (diff < day) return t("scm.time.hoursAgo", { count: Math.floor(diff / hour) });
	if (diff < 30 * day) return t("scm.time.daysAgo", { count: Math.floor(diff / day) });
	return new Date(time).toISOString().slice(0, 10);
}

export type Tone = "green" | "blue" | "amber" | "red" | "purple" | "muted";

export interface PullStateBadge {
	label: string;
	tone: Tone;
}

/** Badge describing a pull request's state (draft / merged / closed / open). */
export function pullStateBadge(pull: Pick<GitHubPullSummary, "state" | "isDraft">): PullStateBadge {
	if (pull.state === "MERGED") return { label: t("scm.pr.stateMerged"), tone: "purple" };
	if (pull.state === "CLOSED") return { label: t("scm.common.stateClosed"), tone: "red" };
	if (pull.isDraft) return { label: t("scm.pr.stateDraft"), tone: "muted" };
	return { label: t("scm.common.stateOpen"), tone: "green" };
}

/** Short Chinese label for a review decision value from GitHub. */
export function reviewDecisionLabel(decision: string | undefined): string {
	switch ((decision ?? "").toUpperCase()) {
		case "APPROVED":
			return t("scm.review.decisionApproved");
		case "CHANGES_REQUESTED":
			return t("scm.review.decisionChangesRequested");
		case "REVIEW_REQUIRED":
			return t("scm.review.decisionReviewRequired");
		default:
			return "";
	}
}

/** Reviewer-facing label for the current user's standing review. */
export function viewerReviewLabel(state: GitHubPullDetail["viewerReview"]): string {
	if (state === "APPROVED") return t("scm.review.viewerApproved");
	if (state === "CHANGES_REQUESTED") return t("scm.review.viewerChangesRequested");
	if (state === "COMMENTED") return t("scm.review.viewerCommented");
	return "";
}

export function checkSummaryText(summary: GitHubCheckSummary | undefined): string {
	if (!summary || summary.total === 0) return t("scm.common.noChecks");
	if (summary.bucket === "pass") return t("scm.checks.allPassed", { total: summary.total });
	const parts: string[] = [];
	if (summary.failed > 0) parts.push(t("scm.checks.failed", { count: summary.failed }));
	if (summary.pending > 0) parts.push(t("scm.checks.pending", { count: summary.pending }));
	if (summary.skipped > 0) parts.push(t("scm.checks.skipped", { count: summary.skipped }));
	if (summary.passed > 0) parts.push(t("scm.checks.passed", { count: summary.passed }));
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
	if (pull.state === "MERGED") return t("scm.pr.stateMerged");
	if (pull.state === "CLOSED") return t("scm.common.stateClosed");
	if (pull.isDraft) return t("scm.pr.blockerDraft");
	if (pull.mergeable === "CONFLICTING") return t("scm.pr.blockerConflicting");
	if (pull.mergeable === "UNKNOWN") return t("scm.pr.blockerUnknown");
	if (pull.mergeStateStatus === "BLOCKED") return t("scm.pr.blockerProtected");
	if (pull.mergeStateStatus === "BEHIND") return t("scm.pr.blockerBehind");
	if (pull.mergeStateStatus === "DIRTY") return t("scm.pr.blockerDirty");
	return "";
}

export function mergeMethodLabel(method: string): string {
	switch (method) {
		case "merge":
			return t("scm.merge.methodMerge");
		case "squash":
			return t("scm.merge.methodSquash");
		case "rebase":
			return t("scm.merge.methodRebase");
		default:
			return method;
	}
}

export const MERGE_METHOD_LABEL: Record<string, string> = new Proxy({} as Record<string, string>, {
	get: (_target, key: string | symbol) => (typeof key === "string" ? mergeMethodLabel(key) : undefined),
});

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
const REACTION_DEFS = [
	{ content: "+1", emoji: "👍", labelKey: "scm.reaction.thumbsUp" },
	{ content: "-1", emoji: "👎", labelKey: "scm.reaction.thumbsDown" },
	{ content: "laugh", emoji: "😄", labelKey: "scm.reaction.laugh" },
	{ content: "hooray", emoji: "🎉", labelKey: "scm.reaction.hooray" },
	{ content: "confused", emoji: "😕", labelKey: "scm.reaction.confused" },
	{ content: "heart", emoji: "❤️", labelKey: "scm.reaction.heart" },
	{ content: "rocket", emoji: "🚀", labelKey: "scm.reaction.rocket" },
	{ content: "eyes", emoji: "👀", labelKey: "scm.reaction.eyes" },
] as const;

function buildReactionOptions(): ReactionOption[] {
	return REACTION_DEFS.map((r) => ({ content: r.content, emoji: r.emoji, label: t(r.labelKey) }));
}

export const REACTION_OPTIONS: readonly ReactionOption[] = new Proxy([] as readonly ReactionOption[], {
	get: (_target, prop, receiver) => Reflect.get(buildReactionOptions(), prop, receiver),
});

export function reactionEmoji(content: string): string {
	return REACTION_DEFS.find((r) => r.content === content)?.emoji ?? "👍";
}

export function reactionLabel(content: string): string {
	const def = REACTION_DEFS.find((r) => r.content === content);
	return def ? t(def.labelKey) : content;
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
