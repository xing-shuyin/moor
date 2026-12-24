import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AutoCheck, AutoCheckResult } from "@app/protocol";
import { describeError } from "../../../infra/errors.js";
import { git, gitRestoreFiles, gitStatusPorcelain } from "./shadow.js";

/**
 * Mutation counter-proof ("green → red → green"): break one line of the implementation, the check must
 * go red, restore and it must go green again. When no text mutation flips the check, fall back to
 * reverting the candidate implementation files to the milestone baseline and requiring the check to fail
 * there (mechanical, language-agnostic). Only runs on a clean, committed shadow worktree.
 */

export type MutationOperator = "delete_line" | "invert_condition" | "baseline_revert";

export interface MutationAttempt {
	operator: MutationOperator;
	file: string;
	line?: number;
	detail: string;
	checkRed: boolean;
}

export interface MutationProof {
	checkId: string;
	status: "proven" | "too_weak" | "dirty" | "skipped";
	attempts: MutationAttempt[];
	detail: string;
}

export interface ProveCheckOptions {
	root: string;
	check: AutoCheck;
	/** Implementation files changed since the milestone start (workspace-relative POSIX paths). */
	candidateFiles: readonly string[];
	frozenFiles: ReadonlySet<string>;
	/** Commit/tag to revert implementation files to for the fallback proof. */
	baselineRef: string;
	runCheck: () => Promise<AutoCheckResult>;
	maxMutations?: number;
}

const MUTABLE_EXTENSIONS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs"]);
const TEST_FILE_RE = /\.(test|spec)\.[cm]?[jt]sx?$/i;

function extOf(file: string): string {
	const idx = file.lastIndexOf(".");
	return idx < 0 ? "" : file.slice(idx).toLowerCase();
}

function looksLikeStatement(line: string): boolean {
	if (line.length > 400) return false;
	return /(?:^|\s)(return|throw|await|if|for|while|switch|case)\b|=|\(/.test(line);
}

/** First line that is safe-ish to delete (not a comment, import, type-only line or pure bracket). */
export function findDeleteCandidate(content: string): number | null {
	const lines = content.split("\n");
	for (let i = 0; i < lines.length; i++) {
		const raw = lines[i]!;
		const line = raw.trim();
		if (!line) continue;
		if (line.startsWith("//") || line.startsWith("/*") || line.startsWith("*") || line.startsWith("*/")) continue;
		if (/^(import|export\s+type|export\s+\{|\}|\]|\)|\);|\);$|type\s)/.test(line)) continue;
		if (/^[{}()[\];,]+$/.test(line)) continue;
		// Block/declaration openers: deleting them breaks syntax rather than behaviour.
		if (/[{(,]$/.test(line)) continue;
		if (/^(export\s+)?(default\s+)?(async\s+)?(function|class|interface|enum|const\s+\w+\s*=\s*(async\s*)?\()/.test(line)) continue;
		if (!looksLikeStatement(line)) continue;
		return i;
	}
	return null;
}

/** Apply the first matching text inversion; returns null when nothing matched. */
export function findInvertMutation(content: string): { next: string; detail: string } | null {
	const patterns: Array<{ re: RegExp; repl: string; label: string }> = [
		{ re: /([^=!<>])===([^=])/, repl: "$1!==$2", label: "=== → !==" },
		{ re: /([^!])!==([^=])/, repl: "$1===$2", label: "!== → ===" },
		{ re: /&&/, repl: "||", label: "&& → ||" },
		{ re: /\|\|/, repl: "&&", label: "|| → &&" },
		{ re: /\bif\s*\(([^()\n]{1,140})\)/, repl: "if (!($1))", label: "if (X) → if (!(X))" },
		{ re: /\btrue\b/, repl: "false", label: "true → false" },
		{ re: /\bfalse\b/, repl: "true", label: "false → true" },
	];
	for (const { re, repl, label } of patterns) {
		if (re.test(content)) return { next: content.replace(re, repl), detail: label };
	}
	return null;
}

interface PlannedOp {
	operator: "delete_line" | "invert_condition";
	file: string;
	line?: number;
	detail: string;
	nextContent: string;
}

async function planOps(
	root: string,
	files: readonly string[],
	frozen: ReadonlySet<string>,
): Promise<{ ops: PlannedOp[]; originals: Map<string, string> }> {
	const originals = new Map<string, string>();
	const primaries: PlannedOp[] = [];
	const secondaries: PlannedOp[] = [];
	for (const file of files) {
		if (frozen.has(file)) continue;
		let content: string;
		try {
			content = await readFile(join(root, file), "utf8");
		} catch {
			continue;
		}
		if (content.length > 400_000) continue;
		originals.set(file, content);
		const lineIndex = findDeleteCandidate(content);
		if (lineIndex !== null) {
			const lines = content.split("\n");
			const detail = `删除第 ${lineIndex + 1} 行：${lines[lineIndex]!.trim().slice(0, 80)}`;
			const nextLines = [...lines.slice(0, lineIndex), ...lines.slice(lineIndex + 1)];
			primaries.push({ operator: "delete_line", file, line: lineIndex + 1, detail, nextContent: nextLines.join("\n") });
		}
		const inverted = findInvertMutation(content);
		if (inverted) {
			const op: PlannedOp = { operator: "invert_condition", file, detail: `反转运算符：${inverted.detail}`, nextContent: inverted.next };
			if (lineIndex === null) primaries.push(op);
			else secondaries.push(op);
		}
	}
	return { ops: [...primaries, ...secondaries], originals };
}

async function revertFilesToRef(root: string, ref: string, files: readonly string[]): Promise<{ ok: boolean; stderr?: string }> {
	const existing: string[] = [];
	const missing: string[] = [];
	for (const file of files) {
		const probe = await git(root, ["cat-file", "-e", `${ref}:${file}`]);
		if (probe.ok) existing.push(file);
		else missing.push(file);
	}
	if (missing.length > 0) {
		for (const file of missing) await rm(join(root, file), { force: true });
		// A path absent from `ref` can still sit in the index (an earlier baseline checkout stages files that
		// were deleted later). Removing only the worktree copy leaves the shadow dirty ("AD"), so drop the
		// index entry too.
		const res = await git(root, ["rm", "--cached", "--ignore-unmatch", "-q", "--", ...missing]);
		if (!res.ok) return { ok: false, stderr: res.stderr || "git rm --cached failed" };
	}
	if (existing.length > 0) {
		const res = await gitRestoreFiles(root, ref, existing);
		if (!res.ok) return { ok: false, stderr: res.stderr || `git checkout ${ref} failed` };
	}
	return { ok: true };
}

export async function proveCheck(options: ProveCheckOptions): Promise<MutationProof> {
	const { root, check, runCheck } = options;
	const checkId = check.id;
	if (check.expect && !check.cmd) {
		return { checkId, status: "skipped", attempts: [], detail: "静态断言检查不做变异反证" };
	}
	const maxMutations = Math.max(1, Math.min(4, options.maxMutations ?? 2));
	const dirtyBefore = await gitStatusPorcelain(root);
	if (dirtyBefore.trim()) {
		return { checkId, status: "dirty", attempts: [], detail: "影子工作区不干净（存在未提交改动），无法做反证" };
	}
	const initial = await runCheck();
	if (!initial.ok) {
		return { checkId, status: "skipped", attempts: [], detail: "检查当前未通过，跳过反证" };
	}

	const checkOwn = new Set(check.checkFiles ?? []);
	const excluded = new Set<string>([...options.frozenFiles, ...checkOwn]);
	const candidates = options.candidateFiles.filter((f) => {
		if (excluded.has(f)) return false;
		if (TEST_FILE_RE.test(f)) return false;
		if (!MUTABLE_EXTENSIONS.has(extOf(f))) return false;
		return true;
	});

	const { ops, originals } = await planOps(root, candidates, excluded);
	const attempts: MutationAttempt[] = [];
	const restoreAll = async (): Promise<boolean> => {
		for (const file of originals.keys()) {
			const res = await gitRestoreFiles(root, "HEAD", [file]);
			if (!res.ok) return false;
		}
		return true;
	};

	for (const op of ops.slice(0, maxMutations)) {
		await writeFile(join(root, op.file), op.nextContent, "utf8");
		let result: AutoCheckResult | null = null;
		let thrown: string | null = null;
		try {
			result = await runCheck();
		} catch (error) {
			thrown = describeError(error);
		}
		const restored = await restoreAll();
		if (!restored) {
			return { checkId, status: "dirty", attempts, detail: `变异后还原 ${op.file} 失败` };
		}
		if (thrown !== null) {
			attempts.push({ operator: op.operator, file: op.file, ...(op.line ? { line: op.line } : {}), detail: `${op.detail}（检查执行异常：${thrown.slice(0, 120)}）`, checkRed: false });
			continue;
		}
		const checkRed = result !== null && !result.ok;
		attempts.push({ operator: op.operator, file: op.file, ...(op.line ? { line: op.line } : {}), detail: op.detail, checkRed });
		if (checkRed) {
			const after = await runCheck();
			if (!after.ok) {
				return { checkId, status: "dirty", attempts, detail: "还原后检查仍未通过（检查不稳定或工作区被污染）" };
			}
			return {
				checkId,
				status: "proven",
				attempts,
				detail: `变异后检查变红、还原后恢复绿色（${op.operator} ${op.file}${op.line ? `:${op.line}` : ""}）`,
			};
		}
	}

	// Fallback: revert all candidate implementation files to the milestone baseline; the check must fail there.
	// Only files that still exist in the worktree count: candidates come from the baseline diff and can include
	// paths deleted since (renames/splits), which reverting would resurrect and then leave half-restored.
	const fallbackFiles = [...originals.keys()];
	if (fallbackFiles.length === 0) {
		return { checkId, status: "too_weak", attempts, detail: "没有可变的实现文件（可能只改了测试/静态文件），无法证明该检查测到了实现" };
	}
	const reverted = await revertFilesToRef(root, options.baselineRef, fallbackFiles);
	if (!reverted.ok) {
		return { checkId, status: "dirty", attempts, detail: `回退实现到基线失败：${reverted.stderr ?? "unknown"}` };
	}
	let fallbackRed = false;
	try {
		const res = await runCheck();
		fallbackRed = !res.ok;
	} catch {
		fallbackRed = false;
	}
	const restoredFromBaseline = await revertFilesToRef(root, "HEAD", fallbackFiles);
	if (!restoredFromBaseline.ok) {
		return { checkId, status: "dirty", attempts, detail: `从基线还原实现失败：${restoredFromBaseline.stderr ?? "unknown"}` };
	}
	attempts.push({
		operator: "baseline_revert",
		file: fallbackFiles.join(", "),
		detail: `将 ${fallbackFiles.length} 个实现文件回退到阶段基线 ${options.baselineRef.slice(0, 8)} 后检查${fallbackRed ? "失败" : "仍然通过"}`,
		checkRed: fallbackRed,
	});
	if (!fallbackRed) {
		return { checkId, status: "too_weak", attempts, detail: "撤销本阶段实现后检查仍然通过：该检查没有测到实现" };
	}
	const after = await runCheck();
	if (!after.ok) {
		return { checkId, status: "dirty", attempts, detail: "从基线还原后检查没有恢复通过" };
	}
	const dirtyAfter = await gitStatusPorcelain(root);
	if (dirtyAfter.trim()) {
		return { checkId, status: "dirty", attempts, detail: "反证过程结束后工作区不干净" };
	}
	return { checkId, status: "proven", attempts, detail: "撤销本阶段实现后检查变红、恢复后转绿（基线回退反证）" };
}
