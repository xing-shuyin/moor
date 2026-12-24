import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, lstat, mkdir, readdir, readFile, readlink, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, toNamespacedPath } from "node:path";

/**
 * Shadow workspace for auto runs: a copy of the real workspace inside `<dataDir>/auto-runs/<runId>/work`
 * with its own internal git repo (branch `auto/<runId>`, tag `baseline`, one commit per iteration).
 * The real workspace is never written to; delivery is a diff the human reviews and applies.
 */

export const DEFAULT_SHADOW_EXCLUDES = ["node_modules", "data", ".tmp", ".app", ".git", "dist"] as const;

export class ShadowError extends Error {
	readonly code: string;
	constructor(code: string, message: string) {
		super(message);
		this.name = "ShadowError";
		this.code = code;
	}
}

export interface ShadowInfo {
	root: string;
	branch: string;
	baselineSha: string;
}

export interface GitResult {
	ok: boolean;
	exitCode: number;
	stdout: string;
	stderr: string;
}

function toPosix(p: string): string {
	return p.replace(/\\/g, "/");
}

function isInside(root: string, target: string): boolean {
	const rel = relative(resolve(root), resolve(target));
	return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

export function shadowRunDir(dataDir: string, runId: string): string {
	return join(resolve(dataDir), "auto-runs", runId);
}

export function shadowWorkDir(dataDir: string, runId: string): string {
	return join(shadowRunDir(dataDir, runId), "work");
}

/**
 * Windows device names (case-insensitive, also with an extension like `nul.txt`) and names ending in a dot or
 * space cannot be indexed by git for Windows. MSYS/Git Bash turns a redirection like `cmd 2>nul` into a real
 * file named `nul` — git status shows it untracked and every `git add -A` fails with "unable to index file 'nul'".
 */
const WINDOWS_RESERVED_ENTRY = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\..*)?$/i;
const WINDOWS_EXCLUDE_MARKER = "# Windows reserved device names (git for Windows cannot index these)";

function isWindowsUnindexableName(name: string): boolean {
	return process.platform === "win32" && (WINDOWS_RESERVED_ENTRY.test(name) || /[. ]$/.test(name));
}

/** Hide stray Windows-reserved names from git status output (they are removed on commit anyway). */
function stripWindowsReservedStatusLines(status: string): string {
	if (process.platform !== "win32" || !status) return status;
	const kept = status.split(/\r?\n/).filter((line) => {
		if (!line.startsWith("?? ")) return true;
		let p = line.slice(3).trim();
		if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
		const base = p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? "";
		return !isWindowsUnindexableName(base);
	});
	return kept.length > 0 ? `${kept.join("\n")}\n` : "";
}

const windowsExcludesWritten = new Set<string>();

async function ensureWindowsExcludes(root: string): Promise<void> {
	const key = resolve(root);
	if (windowsExcludesWritten.has(key)) return;
	try {
		const excludePath = join(root, ".git", "info", "exclude");
		const current = await readFile(excludePath, "utf8").catch(() => "");
		if (current.includes(WINDOWS_EXCLUDE_MARKER)) {
			windowsExcludesWritten.add(key);
			return;
		}
		const base = current && !current.endsWith("\n") ? `${current}\n` : current;
		const extra = [
			WINDOWS_EXCLUDE_MARKER,
			"nul",
			"nul.*",
			"con",
			"con.*",
			"prn",
			"prn.*",
			"aux",
			"aux.*",
			"com[1-9]",
			"com[1-9].*",
			"lpt[1-9]",
			"lpt[1-9].*",
			"",
		].join("\n");
		await mkdir(join(root, ".git", "info"), { recursive: true });
		await writeFile(excludePath, base + extra, "utf8");
		windowsExcludesWritten.add(key);
	} catch {
		// Best-effort: deletion below still protects the commit.
	}
}

/**
 * Remove entries Windows/git cannot index from a shadow worktree (chiefly literal `nul` files created by
 * shell redirections inside the workspace) and exclude reserved names in `.git/info/exclude`.
 * No-op on non-Windows platforms. Returns removed workspace-relative paths.
 */
export async function sanitizeWindowsShadowWorktree(root: string): Promise<string[]> {
	if (process.platform !== "win32") return [];
	const removed: string[] = [];
	await ensureWindowsExcludes(root);
	const walk = async (dir: string, rel: string): Promise<void> => {
		const entries = await readdir(dir, { withFileTypes: true }).catch(() => null);
		if (!entries) return;
		for (const entry of entries) {
			if (entry.isSymbolicLink()) continue;
			if (!rel && (entry.name === ".git" || entry.name === "node_modules")) continue;
			const childRel = rel ? `${rel}/${entry.name}` : entry.name;
			const abs = join(dir, entry.name);
			if (isWindowsUnindexableName(entry.name)) {
				try {
					// The extended-length path bypasses Win32 device-name parsing so a literal `nul` can be removed.
					await rm(toNamespacedPath(abs), { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
					removed.push(childRel);
				} catch {
					// Covered by .git/info/exclude if it could not be removed.
				}
				continue;
			}
			if (entry.isDirectory()) await walk(abs, childRel);
		}
	};
	await walk(root, "");
	return removed;
}

async function copyTree(
	src: string,
	dest: string,
	options: { topLevelExcludes: ReadonlySet<string>; top: boolean },
): Promise<void> {
	await mkdir(dest, { recursive: true });
	const entries = await readdir(src, { withFileTypes: true });
	for (const entry of entries) {
		if (options.top && options.topLevelExcludes.has(entry.name)) continue;
		// Never copy names Windows/git cannot index (e.g. a stray `nul` from `cmd > nul`) into the shadow.
		if (isWindowsUnindexableName(entry.name)) continue;
		const from = join(src, entry.name);
		const to = join(dest, entry.name);
		// Never follow symlinks/junctions while copying the workspace (they may point outside or loop).
		if (entry.isSymbolicLink()) continue;
		if (entry.isDirectory()) {
			await copyTree(from, to, { topLevelExcludes: options.topLevelExcludes, top: false });
		} else if (entry.isFile()) {
			await copyFile(from, to);
		}
	}
}

async function linkDir(targetAbs: string, linkPath: string): Promise<void> {
	const target = resolve(targetAbs);
	await symlink(target, linkPath, process.platform === "win32" ? "junction" : "dir");
}

/**
 * Create a directory link in the shadow `node_modules` for an entry of the real `node_modules`.
 * Directory symlinks/junctions that point INSIDE the workspace (npm workspaces like `@app/engine` →
 * `<workspace>/packages/engine`) are redirected to the equivalent path inside the shadow, otherwise
 * tests/builds in the shadow would load the real workspace's sources.
 */
async function linkNodeModuleEntry(realPath: string, linkPath: string, sourceRoot: string, shadowRoot: string): Promise<void> {
	const st = await lstat(realPath);
	if (st.isSymbolicLink()) {
		const rawTarget = await readlink(realPath);
		const absTarget = resolve(dirname(realPath), rawTarget);
		const mapped = isInside(sourceRoot, absTarget) ? join(shadowRoot, relative(resolve(sourceRoot), absTarget)) : absTarget;
		const targetStat = await stat(mapped).catch(() => null);
		if (!targetStat) throw new ShadowError("shadow_link_failed", `依赖链接目标不存在：${realPath} -> ${absTarget}`);
		if (targetStat.isDirectory()) await linkDir(mapped, linkPath);
		else await copyFile(mapped, linkPath);
		return;
	}
	if (st.isDirectory()) {
		await linkDir(realPath, linkPath);
		return;
	}
	await copyFile(realPath, linkPath);
}

async function linkNodeModules(sourceRoot: string, shadowRoot: string): Promise<void> {
	const realModules = join(sourceRoot, "node_modules");
	const realStat = await stat(realModules).catch(() => null);
	if (!realStat?.isDirectory()) return;
	const shadowModules = join(shadowRoot, "node_modules");
	await mkdir(shadowModules, { recursive: true });
	const entries = await readdir(realModules, { withFileTypes: true });
	for (const entry of entries) {
		const realEntry = join(realModules, entry.name);
		const shadowEntry = join(shadowModules, entry.name);
		if (entry.name.startsWith("@") && entry.isDirectory() && !entry.isSymbolicLink()) {
			// Scope directory: real directory in the shadow so workspace-package links inside can be rebound.
			await mkdir(shadowEntry, { recursive: true });
			const scoped = await readdir(realEntry, { withFileTypes: true });
			for (const sub of scoped) {
				await linkNodeModuleEntry(join(realEntry, sub.name), join(shadowEntry, sub.name), sourceRoot, shadowRoot);
			}
			continue;
		}
		await linkNodeModuleEntry(realEntry, shadowEntry, sourceRoot, shadowRoot);
	}
}

export async function git(cwd: string, args: readonly string[], options: { timeoutMs?: number; maxBuffer?: number } = {}): Promise<GitResult> {
	return new Promise<GitResult>((resolvePromise) => {
		execFile(
			"git",
			["-c", "core.quotepath=false", ...args],
			{
				cwd,
				windowsHide: true,
				timeout: options.timeoutMs ?? 120_000,
				maxBuffer: options.maxBuffer ?? 32 * 1024 * 1024,
				encoding: "utf8",
			},
			(error, stdout, stderr) => {
				if (error) {
					const code = typeof (error as NodeJS.ErrnoException & { code?: unknown }).code === "number" ? Number((error as { code: number }).code) : 1;
					resolvePromise({ ok: false, exitCode: code, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") || error.message });
					return;
				}
				resolvePromise({ ok: true, exitCode: 0, stdout: String(stdout ?? ""), stderr: String(stderr ?? "") });
			},
		);
	});
}

async function gitOrThrow(cwd: string, args: readonly string[]): Promise<string> {
	const result = await git(cwd, args);
	if (!result.ok) throw new ShadowError("shadow_git_failed", `git ${args[0] ?? ""} 失败：${result.stderr.trim() || `exit ${result.exitCode}`}`);
	return result.stdout;
}

export interface CreateShadowInput {
	dataDir: string;
	runId: string;
	sourceRoot: string;
	excludes?: readonly string[];
}

export async function createShadowWorkspace(input: CreateShadowInput): Promise<ShadowInfo> {
	const sourceRoot = resolve(input.sourceRoot);
	const sourceStat = await stat(sourceRoot).catch(() => null);
	if (!sourceStat?.isDirectory()) throw new ShadowError("shadow_source_missing", `工作区目录不存在：${sourceRoot}`);
	const dataDir = resolve(input.dataDir);
	const runDir = shadowRunDir(dataDir, input.runId);
	const workRoot = shadowWorkDir(dataDir, input.runId);
	// Only recreate the shadow worktree; keep host-owned acceptance blobs / delivery artifacts / apply journal.
	await rm(workRoot, { recursive: true, force: true });
	await mkdir(runDir, { recursive: true });
	await mkdir(workRoot, { recursive: true });
	const excludes = new Set(input.excludes ?? DEFAULT_SHADOW_EXCLUDES);
	const relData = relative(sourceRoot, dataDir);
	if (relData && !relData.startsWith("..") && !isAbsolute(relData)) {
		excludes.add(relData.split(/[\\/]/)[0]!);
	}
	await copyTree(sourceRoot, workRoot, { topLevelExcludes: excludes, top: true });
	await linkNodeModules(sourceRoot, workRoot);

	const branch = `auto/${input.runId}`;
	await gitOrThrow(workRoot, ["init", "-q"]);
	await mkdir(join(workRoot, ".git", "info"), { recursive: true });
	await writeFile(join(workRoot, ".git", "info", "exclude"), ["node_modules/", "data/", ".tmp/", ".app/", "dist/", ""].join("\n"), "utf8");
	await sanitizeWindowsShadowWorktree(workRoot);
	await gitOrThrow(workRoot, ["config", "user.name", "app-auto"]);
	await gitOrThrow(workRoot, ["config", "user.email", "auto@app.local"]);
	// Keep blobs byte-exact: a checkout (mutation restore / frozen restore) must reproduce the same bytes,
	// otherwise hash-based frozen checks would fail on Windows CRLF conversion.
	await gitOrThrow(workRoot, ["config", "core.autocrlf", "false"]);
	await gitOrThrow(workRoot, ["checkout", "-q", "-b", branch]);
	await gitOrThrow(workRoot, ["add", "-A"]);
	await gitOrThrow(workRoot, ["commit", "-q", "--allow-empty", "-m", "baseline"]);
	await gitOrThrow(workRoot, ["tag", "-f", "baseline"]);
	const baselineSha = (await gitOrThrow(workRoot, ["rev-parse", "HEAD"])).trim();
	return { root: workRoot, branch, baselineSha };
}

/** Remove a shadow workspace directory (junctions inside node_modules are removed, never followed). */
export async function discardShadowWorkspace(dataDir: string, runId: string): Promise<void> {
	await rm(shadowRunDir(dataDir, runId), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

export async function gitHead(cwd: string): Promise<string> {
	return (await gitOrThrow(cwd, ["rev-parse", "HEAD"])).trim();
}

export async function gitStatusPorcelain(cwd: string): Promise<string> {
	return stripWindowsReservedStatusLines(await gitOrThrow(cwd, ["status", "--porcelain"]));
}

export async function isShadowClean(cwd: string): Promise<boolean> {
	return (await gitStatusPorcelain(cwd)).trim() === "";
}

export interface CommitResult {
	committed: boolean;
	sha: string;
}

/** Commit all changes in the shadow workspace; returns committed=false when the tree was already clean. */
export async function commitShadow(cwd: string, message: string, options: { allowEmpty?: boolean } = {}): Promise<CommitResult> {
	// A shell redirection like `cmd 2>nul` inside the workspace leaves a literal `nul` file that makes every
	// `git add -A` fail on Windows; drop those entries (and exclude them) before looking at the tree.
	await sanitizeWindowsShadowWorktree(cwd);
	const status = await gitStatusPorcelain(cwd);
	if (!status.trim() && !options.allowEmpty) {
		return { committed: false, sha: await gitHead(cwd) };
	}
	await gitOrThrow(cwd, ["add", "-A"]);
	await gitOrThrow(cwd, ["commit", "-q", ...(options.allowEmpty ? ["--allow-empty"] : []), "-m", message]);
	return { committed: true, sha: await gitHead(cwd) };
}

export async function tagShadow(cwd: string, tag: string): Promise<void> {
	await gitOrThrow(cwd, ["tag", "-f", tag]);
}

export interface CommitSummary {
	sha: string;
	subject: string;
}

export async function gitLog(cwd: string, fromRef: string, limit = 8): Promise<CommitSummary[]> {
	const result = await git(cwd, ["log", `-${limit}`, "--format=%H%x1f%s", `${fromRef}..HEAD`]);
	if (!result.ok) return [];
	return result.stdout
		.split(/\r?\n/)
		.filter((line) => line.trim())
		.map((line) => {
			const [sha = "", subject = ""] = line.split("\x1f");
			return { sha, subject };
		});
}

export async function gitDiffFiles(cwd: string, fromRef: string, toRef = "HEAD"): Promise<string[]> {
	const result = await git(cwd, ["diff", "--name-only", fromRef, toRef]);
	if (!result.ok) return [];
	return result.stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.map(toPosix);
}

export async function gitDiffStat(cwd: string, fromRef: string, toRef = "HEAD"): Promise<string> {
	const result = await git(cwd, ["diff", "--stat", fromRef, toRef]);
	return result.ok ? result.stdout : "";
}

export async function gitDiff(cwd: string, fromRef: string, toRef = "HEAD"): Promise<string> {
	const result = await git(cwd, ["diff", fromRef, toRef]);
	return result.ok ? result.stdout : "";
}

/** Changed files + added/deleted line count for a diff range (used by the risk profile; tolerant of binary files). */
export async function gitDiffLineStats(cwd: string, fromRef: string, toRef = "HEAD"): Promise<{ filesTouched: number; diffLines: number }> {
	const result = await git(cwd, ["diff", "--numstat", fromRef, toRef]);
	if (!result.ok) return { filesTouched: 0, diffLines: 0 };
	let filesTouched = 0;
	let diffLines = 0;
	for (const line of result.stdout.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const [added, deleted] = line.split("\t");
		filesTouched += 1;
		const a = Number(added);
		const d = Number(deleted);
		if (Number.isFinite(a)) diffLines += a;
		if (Number.isFinite(d)) diffLines += d;
	}
	return { filesTouched, diffLines };
}

export async function gitRestoreFiles(cwd: string, ref: string, files: readonly string[]): Promise<GitResult> {
	if (files.length === 0) return { ok: true, exitCode: 0, stdout: "", stderr: "" };
	return git(cwd, ["checkout", ref, "--", ...files]);
}

/** SHA-256 of a workspace-relative file inside the shadow; null when missing or not a regular file. */
export async function hashFile(root: string, relPath: string): Promise<string | null> {
	const abs = resolve(root, relPath);
	if (!isInside(root, abs)) return null;
	try {
		const st = await stat(abs);
		if (!st.isFile()) return null;
		const content = await readFile(abs);
		return createHash("sha256").update(content).digest("hex");
	} catch {
		return null;
	}
}

/** Read a workspace-relative text file safely (never escapes the root). */
export async function readInside(root: string, relPath: string): Promise<{ ok: true; text: string } | { ok: false; reason: "missing" | "outside" }> {
	const abs = resolve(root, relPath.replace(/\\/g, "/"));
	if (!isInside(root, abs)) return { ok: false, reason: "outside" };
	try {
		const st = await stat(abs);
		if (!st.isFile()) return { ok: false, reason: "missing" };
		return { ok: true, text: await readFile(abs, "utf8") };
	} catch {
		return { ok: false, reason: "missing" };
	}
}
