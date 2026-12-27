import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_DELIVERY_POLICY, type AutoCharter, type AutoCheck } from "@app/protocol";
import { openMemoryDatabase } from "../../../infra/db/index.js";
import { AutoStore } from "../store.js";
import { createDeliveryArtifact } from "./delivery.js";
import { applyVerifiedDelivery, readApplyJournal, undoVerifiedDelivery } from "./delivery-apply.js";
import { commitShadow, createShadowWorkspace, git } from "./shadow.js";

const cleanupDirs: string[] = [];
const openDbs: ReturnType<typeof openMemoryDatabase>[] = [];

afterEach(async () => {
	while (openDbs.length > 0) openDbs.pop()!.close();
	while (cleanupDirs.length > 0) {
		await rm(cleanupDirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }).catch(() => {});
	}
});

describe("git_bundle delivery artifact + transactional apply", () => {
	it("creates a non-empty bundle from baseline..HEAD and imports its prerequisite before fetching", async () => {
		const root = await mkdtemp(join(tmpdir(), "app-auto-git-delivery-"));
		cleanupDirs.push(root);
		const workspaceRoot = join(root, "workspace");
		const dataDir = join(root, "data");
		await mkdir(workspaceRoot, { recursive: true });
		await mkdir(dataDir, { recursive: true });
		await git(workspaceRoot, ["init", "-q"]);
		await git(workspaceRoot, ["config", "user.name", "tester"]);
		await git(workspaceRoot, ["config", "user.email", "tester@example.com"]);
		await git(workspaceRoot, ["config", "core.autocrlf", "false"]);
		await writeFile(join(workspaceRoot, "a.txt"), "one\n", "utf8");
		await git(workspaceRoot, ["add", "-A"]);
		await git(workspaceRoot, ["commit", "-q", "-m", "base"]);

		const shadow = await createShadowWorkspace({ dataDir, runId: "run1", sourceRoot: workspaceRoot });
		await writeFile(join(shadow.root, "a.txt"), "two\n", "utf8");
		await commitShadow(shadow.root, "iter 1: change a.txt");

		const db = openMemoryDatabase();
		openDbs.push(db);
		const store = new AutoStore(db);
		const checks: AutoCheck[] = [{ id: "C1", desc: "a.txt updated", expect: { file: "a.txt", contains: "two" } }];
		const charter = {
			version: 1,
			goal: "update a.txt",
			constraints: [],
			checks,
			milestones: [{ id: "M1", title: "update", brief: "update a.txt", checks: ["C1"], review: "auto" }],
			done: ["C1"],
			budget: { maxIterationsPerMilestone: 12, maxTotalIterations: 100, iterationTimeoutMin: 60, maxWallClockMin: 1440, maxTokens: 20_000_000, maxAuditsPerMilestone: 3 },
		} as AutoCharter;
		const now = Date.now();
		const runRow = {
			id: "run1",
			workspaceId: "ws_1",
			goal: "update a.txt",
			docPaths: [],
			status: "running" as const,
			charterJson: JSON.stringify(charter),
			charterRev: 1,
			currentMilestone: "M1",
			model: null,
			models: null,
			pipelineJson: null,
			templateName: null,
			thinkingLevel: null,
			shadowPath: shadow.root,
			branch: shadow.branch,
			pauseReason: null,
			error: null,
			baseline: null,
			finalChecks: null,
			pendingNotes: [],
			finalAttempts: 0,
			createdAt: now,
			updatedAt: now,
			finishedAt: null,
		};
		store.insertRun(runRow);

		const built = await createDeliveryArtifact({
			store,
			dataDir,
			runId: "run1",
			run: runRow,
			charter,
			shadowRoot: shadow.root,
			workspaceRoot,
			policy: DEFAULT_DELIVERY_POLICY,
			deliveryId: "dlv_test",
			now,
		});
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		expect(built.artifact.format).toBe("git_bundle");
		const artifactDir = join(dataDir, "auto-runs", "run1", "delivery", "dlv_test");
		const bundlePath = join(artifactDir, "artifact.gitbundle");
		expect(existsSync(bundlePath)).toBe(true);
		expect(existsSync(join(artifactDir, "base.commit"))).toBe(true);
		const verify = await git(shadow.root, ["bundle", "verify", bundlePath]);
		expect(verify.ok).toBe(true);

		const applied = await applyVerifiedDelivery({
			runId: "run1",
			goal: "update a.txt",
			dataDir,
			workspaceRoot,
			delivery: { ...built.delivery, status: "verified_with_caveats" },
			checks,
			checkTimeoutMs: 15_000,
			now: Date.now(),
		});
		expect(applied.ok).toBe(true);
		if (applied.ok) expect(applied.apply.status).toBe("applied");
		expect(await readFile(join(workspaceRoot, "a.txt"), "utf8")).toBe("two\n");
		expect((await git(workspaceRoot, ["rev-parse", "HEAD^{tree}"])).stdout.trim()).toBe(built.artifact.resultTree);
	}, 20_000);

	async function prepareRun(name: string, checks: AutoCheck[], setupReal?: (workspaceRoot: string) => Promise<void>) {
		const root = await mkdtemp(join(tmpdir(), `app-auto-${name}-`));
		cleanupDirs.push(root);
		const workspaceRoot = join(root, "workspace");
		const dataDir = join(root, "data");
		await mkdir(workspaceRoot, { recursive: true });
		await mkdir(dataDir, { recursive: true });
		await git(workspaceRoot, ["init", "-q"]);
		await git(workspaceRoot, ["config", "user.name", "tester"]);
		await git(workspaceRoot, ["config", "user.email", "tester@example.com"]);
		await git(workspaceRoot, ["config", "core.autocrlf", "false"]);
		await writeFile(join(workspaceRoot, "a.txt"), "one\n", "utf8");
		await writeFile(join(workspaceRoot, "keep.txt"), "keep-base\n", "utf8");
		await git(workspaceRoot, ["add", "-A"]);
		await git(workspaceRoot, ["commit", "-q", "-m", "base"]);
		if (setupReal) await setupReal(workspaceRoot);
		const shadow = await createShadowWorkspace({ dataDir, runId: "run1", sourceRoot: workspaceRoot });
		const db = openMemoryDatabase();
		openDbs.push(db);
		const store = new AutoStore(db);
		const charter = {
			version: 1,
			goal: "update a.txt",
			constraints: [],
			checks,
			milestones: [{ id: "M1", title: "update", brief: "update a.txt", checks: ["C1"], review: "auto" }],
			done: [checks[0]!.id],
			budget: { maxIterationsPerMilestone: 12, maxTotalIterations: 100, iterationTimeoutMin: 60, maxWallClockMin: 1440, maxTokens: 20_000_000, maxAuditsPerMilestone: 3 },
		} as AutoCharter;
		const now = Date.now();
		const runRow = {
			id: "run1",
			workspaceId: "ws_1",
			goal: "update a.txt",
			docPaths: [],
			status: "running" as const,
			charterJson: JSON.stringify(charter),
			charterRev: 1,
			currentMilestone: "M1",
			model: null,
			models: null,
			pipelineJson: null,
			templateName: null,
			thinkingLevel: null,
			shadowPath: shadow.root,
			branch: shadow.branch,
			pauseReason: null,
			error: null,
			baseline: null,
			finalChecks: null,
			pendingNotes: [],
			finalAttempts: 0,
			createdAt: now,
			updatedAt: now,
			finishedAt: null,
		};
		store.insertRun(runRow);
		const built = await createDeliveryArtifact({
			store,
			dataDir,
			runId: "run1",
			run: runRow,
			charter,
			shadowRoot: shadow.root,
			workspaceRoot,
			policy: DEFAULT_DELIVERY_POLICY,
			deliveryId: "dlv_test",
			now,
		});
		expect(built.ok).toBe(true);
		if (!built.ok) throw new Error(built.error);
		return { root, workspaceRoot, dataDir, shadow, store, checks, built };
	}

	it("overlays delivered files onto a dirty workspace without committing or discarding unrelated changes, and undoes cleanly", async () => {
		const checks: AutoCheck[] = [{ id: "C1", desc: "a.txt updated", expect: { file: "a.txt", contains: "two" } }];
		const scenario = await prepareRun("dirty-overlay", checks, async (workspaceRoot) => {
			// Workspace is already dirty at task start: modified tracked file + untracked file.
			await writeFile(join(workspaceRoot, "a.txt"), "one-dirty\n", "utf8");
			await writeFile(join(workspaceRoot, "keep.txt"), "keep-dirty\n", "utf8");
			await writeFile(join(workspaceRoot, "notes.txt"), "untracked\n", "utf8");
		});
		const { workspaceRoot, dataDir, shadow } = scenario;
		// The shadow baseline captured a.txt as "one-dirty"; the delivery changes it to "two" and adds new.txt.
		await writeFile(join(shadow.root, "a.txt"), "two\n", "utf8");
		await mkdir(join(shadow.root, "nested"), { recursive: true });
		await writeFile(join(shadow.root, "nested", "new.txt"), "new\n", "utf8");
		await commitShadow(shadow.root, "iter 1: update a.txt");
		const rebuilt = await createDeliveryArtifact({
			store: scenario.store,
			dataDir,
			runId: "run1",
			run: scenario.store.getRun("run1")!,
			charter: {
				version: 1,
				goal: "update a.txt",
				constraints: [],
				checks,
				milestones: [{ id: "M1", title: "update", brief: "update a.txt", checks: ["C1"], review: "auto" }],
				done: ["C1"],
				budget: { maxIterationsPerMilestone: 12, maxTotalIterations: 100, iterationTimeoutMin: 60, maxWallClockMin: 1440, maxTokens: 20_000_000, maxAuditsPerMilestone: 3 },
			} as AutoCharter,
			shadowRoot: shadow.root,
			workspaceRoot,
			policy: DEFAULT_DELIVERY_POLICY,
			deliveryId: "dlv_dirty",
			now: Date.now() + 1,
		});
		expect(rebuilt.ok).toBe(true);
		if (!rebuilt.ok) return;
		const headBefore = (await git(workspaceRoot, ["rev-parse", "HEAD"])).stdout.trim();
		const statusBefore = (await git(workspaceRoot, ["status", "--porcelain"])).stdout;
		expect(statusBefore).toContain(" M a.txt");
		expect(statusBefore).toContain(" M keep.txt");
		expect(statusBefore).toContain("?? notes.txt");

		const applied = await applyVerifiedDelivery({
			runId: "run1",
			goal: "update a.txt",
			dataDir,
			workspaceRoot,
			delivery: { ...rebuilt.delivery, status: "verified_with_caveats" },
			checks,
			checkTimeoutMs: 15_000,
			now: Date.now() + 2,
		});
		expect(applied.ok).toBe(true);
		if (!applied.ok) return;
		expect(applied.apply.status).toBe("applied");
		expect(applied.apply.strategy).toBe("files");
		expect(applied.apply.backupPath).toBeTruthy();
		expect(existsSync(applied.apply.backupPath!)).toBe(true);
		expect((await git(workspaceRoot, ["rev-parse", "HEAD"])).stdout.trim()).toBe(headBefore);
		expect(await readFile(join(workspaceRoot, "a.txt"), "utf8")).toBe("two\n");
		expect(await readFile(join(workspaceRoot, "nested", "new.txt"), "utf8")).toBe("new\n");
		expect(await readFile(join(workspaceRoot, "keep.txt"), "utf8")).toBe("keep-dirty\n");
		expect(await readFile(join(workspaceRoot, "notes.txt"), "utf8")).toBe("untracked\n");
		// Service clears the journal after persisting run.apply; journal exists until then.
		expect(await readApplyJournal(dataDir, "run1")).not.toBeNull();

		const undone = await undoVerifiedDelivery({
			runId: "run1",
			dataDir,
			workspaceRoot,
			apply: applied.apply,
			now: Date.now() + 3,
		});
		expect(undone.ok).toBe(true);
		if (!undone.ok) return;
		expect(undone.apply.status).toBe("rolled_back");
		expect(await readFile(join(workspaceRoot, "a.txt"), "utf8")).toBe("one-dirty\n");
		expect(existsSync(join(workspaceRoot, "nested", "new.txt"))).toBe(false);
		expect(await readFile(join(workspaceRoot, "keep.txt"), "utf8")).toBe("keep-dirty\n");
		expect(await readFile(join(workspaceRoot, "notes.txt"), "utf8")).toBe("untracked\n");
	}, 20_000);

	it("refuses overlay apply with workspace_drift when a delivered path changed after task start, without writing anything", async () => {
		const checks: AutoCheck[] = [{ id: "C1", desc: "a.txt updated", expect: { file: "a.txt", contains: "two" } }];
		const scenario = await prepareRun("dirty-drift", checks, async (workspaceRoot) => {
			await writeFile(join(workspaceRoot, "keep.txt"), "keep-dirty\n", "utf8");
		});
		await writeFile(join(scenario.shadow.root, "a.txt"), "two\n", "utf8");
		await writeFile(join(scenario.shadow.root, "new.txt"), "new\n", "utf8");
		await commitShadow(scenario.shadow.root, "iter 1: update a.txt");
		const charter = {
			version: 1,
			goal: "update a.txt",
			constraints: [],
			checks,
			milestones: [{ id: "M1", title: "update", brief: "update a.txt", checks: ["C1"], review: "auto" }],
			done: ["C1"],
			budget: { maxIterationsPerMilestone: 12, maxTotalIterations: 100, iterationTimeoutMin: 60, maxWallClockMin: 1440, maxTokens: 20_000_000, maxAuditsPerMilestone: 3 },
		} as AutoCharter;
		const built = await createDeliveryArtifact({
			store: scenario.store,
			dataDir: scenario.dataDir,
			runId: "run1",
			run: scenario.store.getRun("run1")!,
			charter,
			shadowRoot: scenario.shadow.root,
			workspaceRoot: scenario.workspaceRoot,
			policy: DEFAULT_DELIVERY_POLICY,
			deliveryId: "dlv_drift",
			now: Date.now() + 1,
		});
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		// User edits the delivered path after the task was created.
		await writeFile(join(scenario.workspaceRoot, "a.txt"), "user-change\n", "utf8");
		const applied = await applyVerifiedDelivery({
			runId: "run1",
			goal: "update a.txt",
			dataDir: scenario.dataDir,
			workspaceRoot: scenario.workspaceRoot,
			delivery: { ...built.delivery, status: "verified_with_caveats" },
			checks,
			checkTimeoutMs: 15_000,
			now: Date.now() + 2,
		});
		expect(applied.ok).toBe(false);
		if (applied.ok) return;
		expect(applied.code).toBe("workspace_drift");
		expect(applied.message).toContain("a.txt");
		expect(await readFile(join(scenario.workspaceRoot, "a.txt"), "utf8")).toBe("user-change\n");
		expect(existsSync(join(scenario.workspaceRoot, "new.txt"))).toBe(false);
	}, 20_000);

	it("rolls back overlay apply when post-apply smoke checks fail, and rejects undo after delivered files were modified", async () => {
		const checks: AutoCheck[] = [{ id: "C1", desc: "a.txt says never", expect: { file: "a.txt", contains: "never" } }];
		const scenario = await prepareRun("dirty-rollback", checks, async (workspaceRoot) => {
			await writeFile(join(workspaceRoot, "a.txt"), "one-dirty\n", "utf8");
		});
		await writeFile(join(scenario.shadow.root, "a.txt"), "two\n", "utf8");
		await commitShadow(scenario.shadow.root, "iter 1: update a.txt");
		const charter = {
			version: 1,
			goal: "update a.txt",
			constraints: [],
			checks,
			milestones: [{ id: "M1", title: "update", brief: "update a.txt", checks: ["C1"], review: "auto" }],
			done: ["C1"],
			budget: { maxIterationsPerMilestone: 12, maxTotalIterations: 100, iterationTimeoutMin: 60, maxWallClockMin: 1440, maxTokens: 20_000_000, maxAuditsPerMilestone: 3 },
		} as AutoCharter;
		const built = await createDeliveryArtifact({
			store: scenario.store,
			dataDir: scenario.dataDir,
			runId: "run1",
			run: scenario.store.getRun("run1")!,
			charter,
			shadowRoot: scenario.shadow.root,
			workspaceRoot: scenario.workspaceRoot,
			policy: DEFAULT_DELIVERY_POLICY,
			deliveryId: "dlv_rollback",
			now: Date.now() + 1,
		});
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		const applied = await applyVerifiedDelivery({
			runId: "run1",
			goal: "update a.txt",
			dataDir: scenario.dataDir,
			workspaceRoot: scenario.workspaceRoot,
			delivery: { ...built.delivery, status: "verified_with_caveats" },
			checks,
			checkTimeoutMs: 15_000,
			now: Date.now() + 2,
		});
		expect(applied.ok).toBe(true);
		if (!applied.ok) return;
		expect(applied.apply.status).toBe("rolled_back");
		expect(applied.apply.message).toContain("C1");
		expect(await readFile(join(scenario.workspaceRoot, "a.txt"), "utf8")).toBe("one-dirty\n");

		// Now apply a passing delivery, then modify the delivered file; undo must refuse and leave user edits intact.
		checks[0] = { id: "C1", desc: "a.txt updated", expect: { file: "a.txt", contains: "two" } };
		const charter2 = { ...charter, checks, done: ["C1"] };
		const built2 = await createDeliveryArtifact({
			store: scenario.store,
			dataDir: scenario.dataDir,
			runId: "run1",
			run: scenario.store.getRun("run1")!,
			charter: charter2,
			shadowRoot: scenario.shadow.root,
			workspaceRoot: scenario.workspaceRoot,
			policy: DEFAULT_DELIVERY_POLICY,
			deliveryId: "dlv_ok",
			now: Date.now() + 3,
		});
		expect(built2.ok).toBe(true);
		if (!built2.ok) return;
		const applied2 = await applyVerifiedDelivery({
			runId: "run1",
			goal: "update a.txt",
			dataDir: scenario.dataDir,
			workspaceRoot: scenario.workspaceRoot,
			delivery: { ...built2.delivery, status: "verified_with_caveats" },
			checks,
			checkTimeoutMs: 15_000,
			now: Date.now() + 4,
		});
		expect(applied2.ok).toBe(true);
		if (!applied2.ok) return;
		expect(applied2.apply.status).toBe("applied");
		await writeFile(join(scenario.workspaceRoot, "a.txt"), "user-after-apply\n", "utf8");
		const undone = await undoVerifiedDelivery({
			runId: "run1",
			dataDir: scenario.dataDir,
			workspaceRoot: scenario.workspaceRoot,
			apply: applied2.apply,
			now: Date.now() + 5,
		});
		expect(undone.ok).toBe(false);
		if (undone.ok) return;
		expect(undone.code).toBe("undo_conflict");
		expect(undone.message).toContain("a.txt");
		expect(await readFile(join(scenario.workspaceRoot, "a.txt"), "utf8")).toBe("user-after-apply\n");
	}, 20_000);

	it("temporarily overlays trusted acceptance files for the post-apply smoke and cleans them up afterwards", async () => {
		const checks: AutoCheck[] = [
			{
				id: "C1",
				desc: "bundled acceptance script runs",
				cmd: "node scripts/acceptance/check.mjs",
				reporter: "assertions",
				minAsserts: 1,
			},
		];
		const scenario = await prepareRun("trusted-overlay", checks, async (workspaceRoot) => {
			await writeFile(join(workspaceRoot, "a.txt"), "one-dirty\n", "utf8");
		});
		scenario.store.replaceAcceptanceFiles(
			"run1",
			[
				{
					path: "scripts/acceptance/check.mjs",
					sha256: "test-sha",
					content: 'console.log(\'APP_CHECK_RESULT {"assertions":1,"passed":1}\');\n',
					kind: "script",
					source: "bundle",
				},
			],
			Date.now(),
		);
		await writeFile(join(scenario.shadow.root, "a.txt"), "two\n", "utf8");
		await commitShadow(scenario.shadow.root, "iter 1: update a.txt");
		const charter = {
			version: 1,
			goal: "update a.txt",
			constraints: [],
			checks,
			milestones: [{ id: "M1", title: "update", brief: "update a.txt", checks: ["C1"], review: "auto" }],
			done: ["C1"],
			budget: { maxIterationsPerMilestone: 12, maxTotalIterations: 100, iterationTimeoutMin: 60, maxWallClockMin: 1440, maxTokens: 20_000_000, maxAuditsPerMilestone: 3 },
		} as AutoCharter;
		const built = await createDeliveryArtifact({
			store: scenario.store,
			dataDir: scenario.dataDir,
			runId: "run1",
			run: scenario.store.getRun("run1")!,
			charter,
			shadowRoot: scenario.shadow.root,
			workspaceRoot: scenario.workspaceRoot,
			policy: DEFAULT_DELIVERY_POLICY,
			deliveryId: "dlv_overlay",
			now: Date.now() + 1,
		});
		expect(built.ok).toBe(true);
		if (!built.ok) return;
		const applied = await applyVerifiedDelivery({
			runId: "run1",
			goal: "update a.txt",
			dataDir: scenario.dataDir,
			workspaceRoot: scenario.workspaceRoot,
			delivery: { ...built.delivery, status: "verified_with_caveats" },
			checks,
			checkTimeoutMs: 15_000,
			now: Date.now() + 2,
			store: scenario.store,
		});
		expect(applied.ok).toBe(true);
		if (!applied.ok) return;
		expect(applied.apply.status).toBe("applied");
		expect(await readFile(join(scenario.workspaceRoot, "a.txt"), "utf8")).toBe("two\n");
		expect(existsSync(join(scenario.workspaceRoot, "scripts", "acceptance", "check.mjs"))).toBe(false);
		expect(existsSync(join(scenario.workspaceRoot, "scripts", "acceptance"))).toBe(false);
	}, 20_000);
});
