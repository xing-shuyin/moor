import { execFile } from "node:child_process";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { AutoApplyInfo, AutoApplyPushInfo, AutoCheck, AutoCheckResult } from "@app/protocol";
import { HttpError } from "../../../infra/errors.js";
import { runChecks } from "./checks.js";
import { git, shadowRunDir } from "./shadow.js";

/**
 * Apply a finished run's shadow-workspace changes to the real workspace without the human running commands.
 *
 * Safety model:
 * - The real workspace must match the baseline the shadow was copied from for every touched path (drift check).
 * - Git workspaces: require a clean tree, apply on a fresh `auto/<short>` branch, re-run the done checks in the
 *   real workspace, then commit only the applied paths. On any failure the branch is removed and the checkout
 *   restored to the original branch/commit (workspace was clean, so nothing of the user's is touched).
 * - Non-git workspaces (or a directory inside a larger repo): back up every overwritten file under the run
 *   directory, apply the patch, re-run done checks, restore backups on failure.
 * - "Undo apply" reverses a successful application from the UI (switch back + delete branch / restore backups).
 */

interface ChangedFile {
	status: "A" | "M" | "D";
	path: string;
}

interface BackupEntry {
	path: string;
	existed: boolean;
}

export interface ApplyShadowOptions {
	runId: string;
	dataDir: string;
	shadowRoot: string;
	shadowBranch: string;
	workspaceRoot: string;
	checks: readonly AutoCheck[];
	checkTimeoutMs: number;
	goal: string;
	now: number;
}

export interface UndoApplyOptions {
	dataDir: string;
	workspaceRoot: string;
	apply: AutoApplyInfo;
	now: number;
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function samePath(a: string, b: string): boolean {
	const na = resolve(a).replace(/[\\/]+$/, "");
	const nb = resolve(b).replace(/[\\/]+$/, "");
	return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function isInside(root: string, target: string): boolean {
	const rel = relative(resolve(root), resolve(target));
	return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

async function pathExists(p: string): Promise<boolean> {
	try {
		await stat(p);
		return true;
	} catch {
		return false;
	}
}

async function listChanged(root: string, ref: string): Promise<ChangedFile[]> {
	const res = await git(root, ["diff", "--no-renames", "--no-ext-diff", "--name-status", "-z", `baseline..${ref || "HEAD"}`]);
	if (!res.ok) throw new HttpError(409, `读取影子改动失败：${clip(res.stderr || res.stdout, 400)}`, "apply_diff_failed");
	const parts = res.stdout.split("\0");
	const out: ChangedFile[] = [];
	for (let i = 0; i + 1 < parts.length; i += 2) {
		const rawStatus = (parts[i] ?? "").trim();
		const path = parts[i + 1] ?? "";
		if (!rawStatus || !path) continue;
		const kind = rawStatus[0];
		if (kind === "A" || kind === "M" || kind === "D") out.push({ status: kind, path });
		else if (kind === "T") out.push({ status: "M", path });
		else {
			// Renames/copies/unknown statuses should not happen with --no-renames; refuse to guess rather than mis-apply.
			throw new HttpError(409, `影子改动包含暂不支持自动应用的文件状态（${rawStatus} ${path}）`, "apply_unsupported_change");
		}
	}
	return out;
}

async function inspectRealWorkspace(root: string): Promise<{ root: string; isGit: boolean }> {
	const st = await stat(root).catch(() => null);
	if (!st?.isDirectory()) throw new HttpError(409, `真实工作区目录不存在：${root}`, "workspace_missing");
	const inside = await git(root, ["rev-parse", "--is-inside-work-tree"]);
	if (inside.ok && inside.stdout.trim() === "true") {
		const top = await git(root, ["rev-parse", "--show-toplevel"]);
		if (top.ok && samePath(top.stdout.trim(), root)) return { root, isGit: true };
	}
	return { root, isGit: false };
}

/** Every touched path in the real workspace must still match the shadow's baseline (or be absent for additions). */
async function assertNoDrift(shadowRoot: string, realRoot: string, changed: readonly ChangedFile[]): Promise<void> {
	const drift: string[] = [];
	for (const f of changed) {
		const abs = resolve(realRoot, f.path);
		if (!isInside(realRoot, abs)) throw new HttpError(409, `影子改动路径越界：${f.path}`, "apply_path_outside");
		const realExists = await pathExists(abs);
		if (f.status === "A") {
			if (realExists) drift.push(`${f.path}（工作区已存在同名文件）`);
			continue;
		}
		if (!realExists) {
			drift.push(`${f.path}（工作区缺少该文件）`);
			continue;
		}
		const baseBlob = await git(shadowRoot, ["rev-parse", "--verify", "--quiet", `baseline:${f.path}`]);
		if (!baseBlob.ok) {
			drift.push(`${f.path}（影子基线缺少该文件）`);
			continue;
		}
		const realBlob = await git(shadowRoot, ["hash-object", "--no-filters", "--", abs]);
		if (!realBlob.ok || realBlob.stdout.trim().toLowerCase() !== baseBlob.stdout.trim().toLowerCase()) {
			drift.push(`${f.path}（任务启动后已被修改）`);
		}
	}
	if (drift.length > 0) {
		throw new HttpError(
			409,
			`真实工作区在任务启动后已有变化，无法自动应用：${drift.slice(0, 6).join("；")}${drift.length > 6 ? ` 等 ${drift.length} 处` : ""}`,
			"workspace_drift",
		);
	}
}

async function writePatch(shadowRoot: string, ref: string, patchPath: string): Promise<void> {
	const res = await git(shadowRoot, ["diff", "--binary", "--no-ext-diff", `baseline..${ref || "HEAD"}`]);
	if (!res.ok) throw new HttpError(409, `生成补丁失败：${clip(res.stderr || res.stdout, 400)}`, "apply_patch_failed");
	if (!res.stdout.trim()) throw new HttpError(409, "影子工作区相对基线没有改动，无需应用", "apply_empty");
	await writeFile(patchPath, res.stdout, "utf8");
}

async function verifyInReal(
	root: string,
	checks: readonly AutoCheck[],
	timeoutMs: number,
): Promise<{ ok: boolean; results: AutoCheckResult[] }> {
	if (checks.length === 0) return { ok: true, results: [] };
	const results = await runChecks({ checks, root, defaultTimeoutMs: timeoutMs });
	return { ok: results.every((r) => r.ok), results };
}

function failedSummary(results: readonly AutoCheckResult[]): string {
	return results
		.filter((r) => !r.ok)
		.map((r) => `${r.checkId}（${r.summary}）`)
		.join("；");
}

function rolledBack(
	now: number,
	strategy: AutoApplyInfo["strategy"],
	checks: AutoCheckResult[],
	message: string,
	backupPath?: string,
): AutoApplyInfo {
	return {
		status: "rolled_back",
		strategy,
		at: now,
		...(backupPath ? { backupPath } : {}),
		checks,
		message,
	};
}

export async function applyShadowToWorkspace(opts: ApplyShadowOptions): Promise<AutoApplyInfo> {
	const ws = await inspectRealWorkspace(opts.workspaceRoot);
	const ref = opts.shadowBranch || "HEAD";
	const changed = await listChanged(opts.shadowRoot, ref);
	if (changed.length === 0) throw new HttpError(409, "影子工作区相对基线没有改动，无需应用", "apply_empty");
	await assertNoDrift(opts.shadowRoot, ws.root, changed);
	const runDir = shadowRunDir(opts.dataDir, opts.runId);
	await mkdir(runDir, { recursive: true });
	const patchPath = join(runDir, "apply.patch");
	await writePatch(opts.shadowRoot, ref, patchPath);
	if (ws.isGit) return await applyToGitWorkspace(opts, ws.root, changed, patchPath);
	return await applyToPlainWorkspace(opts, ws.root, changed, patchPath);
}

async function applyToGitWorkspace(
	opts: ApplyShadowOptions,
	root: string,
	changed: readonly ChangedFile[],
	patchPath: string,
): Promise<AutoApplyInfo> {
	const status = await git(root, ["status", "--porcelain"]);
	if (!status.ok) throw new HttpError(409, `读取真实工作区 git 状态失败：${clip(status.stderr, 400)}`, "apply_git_failed");
	if (status.stdout.trim()) throw new HttpError(409, "真实工作区有未提交改动，无法自动应用；请先提交或暂存后再试", "workspace_dirty");
	const origBranchRes = await git(root, ["rev-parse", "--abbrev-ref", "HEAD"]);
	const origHeadRes = await git(root, ["rev-parse", "HEAD"]);
	if (!origBranchRes.ok || !origHeadRes.ok) throw new HttpError(409, "真实工作区不是有效的 git 仓库（缺少提交），无法按分支方式应用", "apply_no_commit");
	const originalHead = origHeadRes.stdout.trim();
	const rawBranch = origBranchRes.stdout.trim();
	const originalBranch = rawBranch === "HEAD" ? null : rawBranch;
	const short = opts.runId.replace(/^auto_/, "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 16) || "run";
	let branch = `auto/${short}`;
	if ((await git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`])).ok) {
		branch = `auto/${short}-${opts.now.toString(36)}`;
	}
	const created = await git(root, ["checkout", "-q", "-b", branch]);
	if (!created.ok) throw new HttpError(409, `创建自动分支失败：${clip(created.stderr, 400)}`, "apply_git_failed");
	let onBranch = true;
	const addedAbs = changed.filter((c) => c.status === "A").map((c) => resolve(root, c.path));
	const cleanup = async (): Promise<void> => {
		if (!onBranch) return;
		onBranch = false;
		for (const abs of addedAbs) await rm(abs, { force: true }).catch(() => {});
		await git(root, ["reset", "--hard", "-q", originalHead]);
		if (originalBranch) await git(root, ["checkout", "-q", originalBranch]);
		else await git(root, ["checkout", "-q", "--detach", originalHead]);
		await git(root, ["branch", "-D", branch]);
	};

	const applied = await git(root, ["-c", "core.autocrlf=false", "apply", "--binary", "--whitespace=nowarn", patchPath]);
	if (!applied.ok) {
		await cleanup();
		return rolledBack(opts.now, "git_branch", [], `补丁无法应用到真实工作区，已回滚：${clip(applied.stderr || applied.stdout, 400)}`);
	}
	const verified = await verifyInReal(root, opts.checks, opts.checkTimeoutMs);
	if (!verified.ok) {
		await cleanup();
		return rolledBack(
			opts.now,
			"git_branch",
			verified.results,
			`应用到工作区后复验未通过，已自动回滚：${failedSummary(verified.results)}`,
		);
	}
	const paths = changed.map((c) => c.path);
	const add = await git(root, ["add", "-A", "--", ...paths]);
	if (!add.ok) {
		await cleanup();
		return rolledBack(opts.now, "git_branch", verified.results, `暂存应用改动失败，已回滚：${clip(add.stderr, 400)}`);
	}
	const message = `auto: ${clip(opts.goal, 60)} (run ${opts.runId})`;
	const commit = await git(root, ["-c", "user.name=app-auto", "-c", "user.email=auto@app.local", "commit", "-q", "-m", message]);
	if (!commit.ok) {
		await cleanup();
		return rolledBack(opts.now, "git_branch", verified.results, `创建提交失败，已回滚：${clip(commit.stderr || commit.stdout, 400)}`);
	}
	const head = await git(root, ["rev-parse", "HEAD"]);
	return {
		status: "applied",
		strategy: "git_branch",
		at: opts.now,
		branch,
		commit: head.ok ? head.stdout.trim() : null,
		checks: verified.results,
		originalBranch,
		originalHead,
	};
}

async function restorePlainBackup(root: string, backupRoot: string, manifest: readonly BackupEntry[]): Promise<void> {
	for (const entry of manifest) {
		const abs = resolve(root, entry.path);
		if (entry.existed) {
			await mkdir(dirname(abs), { recursive: true });
			await cp(join(backupRoot, entry.path), abs);
		} else {
			await rm(abs, { force: true }).catch(() => {});
		}
	}
}

async function applyToPlainWorkspace(
	opts: ApplyShadowOptions,
	root: string,
	changed: readonly ChangedFile[],
	patchPath: string,
): Promise<AutoApplyInfo> {
	const backupRoot = join(shadowRunDir(opts.dataDir, opts.runId), `apply-backup-${opts.now}`);
	const manifest: BackupEntry[] = [];
	for (const f of changed) {
		const abs = resolve(root, f.path);
		if (!isInside(root, abs)) throw new HttpError(409, `影子改动路径越界：${f.path}`, "apply_path_outside");
		if (f.status === "A") {
			manifest.push({ path: f.path, existed: false });
			continue;
		}
		const dest = join(backupRoot, f.path);
		await mkdir(dirname(dest), { recursive: true });
		await cp(abs, dest);
		manifest.push({ path: f.path, existed: true });
	}
	await mkdir(backupRoot, { recursive: true });
	await writeFile(join(backupRoot, "manifest.json"), JSON.stringify(manifest), "utf8");
	const check = await git(root, ["-c", "core.autocrlf=false", "apply", "--check", "--binary", "--whitespace=nowarn", patchPath]);
	if (!check.ok) {
		await rm(backupRoot, { recursive: true, force: true }).catch(() => {});
		return rolledBack(opts.now, "files", [], `补丁无法应用到真实工作区：${clip(check.stderr || check.stdout, 400)}`);
	}
	const applied = await git(root, ["-c", "core.autocrlf=false", "apply", "--binary", "--whitespace=nowarn", patchPath]);
	if (!applied.ok) {
		await restorePlainBackup(root, backupRoot, manifest);
		return rolledBack(opts.now, "files", [], `补丁应用失败，已恢复原文件：${clip(applied.stderr || applied.stdout, 400)}`, backupRoot);
	}
	const verified = await verifyInReal(root, opts.checks, opts.checkTimeoutMs);
	if (!verified.ok) {
		await restorePlainBackup(root, backupRoot, manifest);
		return rolledBack(
			opts.now,
			"files",
			verified.results,
			`应用到工作区后复验未通过，已自动恢复原文件：${failedSummary(verified.results)}`,
			backupRoot,
		);
	}
	return { status: "applied", strategy: "files", at: opts.now, backupPath: backupRoot, checks: verified.results };
}

export interface PushAppliedOptions {
	workspaceRoot: string;
	branch: string;
	commit: string;
	createPr: boolean;
	prTitle: string;
	prBody: string;
	now: number;
}

function execText(
	command: string,
	args: readonly string[],
	cwd: string,
	timeoutMs: number,
): Promise<{ ok: boolean; skipped?: boolean; stdout: string; stderr: string }> {
	return new Promise((resolve) => {
		execFile(
			command,
			[...args],
			{ cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024, encoding: "utf8", windowsHide: true },
			(error, stdout, stderr) => {
				if (error) {
					const code = (error as NodeJS.ErrnoException).code;
					if (code === "ENOENT") {
						resolve({ ok: false, skipped: true, stdout: "", stderr: "command not found" });
						return;
					}
					resolve({ ok: false, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") || error.message });
					return;
				}
				resolve({ ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
			},
		);
	});
}

/**
 * Push the applied auto branch to `origin` (and optionally open a PR with the `gh` CLI).
 * Failures are returned as an AutoApplyPushInfo (status "failed" / "pushed" with message) instead of throwing;
 * the local application is never rolled back because of a push/PR problem.
 */
export async function pushAppliedWorkspace(opts: PushAppliedOptions): Promise<AutoApplyPushInfo> {
	const branchRes = await git(opts.workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
	const headRes = await git(opts.workspaceRoot, ["rev-parse", "HEAD"]);
	if (!branchRes.ok || !headRes.ok || branchRes.stdout.trim() !== opts.branch || headRes.stdout.trim() !== opts.commit) {
		return {
			at: opts.now,
			status: "failed",
			branch: opts.branch,
			message: "真实工作区当前分支/提交已不是应用后的状态，无法自动推送",
		};
	}
	const remoteRes = await git(opts.workspaceRoot, ["remote", "get-url", "origin"]);
	if (!remoteRes.ok || !remoteRes.stdout.trim()) {
		return { at: opts.now, status: "failed", branch: opts.branch, message: "真实工作区没有配置 git 远端 origin，无法推送" };
	}
	const push = await git(opts.workspaceRoot, ["push", "-u", "origin", opts.branch], { timeoutMs: 120_000 });
	if (!push.ok) {
		return {
			at: opts.now,
			status: "failed",
			branch: opts.branch,
			message: `推送分支失败：${clip(push.stderr || push.stdout, 500)}`,
		};
	}
	const pushed: AutoApplyPushInfo = { at: opts.now, status: "pushed", remote: "origin", branch: opts.branch };
	if (!opts.createPr) return pushed;
	const gh = await execText(
		"gh",
		["pr", "create", "--head", opts.branch, "--title", opts.prTitle, "--body", opts.prBody],
		opts.workspaceRoot,
		90_000,
	);
	if (gh.skipped) return { ...pushed, message: "已推送分支；未找到 gh CLI，未创建 PR" };
	if (!gh.ok) return { ...pushed, message: `已推送分支，但创建 PR 失败：${clip(gh.stderr || gh.stdout, 500)}` };
	const url = gh.stdout.match(/https?:\/\/[^\s]+\/pull\/\d+/)?.[0] ?? null;
	return { ...pushed, status: "pr_created", prUrl: url, message: url ? `已创建 PR：${url}` : "已创建 PR" };
}

export async function undoAppliedWorkspace(opts: UndoApplyOptions): Promise<AutoApplyInfo> {
	const { apply } = opts;
	if (apply.status !== "applied") throw new HttpError(409, "当前没有可撤销的应用结果", "apply_not_applied");
	if (apply.strategy === "git_branch") {
		if (!apply.branch || !apply.commit) throw new HttpError(409, "应用记录缺少分支信息，无法撤销", "apply_undo_failed");
		const branchRes = await git(opts.workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"]);
		const headRes = await git(opts.workspaceRoot, ["rev-parse", "HEAD"]);
		if (branchRes.stdout.trim() !== apply.branch || headRes.stdout.trim() !== apply.commit) {
			throw new HttpError(409, "真实工作区当前分支/提交已不是应用后的状态，无法自动撤销", "apply_undo_conflict");
		}
		const status = await git(opts.workspaceRoot, ["status", "--porcelain", "--untracked-files=no"]);
		if (status.stdout.trim()) throw new HttpError(409, "真实工作区在应用后又有改动，无法自动撤销", "apply_undo_conflict");
		const back = apply.originalBranch
			? await git(opts.workspaceRoot, ["checkout", "-q", apply.originalBranch])
			: await git(opts.workspaceRoot, ["checkout", "-q", "--detach", apply.originalHead ?? apply.commit]);
		if (!back.ok) throw new HttpError(409, `切回应用前分支失败：${clip(back.stderr, 400)}`, "apply_undo_failed");
		await git(opts.workspaceRoot, ["branch", "-D", apply.branch]);
		return {
			...apply,
			status: "rolled_back",
			at: opts.now,
			message: `已撤销应用（切回 ${apply.originalBranch ?? `detach ${apply.originalHead?.slice(0, 8) ?? ""}`}，并删除自动分支 ${apply.branch}）`,
		};
	}
	const backupRoot = apply.backupPath ?? "";
	const manifestRaw = backupRoot ? await readFile(join(backupRoot, "manifest.json"), "utf8").catch(() => null) : null;
	if (!manifestRaw) throw new HttpError(409, "找不到应用前的备份清单，无法撤销", "apply_undo_failed");
	let manifest: BackupEntry[];
	try {
		manifest = JSON.parse(manifestRaw) as BackupEntry[];
	} catch {
		throw new HttpError(409, "备份清单损坏，无法撤销", "apply_undo_failed");
	}
	await restorePlainBackup(opts.workspaceRoot, backupRoot, manifest);
	return { ...apply, status: "rolled_back", at: opts.now, message: "已撤销应用（恢复应用前备份的文件）" };
}
