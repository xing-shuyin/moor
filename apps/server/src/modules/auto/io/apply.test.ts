import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AutoCheck } from "@app/protocol";
import { applyShadowToWorkspace, pushAppliedWorkspace, undoAppliedWorkspace } from "./apply.js";
import { commitShadow, createShadowWorkspace } from "./shadow.js";

const cleanup: string[] = [];

afterEach(async () => {
	while (cleanup.length > 0) {
		const dir = cleanup.pop()!;
		await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }).catch(() => {});
	}
});

async function tempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), `app-apply-${prefix}-`));
	cleanup.push(dir);
	return dir;
}

function runGit(cwd: string, args: string[]): string {
	return execFileSync("git", ["-c", "core.quotepath=false", ...args], { cwd, encoding: "utf8", windowsHide: true });
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

async function makeSource(git: boolean): Promise<string> {
	const dir = await tempDir("src");
	await mkdir(join(dir, "src"), { recursive: true });
	await writeFile(join(dir, "src", "impl.txt"), "v1\n", "utf8");
	await writeFile(join(dir, "src", "old.txt"), "old\n", "utf8");
	if (git) {
		runGit(dir, ["init", "-q"]);
		runGit(dir, ["config", "core.autocrlf", "false"]);
		runGit(dir, ["config", "user.name", "tester"]);
		runGit(dir, ["config", "user.email", "tester@example.com"]);
		runGit(dir, ["add", "-A"]);
		runGit(dir, ["commit", "-q", "-m", "init"]);
	}
	return dir;
}

async function makeShadowChange(sourceRoot: string, runId: string) {
	const dataDir = await tempDir("data");
	const info = await createShadowWorkspace({ dataDir, runId, sourceRoot });
	await writeFile(join(info.root, "src", "impl.txt"), "v2\n", "utf8");
	await writeFile(join(info.root, "src", "new.txt"), "new\n", "utf8");
	await rm(join(info.root, "src", "old.txt"));
	await commitShadow(info.root, "iter 1: update impl");
	return { dataDir, info };
}

const passChecks: AutoCheck[] = [{ id: "T1", desc: "impl is v2", expect: { file: "src/impl.txt", contains: "v2" } }];
const failingChecks: AutoCheck[] = [{ id: "T2", desc: "missing report", expect: { file: "src/missing.txt", contains: "REPORT" } }];

function applyOptions(
	dataDir: string,
	info: { root: string; branch: string },
	workspaceRoot: string,
	runId: string,
	checks: AutoCheck[] = passChecks,
) {
	return {
		runId,
		dataDir,
		shadowRoot: info.root,
		shadowBranch: info.branch,
		workspaceRoot,
		checks,
		checkTimeoutMs: 10_000,
		goal: "升级 impl",
		now: 1_700_000_000_000,
	};
}

describe("apply shadow changes to the real workspace", () => {
	it("applies to a clean git workspace on an auto branch with one commit and can be undone", { timeout: 60_000 }, async () => {
		const source = await makeSource(true);
		const runId = "auto_git1";
		const { dataDir, info } = await makeShadowChange(source, runId);
		const originalBranch = runGit(source, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();

		const result = await applyShadowToWorkspace(applyOptions(dataDir, info, source, runId));
		expect(result.status).toBe("applied");
		expect(result.strategy).toBe("git_branch");
		expect(result.branch).toMatch(/^auto\//);
		expect(result.commit).toBeTruthy();
		expect(result.originalBranch).toBe(originalBranch);
		expect(result.originalHead).toBeTruthy();
		expect(result.checks?.every((c) => c.ok)).toBe(true);
		expect(await readFile(join(source, "src", "impl.txt"), "utf8")).toBe("v2\n");
		expect(await readFile(join(source, "src", "new.txt"), "utf8")).toBe("new\n");
		expect(await exists(join(source, "src", "old.txt"))).toBe(false);
		expect(runGit(source, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe(result.branch);
		expect(runGit(source, ["status", "--porcelain"]).trim()).toBe("");
		expect(runGit(source, ["log", "-1", "--pretty=%s"]).trim()).toContain("auto: 升级 impl");

		const undone = await undoAppliedWorkspace({ dataDir, workspaceRoot: source, apply: result, now: 1_700_000_000_001 });
		expect(undone.status).toBe("rolled_back");
		expect(await readFile(join(source, "src", "impl.txt"), "utf8")).toBe("v1\n");
		expect(await readFile(join(source, "src", "old.txt"), "utf8")).toBe("old\n");
		expect(await exists(join(source, "src", "new.txt"))).toBe(false);
		expect(runGit(source, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe(originalBranch);
		expect(runGit(source, ["status", "--porcelain"]).trim()).toBe("");
		expect(runGit(source, ["branch", "--list"]).includes(result.branch!)).toBe(false);
	});

	it("refuses to apply when a touched real file changed after the shadow was created (drift)", { timeout: 60_000 }, async () => {
		const source = await makeSource(true);
		const runId = "auto_drift";
		const { dataDir, info } = await makeShadowChange(source, runId);
		await writeFile(join(source, "src", "impl.txt"), "v1-user-edit\n", "utf8");

		await expect(applyShadowToWorkspace(applyOptions(dataDir, info, source, runId))).rejects.toMatchObject({
			status: 409,
			code: "workspace_drift",
		});
		expect(await readFile(join(source, "src", "impl.txt"), "utf8")).toBe("v1-user-edit\n");
		expect(await exists(join(source, "src", "new.txt"))).toBe(false);
	});

	it("refuses to apply to a dirty git workspace", { timeout: 60_000 }, async () => {
		const source = await makeSource(true);
		const runId = "auto_dirty";
		const { dataDir, info } = await makeShadowChange(source, runId);
		await writeFile(join(source, "dirty.txt"), "uncommitted\n", "utf8");

		await expect(applyShadowToWorkspace(applyOptions(dataDir, info, source, runId))).rejects.toMatchObject({
			status: 409,
			code: "workspace_dirty",
		});
		expect(await readFile(join(source, "src", "impl.txt"), "utf8")).toBe("v1\n");
		expect(await readFile(join(source, "dirty.txt"), "utf8")).toBe("uncommitted\n");
	});

	it("rolls back the git workspace automatically when verification fails in the real workspace", { timeout: 60_000 }, async () => {
		const source = await makeSource(true);
		const runId = "auto_fail";
		const { dataDir, info } = await makeShadowChange(source, runId);
		const originalBranch = runGit(source, ["rev-parse", "--abbrev-ref", "HEAD"]).trim();

		const result = await applyShadowToWorkspace(applyOptions(dataDir, info, source, runId, failingChecks));
		expect(result.status).toBe("rolled_back");
		expect(result.message).toContain("复验未通过");
		expect(result.checks?.some((c) => !c.ok)).toBe(true);
		expect(await readFile(join(source, "src", "impl.txt"), "utf8")).toBe("v1\n");
		expect(await readFile(join(source, "src", "old.txt"), "utf8")).toBe("old\n");
		expect(await exists(join(source, "src", "new.txt"))).toBe(false);
		expect(runGit(source, ["rev-parse", "--abbrev-ref", "HEAD"]).trim()).toBe(originalBranch);
		expect(runGit(source, ["status", "--porcelain"]).trim()).toBe("");
		expect(runGit(source, ["branch", "--list"]).includes("auto/")).toBe(false);
	});

	it("applies to a non-git workspace with a backup and restores it on undo", { timeout: 60_000 }, async () => {
		const source = await makeSource(false);
		const runId = "auto_plain";
		const { dataDir, info } = await makeShadowChange(source, runId);

		const result = await applyShadowToWorkspace(applyOptions(dataDir, info, source, runId));
		expect(result.status).toBe("applied");
		expect(result.strategy).toBe("files");
		expect(result.backupPath).toBeTruthy();
		expect(await readFile(join(source, "src", "impl.txt"), "utf8")).toBe("v2\n");
		expect(await readFile(join(source, "src", "new.txt"), "utf8")).toBe("new\n");
		expect(await exists(join(source, "src", "old.txt"))).toBe(false);

		const undone = await undoAppliedWorkspace({ dataDir, workspaceRoot: source, apply: result, now: 1_700_000_000_001 });
		expect(undone.status).toBe("rolled_back");
		expect(await readFile(join(source, "src", "impl.txt"), "utf8")).toBe("v1\n");
		expect(await readFile(join(source, "src", "old.txt"), "utf8")).toBe("old\n");
		expect(await exists(join(source, "src", "new.txt"))).toBe(false);
	});

	it("pushes the applied auto branch to origin and reports a missing remote cleanly", { timeout: 60_000 }, async () => {
		const source = await makeSource(true);
		const remote = await tempDir("remote");
		runGit(remote, ["init", "--bare", "-q"]);
		runGit(source, ["remote", "add", "origin", remote]);
		const runId = "auto_push";
		const { dataDir, info } = await makeShadowChange(source, runId);
		const applied = await applyShadowToWorkspace(applyOptions(dataDir, info, source, runId));
		expect(applied.status).toBe("applied");
		expect(applied.commit).toBeTruthy();

		const pushed = await pushAppliedWorkspace({
			workspaceRoot: source,
			branch: applied.branch!,
			commit: applied.commit!,
			createPr: false,
			prTitle: "t",
			prBody: "b",
			now: 1_700_000_000_010,
		});
		expect(pushed.status).toBe("pushed");
		expect(pushed.remote).toBe("origin");
		expect(runGit(remote, ["rev-parse", `refs/heads/${applied.branch}`]).trim()).toBe(applied.commit);

		// A workspace without an origin remote fails cleanly instead of throwing.
		const source2 = await makeSource(true);
		const runId2 = "auto_push_noremote";
		const second = await makeShadowChange(source2, runId2);
		const applied2 = await applyShadowToWorkspace(applyOptions(second.dataDir, second.info, source2, runId2));
		expect(applied2.status).toBe("applied");
		const noRemote = await pushAppliedWorkspace({
			workspaceRoot: source2,
			branch: applied2.branch!,
			commit: applied2.commit!,
			createPr: false,
			prTitle: "t",
			prBody: "b",
			now: 1_700_000_000_011,
		});
		expect(noRemote.status).toBe("failed");
		expect(noRemote.message).toContain("没有配置 git 远端");
	});

	it("rolls back files in a non-git workspace when verification fails", { timeout: 60_000 }, async () => {
		const source = await makeSource(false);
		const runId = "auto_plain_fail";
		const { dataDir, info } = await makeShadowChange(source, runId);

		const result = await applyShadowToWorkspace(applyOptions(dataDir, info, source, runId, failingChecks));
		expect(result.status).toBe("rolled_back");
		expect(result.message).toContain("复验未通过");
		expect(await readFile(join(source, "src", "impl.txt"), "utf8")).toBe("v1\n");
		expect(await readFile(join(source, "src", "old.txt"), "utf8")).toBe("old\n");
		expect(await exists(join(source, "src", "new.txt"))).toBe(false);
	});
});
