import type { ScmDiffResult, ScmFileChange, ScmLogEntry, ScmStatus } from "@app/protocol";
import { HttpError, badRequest } from "../../infra/errors.js";
import { shellQuote, type WorkspaceService } from "../workspaces/index.js";

interface GitResult {
	code: number;
	stdout: string;
	stderr: string;
}

const MAX_DIFF_CHARS = 300_000;

/** Parse `git status --porcelain=v1 -z --branch` output. */
export function parsePorcelainStatus(raw: string): ScmStatus {
	const parts = raw.split("\0");
	const result: ScmStatus = { isRepo: true, branch: "", ahead: 0, behind: 0, files: [] };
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
	// Examples: "main...origin/main [ahead 1, behind 2]", "No commits yet on main", "Initial commit on main", "HEAD (no branch)"
	let rest = line.trim();
	if (/^No commits yet on /i.test(rest)) {
		out.branch = rest.replace(/^No commits yet on /i, "").trim();
		return;
	}
	if (/^Initial commit on /i.test(rest)) {
		out.branch = rest.replace(/^Initial commit on /i, "").trim();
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

function toFileChange(path: string, index: string, working: string, origPath?: string): ScmFileChange {
	const untracked = index === "?" && working === "?";
	const staged = !untracked && index !== " " && index !== "?";
	const unstaged = untracked || (working !== " " && working !== "?" && working !== "!");
	let status: string;
	if (untracked) status = "??";
	else if (index === "U" || working === "U") status = "U";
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

/** Git operations executed through the workspace's ExecutionBackend (works for local and SSH workspaces). */
export class ScmService {
	constructor(private readonly workspaces: WorkspaceService) {}

	async status(workspaceId: string): Promise<ScmStatus> {
		const repo = await this.run(workspaceId, ["rev-parse", "--is-inside-work-tree"]);
		if (repo.code !== 0 || repo.stdout.trim() !== "true") {
			return { isRepo: false, branch: "", ahead: 0, behind: 0, files: [] };
		}
		const res = await this.git(workspaceId, ["status", "--porcelain=v1", "-z", "--branch"]);
		const parsed = parsePorcelainStatus(res.stdout);
		if (!parsed.branch) {
			const branch = await this.run(workspaceId, ["rev-parse", "--abbrev-ref", "HEAD"]);
			if (branch.code === 0) parsed.branch = branch.stdout.trim();
		}
		return parsed;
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
		if (!/^[0-9a-fA-F]{4,40}$/.test(hash)) throw badRequest("Invalid commit hash");
		const res = await this.git(workspaceId, ["show", "--no-color", "--stat", "--patch", hash]);
		return { path: hash, diff: truncate(res.stdout) };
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

	async commit(workspaceId: string, message: string): Promise<{ ok: true; message: string }> {
		if (!message.trim()) throw badRequest("提交信息不能为空");
		const res = await this.run(workspaceId, ["commit", "-m", message]);
		if (res.code !== 0) {
			throw new HttpError(400, combinedOutput(res) || "提交失败", "git_failed");
		}
		return { ok: true, message: res.stdout.trim() || "提交成功" };
	}

	async log(workspaceId: string): Promise<ScmLogEntry[]> {
		const repo = await this.run(workspaceId, ["rev-parse", "--verify", "HEAD"]);
		if (repo.code !== 0) return [];
		const res = await this.git(workspaceId, ["log", "-n", "30", "--pretty=format:%H%x1f%h%x1f%an%x1f%ar%x1f%s"]);
		const entries: ScmLogEntry[] = [];
		for (const line of res.stdout.split(/\r?\n/)) {
			if (!line.trim()) continue;
			const [hash, shortHash, author, date, subject] = line.split("\x1f");
			if (!hash || !shortHash) continue;
			entries.push({ hash, shortHash, author: author ?? "", date: date ?? "", subject: subject ?? "" });
		}
		return entries;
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

	private async run(workspaceId: string, args: string[]): Promise<GitResult> {
		const backend = await this.workspaces.getBackend(workspaceId);
		const command = ["git", ...args.map(shellQuote)].join(" ");
		const res = await backend.exec(command, { timeoutMs: 30_000 });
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

function assertRefName(name: string): void {
	if (!name || name.startsWith("-") || /[\s~^:?*\[\\]/.test(name)) throw badRequest(`Invalid branch name: ${name}`);
}
