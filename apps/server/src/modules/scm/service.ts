import type {
	ScmCommitDetail,
	ScmCommitFile,
	ScmDiffResult,
	ScmFileChange,
	ScmLogEntry,
	ScmStashEntry,
	ScmStatus,
	ScmSyncResult,
} from "@app/protocol";
import { HttpError, badRequest } from "../../infra/errors.js";
import { shellQuote, type WorkspaceService } from "../workspaces/index.js";

interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

const MAX_DIFF_CHARS = 300_000;
const DEFAULT_LOG_LIMIT = 30;
const MAX_LOG_LIMIT = 200;
const EMPTY_TREE_HASH = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export interface ScmLogPage {
	entries: ScmLogEntry[];
	hasMore: boolean;
}

/** Parse `git status --porcelain=v1 -z --branch` output. */
export function parsePorcelainStatus(raw: string): ScmStatus {
	const parts = raw.split("\0");
	const result: ScmStatus = {
		isRepo: true,
		branch: "",
		remote: "",
		hasCommits: true,
		ahead: 0,
		behind: 0,
		files: [],
		operation: "",
		conflicts: [],
	};
	let i = 0;
	while (i < parts.length) {
		const entry = parts[i++]!;
		if (!entry) continue;
		if (entry.startsWith("## ")) {
			parseBranchLine(entry.slice(3), result);
			continue;
		}
		if (entry.length < 4) continue;
		const index = entry[0]!;
		const working = entry[1]!;
		const path = entry.slice(3);
		let origPath: string | undefined;
		if (index === "R" || index === "C" || working === "R" || working === "C") {
			origPath = parts[i++];
		}
		const file = toFileChange(path, index, working, origPath);
		result.files.push(file);
	}
	return result;
}

function parseBranchLine(line: string, out: ScmStatus): void {
	// Examples: "main...origin/main [ahead 1, behind 2]", "No commits yet on main", "HEAD (no branch)"
	let rest = line.trim();
	if (/^No commits yet on /i.test(rest) || /^Initial commit on /i.test(rest)) {
		out.branch = rest.replace(/^(No commits yet on|Initial commit on) /i, "").trim();
		out.hasCommits = false;
		return;
	}
	const ahead = rest.match(/ahead (\d+)/);
	if (ahead) out.ahead = Number(ahead[1]);
	const behind = rest.match(/behind (\d+)/);
	if (behind) out.behind = Number(behind[1]);
	rest = rest.replace(/\s*\[[^\]]*\]\s*$/, "");
	const dots = rest.indexOf("...");
	if (dots >= 0) {
		out.branch = rest.slice(0, dots);
		out.upstream = rest.slice(dots + 3);
	} else {
		out.branch = rest;
	}
}

/** Unmerged (conflicted) entries: coarse "U" or the two-letter porcelain codes (AA, DD, AU, UA, DU, UD, UU). */
function isConflict(file: ScmFileChange): boolean {
	if (file.index === "?" && file.working === "?") return false;
	if (file.status === "U") return true;
	const xy = `${file.index}${file.working}`;
	return UNMERGED_CODES.has(xy);
}

const UNMERGED_CODES = new Set(["DD", "AU", "UD", "UA", "DU", "AA", "UU"]);

function toFileChange(path: string, index: string, working: string, origPath?: string): ScmFileChange {
	const untracked = index === "?" && working === "?";
	const unmerged = !untracked && UNMERGED_CODES.has(`${index}${working}`);
	const staged = !untracked && !unmerged && index !== " " && index !== "?";
	const unstaged = untracked || unmerged || (working !== " " && working !== "?" && working !== "!");
	let status: string;
	if (untracked) status = "??";
	else if (unmerged || index === "U" || working === "U") status = "U";
	else status = (working !== " " ? working : index).trim() || "M";
	return {
		path,
		...(origPath ? { origPath } : {}),
		index,
		working,
		status,
		staged,
		unstaged,
	};
}

/** Parse NUL-separated `git diff --name-status -z` output. */
export function parseNameStatusZ(raw: string): ScmCommitFile[] {
	const tokens = raw.split("\0");
	const files: ScmCommitFile[] = [];
	let i = 0;
	while (i < tokens.length) {
		const token = tokens[i++];
		if (!token) continue;
		const code = token[0] ?? "M";
		if (code === "R" || code === "C") {
			const oldPath = tokens[i++] ?? "";
			const newPath = tokens[i++] ?? "";
			if (newPath) files.push({ path: newPath, oldPath, status: code });
		} else {
			const path = tokens[i++] ?? "";
			if (path) files.push({ path, status: code });
		}
	}
	return files;
}

/** Git operations executed through the workspace's ExecutionBackend (works for local and SSH workspaces). */
export class ScmService {
	constructor(private readonly workspaces: WorkspaceService) {}

	async status(workspaceId: string): Promise<ScmStatus> {
		const repo = await this.run(workspaceId, ["rev-parse", "--is-inside-work-tree"]);
		if (repo.code !== 0 || repo.stdout.trim() !== "true") {
			return {
				isRepo: false,
				branch: "",
				remote: "",
				hasCommits: false,
				ahead: 0,
				behind: 0,
				files: [],
				operation: "",
				conflicts: [],
			};
		}
		const res = await this.git(workspaceId, ["status", "--porcelain=v1", "-z", "--branch"]);
		const parsed = parsePorcelainStatus(res.stdout);
		if (!parsed.branch || parsed.branch.startsWith("HEAD")) {
			const branch = await this.run(workspaceId, ["rev-parse", "--abbrev-ref", "HEAD"]);
			if (branch.code === 0) parsed.branch = branch.stdout.trim();
		}
		const hasHead = await this.run(workspaceId, ["rev-parse", "--verify", "HEAD"]);
		parsed.hasCommits = hasHead.code === 0;
		const remotes = await this.run(workspaceId, ["remote"]);
		if (remotes.code === 0) {
			const list = remotes.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
			parsed.remote = list.includes("origin") ? "origin" : (list[0] ?? "");
		}
		parsed.operation = await this.operationState(workspaceId);
		parsed.conflicts = parsed.files.filter(isConflict).map((f) => f.path);
		return parsed;
	}

	/** Detect an in-progress merge / rebase / cherry-pick / revert by looking for the marker files in .git. */
	private async operationState(workspaceId: string): Promise<string> {
		const res = await this.run(workspaceId, [
			"rev-parse",
			"--git-dir",
		]);
		const gitDir = res.stdout.trim();
		if (res.code !== 0 || !gitDir) return "";
		const probe = [
			`d=${shellQuote(gitDir)}`,
			'if [ -d "$d/rebase-merge" ] || [ -d "$d/rebase-apply" ]; then echo rebase; ' +
				'elif [ -f "$d/MERGE_HEAD" ]; then echo merge; ' +
				'elif [ -f "$d/CHERRY_PICK_HEAD" ]; then echo cherry-pick; ' +
				'elif [ -f "$d/REVERT_HEAD" ]; then echo revert; fi',
		].join("; ");
		const backend = await this.workspaces.getBackend(workspaceId);
		const out = await backend.exec(probe, { timeoutMs: 15_000 });
		const line = out.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
		return line && ["rebase", "merge", "cherry-pick", "revert"].includes(line) ? line : "";
	}

	async init(workspaceId: string): Promise<ScmStatus> {
		await this.runChecked(workspaceId, ["init"]);
		return this.status(workspaceId);
	}

	async diff(workspaceId: string, path: string, staged: boolean): Promise<ScmDiffResult> {
		assertSafePath(path);
		let res = await this.git(workspaceId, ["diff", "--no-color", ...(staged ? ["--cached"] : []), "--", path]);
		if (!res.stdout.trim() && !staged) {
			// Untracked files have no regular diff; show them as an added file against /dev/null.
			const info = await this.status(workspaceId);
			const file = info.files.find((f) => f.path === path);
			if (file?.status === "??") {
				const added = await this.run(workspaceId, ["diff", "--no-color", "--no-index", "--", "/dev/null", path]);
				if (added.stdout.trim()) res = added;
				else if (added.stderr.trim() && added.code > 1) throw new HttpError(400, added.stderr.trim(), "git_failed");
			}
		}
		return { path, diff: truncate(res.stdout) };
	}

	async showCommit(workspaceId: string, hash: string): Promise<ScmDiffResult> {
		assertHash(hash);
		const res = await this.git(workspaceId, ["show", "--no-color", "--stat", "--patch", hash]);
		return { path: hash, diff: truncate(res.stdout) };
	}

	async commitDetail(workspaceId: string, hash: string, filePath?: string): Promise<ScmCommitDetail> {
		assertHash(hash);
		if (filePath) assertSafePath(filePath);
		const meta = await this.git(workspaceId, [
			"show",
			"-s",
			"--format=%H%x1f%P%x1f%an%x1f%aI%x1f%s%x1f%b",
			hash,
		]);
		const [fullHash = hash, parentsRaw = "", author = "", date = "", subject = "", body = ""] = meta.stdout
			.replace(/\r?\n$/, "")
			.split("\x1f");
		const parents = parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [];
		const range = parents.length > 0 ? [parents[0]!, hash] : [EMPTY_TREE_HASH, hash];
		const nameStatus = await this.git(workspaceId, [
			"diff",
			"--no-color",
			"--find-renames",
			"--name-status",
			"-z",
			...range,
		]);
		const files = parseNameStatusZ(nameStatus.stdout);
		const diffArgs = ["diff", "--no-color", "--find-renames", ...(filePath ? [] : ["--stat=120", "--patch"]), ...range];
		if (filePath) diffArgs.push("--", filePath);
		const patch = await this.git(workspaceId, diffArgs);
		return {
			hash: fullHash,
			parents,
			author,
			date,
			subject,
			body: body.trim(),
			files,
			diff: truncate(patch.stdout),
		};
	}

	async commitFileDiff(workspaceId: string, hash: string, filePath: string): Promise<ScmDiffResult> {
		assertHash(hash);
		assertSafePath(filePath);
		const detail = await this.commitDetail(workspaceId, hash, filePath);
		return { path: filePath, diff: detail.diff };
	}

	async stage(workspaceId: string, paths: string[]): Promise<{ ok: true; message: string }> {
		paths.forEach(assertSafePath);
		const args = paths.length > 0 ? ["add", "--", ...paths] : ["add", "-A"];
		const res = await this.runChecked(workspaceId, args);
		return { ok: true, message: res.trim() || "已暂存" };
	}

	async unstage(workspaceId: string, paths: string[]): Promise<{ ok: true; message: string }> {
		paths.forEach(assertSafePath);
		const hasHead = (await this.run(workspaceId, ["rev-parse", "--verify", "HEAD"])).code === 0;
		let res: GitResult;
		if (hasHead) {
			res = await this.run(workspaceId, ["reset", "-q", "HEAD", "--", ...(paths.length > 0 ? paths : ["."])]);
		} else if (paths.length > 0) {
			res = await this.run(workspaceId, ["rm", "--cached", "-r", "-q", "--", ...paths]);
		} else {
			res = await this.run(workspaceId, ["rm", "-r", "--cached", "-q", "."]);
		}
		if (res.code !== 0) throw new HttpError(400, (res.stderr || res.stdout).trim() || "取消暂存失败", "git_failed");
		return { ok: true, message: "已取消暂存" };
	}

	/**
	 * Discard working tree changes. Tracked files are restored to HEAD; untracked (and newly added
	 * never-committed) files are removed. Empty `paths` discards all unstaged/untracked changes.
	 */
	async discard(workspaceId: string, paths: string[]): Promise<{ ok: true; message: string }> {
		paths.forEach(assertSafePath);
		const status = await this.status(workspaceId);
		if (!status.isRepo) throw badRequest("Not a git repository");
		const targets = paths.length > 0
			? status.files.filter((f) => paths.some((p) => f.path === p || f.origPath === p))
			: status.files;
		const trackedPaths: string[] = [];
		const untrackedPaths: string[] = [];
		for (const f of targets) {
			const isUntracked = f.status === "??" || (f.index === "?" && f.working === "?");
			const isAddedInIndex = f.index === "A" && f.working === " ";
			if (isUntracked || isAddedInIndex) untrackedPaths.push(f.path);
			else if (f.unstaged || paths.length > 0) trackedPaths.push(f.path);
		}
		if (trackedPaths.length > 0) {
			const hasHead = (await this.run(workspaceId, ["rev-parse", "--verify", "HEAD"])).code === 0;
			const restoreArgs = hasHead
				? ["checkout", "HEAD", "--", ...trackedPaths]
				: ["checkout", "--", ...trackedPaths];
			const res = await this.run(workspaceId, restoreArgs);
			if (res.code !== 0) throw new HttpError(400, combinedOutput(res) || "丢弃更改失败", "git_failed");
		}
		if (untrackedPaths.length > 0) {
			const res = await this.run(workspaceId, ["clean", "-fd", "--", ...untrackedPaths]);
			if (res.code !== 0) throw new HttpError(400, combinedOutput(res) || "清理未跟踪文件失败", "git_failed");
		}
		return { ok: true, message: `已丢弃 ${targets.length} 个文件的更改` };
	}

	async commit(workspaceId: string, message: string): Promise<{ ok: true; message: string }> {
		if (!message.trim()) throw badRequest("提交信息不能为空");
		const res = await this.run(workspaceId, ["commit", "-m", message]);
		if (res.code !== 0) {
			throw new HttpError(400, combinedOutput(res) || "提交失败", "git_failed");
		}
		return { ok: true, message: res.stdout.trim() || "提交成功" };
	}

	async log(workspaceId: string, opts: { limit?: number; skip?: number; query?: string } = {}): Promise<ScmLogPage> {
		const repo = await this.run(workspaceId, ["rev-parse", "--verify", "HEAD"]);
		if (repo.code !== 0) return { entries: [], hasMore: false };
		const limit = Math.max(1, Math.min(MAX_LOG_LIMIT, Math.floor(opts.limit ?? DEFAULT_LOG_LIMIT)));
		const skip = Math.max(0, Math.floor(opts.skip ?? 0));
		const args = [
			"log",
			`--max-count=${limit + 1}`,
			`--skip=${skip}`,
			"--pretty=format:%H%x1f%h%x1f%an%x1f%ar%x1f%s%x1f%P%x1f%D",
		];
		const query = opts.query?.trim();
		if (query) args.push(`--grep=${query}`, "-i");
		const res = await this.git(workspaceId, args);
		const all: ScmLogEntry[] = [];
		for (const line of res.stdout.split(/\r?\n/)) {
			if (!line.trim()) continue;
			const [hash, shortHash, author, date, subject, parentsRaw = "", refs = ""] = line.split("\x1f");
			if (!hash || !shortHash) continue;
			all.push({
				hash,
				shortHash,
				author: author ?? "",
				date: date ?? "",
				subject: subject ?? "",
				parents: parentsRaw.trim() ? parentsRaw.trim().split(/\s+/) : [],
				refs: refs.trim(),
			});
		}
		return { entries: all.slice(0, limit), hasMore: all.length > limit };
	}

	async branches(workspaceId: string): Promise<string[]> {
		const res = await this.run(workspaceId, ["branch", "--format=%(refname:short)"]);
		if (res.code !== 0) return [];
		return res.stdout
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);
	}

	async checkout(workspaceId: string, branch: string): Promise<{ ok: true; message: string }> {
		assertRefName(branch);
		const res = await this.run(workspaceId, ["checkout", branch]);
		if (res.code !== 0) throw new HttpError(400, combinedOutput(res) || "切换分支失败", "git_failed");
		return { ok: true, message: combinedOutput(res) || `已切换到 ${branch}` };
	}

	async createBranch(workspaceId: string, branch: string): Promise<{ ok: true; message: string }> {
		assertRefName(branch);
		const res = await this.run(workspaceId, ["checkout", "-b", branch]);
		if (res.code !== 0) throw new HttpError(400, combinedOutput(res) || "创建分支失败", "git_failed");
		return { ok: true, message: combinedOutput(res) || `已创建并切换到 ${branch}` };
	}

	async remoteBranches(workspaceId: string): Promise<string[]> {
		const res = await this.run(workspaceId, ["branch", "-r", "--format=%(refname:short)"]);
		if (res.code !== 0) return [];
		return res.stdout
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter((l) => l && !l.endsWith("/HEAD"));
	}

	async checkoutRemote(workspaceId: string, remoteBranch: string): Promise<{ ok: true; message: string }> {
		assertRefName(remoteBranch);
		const slash = remoteBranch.indexOf("/");
		if (slash <= 0 || slash === remoteBranch.length - 1) throw badRequest(`Invalid remote branch: ${remoteBranch}`);
		const localName = remoteBranch.slice(slash + 1);
		const locals = await this.branches(workspaceId);
		const args = locals.includes(localName)
			? ["checkout", localName]
			: ["checkout", "-b", localName, "--track", remoteBranch];
		const res = await this.run(workspaceId, args);
		if (res.code !== 0) throw new HttpError(400, combinedOutput(res) || "检出远程分支失败", "git_failed");
		return { ok: true, message: combinedOutput(res) || `已切换到跟踪分支 ${localName} (${remoteBranch})` };
	}

	async stashList(workspaceId: string): Promise<ScmStashEntry[]> {
		const res = await this.run(workspaceId, ["stash", "list", "--pretty=format:%gd%x1f%H%x1f%s"]);
		if (res.code !== 0) return [];
		const out: ScmStashEntry[] = [];
		for (const line of res.stdout.split(/\r?\n/)) {
			if (!line.trim()) continue;
			const [ref, hash, ...rest] = line.split("\x1f");
			if (ref) out.push({ ref, hash: hash ?? "", subject: rest.join("\x1f") });
		}
		return out;
	}

	async stashPush(workspaceId: string, opts: { message?: string; includeUntracked?: boolean } = {}): Promise<{ ok: true; message: string }> {
		const args = ["stash", "push"];
		if (opts.includeUntracked) args.push("-u");
		if (opts.message?.trim()) args.push("-m", opts.message.trim());
		const res = await this.run(workspaceId, args);
		if (res.code !== 0) throw new HttpError(400, combinedOutput(res) || "Stash 失败", "git_failed");
		return { ok: true, message: combinedOutput(res) || "已保存到 stash" };
	}

	async stashAction(workspaceId: string, action: "pop" | "apply" | "drop", ref: string): Promise<{ ok: true; message: string }> {
		if (!/^stash@\{\d+\}$/.test(ref)) throw badRequest("Invalid stash ref");
		const res = await this.run(workspaceId, ["stash", action, ref]);
		if (res.code !== 0) throw new HttpError(400, combinedOutput(res) || `stash ${action} 失败`, "git_failed");
		return { ok: true, message: combinedOutput(res) || `stash ${action} 完成` };
	}

	/** Split a unified diff into its file header and individual hunks (pure, exported for tests). */
	/**
	 * Stage, unstage or discard a single diff hunk by applying a filtered patch to git.
	 */
	async applyHunk(
		workspaceId: string,
		input: { path: string; staged: boolean; hunkIndex: number; action: "stage" | "unstage" | "discard" },
	): Promise<{ ok: true; message: string }> {
		assertSafePath(input.path);
		const status = await this.status(workspaceId);
		const file = status.files.find((f) => f.path === input.path);
		const untracked = file?.status === "??";

		let diffText: string;
		if (untracked && input.action === "stage") {
			const res = await this.run(workspaceId, ["diff", "--no-color", "--no-index", "--", "/dev/null", input.path]);
			if (res.code > 1) throw new HttpError(400, combinedOutput(res) || "无法生成未跟踪文件补丁", "git_failed");
			diffText = res.stdout;
		} else {
			const extra = input.staged ? ["--cached"] : [];
			const res = await this.git(workspaceId, ["diff", "--no-color", ...extra, "--", input.path]);
			diffText = res.stdout;
		}

		const patch = extractSingleHunk(diffText, input.hunkIndex);
		if (!patch) throw badRequest("未找到对应的 diff 块（文件可能已被外部修改，请刷新后重试）");

		// When discarding an unstaged hunk, apply to BOTH index and worktree? Only worktree:
		// `git apply --reverse -` touches the working tree by default; unstage touches index only.
		let applyFlags: string[];
		switch (input.action) {
			case "stage":
				applyFlags = ["--cached"];
				break;
			case "unstage":
				applyFlags = ["--cached", "--reverse"];
				break;
			case "discard":
				applyFlags = ["--reverse"];
				break;
		}
		const encoded = Buffer.from(patch.endsWith("\n") ? patch : `${patch}\n`, "utf8").toString("base64");
		const backend = await this.workspaces.getBackend(workspaceId);
		const cmd = `printf '%s' ${shellQuote(encoded)} | base64 -d | git apply ${applyFlags.map(shellQuote).join(" ")} --whitespace=nowarn -`;
		const res = await backend.exec(cmd, { timeoutMs: 30_000 });
		if (res.exitCode !== 0) {
			throw new HttpError(400, (res.stderr || res.stdout).trim() || "应用补丁失败（上下文可能已变化，请刷新）", "git_failed");
		}
		const label = input.action === "stage" ? "已暂存该块更改" : input.action === "unstage" ? "已取消暂存该块更改" : "已丢弃该块更改";
		return { ok: true, message: label };
	}

	/** Merge a branch into the current one. Conflicting merges are NOT an error: they return the new status. */
	async merge(workspaceId: string, branch: string): Promise<ScmSyncResult> {
		assertRefName(branch);
		const res = await this.runWithEnv(workspaceId, ["merge", "--no-edit", branch], "GIT_EDITOR=true ");
		const status = await this.status(workspaceId);
		if (res.code !== 0 && !status.operation) {
			throw new HttpError(400, combinedOutput(res) || "合并失败", "git_failed");
		}
		return { output: combinedOutput(res), status };
	}

	async mergeAbort(workspaceId: string): Promise<{ ok: true; message: string; status: ScmStatus }> {
		const res = await this.run(workspaceId, ["merge", "--abort"]);
		if (res.code !== 0) throw new HttpError(400, combinedOutput(res) || "中止合并失败", "git_failed");
		return { ok: true, message: combinedOutput(res) || "已中止合并", status: await this.status(workspaceId) };
	}

	/** Rebase the current branch onto `branch`. Conflicts leave the repo in rebase state and are reported via status. */
	async rebase(workspaceId: string, branch: string): Promise<ScmSyncResult> {
		assertRefName(branch);
		const res = await this.runWithEnv(workspaceId, ["rebase", branch], "GIT_EDITOR=true ");
		const status = await this.status(workspaceId);
		if (res.code !== 0 && !status.operation) {
			throw new HttpError(400, combinedOutput(res) || "Rebase 失败", "git_failed");
		}
		return { output: combinedOutput(res), status };
	}

	async rebaseContinue(workspaceId: string): Promise<ScmSyncResult> {
		const res = await this.runWithEnv(workspaceId, ["rebase", "--continue"], "GIT_EDITOR=true ");
		const status = await this.status(workspaceId);
		if (res.code !== 0 && !status.operation) {
			throw new HttpError(400, combinedOutput(res) || "继续 Rebase 失败", "git_failed");
		}
		return { output: combinedOutput(res) || (status.operation ? "仍有冲突需要解决" : "Rebase 完成"), status };
	}

	async rebaseAbort(workspaceId: string): Promise<{ ok: true; message: string; status: ScmStatus }> {
		const res = await this.run(workspaceId, ["rebase", "--abort"]);
		if (res.code !== 0) throw new HttpError(400, combinedOutput(res) || "中止 Rebase 失败", "git_failed");
		return { ok: true, message: combinedOutput(res) || "已中止 Rebase", status: await this.status(workspaceId) };
	}

	async rebaseSkip(workspaceId: string): Promise<ScmSyncResult> {
		const res = await this.runWithEnv(workspaceId, ["rebase", "--skip"], "GIT_EDITOR=true ");
		const status = await this.status(workspaceId);
		if (res.code !== 0 && !status.operation) {
			throw new HttpError(400, combinedOutput(res) || "跳过当前提交失败", "git_failed");
		}
		return { output: combinedOutput(res) || "已跳过当前提交", status };
	}

	/** Resolve one conflicted file: take ours/theirs content and stage it, or just stage a hand-edited file. */
	async resolveConflict(
		workspaceId: string,
		filePath: string,
		resolution: "ours" | "theirs" | "mark",
	): Promise<{ ok: true; message: string }> {
		assertSafePath(filePath);
		if (resolution !== "mark") {
			const side = resolution === "ours" ? "--ours" : "--theirs";
			const checkout = await this.run(workspaceId, ["checkout", side, "--", filePath]);
			if (checkout.code !== 0) {
				throw new HttpError(400, combinedOutput(checkout) || "无法获取该版本内容", "git_failed");
			}
		}
		const add = await this.run(workspaceId, ["add", "--", filePath]);
		if (add.code !== 0) throw new HttpError(400, combinedOutput(add) || "标记冲突已解决失败", "git_failed");
		const label = resolution === "ours" ? "已采用当前分支版本" : resolution === "theirs" ? "已采用传入分支版本" : "已标记为已解决";
		return { ok: true, message: `${label}：${filePath}` };
	}

	async fetch(workspaceId: string, remote?: string): Promise<ScmSyncResult> {
		const target = remote?.trim();
		if (target) assertRefName(target);
		const args = ["fetch", "--prune", ...(target ? [target] : [])];
		const res = await this.runNetwork(workspaceId, args);
		return { output: combinedOutput(res), status: await this.status(workspaceId) };
	}

	async pull(workspaceId: string): Promise<ScmSyncResult> {
		const status = await this.status(workspaceId);
		const extra = !status.upstream && status.remote && status.branch ? [status.remote, status.branch] : [];
		const res = await this.runNetwork(workspaceId, ["pull", "--ff-only", ...extra]);
		return { output: combinedOutput(res) || "已拉取最新代码", status: await this.status(workspaceId) };
	}

	async push(workspaceId: string, opts: { remote?: string; branch?: string; setUpstream?: boolean } = {}): Promise<ScmSyncResult> {
		const status = await this.status(workspaceId);
		const remote = (opts.remote || status.remote || "origin").trim();
		assertRefName(remote);
		const branch = (opts.branch || status.branch).trim();
		if (!branch) throw badRequest("当前处于分离 HEAD 状态，请指定要推送的分支名");
		assertRefName(branch);
		const needUpstream = opts.setUpstream ?? !status.upstream;
		const args = ["push", ...(needUpstream ? ["-u", remote, branch] : [])];
		const res = await this.runNetwork(workspaceId, args);
		return { output: combinedOutput(res) || `已推送到 ${remote}/${branch}`, status: await this.status(workspaceId) };
	}

	private async runNetwork(workspaceId: string, args: string[]): Promise<GitResult> {
		const res = await this.run(workspaceId, args, { timeoutMs: 180_000, gitNetwork: true });
		if (res.code !== 0) {
			throw new HttpError(400, combinedOutput(res) || `git ${args[0]} 失败`, "git_failed");
		}
		return res;
	}

	private async runWithEnv(workspaceId: string, args: string[], envPrefix: string): Promise<GitResult> {
		return this.run(workspaceId, args, { envPrefix });
	}

	private async run(
		workspaceId: string,
		args: string[],
		opts: { timeoutMs?: number; gitNetwork?: boolean; envPrefix?: string } = {},
	): Promise<GitResult> {
		const backend = await this.workspaces.getBackend(workspaceId);
		// GIT_TERMINAL_PROMPT=0 prevents git from hanging on credential prompts in non-interactive shells.
		const prefix = `${opts.gitNetwork ? "GIT_TERMINAL_PROMPT=0 " : ""}${opts.envPrefix ?? ""}`;
		const command = `${prefix}git ${args.map(shellQuote).join(" ")}`;
		const res = await backend.exec(command, { timeoutMs: opts.timeoutMs ?? 30_000 });
		return { code: res.exitCode, stdout: res.stdout, stderr: res.stderr };
	}

	private async git(workspaceId: string, args: string[]): Promise<GitResult> {
		const res = await this.run(workspaceId, args);
		if (res.code !== 0) throw new HttpError(400, combinedOutput(res) || "git 命令失败", "git_failed");
		return res;
	}

	private async runChecked(workspaceId: string, args: string[]): Promise<string> {
		const res = await this.run(workspaceId, args);
		if (res.code !== 0) throw new HttpError(400, combinedOutput(res) || "git 命令失败", "git_failed");
		return combinedOutput(res);
	}
}

/** Extract a single hunk (0-based index among @@ hunks) with its file header for `git apply`. */
export function extractSingleHunk(diff: string, hunkIndex: number): string | null {
	const lines = diff.split(/\r?\n/);
	const header: string[] = [];
	const hunks: string[][] = [];
	let current: string[] | null = null;
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (line.startsWith("@@")) {
			current = [line];
			hunks.push(current);
		} else if (current) {
			if (i < lines.length - 1 || line !== "") current.push(line);
		} else {
			if (i < lines.length - 1 || line !== "") header.push(line);
		}
	}
	const picked = hunks[hunkIndex];
	if (!picked) return null;
	return [...header, ...picked].join("\n");
}

function combinedOutput(res: GitResult): string {
	return [res.stdout, res.stderr].map((s) => s.trim()).filter(Boolean).join("\n");
}

function truncate(text: string): string {
	return text.length > MAX_DIFF_CHARS ? `${text.slice(0, MAX_DIFF_CHARS)}\n…（diff 过长，已截断）` : text;
}

function assertSafePath(path: string): void {
	if (!path || path.startsWith("/") || /^[a-zA-Z]:/.test(path) || path.split(/[\\/]/).some((seg) => seg === "..")) {
		throw badRequest(`Unsafe repository path: ${path}`);
	}
}

function assertHash(hash: string): void {
	if (!/^[0-9a-fA-F]{4,40}$/.test(hash)) throw badRequest("Invalid commit hash");
}

function assertRefName(name: string): void {
	if (!name || name.startsWith("-") || /[\s~^:?*\[\\]/.test(name)) throw badRequest(`Invalid branch name: ${name}`);
}
