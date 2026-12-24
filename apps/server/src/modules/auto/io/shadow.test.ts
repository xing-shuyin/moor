import { mkdtemp, mkdir, readFile, readdir, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	commitShadow,
	createShadowWorkspace,
	discardShadowWorkspace,
	gitDiffFiles,
	gitHead,
	gitLog,
	gitStatusPorcelain,
	isShadowClean,
	tagShadow,
	hashFile,
	ShadowError,
} from "./shadow.js";

const cleanup: string[] = [];

async function tempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), `app-auto-${prefix}-`));
	cleanup.push(dir);
	return dir;
}

afterEach(async () => {
	while (cleanup.length > 0) {
		const dir = cleanup.pop()!;
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
	}
});

async function makeWorkspace(): Promise<string> {
	const source = await tempDir("src");
	await mkdir(join(source, "src"), { recursive: true });
	await writeFile(join(source, "src", "a.txt"), "hello", "utf8");
	await writeFile(join(source, "README.md"), "# demo", "utf8");
	await mkdir(join(source, "packages", "engine"), { recursive: true });
	await writeFile(join(source, "packages", "engine", "index.js"), "export const v = 'real';\n", "utf8");
	await mkdir(join(source, "apps", "server"), { recursive: true });
	await writeFile(join(source, "apps", "server", "index.js"), "export const s = 'real';\n", "utf8");
	await mkdir(join(source, "node_modules", "leftpad"), { recursive: true });
	await writeFile(join(source, "node_modules", "leftpad", "index.js"), "module.exports = (v) => v;\n", "utf8");
	await mkdir(join(source, "node_modules", "@app"), { recursive: true });
	await symlink(join(source, "packages", "engine"), join(source, "node_modules", "@app", "engine"), "junction");
	await symlink(join(source, "apps", "server"), join(source, "node_modules", "@app", "server"), "junction");
	// Excluded top-level directories.
	await mkdir(join(source, "data"), { recursive: true });
	await writeFile(join(source, "data", "secret.txt"), "secret", "utf8");
	await mkdir(join(source, ".git"), { recursive: true });
	await writeFile(join(source, ".git", "junk"), "x", "utf8");
	await mkdir(join(source, ".tmp"), { recursive: true });
	await writeFile(join(source, ".tmp", "scratch.txt"), "x", "utf8");
	await mkdir(join(source, "dist"), { recursive: true });
	await writeFile(join(source, "dist", "out.js"), "x", "utf8");
	return source;
}

describe("shadow workspace", () => {
	it("copies the workspace with exclusions, links workspace packages to shadow sources, and creates an internal git repo", async () => {
		const source = await makeWorkspace();
		const dataDir = await tempDir("data");
		const info = await createShadowWorkspace({ dataDir, runId: "run_abc", sourceRoot: source });

		expect(info.branch).toBe("auto/run_abc");
		expect(await isShadowClean(info.root)).toBe(true);
		expect(await gitHead(info.root)).toBe(info.baselineSha);
		expect(await readFile(join(info.root, "src", "a.txt"), "utf8")).toBe("hello");
		await expect(stat(join(info.root, "data"))).rejects.toThrow();
		await expect(stat(join(info.root, ".git", "junk"))).rejects.toThrow();
		await expect(stat(join(info.root, ".tmp"))).rejects.toThrow();
		await expect(stat(join(info.root, "dist"))).rejects.toThrow();

		// Plain node_modules entries point at the real entry; workspace links point at the shadow copy.
		const engineLink = await realpath(join(info.root, "node_modules", "@app", "engine"));
		expect(engineLink).toBe(await realpath(join(info.root, "packages", "engine")));
		const serverLink = await realpath(join(info.root, "node_modules", "@app", "server"));
		expect(serverLink).toBe(await realpath(join(info.root, "apps", "server")));
		expect(await realpath(join(info.root, "node_modules", "leftpad"))).toBe(await realpath(join(source, "node_modules", "leftpad")));
		const rawLink = await readlink(join(info.root, "node_modules", "@app", "engine"));
		expect(rawLink.replace(/\\/g, "/").toLowerCase()).toContain("/auto-runs/run_abc/work/packages/engine");

		// Editing the shadow copy never touches the real workspace.
		await writeFile(join(info.root, "packages", "engine", "index.js"), "export const v = 'shadow';\n", "utf8");
		expect(await readFile(join(source, "packages", "engine", "index.js"), "utf8")).toBe("export const v = 'real';\n");
		expect(await readFile(join(info.root, "node_modules", "@app", "engine", "index.js"), "utf8")).toBe("export const v = 'shadow';\n");
		expect(await isShadowClean(info.root)).toBe(false);
	});

	it.runIf(process.platform === "win32")(
		"ignores and removes Windows-reserved entries (a literal `nul` from `2>nul`) so commits keep working",
		async () => {
			const source = await makeWorkspace();
			const dataDir = await tempDir("data");
			const info = await createShadowWorkspace({ dataDir, runId: "run_nul", sourceRoot: source });

			// A literal `nul` file can only be created through the extended-length Win32 path (MSYS bash does this).
			await writeFile(toNamespacedPath(join(info.root, "nul")), "stray output\n", "utf8");
			await mkdir(join(info.root, "src", "sub"), { recursive: true });
			await writeFile(toNamespacedPath(join(info.root, "src", "sub", "NUL.txt")), "nested reserved\n", "utf8");

			// Cleanliness checks ignore reserved-only entries...
			expect((await gitStatusPorcelain(info.root)).trim()).toBe("");
			expect(await isShadowClean(info.root)).toBe(true);

			// ...and a normal change still commits (reserved files are deleted, never indexed).
			await writeFile(join(info.root, "src", "a.txt"), "changed with nul present", "utf8");
			expect((await gitStatusPorcelain(info.root)).trim()).toBe("M src/a.txt");
			const first = await commitShadow(info.root, "iter 1: change with nul");
			expect(first.committed).toBe(true);
			expect(await isShadowClean(info.root)).toBe(true);
			expect(await readdir(info.root)).not.toContain("nul");
			expect(await readdir(join(info.root, "src", "sub"))).toEqual([]);
			expect(await readFile(join(info.root, "src", "a.txt"), "utf8")).toBe("changed with nul present");

			// A reserved file created after a commit does not break the next commit either.
			await writeFile(toNamespacedPath(join(info.root, "nul")), "again\n", "utf8");
			await writeFile(join(info.root, "src", "a.txt"), "second change", "utf8");
			const second = await commitShadow(info.root, "iter 2: another change");
			expect(second.committed).toBe(true);
			expect(await readdir(info.root)).not.toContain("nul");
		},
	);

	it("commits per iteration, exposes diff/log, tags, and discards without touching the real workspace", async () => {
		const source = await makeWorkspace();
		const dataDir = await tempDir("data");
		const info = await createShadowWorkspace({ dataDir, runId: "run_commit", sourceRoot: source });

		// Clean tree → no commit.
		const noop = await commitShadow(info.root, "iter 1: nothing");
		expect(noop.committed).toBe(false);
		expect(noop.sha).toBe(info.baselineSha);

		await writeFile(join(info.root, "src", "a.txt"), "changed", "utf8");
		const first = await commitShadow(info.root, "iter 1: change a.txt");
		expect(first.committed).toBe(true);
		expect(first.sha).not.toBe(info.baselineSha);

		await tagShadow(info.root, "M1");
		expect(await gitDiffFiles(info.root, info.baselineSha)).toEqual(["src/a.txt"]);
		const log = await gitLog(info.root, info.baselineSha);
		expect(log.length).toBe(1);
		expect(log[0]!.subject).toBe("iter 1: change a.txt");
		expect(await hashFile(info.root, "src/a.txt")).not.toBeNull();
		expect(await hashFile(info.root, "src/missing.txt")).toBeNull();

		await discardShadowWorkspace(dataDir, "run_commit");
		await expect(stat(info.root)).rejects.toThrow();
		// The real workspace and its node_modules links survived the discard.
		expect(await readFile(join(source, "src", "a.txt"), "utf8")).toBe("hello");
		expect(await readFile(join(source, "node_modules", "@app", "engine", "index.js"), "utf8")).toBe("export const v = 'real';\n");
	});

	it("excludes a data directory that lives inside the workspace and fails clearly on a missing source", async () => {
		const source = await makeWorkspace();
		const dataDir = join(source, "mydata");
		const info = await createShadowWorkspace({ dataDir, runId: "run_nested", sourceRoot: source });
		expect(await readFile(join(info.root, "src", "a.txt"), "utf8")).toBe("hello");
		await expect(stat(join(info.root, "mydata"))).rejects.toThrow();

		await expect(
			createShadowWorkspace({ dataDir: await tempDir("data"), runId: "run_missing", sourceRoot: join(source, "does-not-exist") }),
		).rejects.toBeInstanceOf(ShadowError);
	});
});
