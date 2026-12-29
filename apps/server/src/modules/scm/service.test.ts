import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { LocalExecutionBackend } from "@app/engine";
import { resolveLocalShell } from "../workspaces/local-fs.js";
import type { WorkspaceService } from "../workspaces/index.js";
import { extractSingleHunk, parseNameStatusZ, parsePorcelainStatus, ScmService } from "./service.js";

const execFileAsync = promisify(execFile);

describe("git porcelain status parsing", () => {
	it("parses branch tracking info and file entries", () => {
		const raw = [
			"## main...origin/main [ahead 1, behind 2]",
			"M  staged.ts",
			" M unstaged.ts",
			"MM both.ts",
			"?? new file.txt",
			"R  renamed-new.ts",
			"renamed-old.ts",
			"",
		].join("\0");
		const status = parsePorcelainStatus(raw);
		expect(status.branch).toBe("main");
		expect(status.upstream).toBe("origin/main");
		expect(status.ahead).toBe(1);
		expect(status.behind).toBe(2);
		expect(status.files).toHaveLength(5);
		expect(status.files[0]).toMatchObject({ path: "staged.ts", status: "M", staged: true, unstaged: false });
		expect(status.files[1]).toMatchObject({ path: "unstaged.ts", status: "M", staged: false, unstaged: true });
		expect(status.files[2]).toMatchObject({ path: "both.ts", staged: true, unstaged: true });
		expect(status.files[3]).toMatchObject({ path: "new file.txt", status: "??", staged: false, unstaged: true });
		expect(status.files[4]).toMatchObject({ path: "renamed-new.ts", origPath: "renamed-old.ts", status: "R", staged: true });
	});

	it("handles repositories without commits", () => {
		const status = parsePorcelainStatus("## No commits yet on master\0A  first.txt\0");
		expect(status.branch).toBe("master");
		expect(status.hasCommits).toBe(false);
		expect(status.ahead).toBe(0);
		expect(status.files[0]).toMatchObject({ path: "first.txt", status: "A", staged: true });
	});
});

describe("parseNameStatusZ", () => {
	it("parses statuses and rename old/new paths", () => {
		const raw = ["M", "src/a.ts", "A", "src/b.ts", "R100", "src/old.ts", "src/new.ts", ""].join("\0");
		expect(parseNameStatusZ(raw)).toEqual([
			{ path: "src/a.ts", status: "M" },
			{ path: "src/b.ts", status: "A" },
			{ path: "src/new.ts", oldPath: "src/old.ts", status: "R" },
		]);
	});
});

describe("ScmService integration (local git)", () => {
	const dirs: string[] = [];
	const makeDir = (): string => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "moor-scm-test-"));
		dirs.push(dir);
		return dir;
	};
	afterEach(() => {
		for (const dir of dirs.splice(0)) {
			try {
				fs.rmSync(dir, { recursive: true, force: true });
			} catch {
				// ignore locked handles on Windows
			}
		}
	});

	const gitEnv = (dir: string) => ({
		...process.env,
		GIT_CONFIG_GLOBAL: path.join(path.dirname(dir), ".gitconfig-test"),
		GIT_CONFIG_NOSYSTEM: "1",
	});

	const setupIdentity = async (dir: string) => {
		const cfgPath = path.join(path.dirname(dir), ".gitconfig-test");
		if (!fs.existsSync(cfgPath)) {
			fs.writeFileSync(cfgPath, "[user]\n\tname = Tester\n\temail = tester@example.com\n[core]\n\tautocrlf = false\n");
		}
		await execFileAsync("git", ["config", "--local", "user.name", "Tester"], { cwd: dir });
		await execFileAsync("git", ["config", "--local", "user.email", "tester@example.com"], { cwd: dir });
	};

	const makeService = (root: string): ScmService => {
		const backend = new LocalExecutionBackend(root, {
			pathGuard: () => true,
			shell: resolveLocalShell(),
		});
		const fake = {
			getBackend: async (id: string) => {
				if (id !== "w1") throw new Error("not found");
				return backend;
			},
		} as unknown as WorkspaceService;
		return new ScmService(fake);
	};

	it("supports init, stage/unstage, discard (tracked + untracked), root commit detail and log pagination", async () => {
		const root = makeDir();
		const svc = makeService(root);
		expect((await svc.status("w1")).isRepo).toBe(false);
		const inited = await svc.init("w1");
		expect(inited.isRepo).toBe(true);
		expect(inited.branch.length).toBeGreaterThan(0);
		expect(inited.hasCommits).toBe(false);
		await setupIdentity(root);

		fs.writeFileSync(path.join(root, "a.txt"), "hello\n");
		fs.writeFileSync(path.join(root, "b.txt"), "b1\n");
		await svc.stage("w1", ["a.txt"]);
		expect((await svc.status("w1")).files.find((f) => f.path === "a.txt")?.staged).toBe(true);
		await svc.unstage("w1", ["a.txt"]);
		expect((await svc.status("w1")).files.find((f) => f.path === "a.txt")?.staged).toBe(false);

		await svc.stage("w1", []);
		await svc.commit("w1", "feat: initial commit");
		const st1 = await svc.status("w1");
		expect(st1.hasCommits).toBe(true);
		expect(st1.files).toHaveLength(0);

		// Untracked diff preview + root commit detail
		fs.writeFileSync(path.join(root, "untracked.txt"), "u1\nu2\n");
		expect((await svc.diff("w1", "untracked.txt", false)).diff).toContain("+u1");
		fs.rmSync(path.join(root, "untracked.txt"));

		// Discard unstaged modification and untracked file
		fs.appendFileSync(path.join(root, "a.txt"), "modified\n");
		fs.writeFileSync(path.join(root, "tmp.txt"), "temp\n");
		await svc.discard("w1", ["a.txt", "tmp.txt"]);
		expect(fs.readFileSync(path.join(root, "a.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("hello\n");
		expect(fs.existsSync(path.join(root, "tmp.txt"))).toBe(false);

		// Root commit detail & per-file diff
		const firstPage = await svc.log("w1", { limit: 1 });
		expect(firstPage.entries).toHaveLength(1);
		expect(firstPage.hasMore).toBe(false);
		const commitHash = firstPage.entries[0]!.hash;
		const detail = await svc.commitDetail("w1", commitHash);
		expect(detail.subject).toBe("feat: initial commit");
		expect(detail.files.map((f) => f.path).sort()).toEqual(["a.txt", "b.txt"]);
		expect(detail.diff).toContain("+hello");
		const single = await svc.commitFileDiff("w1", commitHash, "b.txt");
		expect(single.diff).toContain("+b1");
		expect(single.diff).not.toContain("+hello");

		// Make 3 more commits to verify pagination + search
		for (let i = 2; i <= 4; i++) {
			fs.appendFileSync(path.join(root, "a.txt"), `line ${i}\n`);
			await svc.stage("w1", ["a.txt"]);
			await svc.commit("w1", `chore: change ${i}`);
		}
		const page1 = await svc.log("w1", { limit: 3 });
		expect(page1.entries).toHaveLength(3);
		expect(page1.hasMore).toBe(true);
		const page2 = await svc.log("w1", { limit: 3, skip: 3 });
		expect(page2.entries).toHaveLength(1);
		expect(page2.hasMore).toBe(false);
		const searched = await svc.log("w1", { query: "change 3" });
		expect(searched.entries).toHaveLength(1);
		expect(searched.entries[0]?.subject).toBe("chore: change 3");

		await expect(svc.commitFileDiff("w1", commitHash, "../escape.txt")).rejects.toThrow();
	}, 30_000);

	it("supports push --set-upstream (publish), fetch and fast-forward pull with a bare remote", async () => {
		const remoteDir = makeDir();
		await execFileAsync("git", ["init", "--bare", remoteDir]);

		const rootA = path.join(makeDir(), "repoA");
		fs.mkdirSync(rootA, { recursive: true });
		const svcA = makeService(rootA);
		await svcA.init("w1");
		await setupIdentity(rootA);
		fs.writeFileSync(path.join(rootA, "shared.txt"), "v1\n");
		await svcA.stage("w1", []);
		await svcA.commit("w1", "init");
		await execFileAsync("git", ["remote", "add", "origin", remoteDir], { cwd: rootA });
		const pushRes = await svcA.push("w1", {});
		expect(pushRes.status.upstream).toContain("origin");
		expect(pushRes.status.ahead).toBe(0);

		// Clone into second workspace and verify pull/pull ff-only + push without upstream
		const parentB = makeDir();
		const rootB = path.join(parentB, "repoB");
		await execFileAsync("git", ["clone", remoteDir, rootB], { env: gitEnv(parentB) });
		await setupIdentity(rootB);
		const backendB = new LocalExecutionBackend(rootB, {
			pathGuard: () => true,
			shell: resolveLocalShell(),
		});
		const svcB = new ScmService({ getBackend: async () => backendB } as unknown as WorkspaceService);
		fs.writeFileSync(path.join(rootB, "fromB.txt"), "fromB\n");
		await svcB.stage("w1", []);
		await svcB.commit("w1", "commit from B");
		const pushedB = await svcB.push("w1", {});
		expect(pushedB.status.ahead).toBe(0);

		const pulledA = await svcA.pull("w1");
		expect(pulledA.status.behind).toBe(0);
		expect(fs.readFileSync(path.join(rootA, "fromB.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("fromB\n");
		expect((await svcA.fetch("w1", "origin")).status.isRepo).toBe(true);

		// Push a feature branch from B, fetch + checkout tracking branch in A
		await svcB.createBranch("w1", "feature/remote-test");
		await svcB.push("w1", { remote: "origin", branch: "feature/remote-test", setUpstream: true });
		await svcA.fetch("w1", "origin");
		const rbsA = await svcA.remoteBranches("w1");
		expect(rbsA).toContain("origin/feature/remote-test");
		const checkoutRes = await svcA.checkoutRemote("w1", "origin/feature/remote-test");
		expect(checkoutRes.message).toBeTruthy();
		expect((await svcA.status("w1")).branch).toBe("feature/remote-test");
	}, 45_000);

	it("supports per-hunk stage/unstage/discard and stash push/pop/drop", async () => {
		const root = makeDir();
		const svc = makeService(root);
		await svc.init("w1");
		await setupIdentity(root);

		const baseLines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
		fs.writeFileSync(path.join(root, "f.txt"), baseLines.join("\n") + "\n");
		await svc.stage("w1", []);
		await svc.commit("w1", "base");

		const mod = [...baseLines];
		mod[1] = "CHANGED-A";
		mod[27] = "CHANGED-B";
		fs.writeFileSync(path.join(root, "f.txt"), mod.join("\n") + "\n");
		fs.writeFileSync(path.join(root, "untracked.txt"), "keep me\n");

		// Stash including untracked
		await svc.stashPush("w1", { message: "wip stash", includeUntracked: true });
		expect(fs.existsSync(path.join(root, "untracked.txt"))).toBe(false);
		const stashes = await svc.stashList("w1");
		expect(stashes).toHaveLength(1);
		expect(stashes[0]!.ref).toBe("stash@{0}");
		await svc.stashAction("w1", "pop", stashes[0]!.ref);
		expect(fs.readFileSync(path.join(root, "f.txt"), "utf8")).toContain("CHANGED-A");
		expect(fs.existsSync(path.join(root, "untracked.txt"))).toBe(true);
		expect(await svc.stashList("w1")).toHaveLength(0);

		// Two hunks in f.txt; stage only hunk 0
		const diffText = (await svc.diff("w1", "f.txt", false)).diff;
		const hunkCount = diffText.split("\n").filter((l) => l.startsWith("@@")).length;
		expect(hunkCount).toBe(2);
		await svc.applyHunk("w1", { path: "f.txt", staged: false, hunkIndex: 0, action: "stage" });
		const stagedDiff = (await svc.diff("w1", "f.txt", true)).diff;
		const unstagedDiff = (await svc.diff("w1", "f.txt", false)).diff;
		expect(stagedDiff).toContain("CHANGED-A");
		expect(stagedDiff).not.toContain("CHANGED-B");
		expect(unstagedDiff).not.toContain("CHANGED-A");
		expect(unstagedDiff).toContain("CHANGED-B");

		// Unstage hunk 0 again, then discard hunk 1
		await svc.applyHunk("w1", { path: "f.txt", staged: true, hunkIndex: 0, action: "unstage" });
		expect((await svc.diff("w1", "f.txt", true)).diff.trim()).toBe("");
		const remaining = (await svc.diff("w1", "f.txt", false)).diff;
		expect(remaining).toContain("CHANGED-B");
		await svc.applyHunk("w1", { path: "f.txt", staged: false, hunkIndex: 1, action: "discard" });
		const afterDiscardB = fs.readFileSync(path.join(root, "f.txt"), "utf8");
		expect(afterDiscardB).toContain("CHANGED-A");
		expect(afterDiscardB).not.toContain("CHANGED-B");
		await svc.applyHunk("w1", { path: "f.txt", staged: false, hunkIndex: 0, action: "discard" });
		expect(fs.readFileSync(path.join(root, "f.txt"), "utf8").replace(/\r\n/g, "\n")).toBe(baseLines.join("\n") + "\n");
	}, 30_000);

	it("detects merge/rebase conflicts, resolves them and reports operation state; log carries parents and refs", async () => {
		const root = makeDir();
		const svc = makeService(root);
		await svc.init("w1");
		await setupIdentity(root);
		const mainBranch = (await svc.status("w1")).branch;

		fs.writeFileSync(path.join(root, "c.txt"), "base\n");
		await svc.stage("w1", []);
		await svc.commit("w1", "base");

		// feature branch modifies c.txt
		await svc.createBranch("w1", "feature/conflict");
		fs.writeFileSync(path.join(root, "c.txt"), "feature\n");
		await svc.stage("w1", []);
		await svc.commit("w1", "feature change");

		// main modifies the same line differently
		await svc.checkout("w1", mainBranch);
		fs.writeFileSync(path.join(root, "c.txt"), "main\n");
		await svc.stage("w1", []);
		await svc.commit("w1", "main change");

		const merged = await svc.merge("w1", "feature/conflict");
		expect(merged.status.operation).toBe("merge");
		expect(merged.status.conflicts).toEqual(["c.txt"]);
		expect(merged.status.files.find((f) => f.path === "c.txt")?.status).toBe("U");

		// Abort restores a clean state
		const aborted = await svc.mergeAbort("w1");
		expect(aborted.status.operation).toBe("");
		expect(aborted.status.conflicts).toEqual([]);
		expect((await svc.status("w1")).files).toHaveLength(0);

		// Merge again, resolve with ours, finish via commit
		const merged2 = await svc.merge("w1", "feature/conflict");
		expect(merged2.status.operation).toBe("merge");
		await svc.resolveConflict("w1", "c.txt", "ours");
		const afterResolve = await svc.status("w1");
		expect(afterResolve.conflicts).toEqual([]);
		// Taking "ours" leaves c.txt identical to HEAD, so it drops out of the change list and is already staged.
		expect(afterResolve.files.find((f) => f.path === "c.txt")).toBeUndefined();
		await svc.commit("w1", "Merge feature/conflict");
		const mergedStatus = await svc.status("w1");
		expect(mergedStatus.operation).toBe("");
		expect(fs.readFileSync(path.join(root, "c.txt"), "utf8")).toContain("main");

		// Log carries parents + refs for the merge commit
		const page = await svc.log("w1", { limit: 5 });
		const mergeCommit = page.entries[0]!;
		expect(mergeCommit.parents).toHaveLength(2);
		expect(mergeCommit.refs).toContain(mainBranch);

		// Rebase conflict flow: feature/conflict now merged; build a fresh divergent branch for rebase
		await svc.createBranch("w1", "topic");
		fs.writeFileSync(path.join(root, "d.txt"), "topic-1\n");
		await svc.stage("w1", []);
		await svc.commit("w1", "topic commit");
		await svc.checkout("w1", mainBranch);
		fs.writeFileSync(path.join(root, "d.txt"), "main-1\n");
		await svc.stage("w1", []);
		await svc.commit("w1", "main d.txt");

		await svc.checkout("w1", "topic");
		const rebased = await svc.rebase("w1", mainBranch);
		expect(rebased.status.operation).toBe("rebase");
		expect(rebased.status.conflicts).toContain("d.txt");
		await svc.resolveConflict("w1", "d.txt", "theirs");
		await svc.rebaseContinue("w1");
		const rebaseDone = await svc.status("w1");
		expect(rebaseDone.operation).toBe("");
		// During rebase "theirs" is the commit being replayed (topic), "ours" is the upstream (main).
		expect(fs.readFileSync(path.join(root, "d.txt"), "utf8").replace(/\r\n/g, "\n")).toBe("topic-1\n");
	}, 45_000);
});

describe("extractSingleHunk", () => {
	it("extracts header plus the requested hunk without trailing artifacts", () => {
		const diff = "diff --git a/x b/x\nindex 111..222 100644\n--- a/x\n+++ b/x\n@@ -1,1 +1,1 @@\n-a\n+b\n@@ -5,1 +5,1 @@\n-c\n+d\n";
		const h = extractSingleHunk(diff, 1)!;
		expect(h).toContain("--- a/x");
		expect(h).not.toContain("+b\n@@");
		expect(h).toContain("+d");
		expect(extractSingleHunk(diff, 2)).toBeNull();
	});
});
