import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { copyFile, mkdir, readFile, rename, rm, rmdir, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { AutoApplyInfo, AutoCheck } from "@app/protocol";
import { describeError } from "../../../infra/errors.js";
import type { AutoDeliveryRow, AutoStore } from "../store.js";
import { readAcceptanceState, readBlob } from "./acceptance.js";
import { execCheckInSandbox } from "./sandbox.js";
import { git } from "./shadow.js";

/** Baseline v1 transactional git application (journal + crash recovery + safe undo) for verified deliveries. */

export interface ApplyFileEntry {
	path: string;
	status: "added" | "modified" | "deleted";
	sha256: string | null;
}

export interface ApplyJournal {
	phase: "prepared" | "applied";
	/** `git_branch` (clean workspace at baseline) or `files` (overlay onto a dirty/diverged worktree). */
	mode?: "git_branch" | "files";
	runId: string;
	deliveryId: string;
	manifestSha256: string | null;
	resultTree: string;
	baseCommit: string;
	originalHead: string;
	originalBranch: string | null;
	targetBranch?: string;
	targetCommit?: string;
	backupDir?: string;
	files?: ApplyFileEntry[];
	startedAt: number;
	updatedAt: number;
}

interface FilesBackupEntry {
	path: string;
	existed: boolean;
	resultSha256: string | null;
}

interface FilesBackupManifest {
	version: 1;
	entries: FilesBackupEntry[];
}

export function journalPath(dataDir: string, runId: string): string {
	return join(dataDir, "auto-runs", runId, "apply-journal.json");
}

export async function readApplyJournal(dataDir: string, runId: string): Promise<ApplyJournal | null> {
	try {
		const raw = JSON.parse(await readFile(journalPath(dataDir, runId), "utf8")) as ApplyJournal;
		if (!raw || typeof raw !== "object") return null;
		if (raw.mode === "files") {
			return typeof raw.runId === "string" && typeof raw.backupDir === "string" && Array.isArray(raw.files) ? raw : null;
		}
		return typeof raw.targetCommit === "string" ? raw : null;
	} catch {
		return null;
	}
}

async function writeJournal(dataDir: string, runId: string, journal: ApplyJournal): Promise<void> {
	const path = journalPath(dataDir, runId);
	await mkdir(join(dataDir, "auto-runs", runId), { recursive: true });
	const tmp = `${path}.tmp`;
	await writeFile(tmp, JSON.stringify(journal, null, 2), "utf8");
	await rename(tmp, path);
}

export async function clearApplyJournal(dataDir: string, runId: string): Promise<void> {
	await rm(journalPath(dataDir, runId), { force: true }).catch(() => {});
}

export async function currentGitHead(root: string): Promise<{ head: string; branch: string | null; clean: boolean } | null> {
	const headRes = await git(root, ["rev-parse", "--verify", "HEAD"]);
	if (!headRes.ok) return null;
	const head = headRes.stdout.trim();
	const branchRes = await git(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
	const branch = branchRes.ok ? branchRes.stdout.trim() || null : null;
	const status = await git(root, ["status", "--porcelain"]);
	return { head, branch, clean: status.ok && status.stdout.trim() === "" };
}

async function checkoutBack(root: string, originalHead: string, originalBranch: string | null): Promise<void> {
	if (originalBranch) {
		const res = await git(root, ["checkout", "-f", originalBranch]);
		if (!res.ok) await git(root, ["checkout", "-f", "--detach", originalHead]);
	} else {
		await git(root, ["checkout", "-f", "--detach", originalHead]);
	}
	// Ensure exact original commit if the branch moved meanwhile.
	const head = await git(root, ["rev-parse", "--verify", "HEAD"]);
	if (!head.ok || head.stdout.trim() !== originalHead) await git(root, ["reset", "--hard", originalHead]);
}

async function deleteBranchIfExists(root: string, branch: string): Promise<void> {
	const check = await git(root, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]);
	if (check.ok) await git(root, ["branch", "-D", branch]);
}

function isInside(root: string, target: string): boolean {
	const rel = relative(resolve(root), resolve(target));
	return Boolean(rel) && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Resolve a delivery-relative POSIX path inside the workspace, rejecting traversal/absolute paths. */
function resolveWithin(root: string, relPath: string): string | null {
	const normalized = relPath.replace(/\\/g, "/");
	const parts = normalized.split("/");
	if (!normalized || normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized)) return null;
	if (parts.some((part) => !part || part === "." || part === "..")) return null;
	const abs = resolve(root, ...parts);
	return isInside(root, abs) ? abs : null;
}

async function pathExists(p: string): Promise<boolean> {
	try {
		await stat(p);
		return true;
	} catch {
		return false;
	}
}

async function sha256Path(p: string): Promise<string | null> {
	try {
		const content = await readFile(p);
		return createHash("sha256").update(content).digest("hex");
	} catch {
		return null;
	}
}

/** Read an exact blob from the shadow repository (binary-safe; used for overlay file application). */
function readGitBlob(cwd: string, spec: string): Promise<Buffer | null> {
	return new Promise((resolvePromise) => {
		execFile(
			"git",
			["-c", "core.quotepath=false", "cat-file", "blob", spec],
			{
				cwd,
				windowsHide: true,
				timeout: 120_000,
				maxBuffer: 512 * 1024 * 1024,
				encoding: "buffer",
			},
			(error, stdout) => {
				if (error) {
					resolvePromise(null);
					return;
				}
				const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout ?? ""), "utf8");
				resolvePromise(out);
			},
		);
	});
}

async function writeBackupManifest(backupDir: string, manifest: FilesBackupManifest): Promise<void> {
	await writeFile(join(backupDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
}

async function readBackupManifest(backupDir: string): Promise<FilesBackupManifest | null> {
	try {
		const raw = JSON.parse(await readFile(join(backupDir, "manifest.json"), "utf8")) as FilesBackupManifest;
		if (!raw || raw.version !== 1 || !Array.isArray(raw.entries)) return null;
		return raw;
	} catch {
		return null;
	}
}

function backupFilePath(backupDir: string, relPath: string): string {
	return join(backupDir, "files", ...relPath.split("/"));
}

async function restoreFilesBackup(workspaceRoot: string, backupDir: string, entries: readonly FilesBackupEntry[]): Promise<void> {
	for (const entry of entries) {
		const abs = resolveWithin(workspaceRoot, entry.path);
		if (!abs) throw new Error(`备份路径越界：${entry.path}`);
		if (entry.existed) {
			const src = backupFilePath(backupDir, entry.path);
			await mkdir(dirname(abs), { recursive: true });
			await copyFile(src, abs);
		} else {
			await rm(abs, { force: true });
		}
	}
}

async function verifyOverlayBaseline(input: {
	shadowRoot: string;
	workspaceRoot: string;
	delivery: AutoDeliveryRow;
}): Promise<{ ok: true } | { ok: false; code: string; message: string }> {
	const { shadowRoot, workspaceRoot, delivery } = input;
	if (!existsSync(shadowRoot)) {
		return { ok: false, code: "shadow_missing", message: "影子工作区已清理，无法核对交付基线漂移；不能重新应用（请新建任务或使用 patch.diff 手动处理）" };
	}
	const baseTree = await git(shadowRoot, ["rev-parse", "--verify", "baseline^{tree}"]);
	if (!baseTree.ok || baseTree.stdout.trim() !== delivery.artifact.baseTree) {
		return { ok: false, code: "artifact_mismatch", message: "影子基线树与交付记录不一致，无法验证工作区漂移" };
	}
	const drift: string[] = [];
	for (const file of delivery.artifact.changedFiles) {
		const abs = resolveWithin(workspaceRoot, file.path);
		if (!abs) return { ok: false, code: "apply_path_outside", message: `交付改动路径越界：${file.path}` };
		const realExists = await pathExists(abs);
		if (file.status === "added") {
			if (realExists) drift.push(`${file.path}（工作区已存在同名文件）`);
			continue;
		}
		if (!realExists) {
			drift.push(`${file.path}（工作区缺少该文件）`);
			continue;
		}
		const baseBlob = await git(shadowRoot, ["rev-parse", "--verify", "--quiet", `baseline:${file.path}`]);
		const baseHash = baseBlob.ok ? baseBlob.stdout.trim().toLowerCase() : "";
		if (!baseHash) {
			drift.push(`${file.path}（影子基线缺少该文件）`);
			continue;
		}
		const realBlob = await git(shadowRoot, ["hash-object", "--no-filters", "--", abs]);
		if (!realBlob.ok || realBlob.stdout.trim().toLowerCase() !== baseHash) {
			drift.push(`${file.path}（任务启动后已被修改）`);
		}
	}
	if (drift.length > 0) {
		return {
			ok: false,
			code: "workspace_drift",
			message: `真实工作区中交付触及的文件在任务启动后已有变化，拒绝自动应用：${drift.slice(0, 6).join("；")}${drift.length > 6 ? ` 等 ${drift.length} 处` : ""}`,
		};
	}
	return { ok: true };
}

async function runSmokeChecks(input: ApplyDeliveryInput, workspaceRoot: string): Promise<string[]> {
	const smokeFailures: string[] = [];
	for (const check of input.checks) {
		try {
			const result = await execCheckInSandbox({ check, root: workspaceRoot, timeoutMs: check.timeoutMs ?? input.checkTimeoutMs });
			if (!result.ok) smokeFailures.push(`${check.id}: ${result.summary}`);
		} catch (error) {
			smokeFailures.push(`${check.id}: ${describeError(error)}`);
		}
	}
	return smokeFailures;
}

/**
 * Smoke checks use the same trusted acceptance bundle + frozen closure as clean-room checks. Those files are
 * host-owned verification inputs (often not part of the delivered git tree), so materialize them only for the
 * duration of the smoke run and restore the real workspace's post-apply files afterwards.
 */
async function runSmokeWithTrustedOverlay(input: ApplyDeliveryInput, workspaceRoot: string): Promise<string[]> {
	if (!input.store) return await runSmokeChecks(input, workspaceRoot);
	const state = readAcceptanceState(input.store, input.runId);
	const contents = new Map<string, string>();
	for (const file of state.bundleFiles) contents.set(file.path, file.content);
	for (const frozen of state.frozen) {
		if (contents.has(frozen.path)) continue;
		const content = await readBlob(input.dataDir, input.runId, frozen.sha256);
		if (content !== null) contents.set(frozen.path, content);
	}
	const backups: Array<{ abs: string; content: Buffer | null }> = [];
	for (const relPath of contents.keys()) {
		const abs = resolveWithin(workspaceRoot, relPath);
		if (!abs) continue;
		let content: Buffer | null = null;
		try {
			content = await readFile(abs);
		} catch {
			content = null;
		}
		backups.push({ abs, content });
	}
	try {
		for (const [relPath, content] of contents) {
			const abs = resolveWithin(workspaceRoot, relPath);
			if (!abs) continue;
			await mkdir(dirname(abs), { recursive: true });
			await writeFile(abs, content, "utf8");
		}
		return await runSmokeChecks(input, workspaceRoot);
	} finally {
		for (const backup of backups) {
			try {
				if (backup.content === null) {
					await rm(backup.abs, { force: true });
					// Overlay-only files often live in directories that didn't exist before (e.g. scripts/acceptance).
					let dir = dirname(backup.abs);
					while (isInside(workspaceRoot, dir)) {
						try {
							await rmdir(dir);
						} catch {
							break;
						}
						dir = dirname(dir);
					}
				} else {
					await mkdir(dirname(backup.abs), { recursive: true });
					await writeFile(backup.abs, backup.content);
				}
			} catch {
				// Best-effort restore; smoke failures are already reported in apply result.
			}
		}
	}
}

export interface ApplyDeliveryInput {
	runId: string;
	goal: string;
	dataDir: string;
	workspaceRoot: string;
	delivery: AutoDeliveryRow;
	checks: readonly AutoCheck[];
	checkTimeoutMs: number;
	now: number;
	/** When provided, acceptance bundle + frozen closure files are temporarily overlaid for the post-apply smoke. */
	store?: AutoStore;
}

export type ApplyDeliveryResult = { ok: true; apply: AutoApplyInfo } | { ok: false; code: string; message: string };

async function applyGitBranch(input: ApplyDeliveryInput, gitState: { head: string; branch: string | null }): Promise<ApplyDeliveryResult> {
	const { runId, dataDir, workspaceRoot, delivery, now } = input;
	const artifactDir = join(dataDir, "auto-runs", runId, "delivery", delivery.deliveryId);
	const bundlePath = join(artifactDir, "artifact.gitbundle");
	// Thin bundle prerequisite: the real repo has the same base tree but not the shadow baseline commit.
	// Import that commit object first (hash-object does not touch refs/worktree) so fetch can verify prerequisites.
	const baseCommitPath = join(artifactDir, "base.commit");
	if (existsSync(baseCommitPath)) {
		const importedBase = await git(workspaceRoot, ["hash-object", "-w", "-t", "commit", baseCommitPath]);
		if (!importedBase.ok || importedBase.stdout.trim() !== delivery.artifact.baseCommit) {
			return {
				ok: false,
				code: "artifact_import_failed",
				message: `导入交付基线提交对象失败：${importedBase.stderr.trim().slice(0, 300) || "哈希不一致"}`,
			};
		}
	}
	const fetched = await git(workspaceRoot, ["fetch", "--no-tags", bundlePath, delivery.artifact.resultCommit]);
	if (!fetched.ok) return { ok: false, code: "artifact_import_failed", message: `导入交付提交对象失败：${fetched.stderr.trim().slice(0, 300)}` };
	const treeCheck = await git(workspaceRoot, ["rev-parse", "--verify", `${delivery.artifact.resultTree}^{tree}`]);
	if (!treeCheck.ok || treeCheck.stdout.trim() !== delivery.artifact.resultTree) {
		return { ok: false, code: "artifact_import_failed", message: "导入后的 resultTree 与交付记录不一致" };
	}
	const short = runId.replace(/^auto_/, "").slice(0, 8) || runId.slice(-8);
	const targetBranch = `auto/${short}`;
	const commitMessage = `auto: ${input.goal.replace(/\s+/g, " ").trim().slice(0, 72)} (${runId} ${delivery.deliveryId})`;
	const commitRes = await git(workspaceRoot, ["commit-tree", delivery.artifact.resultTree, "-p", gitState.head, "-m", commitMessage]);
	if (!commitRes.ok) return { ok: false, code: "commit_failed", message: `构造交付提交失败：${commitRes.stderr.trim().slice(0, 300)}` };
	const targetCommit = commitRes.stdout.trim();
	const journal: ApplyJournal = {
		phase: "prepared",
		mode: "git_branch",
		runId,
		deliveryId: delivery.deliveryId,
		manifestSha256: delivery.manifestSha256,
		resultTree: delivery.artifact.resultTree,
		baseCommit: delivery.artifact.baseCommit,
		originalHead: gitState.head,
		originalBranch: gitState.branch,
		targetBranch,
		targetCommit,
		startedAt: now,
		updatedAt: now,
	};
	await writeJournal(dataDir, runId, journal);
	const checkout = await git(workspaceRoot, ["checkout", "-B", targetBranch, targetCommit]);
	if (!checkout.ok) {
		await checkoutBack(workspaceRoot, gitState.head, gitState.branch).catch(() => {});
		await clearApplyJournal(dataDir, runId).catch(() => {});
		return { ok: false, code: "checkout_failed", message: `切换交付分支失败：${checkout.stderr.trim().slice(0, 300)}` };
	}
	journal.phase = "applied";
	journal.updatedAt = input.now;
	await writeJournal(dataDir, runId, journal);

	// Post-apply smoke (non-authoritative): run done checks in the real workspace; failure rolls back via journal.
	const smokeFailures = await runSmokeWithTrustedOverlay(input, workspaceRoot);
	if (smokeFailures.length > 0) {
		await checkoutBack(workspaceRoot, gitState.head, gitState.branch).catch(() => {});
		await deleteBranchIfExists(workspaceRoot, targetBranch).catch(() => {});
		await clearApplyJournal(dataDir, runId).catch(() => {});
		return {
			ok: true,
			apply: {
				status: "rolled_back",
				strategy: "git_branch",
				at: now,
				deliveryId: delivery.deliveryId,
				manifestSha256: delivery.manifestSha256 ?? undefined,
				resultTree: delivery.artifact.resultTree,
				branch: targetBranch,
				commit: targetCommit,
				originalBranch: gitState.branch,
				originalHead: gitState.head,
				message: `应用后冒烟检查失败，已按 journal 回滚：${smokeFailures.join("；").slice(0, 1000)}`,
			},
		};
	}
	// Succeeded: journal stays until service persists run.apply; service clears it. Return journal info via apply.
	return {
		ok: true,
		apply: {
			status: "applied",
			strategy: "git_branch",
			at: now,
			deliveryId: delivery.deliveryId,
			manifestSha256: delivery.manifestSha256 ?? undefined,
			resultTree: delivery.artifact.resultTree,
			branch: targetBranch,
			commit: targetCommit,
			originalBranch: gitState.branch,
			originalHead: gitState.head,
		},
	};
}

/**
 * Apply a verified delivery onto a dirty/diverged worktree by overlaying only the delivered files.
 * Unrelated uncommitted changes and untracked files are preserved untouched; a per-file backup enables undo.
 */
async function applyFilesOverlay(
	input: ApplyDeliveryInput,
	gitState: { head: string; branch: string | null; clean: boolean },
): Promise<ApplyDeliveryResult> {
	const { runId, dataDir, workspaceRoot, delivery, now } = input;
	const changed = delivery.artifact.changedFiles;
	if (changed.length === 0) return { ok: false, code: "apply_empty", message: "交付没有文件改动，无需应用" };
	const shadowRoot = join(dataDir, "auto-runs", runId, "work");
	const baseline = await verifyOverlayBaseline({ shadowRoot, workspaceRoot, delivery });
	if (!baseline.ok) return baseline;

	// Pre-read and verify every delivered blob before touching the real workspace.
	const resultBuffers = new Map<string, Buffer>();
	for (const file of changed) {
		if (file.status === "deleted") continue;
		if (!resolveWithin(workspaceRoot, file.path)) return { ok: false, code: "apply_path_outside", message: `交付改动路径越界：${file.path}` };
		if (!file.sha256) return { ok: false, code: "artifact_mismatch", message: `交付记录缺少文件哈希：${file.path}` };
		const blob = await readGitBlob(shadowRoot, `${delivery.artifact.resultTree}:${file.path}`);
		if (!blob) return { ok: false, code: "artifact_missing", message: `无法从交付结果树读取文件：${file.path}` };
		const actual = createHash("sha256").update(blob).digest("hex");
		if (actual !== file.sha256) {
			return { ok: false, code: "artifact_mismatch", message: `交付结果树中的文件哈希与交付记录不一致：${file.path}` };
		}
		resultBuffers.set(file.path, blob);
	}

	const backupDir = join(dataDir, "auto-runs", runId, `apply-backup-${now}`);
	await rm(backupDir, { recursive: true, force: true }).catch(() => {});
	await mkdir(backupDir, { recursive: true });
	const entries: FilesBackupEntry[] = [];
	try {
		for (const file of changed) {
			const abs = resolveWithin(workspaceRoot, file.path)!;
			const existed = file.status !== "added";
			if (existed) {
				const dest = backupFilePath(backupDir, file.path);
				await mkdir(dirname(dest), { recursive: true });
				await copyFile(abs, dest);
			}
			entries.push({ path: file.path, existed, resultSha256: file.status === "deleted" ? null : file.sha256 });
		}
		await writeBackupManifest(backupDir, { version: 1, entries });
	} catch (error) {
		await rm(backupDir, { recursive: true, force: true }).catch(() => {});
		return { ok: false, code: "apply_backup_failed", message: `备份真实工作区文件失败，未做任何写入：${describeError(error)}` };
	}

	const journal: ApplyJournal = {
		phase: "prepared",
		mode: "files",
		runId,
		deliveryId: delivery.deliveryId,
		manifestSha256: delivery.manifestSha256,
		resultTree: delivery.artifact.resultTree,
		baseCommit: delivery.artifact.baseCommit,
		originalHead: gitState.head,
		originalBranch: gitState.branch,
		backupDir,
		files: changed.map((file) => ({ path: file.path, status: file.status, sha256: file.sha256 })),
		startedAt: now,
		updatedAt: now,
	};
	await writeJournal(dataDir, runId, journal);

	try {
		for (const file of changed) {
			const abs = resolveWithin(workspaceRoot, file.path)!;
			if (file.status === "deleted") {
				await rm(abs, { force: true });
				continue;
			}
			await mkdir(dirname(abs), { recursive: true });
			await writeFile(abs, resultBuffers.get(file.path)!);
		}
	} catch (error) {
		let restored = true;
		try {
			await restoreFilesBackup(workspaceRoot, backupDir, entries);
		} catch {
			restored = false;
		}
		await clearApplyJournal(dataDir, runId).catch(() => {});
		if (restored) await rm(backupDir, { recursive: true, force: true }).catch(() => {});
		return {
			ok: false,
			code: "apply_write_failed",
			message: `写入真实工作区失败${restored ? "，已自动恢复原文件" : `，自动恢复失败，请从备份恢复：${backupDir}`}：${describeError(error)}`,
		};
	}
	journal.phase = "applied";
	journal.updatedAt = input.now;
	await writeJournal(dataDir, runId, journal);

	const smokeFailures = await runSmokeWithTrustedOverlay(input, workspaceRoot);
	if (smokeFailures.length > 0) {
		let restored = true;
		try {
			await restoreFilesBackup(workspaceRoot, backupDir, entries);
		} catch {
			restored = false;
		}
		await clearApplyJournal(dataDir, runId).catch(() => {});
		if (restored) await rm(backupDir, { recursive: true, force: true }).catch(() => {});
		return {
			ok: true,
			apply: {
				status: "rolled_back",
				strategy: "files",
				at: now,
				deliveryId: delivery.deliveryId,
				manifestSha256: delivery.manifestSha256 ?? undefined,
				resultTree: delivery.artifact.resultTree,
				originalBranch: gitState.branch,
				originalHead: gitState.head,
				...(restored ? {} : { backupPath: backupDir }),
				message: `应用后冒烟检查失败${restored ? "，已自动恢复原文件" : `，自动恢复失败，请从备份恢复：${backupDir}`}：${smokeFailures.join("；").slice(0, 1000)}`,
			},
		};
	}
	return {
		ok: true,
		apply: {
			status: "applied",
			strategy: "files",
			at: now,
			deliveryId: delivery.deliveryId,
			manifestSha256: delivery.manifestSha256 ?? undefined,
			resultTree: delivery.artifact.resultTree,
			backupPath: backupDir,
			originalBranch: gitState.branch,
			originalHead: gitState.head,
			message: "已按文件叠加写入真实工作区：只改动交付触及的文件，保留原有未提交改动，未创建提交",
		},
	};
}

export async function applyVerifiedDelivery(input: ApplyDeliveryInput): Promise<ApplyDeliveryResult> {
	const { runId, dataDir, workspaceRoot, delivery } = input;
	if (delivery.status !== "verified" && delivery.status !== "verified_with_caveats") {
		return { ok: false, code: "not_verified", message: `交付状态为 ${delivery.status}，只有 verified / verified_with_caveats 才能应用` };
	}
	if (delivery.artifact.format !== "git_bundle") {
		return { ok: false, code: "manual_apply_required", message: delivery.manualApply?.instructions ?? "非 git 工作区首期仅支持人工应用" };
	}
	if (await readApplyJournal(dataDir, runId)) return { ok: false, code: "apply_in_progress", message: "存在未完成的 apply journal，请先由启动恢复/人工处理" };
	const gitState = await currentGitHead(workspaceRoot);
	if (!gitState) return { ok: false, code: "not_git_workspace", message: "真实工作区不是 git 仓库（首期仅 git 支持自动应用）" };
	const top = await git(workspaceRoot, ["rev-parse", "--show-toplevel"]);
	if (!top.ok || top.stdout.trim().replace(/\\/g, "/").toLowerCase() !== workspaceRoot.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()) {
		return { ok: false, code: "not_git_root", message: "真实工作区不是 git 仓库根目录" };
	}
	const artifactDir = join(dataDir, "auto-runs", runId, "delivery", delivery.deliveryId);
	const bundlePath = join(artifactDir, "artifact.gitbundle");
	if (!existsSync(bundlePath)) return { ok: false, code: "artifact_missing", message: "交付工件 artifact.gitbundle 缺失" };
	const headTree = await git(workspaceRoot, ["rev-parse", "HEAD^{tree}"]);
	// Fast path: a clean worktree whose HEAD tree exactly matches the baseline can take a real auto branch commit.
	// Dirty worktrees (including a workspace that was already dirty at task start) use a per-file overlay instead,
	// so unrelated uncommitted changes are never committed or discarded.
	if (gitState.clean && headTree.ok && headTree.stdout.trim() === delivery.artifact.baseTree) {
		return applyGitBranch(input, gitState);
	}
	return applyFilesOverlay(input, gitState);
}

async function undoFilesApply(input: {
	runId: string;
	dataDir: string;
	workspaceRoot: string;
	apply: AutoApplyInfo;
	now: number;
}): Promise<{ ok: true; apply: AutoApplyInfo } | { ok: false; code: string; message: string }> {
	const { runId, dataDir, workspaceRoot, apply, now } = input;
	const backupDir = apply.backupPath;
	if (!backupDir) return { ok: false, code: "invalid_state", message: "应用记录缺少备份目录，无法自动撤销" };
	const manifest = await readBackupManifest(backupDir);
	if (!manifest) return { ok: false, code: "backup_missing", message: `应用前的备份清单不存在或已损坏：${backupDir}` };
	const conflicts: string[] = [];
	for (const entry of manifest.entries) {
		const abs = resolveWithin(workspaceRoot, entry.path);
		if (!abs) {
			conflicts.push(`${entry.path}（路径越界）`);
			continue;
		}
		const exists = await pathExists(abs);
		if (entry.resultSha256 === null) {
			if (exists) conflicts.push(`${entry.path}（应用后应已删除，现在又存在）`);
			continue;
		}
		if (!exists) {
			conflicts.push(`${entry.path}（文件已缺失）`);
			continue;
		}
		const actual = await sha256Path(abs);
		if (actual !== entry.resultSha256) conflicts.push(`${entry.path}（应用后又被修改）`);
	}
	if (conflicts.length > 0) {
		return {
			ok: false,
			code: "undo_conflict",
			message: `真实工作区中交付文件已偏离应用结果，拒绝自动撤销：${conflicts.slice(0, 6).join("；")}${conflicts.length > 6 ? ` 等 ${conflicts.length} 处` : ""}；请用反向补丁或手动处理`,
		};
	}
	try {
		await restoreFilesBackup(workspaceRoot, backupDir, manifest.entries);
	} catch (error) {
		return { ok: false, code: "undo_failed", message: `恢复应用前文件失败：${describeError(error)}` };
	}
	await clearApplyJournal(dataDir, runId).catch(() => {});
	return {
		ok: true,
		apply: { ...apply, status: "rolled_back", at: now, message: "已撤销应用并恢复应用前的文件（原有未提交改动保持不变）" },
	};
}

export async function undoVerifiedDelivery(input: {
	runId: string;
	dataDir: string;
	workspaceRoot: string;
	apply: AutoApplyInfo;
	now: number;
}): Promise<{ ok: true; apply: AutoApplyInfo } | { ok: false; code: string; message: string }> {
	const { runId, dataDir, workspaceRoot, apply, now } = input;
	if (apply.status !== "applied") return { ok: false, code: "invalid_state", message: "只有已应用的交付才能撤销" };
	if (apply.strategy === "files") return undoFilesApply(input);
	if (!apply.branch || !apply.commit || !apply.originalHead) return { ok: false, code: "invalid_state", message: "应用记录缺少分支/提交信息，无法自动撤销" };
	const state = await currentGitHead(workspaceRoot);
	if (!state) return { ok: false, code: "not_git_workspace", message: "真实工作区不是 git 仓库" };
	if (state.head !== apply.commit || state.branch !== apply.branch || !state.clean) {
		return {
			ok: false,
			code: "undo_conflict",
			message: `真实工作区已偏离应用结果（当前分支 ${state.branch ?? "detached"} / HEAD ${state.head.slice(0, 8)}${state.clean ? "" : " / 工作区有未提交改动"}），拒绝自动撤销；请用反向补丁或手动处理`,
		};
	}
	await checkoutBack(workspaceRoot, apply.originalHead, apply.originalBranch ?? null);
	await deleteBranchIfExists(workspaceRoot, apply.branch).catch(() => {});
	await clearApplyJournal(dataDir, runId).catch(() => {});
	return {
		ok: true,
		apply: { ...apply, status: "rolled_back", at: now, message: "已撤销应用并切回原分支" },
	};
}

export interface RecoverJournalResult {
	outcome: "none" | "completed" | "rolled_back" | "failed";
	apply?: Partial<AutoApplyInfo>;
	detail?: string;
}

async function recoverFilesJournal(
	input: { dataDir: string; runId: string; workspaceRoot: string; now: number },
	journal: ApplyJournal,
): Promise<RecoverJournalResult> {
	const backupDir = journal.backupDir!;
	const manifest = await readBackupManifest(backupDir);
	if (!manifest) return { outcome: "failed", detail: `apply 备份清单不存在或已损坏，无法自动恢复：${backupDir}` };
	let matchesResult = true;
	let matchesOriginal = true;
	for (const entry of manifest.entries) {
		const abs = resolveWithin(input.workspaceRoot, entry.path);
		if (!abs) {
			matchesResult = false;
			matchesOriginal = false;
			break;
		}
		const exists = await pathExists(abs);
		if (entry.resultSha256 === null) {
			if (exists) matchesResult = false;
		} else {
			const current = exists ? await sha256Path(abs) : null;
			if (current !== entry.resultSha256) matchesResult = false;
		}
		const backupAbs = backupFilePath(backupDir, entry.path);
		if (entry.existed) {
			if (!exists) matchesOriginal = false;
			else {
				const current = await sha256Path(abs);
				const backup = await sha256Path(backupAbs);
				if (!current || !backup || current !== backup) matchesOriginal = false;
			}
		} else if (exists) {
			matchesOriginal = false;
		}
	}
	if (journal.phase === "applied" && matchesResult) {
		await clearApplyJournal(input.dataDir, input.runId).catch(() => {});
		return {
			outcome: "completed",
			apply: {
				status: "applied",
				strategy: "files",
				at: journal.updatedAt,
				deliveryId: journal.deliveryId,
				manifestSha256: journal.manifestSha256 ?? undefined,
				resultTree: journal.resultTree,
				backupPath: backupDir,
				originalBranch: journal.originalBranch,
				originalHead: journal.originalHead,
				message: "启动恢复：文件叠加应用已写入交付结果，补记为已应用",
			},
		};
	}
	if (matchesOriginal) {
		await clearApplyJournal(input.dataDir, input.runId).catch(() => {});
		return { outcome: "rolled_back", detail: "启动恢复：apply 尚未写入文件，已清理日志（工作区未改动）" };
	}
	if (journal.phase === "prepared") {
		try {
			await restoreFilesBackup(input.workspaceRoot, backupDir, manifest.entries);
		} catch (error) {
			return { outcome: "failed", detail: `启动恢复回滚文件叠加应用失败：${describeError(error)}` };
		}
		await clearApplyJournal(input.dataDir, input.runId).catch(() => {});
		return {
			outcome: "rolled_back",
			apply: {
				status: "rolled_back",
				strategy: "files",
				at: input.now,
				deliveryId: journal.deliveryId,
				manifestSha256: journal.manifestSha256 ?? undefined,
				resultTree: journal.resultTree,
				originalBranch: journal.originalBranch,
				originalHead: journal.originalHead,
				message: "启动恢复：检测到半完成的文件叠加应用，已按 journal 回滚到应用前文件",
			},
			detail: "已回滚半完成的应用",
		};
	}
	return {
		outcome: "failed",
		detail: "工作区文件既不符合交付结果也不符合应用前备份；保留 apply journal 与备份供人工处理",
	};
}

/** Startup recovery: finish or roll back an interrupted apply based on the journal + current workspace state. */
export async function recoverApplyJournal(input: { dataDir: string; runId: string; workspaceRoot: string; now: number }): Promise<RecoverJournalResult> {
	const journal = await readApplyJournal(input.dataDir, input.runId);
	if (!journal) return { outcome: "none" };
	if (journal.mode === "files") return recoverFilesJournal(input, journal);
	const state = await currentGitHead(input.workspaceRoot);
	if (!state) return { outcome: "failed", detail: "真实工作区不是 git 仓库，无法恢复 apply journal" };
	const targetCommit = journal.targetCommit ?? "";
	const targetBranch = journal.targetBranch ?? "";
	const atTarget = state.head === targetCommit || state.head === targetBranch;
	const treeAtHead = await git(input.workspaceRoot, ["rev-parse", "--verify", "HEAD^{tree}"]).catch(() => ({ ok: false, stdout: "" }));
	if (atTarget && treeAtHead.ok && treeAtHead.stdout.trim() === journal.resultTree && state.branch === targetBranch) {
		await clearApplyJournal(input.dataDir, input.runId).catch(() => {});
		return {
			outcome: "completed",
			apply: {
				status: "applied",
				strategy: "git_branch",
				at: journal.updatedAt,
				deliveryId: journal.deliveryId,
				manifestSha256: journal.manifestSha256 ?? undefined,
				resultTree: journal.resultTree,
				branch: targetBranch,
				commit: targetCommit,
				originalBranch: journal.originalBranch,
				originalHead: journal.originalHead,
				message: "启动恢复：apply 已切换到目标提交，补记为已应用",
			},
		};
	}
	if (state.head === journal.originalHead && state.clean) {
		await clearApplyJournal(input.dataDir, input.runId).catch(() => {});
		return { outcome: "rolled_back", detail: "启动恢复：apply 尚未切换，已清理日志（工作区未改动）" };
	}
	await checkoutBack(input.workspaceRoot, journal.originalHead, journal.originalBranch).catch(() => {});
	await deleteBranchIfExists(input.workspaceRoot, targetBranch).catch(() => {});
	await clearApplyJournal(input.dataDir, input.runId).catch(() => {});
	return {
		outcome: "rolled_back",
		apply: {
			status: "rolled_back",
			strategy: "git_branch",
			at: input.now,
			deliveryId: journal.deliveryId,
			manifestSha256: journal.manifestSha256 ?? undefined,
			resultTree: journal.resultTree,
			branch: targetBranch,
			commit: targetCommit,
			originalBranch: journal.originalBranch,
			originalHead: journal.originalHead,
			message: "启动恢复：检测到半完成的 apply，已按 journal 回滚到原分支/提交",
		},
		detail: "已回滚半完成的应用",
	};
}
