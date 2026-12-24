import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AutoCheck } from "@app/protocol";
import { runCheck } from "./checks.js";
import { findDeleteCandidate, findInvertMutation, proveCheck } from "./mutation.js";
import { commitShadow, createShadowWorkspace, discardShadowWorkspace, gitHead, isShadowClean } from "./shadow.js";

const cleanup: string[] = [];

async function tempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), `app-auto-mut-${prefix}-`));
	cleanup.push(dir);
	return dir;
}

afterEach(async () => {
	while (cleanup.length > 0) {
		const dir = cleanup.pop()!;
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
	}
});

const smokeCheck: AutoCheck = {
	id: "C1",
	desc: "check script",
	cmd: "node check.mjs",
	minTests: 0,
	successMarker: "CHECK_OK",
};

describe("findDeleteCandidate / findInvertMutation", () => {
	it("skips comments, imports and brackets and picks a statement line", () => {
		const content = ["// comment", "import x from 'y';", "export function add(a: number, b: number) {", "  const sum = a + b;", "}", "};"].join("\n");
		const line = findDeleteCandidate(content);
		expect(line).toBe(3);
		expect(findDeleteCandidate("// only comments\n}\n);")).toBeNull();
	});

	it("inverts the first matching operator", () => {
		expect(findInvertMutation("const ok = a === b;")?.detail).toBe("=== → !==");
		expect(findInvertMutation("const ok = a && b;")?.detail).toBe("&& → ||");
		expect(findInvertMutation("if (ready) go();")?.next).toContain("if (!(ready))");
		expect(findInvertMutation("const flag = true;")?.next).toContain("false");
		expect(findInvertMutation("const sum = a + b;")).toBeNull();
	});
});

describe("proveCheck", () => {
	it("proves a check that goes red when the implementation is mutated and green after restore", { timeout: 30_000 }, async () => {
		const source = await tempDir("src");
		const dataDir = await tempDir("data");
		await writeFile(join(source, "impl.mjs"), "export function add(a, b) {\n  return 0;\n}\n", "utf8");
		await writeFile(
			join(source, "check.mjs"),
			"import { add } from './impl.mjs';\nif (add(2, 3) === 5) { console.log('CHECK_OK'); } else { process.exit(1); }\n",
			"utf8",
		);
		const info = await createShadowWorkspace({ dataDir, runId: "mut1", sourceRoot: source });

		// New implementation commit on top of the baseline.
		await writeFile(join(info.root, "impl.mjs"), "export function add(a, b) {\n  return a + b;\n}\n", "utf8");
		await commitShadow(info.root, "iter 1: implement add");

		const run = () => runCheck({ check: smokeCheck, root: info.root });
		expect((await run()).ok).toBe(true);

		const proof = await proveCheck({
			root: info.root,
			check: smokeCheck,
			candidateFiles: ["impl.mjs"],
			frozenFiles: new Set(),
			baselineRef: info.baselineSha,
			runCheck: run,
		});
		expect(proof.status).toBe("proven");
		expect(proof.attempts.some((a) => a.checkRed)).toBe(true);
		expect(proof.detail).toContain("变异后检查变红");
		expect(await isShadowClean(info.root)).toBe(true);
		expect(await readFile(join(info.root, "impl.mjs"), "utf8")).toContain("return a + b;");
		expect((await run()).ok).toBe(true);
		await discardShadowWorkspace(dataDir, "mut1");
	});

	it("falls back to reverting to the baseline when no text mutation affects the check", async () => {
		const source = await tempDir("src");
		const dataDir = await tempDir("data");
		// Baseline has no index.mjs; the commit adds a pure re-export line that has no mutable statement.
		await writeFile(join(source, "real.mjs"), "export const value = 42;\n", "utf8");
		await writeFile(
			join(source, "check.mjs"),
			"import { value } from './index.mjs';\nif (value === 42) { console.log('CHECK_OK'); } else { process.exit(1); }\n",
			"utf8",
		);
		const info = await createShadowWorkspace({ dataDir, runId: "mut2", sourceRoot: source });
		await writeFile(join(info.root, "index.mjs"), 'export * from "./real.mjs";\n', "utf8");
		await commitShadow(info.root, "iter 1: add index re-export");

		const run = () => runCheck({ check: smokeCheck, root: info.root });
		const proof = await proveCheck({
			root: info.root,
			check: smokeCheck,
			candidateFiles: ["index.mjs"],
			frozenFiles: new Set(),
			baselineRef: info.baselineSha,
			runCheck: run,
		});
		expect(proof.status).toBe("proven");
		expect(proof.attempts.at(-1)?.operator).toBe("baseline_revert");
		expect(await isShadowClean(info.root)).toBe(true);
		expect(await readFile(join(info.root, "index.mjs"), "utf8")).toContain("export * from");
		await discardShadowWorkspace(dataDir, "mut2");
	});

	it("keeps the shadow clean when a candidate was deleted since the baseline", async () => {
		const source = await tempDir("src");
		const dataDir = await tempDir("data");
		// The baseline has old.mjs; the iteration replaces it with index.mjs. Reverting "implementation
		// files" to the baseline must not resurrect old.mjs and leave it staged after the restore.
		await writeFile(join(source, "old.mjs"), "export const old = 1;\n", "utf8");
		await writeFile(join(source, "real.mjs"), "export const value = 42;\n", "utf8");
		await writeFile(
			join(source, "check.mjs"),
			"import { value } from './index.mjs';\nif (value === 42) { console.log('CHECK_OK'); } else { process.exit(1); }\n",
			"utf8",
		);
		const info = await createShadowWorkspace({ dataDir, runId: "mut6", sourceRoot: source });
		await rm(join(info.root, "old.mjs"));
		await writeFile(join(info.root, "index.mjs"), 'export * from "./real.mjs";\n', "utf8");
		await commitShadow(info.root, "iter 1: replace old.mjs with index.mjs");

		const run = () => runCheck({ check: smokeCheck, root: info.root });
		const proof = await proveCheck({
			root: info.root,
			check: smokeCheck,
			candidateFiles: ["old.mjs", "index.mjs"],
			frozenFiles: new Set(),
			baselineRef: info.baselineSha,
			runCheck: run,
		});
		expect(proof.status).toBe("proven");
		expect(await isShadowClean(info.root)).toBe(true);
		await expect(readFile(join(info.root, "old.mjs"), "utf8")).rejects.toThrow();
		expect(await readFile(join(info.root, "index.mjs"), "utf8")).toContain("export * from");
		await discardShadowWorkspace(dataDir, "mut6");
	});

	it("reports too_weak when reverting the baseline still leaves the check green", async () => {
		const source = await tempDir("src");
		const dataDir = await tempDir("data");
		await writeFile(join(source, "decoy.mjs"), "export function decoy(a, b) {\n  return a + b;\n}\n", "utf8");
		await writeFile(join(source, "check.mjs"), "console.log('CHECK_OK');\n", "utf8");
		const info = await createShadowWorkspace({ dataDir, runId: "mut3", sourceRoot: source });
		await writeFile(join(info.root, "decoy.mjs"), "export function decoy(a, b) {\n  return a + b + 1;\n}\n", "utf8");
		const second = await commitShadow(info.root, "iter 1: touch decoy");
		expect(second.committed).toBe(true);

		const proof = await proveCheck({
			root: info.root,
			check: smokeCheck,
			candidateFiles: ["decoy.mjs"],
			frozenFiles: new Set(),
			baselineRef: info.baselineSha,
			runCheck: () => runCheck({ check: smokeCheck, root: info.root }),
		});
		expect(proof.status).toBe("too_weak");
		expect(await isShadowClean(info.root)).toBe(true);
		await discardShadowWorkspace(dataDir, "mut3");
	});

	it("reports dirty on an uncommitted worktree and skips static or currently failing checks", async () => {
		const source = await tempDir("src");
		const dataDir = await tempDir("data");
		await writeFile(join(source, "a.txt"), "x", "utf8");
		const info = await createShadowWorkspace({ dataDir, runId: "mut4", sourceRoot: source });
		const run = () => runCheck({ check: smokeCheck, root: info.root });

		// Static expect checks are skipped.
		const skipped = await proveCheck({
			root: info.root,
			check: { id: "A1", desc: "static", expect: { file: "a.txt", contains: "x" } },
			candidateFiles: [],
			frozenFiles: new Set(),
			baselineRef: info.baselineSha,
			runCheck: run,
		});
		expect(skipped.status).toBe("skipped");

		// Currently failing check is skipped.
		const notGreen = await proveCheck({
			root: info.root,
			check: smokeCheck,
			candidateFiles: ["a.txt"],
			frozenFiles: new Set(),
			baselineRef: info.baselineSha,
			runCheck: run,
		});
		expect(notGreen.status).toBe("skipped");
		expect(notGreen.detail).toContain("未通过");

		// Uncommitted change → dirty.
		await writeFile(join(info.root, "check.mjs"), "console.log('CHECK_OK');\n", "utf8");
		const dirty = await proveCheck({
			root: info.root,
			check: smokeCheck,
			candidateFiles: ["check.mjs"],
			frozenFiles: new Set(),
			baselineRef: info.baselineSha,
			runCheck: run,
		});
		expect(dirty.status).toBe("dirty");
		await discardShadowWorkspace(dataDir, "mut4");
	});

	it("commits a clean restore point and keeps the head sha stable", async () => {
		const source = await tempDir("src");
		const dataDir = await tempDir("data");
		await writeFile(join(source, "a.txt"), "x", "utf8");
		const info = await createShadowWorkspace({ dataDir, runId: "mut5", sourceRoot: source });
		expect(await gitHead(info.root)).toBe(info.baselineSha);
		const result = await commitShadow(info.root, "wip: interrupted iteration", { allowEmpty: true });
		expect(result.committed).toBe(true);
		expect(result.sha).not.toBe(info.baselineSha);
		await discardShadowWorkspace(dataDir, "mut5");
	});
});

