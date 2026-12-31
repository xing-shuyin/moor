import { randomUUID } from "node:crypto";
import type {
	GitHubActionResult,
	GitHubBranchFromIssueInput,
	GitHubCheck,
	GitHubCheckBucket,
	GitHubCheckLog,
	GitHubCheckSummary,
	GitHubComment,
	GitHubCreatePullInput,
	GitHubIssueCreateInput,
	GitHubIssueDetail,
	GitHubIssueLabelsInput,
	GitHubIssueSummary,
	GitHubLoginPoll,
	GitHubLoginStart,
	GitHubPullDetail,
	GitHubPullMergeInput,
	GitHubPullReviewInput,
	GitHubPullSummary,
	GitHubReactionGroup,
	GitHubRepoInfo,
	GitHubReview,
	GitHubReviewThread,
	GitHubStatus,
	ScmCommitFile,
} from "@app/protocol";
import { HttpError, badRequest } from "../../infra/errors.js";
import { shellQuote, type WorkspaceService } from "../workspaces/index.js";

interface GhResult {
	code: number;
	stdout: string;
	stderr: string;
}

/** Fields requested from `gh pr list --json`. */
const PR_LIST_FIELDS = [
	"number",
	"title",
	"state",
	"isDraft",
	"url",
	"headRefName",
	"baseRefName",
	"author",
	"createdAt",
	"updatedAt",
	"reviewDecision",
	"mergeable",
	"statusCheckRollup",
].join(",");

/** Fields requested from `gh pr view --json`. */
const PR_VIEW_FIELDS = [
	"id",
	"number",
	"title",
	"state",
	"isDraft",
	"url",
	"body",
	"headRefName",
	"headRefOid",
	"baseRefName",
	"author",
	"createdAt",
	"updatedAt",
	"reviewDecision",
	"mergeable",
	"mergeStateStatus",
	"additions",
	"deletions",
	"changedFiles",
	"labels",
	"reviews",
	"files",
	"statusCheckRollup",
	"autoMergeRequest",
	"commits",
].join(",");

const REPO_GRAPHQL = [
	"query($owner:String!,$name:String!){repository(owner:$owner,name:$name){",
	"nameWithOwner name owner{login} url isPrivate defaultBranchRef{name} viewerPermission",
	"mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed hasIssuesEnabled",
	"}}",
].join(" ");

const PR_COMMENTS_GRAPHQL = [
	"query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){",
	"comments(first:100){nodes{id databaseId author{login avatarUrl} body createdAt url reactions{totalCount} reactionGroups{content viewerHasReacted reactors{totalCount}}}}",
	"reviewThreads(first:100){nodes{id isResolved isOutdated path line comments(first:50){nodes{id databaseId author{login avatarUrl} body createdAt url state reactionGroups{content viewerHasReacted reactors{totalCount}}}}}}",
	"}}}",
].join(" ");

const ISSUE_COMMENTS_GRAPHQL = [
	"query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){",
	"comments(first:100){nodes{id databaseId author{login avatarUrl} body createdAt url reactionGroups{content viewerHasReacted reactors{totalCount}}}}",
	"}}}",
].join(" ");

const ADD_REACTION_GRAPHQL =
	"mutation($subject:ID!,$content:ReactionContent!){addReaction(input:{subjectId:$subject,content:$content}){reaction{content}}}";
const REMOVE_REACTION_GRAPHQL =
	"mutation($subject:ID!,$content:ReactionContent!){removeReaction(input:{subjectId:$subject,content:$content}){reaction{content}}}";
const DISABLE_AUTO_MERGE_GRAPHQL =
	"mutation($id:ID!){disablePullRequestAutoMerge(input:{pullRequestId:$id}){pullRequest{id}}}";

/**
 * Device-flow constants. `178c6fc778ccc68e1d6a` is the public GitHub CLI OAuth app id — the very flow
 * `gh auth login --web` uses, so no extra OAuth app registration is needed. The token is handed to
 * `gh auth login --with-token` on the workspace host and never stored by this app.
 */
const GITHUB_CLI_CLIENT_ID = "178c6fc778ccc68e1d6a";
const GITHUB_DEVICE_CODE_URL = "https://github.com/login/device/code";
const GITHUB_ACCESS_TOKEN_URL = "https://github.com/login/oauth/access_token";
const GITHUB_LOGIN_SCOPE = "repo read:org gist";
const MAX_LOG_CHARS = 200_000;
const MAX_DIFF_CHARS = 300_000;

/* ------------------------------------------------------------------ */
/* Pure parsing / mapping helpers (exported for tests)                  */
/* ------------------------------------------------------------------ */

export interface ParsedGitRemote {
	host: string;
	owner: string;
	name: string;
	nameWithOwner: string;
	isGitHub: boolean;
}

/** Parse an https / ssh / scp-like git remote URL. Returns null for local paths and bare remotes. */
export function parseGitRemote(raw: string): ParsedGitRemote | null {
	const url = raw.trim().replace(/\.git$/, "");
	if (!url) return null;
	let host = "";
	let path = "";
	const scp = url.match(/^(?:[\w.-]+@)?([\w.-]+):(?!\/)(.+)$/);
	if (/^[a-z][\w+.-]*:\/\//i.test(url)) {
		try {
			const parsed = new URL(url);
			host = parsed.hostname;
			path = parsed.pathname.replace(/^\/+/, "").replace(/\/+$/, "");
		} catch {
			return null;
		}
	} else if (scp) {
		host = scp[1] ?? "";
		path = (scp[2] ?? "").replace(/^\/+/, "").replace(/\/+$/, "");
	} else {
		// Local path / file remote / bare repo directory.
		return null;
	}
	if (!host || !path) return null;
	const segments = path.split("/").filter(Boolean);
	if (segments.length < 2) return null;
	const owner = segments[segments.length - 2]!;
	const name = segments[segments.length - 1]!;
	const normalizedHost = host.toLowerCase();
	return {
		host: normalizedHost,
		owner,
		name,
		nameWithOwner: `${owner}/${name}`,
		isGitHub: normalizedHost === "github.com" || normalizedHost === "www.github.com",
	};
}

/** Tolerant JSON parse: `gh` sometimes prefixes warnings to stdout. */
export function parseGhJson(text: string): unknown {
	const trimmed = text.trim();
	if (!trimmed) return null;
	try {
		return JSON.parse(trimmed);
	} catch {
		// fall through to a bracket scan
	}
	const starts = [trimmed.indexOf("["), trimmed.indexOf("{")].filter((i) => i >= 0);
	if (starts.length === 0) return null;
	const start = Math.min(...starts);
	const closer = trimmed[start] === "[" ? "]" : "}";
	const end = trimmed.lastIndexOf(closer);
	if (end <= start) return null;
	try {
		return JSON.parse(trimmed.slice(start, end + 1));
	} catch {
		return null;
	}
}

/** Map a GH check state/conclusion pair (or a bare CLI bucket) onto our bucket. */
export function normalizeCheckBucket(state: string, conclusion?: string): GitHubCheckBucket {
	const value = (conclusion || state || "").toUpperCase();
	if (["SUCCESS", "PASS", "PASSED"].includes(value)) return "pass";
	if (["NEUTRAL"].includes(value)) return "pass";
	if (["SKIPPED", "SKIPPING"].includes(value)) return "skipping";
	if (["CANCELLED", "CANCELED", "CANCEL"].includes(value)) return "cancel";
	if (["FAILURE", "FAILED", "FAIL", "ERROR", "TIMED_OUT", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"].includes(value)) return "fail";
	if (["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"].includes(value)) return "pending";
	return "pending";
}

export function summarizeChecks(checks: readonly GitHubCheck[]): GitHubCheckSummary {
	const summary: GitHubCheckSummary = { passed: 0, failed: 0, pending: 0, skipped: 0, total: checks.length, bucket: "none" };
	for (const check of checks) {
		if (check.bucket === "pass") summary.passed++;
		else if (check.bucket === "fail" || check.bucket === "cancel") summary.failed++;
		else if (check.bucket === "skipping") summary.skipped++;
		else summary.pending++;
	}
	if (summary.total === 0) return summary;
	if (summary.failed > 0) summary.bucket = "fail";
	else if (summary.pending > 0) summary.bucket = "pending";
	else summary.bucket = "pass";
	return summary;
}

interface GhRollupEntry {
	__typename?: string;
	name?: string;
	context?: string;
	workflowName?: string;
	status?: string;
	conclusion?: string | null;
	state?: string;
	detailsUrl?: string;
	targetUrl?: string;
	description?: string;
	startedAt?: string;
	completedAt?: string;
}

/** Map `gh pr list/view --json statusCheckRollup` entries into typed checks. */
export function mapRollupChecks(entries: unknown): GitHubCheck[] {
	if (!Array.isArray(entries)) return [];
	const out: GitHubCheck[] = [];
	for (const raw of entries) {
		if (!raw || typeof raw !== "object") continue;
		const e = raw as GhRollupEntry;
		const name = e.name || e.context || "";
		if (!name) continue;
		const state = e.conclusion || e.state || e.status || "";
		const link = e.detailsUrl || e.targetUrl || undefined;
		out.push({
			name,
			...(e.workflowName ? { workflow: e.workflowName } : {}),
			state: String(state || "PENDING"),
			bucket: normalizeCheckBucket(String(e.state ?? ""), e.conclusion ?? undefined),
			...(link ? { link } : {}),
			...(e.description ? { description: e.description } : {}),
			...(e.startedAt ? { startedAt: e.startedAt } : {}),
			...(e.completedAt ? { completedAt: e.completedAt } : {}),
		});
	}
	return out;
}

/** Map `gh pr checks --json` rows (which already carry a `bucket`) into typed checks. */
export function mapChecksCli(rows: unknown): GitHubCheck[] {
	if (!Array.isArray(rows)) return [];
	const out: GitHubCheck[] = [];
	for (const raw of rows) {
		if (!raw || typeof raw !== "object") continue;
		const row = raw as {
			name?: string;
			workflow?: string;
			state?: string;
			bucket?: string;
			link?: string;
			description?: string;
			startedAt?: string;
			completedAt?: string;
		};
		if (!row.name) continue;
		const bucket = (row.bucket || "").toLowerCase();
		out.push({
			name: row.name,
			...(row.workflow ? { workflow: row.workflow } : {}),
			state: row.state || bucket || "PENDING",
			bucket:
				bucket === "pass" || bucket === "fail" || bucket === "pending" || bucket === "skipping" || bucket === "cancel"
					? (bucket as GitHubCheckBucket)
					: normalizeCheckBucket(row.state || ""),
			...(row.link ? { link: row.link } : {}),
			...(row.description ? { description: row.description } : {}),
			...(row.startedAt ? { startedAt: row.startedAt } : {}),
			...(row.completedAt ? { completedAt: row.completedAt } : {}),
		});
	}
	return out;
}

/** Extract GitHub Actions run/job ids from a check's details URL. */
export function parseActionsUrl(link: string | undefined): { runId?: string; jobId?: string } {
	if (!link) return {};
	const run = link.match(/\/actions\/runs\/(\d+)/);
	const job = link.match(/\/job\/(\d+)/);
	return {
		...(run?.[1] ? { runId: run[1] } : {}),
		...(job?.[1] ? { jobId: job[1] } : {}),
	};
}

interface GhAuthor {
	login?: string;
	avatarUrl?: string;
}

interface GhReview {
	author?: GhAuthor;
	state?: string;
	body?: string;
	submittedAt?: string;
}

interface GhFile {
	path?: string;
	additions?: number;
	deletions?: number;
	changeType?: string;
}

interface GhPull {
	id?: string;
	number?: number;
	title?: string;
	state?: string;
	isDraft?: boolean;
	url?: string;
	body?: string;
	headRefName?: string;
	headRefOid?: string;
	baseRefName?: string;
	author?: GhAuthor;
	createdAt?: string;
	updatedAt?: string;
	reviewDecision?: string;
	mergeable?: string;
	mergeStateStatus?: string;
	additions?: number;
	deletions?: number;
	changedFiles?: number;
	labels?: Array<{ name?: string }>;
	reviews?: GhReview[];
	files?: GhFile[];
	statusCheckRollup?: unknown;
	autoMergeRequest?: { mergeMethod?: string; enabledAt?: string } | null;
	commits?: unknown[];
}

function mapPullState(state: string | undefined): "OPEN" | "CLOSED" | "MERGED" {
	const value = (state ?? "OPEN").toUpperCase();
	if (value === "MERGED") return "MERGED";
	if (value === "CLOSED") return "CLOSED";
	return "OPEN";
}

function changeTypeLetter(changeType: string | undefined): string {
	switch ((changeType ?? "").toUpperCase()) {
		case "ADDED":
			return "A";
		case "DELETED":
			return "D";
		case "RENAMED":
			return "R";
		case "COPIED":
			return "C";
		default:
			return "M";
	}
}

/** Map one `gh pr list --json` row. */
export function mapPullSummary(raw: unknown): GitHubPullSummary {
	const p = (raw ?? {}) as GhPull;
	const checks = mapRollupChecks(p.statusCheckRollup);
	return {
		number: Number(p.number ?? 0),
		title: p.title ?? "",
		state: mapPullState(p.state),
		isDraft: Boolean(p.isDraft),
		url: p.url ?? "",
		headRefName: p.headRefName ?? "",
		baseRefName: p.baseRefName ?? "",
		author: p.author?.login ?? "",
		createdAt: p.createdAt ?? "",
		updatedAt: p.updatedAt ?? "",
		...(p.reviewDecision ? { reviewDecision: p.reviewDecision } : {}),
		...(p.mergeable ? { mergeable: p.mergeable } : {}),
		checks: summarizeChecks(checks),
	};
}

/** Map `gh pr view --json` into the detail view (threads/comments are merged in separately). */
export function mapPullDetail(
	raw: unknown,
	extra: {
		threads?: GitHubReviewThread[];
		comments?: GitHubComment[];
		login?: string;
		repo?: GitHubRepoInfo;
	} = {},
): GitHubPullDetail {
	const p = (raw ?? {}) as GhPull;
	const checkList = mapRollupChecks(p.statusCheckRollup);
	const reviews: GitHubReview[] = (p.reviews ?? [])
		.filter((r) => r && typeof r === "object")
		.map((r) => ({
			author: r.author?.login ?? "",
			state: (r.state ?? "").toUpperCase(),
			body: r.body ?? "",
			...(r.submittedAt ? { submittedAt: r.submittedAt } : {}),
		}));
	const files: ScmCommitFile[] = (p.files ?? [])
		.filter((f) => f?.path)
		.map((f) => ({
			path: f.path!,
			status: changeTypeLetter(f.changeType),
			...(typeof f.additions === "number" ? {} : {}),
		}));
	const login = extra.login ?? "";
	const own = login ? reviews.filter((r) => r.author === login) : [];
	const viewerReview = own.length > 0 ? normalizeReviewState(own[own.length - 1]!.state) : null;
	const authorLogin = p.author?.login ?? "";
	const detail: GitHubPullDetail = {
		...mapPullSummary(raw),
		...(p.id ? { id: p.id } : {}),
		body: p.body ?? "",
		...(p.headRefOid ? { headSha: p.headRefOid } : {}),
		additions: Number(p.additions ?? 0),
		deletions: Number(p.deletions ?? 0),
		changedFiles: Number(p.changedFiles ?? files.length ?? 0),
		commitsCount: Array.isArray(p.commits) ? p.commits.length : 0,
		labels: (p.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
		...(p.mergeStateStatus ? { mergeStateStatus: p.mergeStateStatus } : {}),
		autoMerge: p.autoMergeRequest
			? { enabled: true, ...(p.autoMergeRequest.mergeMethod ? { method: p.autoMergeRequest.mergeMethod } : {}) }
			: null,
		...(login ? { viewerDidAuthor: authorLogin === login } : {}),
		...(login ? { viewerReview } : {}),
		reviews,
		threads: extra.threads ?? [],
		comments: extra.comments ?? [],
		checkList,
		files,
		...(extra.repo
			? {
					autoMergeAllowed: extra.repo.autoMergeAllowed,
					mergeMethods: [
						...(extra.repo.mergeCommitAllowed === false ? [] : ["merge"]),
						...(extra.repo.squashMergeAllowed === false ? [] : ["squash"]),
						...(extra.repo.rebaseMergeAllowed === false ? [] : ["rebase"]),
					],
				}
			: {}),
	};
	return detail;
}

function normalizeReviewState(state: string): "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED" | null {
	const value = state.toUpperCase();
	if (value === "APPROVED") return "APPROVED";
	if (value === "CHANGES_REQUESTED") return "CHANGES_REQUESTED";
	if (value === "COMMENTED") return "COMMENTED";
	return null;
}

interface GhReactionGroup {
	content?: string;
	viewerHasReacted?: boolean;
	reactors?: { totalCount?: number };
}

interface GhCommentNode {
	id?: string;
	databaseId?: number;
	author?: GhAuthor;
	body?: string;
	createdAt?: string;
	url?: string;
	state?: string;
	reactionGroups?: GhReactionGroup[];
}

/** GitHub reaction content: GraphQL enum name → REST style short name used by the UI. */
const GRAPHQL_REACTION_OUT: Record<string, string> = {
	THUMBS_UP: "+1",
	THUMBS_DOWN: "-1",
	LAUGH: "laugh",
	HOORAY: "hooray",
	CONFUSED: "confused",
	HEART: "heart",
	ROCKET: "rocket",
	EYES: "eyes",
};

/** REST style short name → GraphQL ReactionContent enum value (used by the add/remove mutations). */
export const GRAPHQL_REACTION_IN: Record<string, string> = Object.fromEntries(
	Object.entries(GRAPHQL_REACTION_OUT).map(([gql, short]) => [short, gql]),
);

function mapReactionGroups(groups: GhReactionGroup[] | undefined): GitHubReactionGroup[] {
	if (!Array.isArray(groups)) return [];
	return groups
		.map((g) => {
			const raw = String(g.content ?? "").toUpperCase();
			return {
				content: GRAPHQL_REACTION_OUT[raw] ?? String(g.content ?? ""),
				count: Number(g.reactors?.totalCount ?? 0),
				viewerHasReacted: Boolean(g.viewerHasReacted),
			};
		})
		.filter((g) => g.content && g.count > 0);
}

function mapCommentNode(node: GhCommentNode): GitHubComment {
	return {
		id: String(node.id ?? ""),
		...(typeof node.databaseId === "number" ? { databaseId: node.databaseId } : {}),
		author: node.author?.login ?? "",
		...(node.author?.avatarUrl ? { avatarUrl: node.author.avatarUrl } : {}),
		body: node.body ?? "",
		createdAt: node.createdAt ?? "",
		...(node.url ? { url: node.url } : {}),
		reactions: mapReactionGroups(node.reactionGroups),
	};
}

/** Map a GraphQL PR comments/threads payload. */
export function mapReviewThreads(payload: unknown): { threads: GitHubReviewThread[]; comments: GitHubComment[] } {
	const root = payload as
		| {
				data?: {
					repository?: {
						pullRequest?: {
							comments?: { nodes?: GhCommentNode[] };
							reviewThreads?: {
								nodes?: Array<{
									id?: string;
									isResolved?: boolean;
									isOutdated?: boolean;
									path?: string;
									line?: number;
									comments?: { nodes?: GhCommentNode[] };
								}>;
							};
						};
					};
				};
		  }
		| null
		| undefined;
	const pr = root?.data?.repository?.pullRequest;
	const comments = (pr?.comments?.nodes ?? []).map(mapCommentNode).filter((c) => c.id);
	const threads: GitHubReviewThread[] = (pr?.reviewThreads?.nodes ?? [])
		.filter((t) => t && t.id)
		.map((t) => ({
			id: String(t.id),
			path: t.path ?? "",
			...(typeof t.line === "number" ? { line: t.line } : {}),
			resolved: Boolean(t.isResolved),
			outdated: Boolean(t.isOutdated),
			comments: (t.comments?.nodes ?? []).map(mapCommentNode).filter((c) => c.id),
		}));
	return { threads, comments };
}

/** Map a GraphQL issue-comments payload. */
export function mapIssueComments(payload: unknown): GitHubComment[] {
	const root = payload as
		| { data?: { repository?: { issue?: { comments?: { nodes?: GhCommentNode[] } } } } }
		| null
		| undefined;
	return (root?.data?.repository?.issue?.comments?.nodes ?? []).map(mapCommentNode).filter((c) => c.id);
}

interface GhIssue {
	number?: number;
	title?: string;
	state?: string;
	body?: string;
	author?: GhAuthor;
	labels?: Array<{ name?: string }>;
	assignees?: GhAuthor[];
	createdAt?: string;
	updatedAt?: string;
	url?: string;
	comments?: unknown[];
}

export function mapIssueSummary(raw: unknown): GitHubIssueSummary {
	const i = (raw ?? {}) as GhIssue;
	return {
		number: Number(i.number ?? 0),
		title: i.title ?? "",
		state: (i.state ?? "OPEN").toUpperCase() === "CLOSED" ? "CLOSED" : "OPEN",
		author: i.author?.login ?? "",
		labels: (i.labels ?? []).map((l) => l.name ?? "").filter(Boolean),
		assignees: (i.assignees ?? []).map((a) => a.login ?? "").filter(Boolean),
		createdAt: i.createdAt ?? "",
		updatedAt: i.updatedAt ?? "",
		comments: Array.isArray(i.comments) ? i.comments.length : Number(i.comments ?? 0),
		url: i.url ?? "",
	};
}

export function mapIssueDetail(raw: unknown, commentList: GitHubComment[]): GitHubIssueDetail {
	const i = (raw ?? {}) as GhIssue;
	return {
		...mapIssueSummary(raw),
		body: i.body ?? "",
		commentList,
	};
}

/** Map a GraphQL repo payload into `GitHubRepoInfo`. */
export function mapRepoInfo(payload: unknown): GitHubRepoInfo | null {
	const repo = (payload as { data?: { repository?: Record<string, unknown> | null } } | null)?.data?.repository;
	if (!repo) return null;
	const owner = (repo.owner as { login?: string } | undefined)?.login ?? "";
	const defaultBranchRef = repo.defaultBranchRef as { name?: string } | undefined;
	return {
		nameWithOwner: String(repo.nameWithOwner ?? ""),
		owner,
		name: String(repo.name ?? ""),
		url: String(repo.url ?? ""),
		defaultBranch: String(defaultBranchRef?.name ?? ""),
		...(repo.viewerPermission ? { viewerPermission: String(repo.viewerPermission) } : {}),
		...(typeof repo.isPrivate === "boolean" ? { isPrivate: repo.isPrivate } : {}),
		...(typeof repo.mergeCommitAllowed === "boolean" ? { mergeCommitAllowed: repo.mergeCommitAllowed } : {}),
		...(typeof repo.squashMergeAllowed === "boolean" ? { squashMergeAllowed: repo.squashMergeAllowed } : {}),
		...(typeof repo.rebaseMergeAllowed === "boolean" ? { rebaseMergeAllowed: repo.rebaseMergeAllowed } : {}),
		...(typeof repo.autoMergeAllowed === "boolean" ? { autoMergeAllowed: repo.autoMergeAllowed } : {}),
		...(typeof repo.hasIssuesEnabled === "boolean" ? { hasIssuesEnabled: repo.hasIssuesEnabled } : {}),
	};
}

/** Map a failed gh invocation into a stable code + human message. */
export function describeGhFailure(res: GhResult, context: string): { code: string; message: string } {
	const text = `${res.stderr}\n${res.stdout}`.trim();
	const lower = text.toLowerCase();
	if (res.code === 127 || lower.includes("command not found") || lower.includes("gh: not found")) {
		return {
			code: "gh_missing",
			message: "未找到 GitHub CLI（gh）。请先安装：https://cli.github.com/ ，然后执行 `gh auth login`。",
		};
	}
	if (lower.includes("gh auth login") || lower.includes("not logged in") || lower.includes("no oauth token") || lower.includes("authentication")) {
		return {
			code: "gh_not_authed",
			message: "gh 尚未登录 GitHub。请在本机（或 SSH 主机）执行 `gh auth login` 后再重试。",
		};
	}
	if (lower.includes("rate limit") || lower.includes("api rate limit exceeded")) {
		return { code: "rate_limited", message: `GitHub API 触发限流（${context}）。稍后再试，或执行 \`gh auth status\` 检查令牌。` };
	}
	if (lower.includes("could not resolve to a pullrequest") || lower.includes("not found") || lower.includes("http 404")) {
		return { code: "not_found", message: `未找到对应资源（${context}）。` };
	}
	if (lower.includes("must be a collaborator") || lower.includes("forbidden") || lower.includes("http 403")) {
		return { code: "forbidden", message: `没有权限执行该操作（${context}）。${text ? `\n${firstLine(text)}` : ""}` };
	}
	return { code: "gh_failed", message: text ? firstLine(text) : `gh 命令失败（${context}）` };
}

function firstLine(text: string): string {
	const line = text.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? text.trim();
	return line.length > 500 ? `${line.slice(0, 500)}…` : line;
}

function assertBranchName(name: string): void {
	if (!name || name.startsWith("-") || /[\s~^:?*\[\\]/.test(name)) throw badRequest(`无效的分支名：${name}`);
}

export type GhPlatform = "windows" | "macos" | "linux" | "unknown";

/** Detect the workspace host platform from `echo "$OS"; uname -s` output. */
export function parseHostPlatform(output: string): GhPlatform {
	const out = output.toLowerCase();
	if (out.includes("windows_nt") || out.includes("mingw") || out.includes("msys")) return "windows";
	if (out.includes("darwin")) return "macos";
	if (out.includes("linux")) return "linux";
	return "unknown";
}

/** Copy-paste install command for the GitHub CLI on that platform. */
export function ghInstallCommand(platform: GhPlatform): string | undefined {
	if (platform === "windows") return "winget install --id GitHub.cli -e --accept-source-agreements --accept-package-agreements";
	if (platform === "macos") return "brew install gh";
	if (platform === "linux") return "sudo apt install gh";
	return undefined;
}
export function slugifyBranchName(title: string, max = 40): string {
	const slug = title
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fa5]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.replace(/[^a-z0-9-]/g, "")
		.slice(0, max)
		.replace(/-+$/g, "");
	return slug || "issue";
}

/* ------------------------------------------------------------------ */
/* Service                                                              */
/* ------------------------------------------------------------------ */

/**
 * GitHub provider backed by the `gh` CLI executed through the workspace execution backend
 * (local bash / SSH host). No tokens are stored by the app: credentials live in the user's gh config.
 */
export class GitHubService {
	/** Short-lived connection cache: every PR/issue call resolves the repo first, and probes are not free. */
	private readonly statusCache = new Map<string, { at: number; value: GitHubStatus }>();
	/** In-flight device-flow logins (device_code stays server-side; only the user code reaches the UI). */
	private readonly loginSessions = new Map<
		string,
		{ deviceCode: string; userCode: string; verificationUri: string; intervalSec: number; expiresAt: number }
	>();
	private static readonly STATUS_TTL_MS = 20_000;

	constructor(private readonly workspaces: WorkspaceService) {}

	/* ---------------------------- plumbing ---------------------------- */

	private async runGh(workspaceId: string, args: string[], opts: { timeoutMs?: number } = {}): Promise<GhResult> {
		const backend = await this.workspaces.getBackend(workspaceId);
		const command = `GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 NO_COLOR=1 gh ${args.map(shellQuote).join(" ")}`;
		const res = await backend.exec(command, { timeoutMs: opts.timeoutMs ?? 60_000 });
		return { code: res.exitCode, stdout: res.stdout, stderr: res.stderr };
	}

	/** Run gh with a JSON body piped over stdin (`--input -`) — never interpolated into the command. */
	private async runGhJson(
		workspaceId: string,
		args: string[],
		payload: unknown,
		opts: { timeoutMs?: number } = {},
	): Promise<GhResult> {
		const backend = await this.workspaces.getBackend(workspaceId);
		const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64");
		const command = `printf '%s' ${shellQuote(encoded)} | base64 -d | GH_PROMPT_DISABLED=1 GH_NO_UPDATE_NOTIFIER=1 NO_COLOR=1 gh ${args.map(shellQuote).join(" ")} --input -`;
		const res = await backend.exec(command, { timeoutMs: opts.timeoutMs ?? 60_000 });
		return { code: res.exitCode, stdout: res.stdout, stderr: res.stderr };
	}

	private async git(workspaceId: string, args: string[]): Promise<GhResult> {
		const backend = await this.workspaces.getBackend(workspaceId);
		const command = `git ${args.map(shellQuote).join(" ")}`;
		const res = await backend.exec(command, { timeoutMs: 30_000 });
		return { code: res.exitCode, stdout: res.stdout, stderr: res.stderr };
	}

	private fail(res: GhResult, context: string): never {
		const mapped = describeGhFailure(res, context);
		const status = mapped.code === "gh_missing" || mapped.code === "gh_not_authed" ? 503 : mapped.code === "not_found" ? 404 : mapped.code === "forbidden" ? 403 : mapped.code === "rate_limited" ? 429 : 400;
		throw new HttpError(status, mapped.message, mapped.code);
	}

	private async ghJson(workspaceId: string, args: string[], context: string, opts: { timeoutMs?: number } = {}): Promise<unknown> {
		const res = await this.runGh(workspaceId, args, opts);
		const parsed = parseGhJson(res.stdout);
		if (res.code !== 0 && parsed === null) this.fail(res, context);
		if (parsed === null) {
			throw new HttpError(502, `gh 输出不是合法 JSON（${context}）：${firstLine(res.stdout || res.stderr)}`, "gh_output");
		}
		return parsed;
	}

	private async ghJsonInput(
		workspaceId: string,
		args: string[],
		payload: unknown,
		context: string,
		opts: { timeoutMs?: number } = {},
	): Promise<unknown> {
		const res = await this.runGhJson(workspaceId, args, payload, opts);
		const parsed = parseGhJson(res.stdout);
		if (res.code !== 0 && parsed === null) this.fail(res, context);
		return parsed;
	}

	/** Resolve the GitHub repo of a workspace from its git remote. */
	private async resolveRepo(workspaceId: string): Promise<{ remote: string; parsed: ParsedGitRemote } | { code: string; reason: string }> {
		const inside = await this.git(workspaceId, ["rev-parse", "--is-inside-work-tree"]);
		if (inside.code !== 0 || inside.stdout.trim() !== "true") {
			return { code: "no_repo", reason: "当前工作区不是 Git 仓库。" };
		}
		const remotes = await this.git(workspaceId, ["remote"]);
		const list = remotes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
		if (list.length === 0) return { code: "no_remote", reason: "当前仓库没有配置任何远端（git remote）。" };
		const remote = list.includes("origin") ? "origin" : list[0]!;
		const url = await this.git(workspaceId, ["remote", "get-url", remote]);
		const raw = url.stdout.trim();
		const parsed = parseGitRemote(raw);
		if (!parsed) return { code: "no_remote", reason: `远端 ${remote} 指向本地路径（${raw || "未知"}），无法关联 GitHub 仓库。` };
		if (!parsed.isGitHub) {
			return { code: "unsupported_host", reason: `远端主机 ${parsed.host} 暂不支持：当前只集成 GitHub（github.com）。` };
		}
		return { remote, parsed };
	}

	/** Connection state. Never throws: every failure is reported as `available:false` + code + reason. */
	async status(workspaceId: string, opts: { refresh?: boolean } = {}): Promise<GitHubStatus> {
		const cached = this.statusCache.get(workspaceId);
		if (!opts.refresh && cached && Date.now() - cached.at < GitHubService.STATUS_TTL_MS) return cached.value;
		const value = await this.probeStatus(workspaceId);
		this.statusCache.set(workspaceId, { at: Date.now(), value });
		return value;
	}

	private async probeStatus(workspaceId: string): Promise<GitHubStatus> {
		const repoRef = await this.resolveRepo(workspaceId);
		if ("code" in repoRef) return { available: false, code: repoRef.code, reason: repoRef.reason };
		const base: GitHubStatus = { available: false, host: repoRef.parsed.host, remote: repoRef.remote };
		const version = await this.runGh(workspaceId, ["--version"], { timeoutMs: 15_000 });
		if (version.code !== 0) {
			const mapped = describeGhFailure(version, "gh --version");
			if (mapped.code === "gh_missing") {
				const platform = await this.detectPlatform(workspaceId);
				const installCommand = ghInstallCommand(platform);
				return { ...base, code: mapped.code, reason: mapped.message, platform, ...(installCommand ? { installCommand } : {}) };
			}
			return { ...base, code: mapped.code, reason: mapped.message };
		}
		base.ghVersion = version.stdout.trim().split(/\r?\n/)[0] ?? "";
		const auth = await this.runGh(workspaceId, ["auth", "status"], { timeoutMs: 20_000 });
		if (auth.code !== 0) {
			const mapped = describeGhFailure(auth, "gh auth status");
			return { ...base, code: mapped.code === "gh_failed" ? "gh_not_authed" : mapped.code, reason: mapped.message };
		}
		const user = await this.runGh(workspaceId, ["api", "user", "--jq", ".login"], { timeoutMs: 30_000 });
		if (user.code === 0 && user.stdout.trim()) base.login = user.stdout.trim();
		const owner = repoRef.parsed.owner;
		const name = repoRef.parsed.name;
		const repoRes = await this.runGh(
			workspaceId,
			["api", "graphql", "-f", `query=${REPO_GRAPHQL}`, "-f", `owner=${owner}`, "-f", `name=${name}`],
			{ timeoutMs: 60_000 },
		);
		const repoJson = parseGhJson(repoRes.stdout);
		const repo = repoJson ? mapRepoInfo(repoJson) : null;
		if (repoRes.code !== 0 || !repo) {
			const mapped = describeGhFailure(repoRes, `repository ${owner}/${name}`);
			return { ...base, code: mapped.code === "gh_failed" ? "gh_error" : mapped.code, reason: mapped.message };
		}
		return { ...base, available: true, repo };
	}

	private async requireRepo(workspaceId: string): Promise<{ login: string; repo: GitHubRepoInfo }> {
		const st = await this.status(workspaceId);
		if (!st.available || !st.repo) {
			throw new HttpError(st.code === "gh_missing" || st.code === "gh_not_authed" ? 503 : 400, st.reason ?? "GitHub 集成不可用", st.code ?? "github_unavailable");
		}
		return { login: st.login ?? "", repo: st.repo };
	}

	private async detectPlatform(workspaceId: string): Promise<GhPlatform> {
		const backend = await this.workspaces.getBackend(workspaceId);
		const res = await backend.exec('echo "$OS"; uname -s 2>/dev/null', { timeoutMs: 10_000 });
		return parseHostPlatform(res.stdout);
	}

	/* --------------------------- device login -------------------------- */

	/**
	 * Start the GitHub OAuth device flow (what `gh auth login --web` does) so a disconnected workspace can
	 * connect with one click: the UI shows `userCode` + `verificationUri`, then polls `pollLogin` until
	 * GitHub issues a token. The token is piped to `gh auth login --with-token` on the workspace host and
	 * never stored by this app (nor does it appear on a command line).
	 */
	async startLogin(workspaceId: string): Promise<GitHubLoginStart> {
		const version = await this.runGh(workspaceId, ["--version"], { timeoutMs: 15_000 });
		if (version.code !== 0) {
			const mapped = describeGhFailure(version, "gh --version");
			throw new HttpError(mapped.code === "gh_missing" ? 503 : 502, mapped.message, mapped.code);
		}
		// Drop finished sessions before allocating a new one.
		for (const [id, session] of this.loginSessions) if (Date.now() > session.expiresAt) this.loginSessions.delete(id);
		const res = await fetch(GITHUB_DEVICE_CODE_URL, {
			method: "POST",
			headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({ client_id: GITHUB_CLI_CLIENT_ID, scope: GITHUB_LOGIN_SCOPE }).toString(),
		});
		const json = (await res.json().catch(() => null)) as {
			device_code?: string;
			user_code?: string;
			verification_uri?: string;
			expires_in?: number;
			interval?: number;
			error?: string;
			error_description?: string;
		} | null;
		if (!res.ok || !json?.device_code || !json.user_code) {
			throw new HttpError(502, json?.error_description || json?.error || `GitHub 设备授权请求失败（HTTP ${res.status}）`, "github_login_failed");
		}
		const sessionId = randomUUID();
		const intervalSec = Math.max(5, Math.floor(json.interval ?? 5));
		const expiresInSec = Math.max(60, Math.floor(json.expires_in ?? 900));
		const verificationUri = json.verification_uri || "https://github.com/login/device";
		this.loginSessions.set(sessionId, {
			deviceCode: json.device_code,
			userCode: json.user_code,
			verificationUri,
			intervalSec,
			expiresAt: Date.now() + expiresInSec * 1000,
		});
		return { sessionId, userCode: json.user_code, verificationUri, expiresInSec, intervalSec };
	}

	/** One poll step of the device flow. Returns `pending` until the user authorizes on GitHub. */
	async pollLogin(workspaceId: string, sessionId: string): Promise<GitHubLoginPoll> {
		const session = this.loginSessions.get(sessionId);
		if (!session) return { status: "expired", message: "登录会话已失效，请重新点击「一键登录 GitHub」。" };
		if (Date.now() > session.expiresAt) {
			this.loginSessions.delete(sessionId);
			return { status: "expired", message: "验证码已过期，请重新开始。" };
		}
		const res = await fetch(GITHUB_ACCESS_TOKEN_URL, {
			method: "POST",
			headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams({
				client_id: GITHUB_CLI_CLIENT_ID,
				device_code: session.deviceCode,
				grant_type: "urn:ietf:params:oauth:grant-type:device_code",
			}).toString(),
		});
		const json = (await res.json().catch(() => null)) as { access_token?: string; error?: string; error_description?: string } | null;
		if (!json) return { status: "error", message: `GitHub 令牌接口返回异常（HTTP ${res.status}）` };
		if (json.error === "authorization_pending") return { status: "pending", intervalSec: session.intervalSec };
		if (json.error === "slow_down") {
			session.intervalSec += 5;
			return { status: "pending", intervalSec: session.intervalSec };
		}
		if (json.error === "expired_token") {
			this.loginSessions.delete(sessionId);
			return { status: "expired", message: "验证码已过期，请重新开始。" };
		}
		if (json.error === "access_denied") {
			this.loginSessions.delete(sessionId);
			return { status: "denied", message: "你取消了 GitHub 授权。" };
		}
		if (!json.access_token) return { status: "error", message: json.error_description || json.error || "GitHub 未返回访问令牌。" };
		const installed = await this.loginWithToken(workspaceId, json.access_token);
		if (!installed.ok) return { status: "error", message: installed.message };
		this.loginSessions.delete(sessionId);
		this.statusCache.delete(workspaceId);
		const st = await this.status(workspaceId, { refresh: true });
		return { status: "connected", ...(st.login ? { login: st.login } : {}), ...(st.available ? {} : { message: st.reason ?? "" }) };
	}

	/** Hand the token to `gh auth login --with-token` over stdin (never on the command line). */
	private async loginWithToken(workspaceId: string, token: string): Promise<{ ok: true } | { ok: false; message: string }> {
		const backend = await this.workspaces.getBackend(workspaceId);
		const encoded = Buffer.from(token, "utf8").toString("base64");
		const command = `printf '%s' ${shellQuote(encoded)} | base64 -d | GH_PROMPT_DISABLED=1 NO_COLOR=1 gh auth login --hostname github.com --git-protocol https --with-token`;
		const res = await backend.exec(command, { timeoutMs: 30_000 });
		if (res.exitCode !== 0) {
			const mapped = describeGhFailure({ code: res.exitCode, stdout: res.stdout, stderr: res.stderr }, "gh auth login --with-token");
			return { ok: false, message: mapped.message };
		}
		return { ok: true };
	}

	/* ------------------------------- PRs ------------------------------ */

	async listPulls(
		workspaceId: string,
		opts: { state?: "open" | "closed" | "merged" | "all"; head?: string; search?: string; limit?: number } = {},
	): Promise<GitHubPullSummary[]> {
		await this.requireRepo(workspaceId);
		const state = opts.state && ["open", "closed", "merged", "all"].includes(opts.state) ? opts.state : "open";
		const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 20)));
		const args = ["pr", "list", "--state", state, "--limit", String(limit), "--json", PR_LIST_FIELDS];
		if (opts.head?.trim()) {
			assertBranchName(opts.head.trim());
			args.push("--head", opts.head.trim());
		}
		if (opts.search?.trim()) args.push("--search", opts.search.trim());
		const json = await this.ghJson(workspaceId, args, "pr list");
		const rows = Array.isArray(json) ? json : [];
		return rows.map(mapPullSummary);
	}

	/** The most relevant PR for a branch: open PRs first, newest first. */
	async pullForBranch(workspaceId: string, branch: string): Promise<GitHubPullSummary | null> {
		if (!branch.trim()) return null;
		const open = await this.listPulls(workspaceId, { state: "open", head: branch, limit: 5 });
		if (open.length > 0) return open[0]!;
		const merged = await this.listPulls(workspaceId, { state: "merged", head: branch, limit: 3 });
		return merged[0] ?? null;
	}

	async pull(workspaceId: string, number: number): Promise<GitHubPullDetail> {
		const { login, repo } = await this.requireRepo(workspaceId);
		const [owner, name] = repo.nameWithOwner.split("/");
		const json = await this.ghJson(workspaceId, ["pr", "view", String(number), "--json", PR_VIEW_FIELDS], `pr view #${number}`);
		let threads: GitHubReviewThread[] = [];
		let comments: GitHubComment[] = [];
		const graph = await this.runGh(
			workspaceId,
			[
				"api",
				"graphql",
				"-f",
				`query=${PR_COMMENTS_GRAPHQL}`,
				"-f",
				`owner=${owner}`,
				"-f",
				`name=${name}`,
				"-F",
				`number=${number}`,
			],
			{ timeoutMs: 60_000 },
		);
		const parsedGraph = parseGhJson(graph.stdout);
		if (parsedGraph) {
			const mapped = mapReviewThreads(parsedGraph);
			threads = mapped.threads;
			comments = mapped.comments;
		}
		return mapPullDetail(json, { threads, comments, login, repo });
	}

	/** Unified patch of a pull request (`gh pr diff`), truncated like every other diff in the app. */
	async pullDiff(workspaceId: string, number: number): Promise<{ path: string; diff: string }> {
		await this.requireRepo(workspaceId);
		const res = await this.runGh(workspaceId, ["pr", "diff", String(number)], { timeoutMs: 120_000 });
		if (res.code !== 0 && !res.stdout.trim()) this.fail(res, `pr diff #${number}`);
		const diff = res.stdout.length > MAX_DIFF_CHARS ? `${res.stdout.slice(0, MAX_DIFF_CHARS)}\n…（diff 过长，已截断）` : res.stdout;
		return { path: `#${number}`, diff };
	}

	async createPull(workspaceId: string, input: GitHubCreatePullInput): Promise<GitHubPullDetail> {
		await this.requireRepo(workspaceId);
		assertBranchName(input.base);
		assertBranchName(input.head);
		const args = ["pr", "create", "--base", input.base, "--head", input.head, "--title", input.title];
		if (input.body?.trim()) args.push("--body", input.body);
		if (input.draft) args.push("--draft");
		const res = await this.runGh(workspaceId, args, { timeoutMs: 120_000 });
		if (res.code !== 0) this.fail(res, "pr create");
		const url = res.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith("http")) ?? "";
		const num = url.match(/\/pull\/(\d+)/);
		if (num?.[1]) {
			const detail = await this.pull(workspaceId, Number(num[1]));
			return detail;
		}
		const created = parseGhJson(res.stdout) as { number?: number } | null;
		if (created?.number) return this.pull(workspaceId, Number(created.number));
		throw new HttpError(502, `PR 创建命令已执行但无法解析结果：${firstLine(res.stdout || res.stderr)}`, "gh_output");
	}

	async closePull(workspaceId: string, number: number): Promise<GitHubActionResult> {
		await this.requireRepo(workspaceId);
		const res = await this.runGh(workspaceId, ["pr", "close", String(number)]);
		if (res.code !== 0) this.fail(res, `close #${number}`);
		return { ok: true, message: `已关闭 PR #${number}` };
	}

	async reopenPull(workspaceId: string, number: number): Promise<GitHubActionResult> {
		await this.requireRepo(workspaceId);
		const res = await this.runGh(workspaceId, ["pr", "reopen", String(number)]);
		if (res.code !== 0) this.fail(res, `reopen #${number}`);
		return { ok: true, message: `已重新打开 PR #${number}` };
	}

	async markPullReady(workspaceId: string, number: number): Promise<GitHubActionResult> {
		await this.requireRepo(workspaceId);
		const res = await this.runGh(workspaceId, ["pr", "ready", String(number)]);
		if (res.code !== 0) this.fail(res, `ready #${number}`);
		return { ok: true, message: `PR #${number} 已标记为可评审` };
	}

	async mergePull(workspaceId: string, input: GitHubPullMergeInput): Promise<GitHubActionResult> {
		await this.requireRepo(workspaceId);
		const flag = input.method === "squash" ? "--squash" : input.method === "rebase" ? "--rebase" : "--merge";
		const args = ["pr", "merge", String(input.number), flag];
		if (input.auto) args.push("--auto");
		if (input.deleteBranch) args.push("--delete-branch");
		const res = await this.runGh(workspaceId, args, { timeoutMs: 120_000 });
		if (res.code !== 0) this.fail(res, `merge #${input.number}`);
		return {
			ok: true,
			message: input.auto ? `PR #${input.number} 已启用自动合并（满足条件后自动合并）` : `PR #${input.number} 已合并`,
		};
	}

	async disableAutoMerge(workspaceId: string, number: number): Promise<GitHubActionResult> {
		const { login, repo } = await this.requireRepo(workspaceId);
		const view = await this.ghJson(workspaceId, ["pr", "view", String(number), "--json", "id"], `pr view #${number}`);
		const id = (view as { id?: string } | null)?.id;
		if (!id) throw new HttpError(502, "无法读取 PR 节点 ID", "gh_output");
		const res = await this.runGh(
			workspaceId,
			["api", "graphql", "-f", `query=${DISABLE_AUTO_MERGE_GRAPHQL}`, "-f", `id=${id}`],
			{ timeoutMs: 60_000 },
		);
		if (res.code !== 0) this.fail(res, `disable auto-merge #${number}`);
		void login;
		void repo;
		return { ok: true, message: `已取消 PR #${number} 的自动合并` };
	}

	async submitReview(workspaceId: string, input: GitHubPullReviewInput): Promise<GitHubActionResult> {
		await this.requireRepo(workspaceId);
		const body = input.body?.trim() ?? "";
		if ((input.event === "request_changes" || input.event === "comment") && !body) {
			throw badRequest(input.event === "request_changes" ? "要求修改必须填写评审说明" : "评论评审必须填写评审说明");
		}
		const flag = input.event === "approve" ? "--approve" : input.event === "request_changes" ? "--request-changes" : "--comment";
		const args = ["pr", "review", String(input.number), flag];
		if (body) args.push("--body", body);
		const res = await this.runGh(workspaceId, args, { timeoutMs: 60_000 });
		if (res.code !== 0) this.fail(res, `review #${input.number}`);
		const label = input.event === "approve" ? "已批准" : input.event === "request_changes" ? "已要求修改" : "已提交评审意见";
		return { ok: true, message: `${label} PR #${input.number}` };
	}

	/** Conversation comment on a pull request. */
	async commentPull(workspaceId: string, number: number, body: string): Promise<GitHubActionResult> {
		const { repo } = await this.requireRepo(workspaceId);
		const res = await this.runGhJson(
			workspaceId,
			["api", "-X", "POST", `repos/${repo.nameWithOwner}/issues/${number}/comments`],
			{ body },
		);
		if (res.code !== 0) this.fail(res, `comment #${number}`);
		return { ok: true, message: `已评论 PR #${number}` };
	}

	/** Reply to a review-thread comment (inline comment). */
	async replyThread(workspaceId: string, number: number, commentId: number, body: string): Promise<GitHubActionResult> {
		const { repo } = await this.requireRepo(workspaceId);
		const payload = await this.ghJsonInput(
			workspaceId,
			["api", "-X", "POST", `repos/${repo.nameWithOwner}/pulls/${number}/comments/${commentId}/replies`],
			{ body },
			`reply #${commentId}`,
		);
		if (!payload) throw new HttpError(502, "回复评论失败：响应为空", "gh_output");
		return { ok: true, message: "已回复该评论" };
	}

	/** Add or remove one of GitHub's eight reactions on a comment node id. */
	async setReaction(workspaceId: string, subjectId: string, content: string, remove: boolean): Promise<GitHubActionResult> {
		await this.requireRepo(workspaceId);
		if (!/^[A-Za-z0-9_+/=-]+$/.test(subjectId)) throw badRequest("无效的评论节点 ID");
		const gqlContent = GRAPHQL_REACTION_IN[content] ?? content;
		const mutation = remove ? REMOVE_REACTION_GRAPHQL : ADD_REACTION_GRAPHQL;
		const res = await this.runGh(
			workspaceId,
			["api", "graphql", "-f", `query=${mutation}`, "-f", `subject=${subjectId}`, "-f", `content=${gqlContent}`],
			{ timeoutMs: 60_000 },
		);
		if (res.code !== 0) this.fail(res, remove ? "remove reaction" : "add reaction");
		return { ok: true, message: remove ? "已移除表情反应" : "已添加表情反应" };
	}

	/* --------------------------- checks / logs ------------------------- */

	async listChecks(workspaceId: string, number: number): Promise<GitHubCheck[]> {
		await this.requireRepo(workspaceId);
		// `gh pr checks` exits non-zero whenever a check is failing or pending — only stdout matters.
		const res = await this.runGh(
			workspaceId,
			["pr", "checks", String(number), "--json", "name,state,bucket,link,description,event,workflow,startedAt,completedAt"],
			{ timeoutMs: 60_000 },
		);
		const parsed = parseGhJson(res.stdout);
		if (parsed === null) {
			if (res.code !== 0) this.fail(res, `checks #${number}`);
			return [];
		}
		return mapChecksCli(parsed);
	}

	/** Load the log of a failed GitHub Actions check (parsed from the check's details URL). */
	async checkLog(workspaceId: string, link: string): Promise<GitHubCheckLog> {
		await this.requireRepo(workspaceId);
		const { runId, jobId } = parseActionsUrl(link);
		if (!runId) {
			return { available: false, link, log: "", message: "该检查不是 GitHub Actions 任务，无法读取日志；可点击链接在浏览器中查看。" };
		}
		const args = ["run", "view", runId, ...(jobId ? ["--job", jobId] : []), "--log"];
		const res = await this.runGh(workspaceId, args, { timeoutMs: 120_000 });
		if (res.code !== 0 && !res.stdout.trim()) {
			const mapped = describeGhFailure(res, `run ${runId}`);
			return { available: false, link, runId, ...(jobId ? { jobId } : {}), log: "", message: mapped.message };
		}
		const raw = res.stdout || res.stderr;
		const truncated = raw.length > MAX_LOG_CHARS;
		return {
			available: true,
			link,
			runId,
			...(jobId ? { jobId } : {}),
			log: truncated ? raw.slice(raw.length - MAX_LOG_CHARS) : raw,
			...(truncated ? { truncated: true } : {}),
		};
	}

	/* ------------------------------ issues ----------------------------- */

	async listIssues(
		workspaceId: string,
		opts: { state?: "open" | "closed" | "all"; search?: string; limit?: number } = {},
	): Promise<GitHubIssueSummary[]> {
		await this.requireRepo(workspaceId);
		const state = opts.state && ["open", "closed", "all"].includes(opts.state) ? opts.state : "open";
		const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 20)));
		const args = [
			"issue",
			"list",
			"--state",
			state,
			"--limit",
			String(limit),
			"--json",
			"number,title,state,author,labels,assignees,createdAt,updatedAt,comments,url",
		];
		if (opts.search?.trim()) args.push("--search", opts.search.trim());
		const json = await this.ghJson(workspaceId, args, "issue list");
		return (Array.isArray(json) ? json : []).map(mapIssueSummary);
	}

	async issue(workspaceId: string, number: number): Promise<GitHubIssueDetail> {
		const { repo } = await this.requireRepo(workspaceId);
		const [owner, name] = repo.nameWithOwner.split("/");
		const json = await this.ghJson(
			workspaceId,
			["issue", "view", String(number), "--json", "number,title,state,body,author,labels,assignees,createdAt,updatedAt,url"],
			`issue view #${number}`,
		);
		let commentList: GitHubComment[] = [];
		const graph = await this.runGh(
			workspaceId,
			[
				"api",
				"graphql",
				"-f",
				`query=${ISSUE_COMMENTS_GRAPHQL}`,
				"-f",
				`owner=${owner}`,
				"-f",
				`name=${name}`,
				"-F",
				`number=${number}`,
			],
			{ timeoutMs: 60_000 },
		);
		const parsed = parseGhJson(graph.stdout);
		if (parsed) commentList = mapIssueComments(parsed);
		return mapIssueDetail(json, commentList);
	}

	async commentIssue(workspaceId: string, number: number, body: string): Promise<GitHubActionResult> {
		const { repo } = await this.requireRepo(workspaceId);
		const payload = await this.ghJsonInput(
			workspaceId,
			["api", "-X", "POST", `repos/${repo.nameWithOwner}/issues/${number}/comments`],
			{ body },
			`comment issue #${number}`,
		);
		if (!payload) throw new HttpError(502, "评论失败：响应为空", "gh_output");
		return { ok: true, message: `已评论议题 #${number}` };
	}

	async setIssueState(workspaceId: string, number: number, state: "open" | "closed"): Promise<GitHubActionResult> {
		await this.requireRepo(workspaceId);
		const res = await this.runGh(workspaceId, ["issue", state === "closed" ? "close" : "reopen", String(number)]);
		if (res.code !== 0) this.fail(res, `issue ${state} #${number}`);
		return { ok: true, message: state === "closed" ? `已关闭议题 #${number}` : `已重新打开议题 #${number}` };
	}

	async editIssueLabels(workspaceId: string, input: GitHubIssueLabelsInput): Promise<GitHubActionResult> {
		await this.requireRepo(workspaceId);
		const args = ["issue", "edit", String(input.number)];
		for (const label of input.add ?? []) args.push("--add-label", label);
		for (const label of input.remove ?? []) args.push("--remove-label", label);
		if (args.length === 4) throw badRequest("没有需要修改的标签");
		const res = await this.runGh(workspaceId, args);
		if (res.code !== 0) this.fail(res, `issue labels #${input.number}`);
		return { ok: true, message: `已更新议题 #${input.number} 的标签` };
	}

	async createIssue(workspaceId: string, input: GitHubIssueCreateInput): Promise<GitHubIssueSummary> {
		await this.requireRepo(workspaceId);
		const args = ["issue", "create", "--title", input.title];
		if (input.body?.trim()) args.push("--body", input.body);
		const res = await this.runGh(workspaceId, args, { timeoutMs: 60_000 });
		if (res.code !== 0) this.fail(res, "issue create");
		const url = res.stdout.split(/\r?\n/).map((l) => l.trim()).find((l) => l.startsWith("http")) ?? "";
		const num = url.match(/\/issues\/(\d+)/);
		if (!num?.[1]) throw new HttpError(502, `议题已提交但无法解析编号：${firstLine(res.stdout || res.stderr)}`, "gh_output");
		return (await this.issue(workspaceId, Number(num[1]))) as GitHubIssueSummary;
	}

	/** Create and check out a branch named after an issue (`issue-<n>-<slug>` unless a name is given). */
	async branchFromIssue(workspaceId: string, input: GitHubBranchFromIssueInput): Promise<GitHubActionResult> {
		await this.requireRepo(workspaceId);
		const json = (await this.ghJson(
			workspaceId,
			["issue", "view", String(input.number), "--json", "number,title"],
			`issue view #${input.number}`,
		)) as { title?: string };
		const name = input.name?.trim() || `issue-${input.number}-${slugifyBranchName(json?.title ?? "")}`;
		assertBranchName(name);
		const res = await this.git(workspaceId, ["checkout", "-b", name]);
		if (res.code !== 0) {
			throw new HttpError(400, `${res.stderr || res.stdout}`.trim() || "创建分支失败", "git_failed");
		}
		return { ok: true, message: `已从议题 #${input.number} 创建并切换到分支 ${name}` };
	}
}
