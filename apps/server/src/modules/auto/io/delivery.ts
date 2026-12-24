import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import type {
	AutoAcceptanceMatrixEntry,
	AutoCharter,
	AutoCheckResult,
	AutoDeliveryArtifact,
	AutoDeliveryRecord,
	AutoDeliverySummary,
	AutoDeliveryPolicy,
	AutoVerificationRecord,
} from "@app/protocol";
import type { AutoDeliveryRow, AutoRunRow, AutoStore, AutoVerificationRow } from "../store.js";
import { buildDeliveryManifest, canonicalJson } from "../pure/manifest.js";
import { assessDeliveryRisk } from "../pure/delivery-risk.js";
import { buildAcceptanceMatrix, classifyChecks } from "../pure/acceptance.js";
import { git, hashFile } from "./shadow.js";

export type DeliveryArtifactResult =
	| { ok: true; delivery: AutoDeliveryRow; artifact: AutoDeliveryArtifact }
	| { ok: false; error: string };

function sha256Text(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

function sameWorkspacePath(a: string, b: string): boolean {
	const norm = (value: string): string => {
		const resolved = resolve(value).replace(/\\/g, "/").replace(/\/+$/, "");
		return process.platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	return norm(a) === norm(b);
}

/** True only when `root` itself is the top-level worktree of a git repository (subdirectories are not applicable to git_bundle apply). */
export async function isGitWorkspace(root: string): Promise<boolean> {
	const inside = await git(root, ["rev-parse", "--is-inside-work-tree"]).catch(() => ({ ok: false, stdout: "" }));
	if (!inside.ok || inside.stdout.trim() !== "true") return false;
	const top = await git(root, ["rev-parse", "--show-toplevel"]).catch(() => ({ ok: false, stdout: "" }));
	return top.ok && sameWorkspacePath(top.stdout.trim(), root);
}

/** Latest known result for each check across iterations, falling back to run.finalChecks. */
export function latestCheckResults(store: AutoStore, run: AutoRunRow): AutoCheckResult[] {
	const map = new Map<string, AutoCheckResult>();
	for (const it of store.listIterations(run.id)) {
		for (const result of it.checks ?? []) map.set(result.checkId, result);
	}
	for (const result of run.finalChecks ?? []) map.set(result.checkId, result);
	return [...map.values()];
}

export function computeMatrixAndClassifications(run: AutoRunRow, charter: AutoCharter, finalResults: readonly AutoCheckResult[]): {
	matrix: AutoAcceptanceMatrixEntry[];
	classification: Record<string, string>;
} {
	const baseline = run.baseline ?? [];
	return { matrix: buildAcceptanceMatrix(charter, finalResults, baseline), classification: classifyChecks(charter.checks, finalResults, baseline) };
}

/**
 * Build the immutable delivery artifact from the shadow repository HEAD (exact tree, clean worktree).
 * Persists a draft_artifact delivery row; clean-room verification and assurance finalize it later.
 */
export async function createDeliveryArtifact(input: {
	store: AutoStore;
	dataDir: string;
	runId: string;
	run: AutoRunRow;
	charter: AutoCharter;
	shadowRoot: string;
	workspaceRoot: string;
	policy: AutoDeliveryPolicy;
	deliveryId: string;
	now: number;
}): Promise<DeliveryArtifactResult> {
	const { store, dataDir, runId, charter, shadowRoot, workspaceRoot, policy, deliveryId, now } = input;
	const clean = await git(shadowRoot, ["status", "--porcelain"]).catch(() => ({ ok: false, stdout: "" }));
	if (!clean.ok || clean.stdout.trim() !== "") return { ok: false, error: "影子工作区存在未提交改动或无法读取状态，不能生成不可变交付工件" };
	const baseCommitRes = await git(shadowRoot, ["rev-parse", "--verify", "baseline^{commit}"]);
	const baseTreeRes = await git(shadowRoot, ["rev-parse", "--verify", "baseline^{tree}"]);
	const headRes = await git(shadowRoot, ["rev-parse", "--verify", "HEAD"]);
	const resultTreeRes = await git(shadowRoot, ["rev-parse", "--verify", "HEAD^{tree}"]);
	if (!baseCommitRes.ok || !baseTreeRes.ok || !headRes.ok || !resultTreeRes.ok) return { ok: false, error: "影子仓库缺少 baseline/HEAD 提交，无法生成交付工件" };
	const baseCommit = baseCommitRes.stdout.trim();
	const baseTree = baseTreeRes.stdout.trim();
	const resultCommit = headRes.stdout.trim();
	const resultTree = resultTreeRes.stdout.trim();
	const nameStatus = await git(shadowRoot, ["diff", "--name-status", "--no-renames", baseTree, resultTree]);
	if (!nameStatus.ok) return { ok: false, error: "无法计算交付改动文件列表" };
	const changedFiles: AutoDeliveryArtifact["changedFiles"] = [];
	for (const line of nameStatus.stdout.split(/\r?\n/)) {
		if (!line.trim()) continue;
		const [statusRaw, ...rest] = line.split("\t");
		const path = rest.join("\t").trim().replace(/\\/g, "/");
		if (!path) continue;
		const code = (statusRaw ?? "M").trim().charAt(0).toUpperCase();
		const status: "added" | "modified" | "deleted" = code === "A" ? "added" : code === "D" ? "deleted" : "modified";
		let sha: string | null = null;
		if (status !== "deleted") {
			// Hash working-tree bytes so binary files / non-UTF-8 contents are not corrupted by text decoding.
			sha = await hashFile(shadowRoot, path).catch(() => null);
		}
		changedFiles.push({ path, status, sha256: sha });
	}
	const patch = await git(shadowRoot, ["diff", baseTree, resultTree]);
	const patchText = patch.ok ? patch.stdout : "";
	const patchSha256 = sha256Text(patchText);
	const dir = join(dataDir, "auto-runs", runId, "delivery", deliveryId);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "patch.diff"), patchText, "utf8");

	const rootGit = await isGitWorkspace(workspaceRoot);
	const noChanges = changedFiles.length === 0 && resultTree === baseTree;
	let format: AutoDeliveryArtifact["format"] = rootGit && !noChanges ? "git_bundle" : "file_bundle";
	let manualApply: AutoDeliveryRow["manualApply"] = null;
	const writeFileBundle = async (instructions: string): Promise<string | null> => {
		try {
			const filesDir = join(dir, "file_bundle");
			await mkdir(filesDir, { recursive: true });
			for (const file of changedFiles) {
				if (file.status === "deleted") continue;
				const source = join(shadowRoot, ...file.path.split("/"));
				const dest = join(filesDir, ...file.path.split("/"));
				await mkdir(join(dest, ".."), { recursive: true });
				const content = await readFile(source).catch(() => null);
				if (content === null) return `交付文件缺失：${file.path}`;
				await writeFile(dest, content);
			}
			await writeFile(join(filesDir, "deleted.json"), JSON.stringify(changedFiles.filter((f) => f.status === "deleted").map((f) => f.path), null, 2), "utf8");
			manualApply = { patchPath: join(dir, "patch.diff"), bundlePath: join(dir, "file_bundle"), instructions };
			return null;
		} catch (error) {
			return error instanceof Error ? error.message : String(error);
		}
	};
	if (format === "git_bundle") {
		const bundlePath = join(dir, "artifact.gitbundle");
		// Persist the baseline commit object too: a thin `baseline..HEAD` bundle marks that commit as a
		// prerequisite, and the real workspace has the same baseline TREE but a different commit object.
		// Delivery apply writes this object into the real repo before fetching the bundle.
		const baseObject = await git(shadowRoot, ["cat-file", "commit", baseCommit]);
		if (!baseObject.ok) return { ok: false, error: `无法读取基线提交对象：${baseObject.stderr.trim().slice(0, 300)}` };
		await writeFile(join(dir, "base.commit"), baseObject.stdout, "utf8");
		// Use ref names for the range: some Git for Windows versions refuse raw-OID ranges in
		// `git bundle create` with "Refusing to create empty bundle" even when the range has commits.
		const bundle = await git(shadowRoot, ["bundle", "create", bundlePath, "HEAD", "--not", "baseline"]);
		if (!bundle.ok || !existsSync(bundlePath)) {
			// Design fallback: if bundling is impossible, still produce a manual file bundle instead of blocking.
			format = "file_bundle";
			const failed = await writeFileBundle(`无法生成 git bundle（${bundle.stderr.trim().slice(0, 300)}），已回退为 file_bundle；请按人工指引应用。`);
			if (failed) return { ok: false, error: failed };
		}
	} else {
		const instructions = noChanges
			? "交付没有文件改动（交付树与基线树相同），无需应用到工作区。"
			: !rootGit
				? "当前工作区不是独立的 git 仓库根目录（或不是 git 仓库），首期只提供人工应用指引：请人工检查 patch.diff 或 file_bundle/（deleted.json 为需删除文件清单），确认后按自己的流程应用。"
				: "无法生成 git bundle，已回退为 file_bundle 人工应用指引：请人工检查 patch.diff 或 file_bundle/，确认后按自己的流程应用。";
		const failed = await writeFileBundle(instructions);
		if (failed) return { ok: false, error: failed };
	}

	const artifact: AutoDeliveryArtifact = {
		deliveryId,
		runId,
		baseCommit,
		baseTree,
		resultCommit,
		resultTree,
		patchSha256,
		changedFiles,
		format,
		createdAt: now,
	};
	const risk = assessDeliveryRisk({ artifact, charter, policy });
	const row: AutoDeliveryRow = {
		deliveryId,
		runId,
		status: "draft_artifact",
		assurance: null,
		risk,
		caveats: [],
		reasons: [],
		artifact,
		manifestJson: null,
		manifestSha256: null,
		manualApply,
		createdAt: now,
		verifiedAt: null,
	};
	store.insertDelivery(row);
	store.supersedeDeliveries(runId, deliveryId);
	return { ok: true, delivery: row, artifact };
}

export function toDeliverySummary(row: AutoDeliveryRow): AutoDeliverySummary {
	return {
		deliveryId: row.deliveryId,
		status: row.status,
		assurance: row.assurance,
		riskLevel: row.risk.level,
		resultTree: row.artifact.resultTree,
		patchSha256: row.artifact.patchSha256,
		caveats: row.caveats,
		verifiedAt: row.verifiedAt,
	};
}

export function toDeliveryRecord(row: AutoDeliveryRow): AutoDeliveryRecord {
	return {
		deliveryId: row.deliveryId,
		runId: row.runId,
		status: row.status,
		assurance: row.assurance,
		risk: row.risk,
		caveats: row.caveats,
		reasons: row.reasons,
		artifact: row.artifact,
		manifestSha256: row.manifestSha256,
		verifiedAt: row.verifiedAt,
		createdAt: row.createdAt,
		manualApply: row.manualApply,
	};
}

export interface BuildManifestInput {
	store: AutoStore;
	dataDir: string;
	run: AutoRunRow;
	charter: AutoCharter;
	delivery: AutoDeliveryRow;
	verification: AutoVerificationRow;
	now: number;
}

/** Build + persist the delivery manifest (section hashes + root hash) from persisted evidence. */
export async function buildAndStoreDeliveryManifest(input: BuildManifestInput): Promise<AutoDeliveryRow> {
	const { store, dataDir, run, charter, delivery, verification } = input;
	const runId = run.id;
	const finalResults = latestCheckResults(store, run);
	const baseline = run.baseline ?? [];
	const { matrix, classification } = computeMatrixAndClassifications(run, charter, finalResults);
	const acceptanceState = readAcceptanceStateLite(store, runId);
	const events = store.listEvents(runId);
	const iterations = store.listIterations(runId);
	const evidence = store.listEvidence(runId);
	const proofMap = new Map<string, { checkId: string; status: string; detail: string }>();
	for (const ev of evidence) {
		if (ev.kind === "mutation") {
			const meta = ev.meta as { checkId?: string; status?: string; detail?: string };
			if (meta.checkId) proofMap.set(meta.checkId, { checkId: meta.checkId, status: String(meta.status ?? "unknown"), detail: String(meta.detail ?? "") });
		} else if (ev.kind === "mutation_accept") {
			proofMap.set(ev.checkId, { checkId: ev.checkId, status: "accepted", detail: "人工接受为待复核弱判据" });
		}
	}
	const reviews = iterations
		.filter((i) => i.role === "auditor" && i.audit)
		.map((i) => ({
			iterationIdx: i.idx,
			milestoneId: i.milestoneId,
			finalAudit: i.milestoneId === null,
			audit: i.audit,
			anchors: i.anchors ?? [],
		}));
	const skippedReview = iterations.some((i) => i.milestoneId !== null && i.role === "auditor" && i.audit?.skipped === true);
	const skippedFinalReview = iterations.some((i) => i.milestoneId === null && i.role === "auditor" && i.audit?.skipped === true);
	const pipeline = charter.pipeline ?? null;
	const data: Record<string, unknown> = {
		run: {
			runId,
			goal: run.goal,
			deliveryId: delivery.deliveryId,
			baseCommit: delivery.artifact.baseCommit,
			baseTree: delivery.artifact.baseTree,
			resultCommit: delivery.artifact.resultCommit,
			resultTree: delivery.artifact.resultTree,
			patchSha256: delivery.artifact.patchSha256,
			changedFiles: delivery.artifact.changedFiles,
		},
		charter: {
			charterRev: run.charterRev,
			charterSha256: sha256Text(JSON.stringify(charter)),
			requirements: charter.requirements ?? null,
			acceptanceTracking: Boolean(charter.requirements && charter.milestones.some((m) => m.acceptance?.length)),
			checks: charter.checks,
			milestones: charter.milestones,
			done: charter.done,
			budget: charter.budget,
		},
		pipeline: { pipeline, pipelineSha256: sha256Text(JSON.stringify(pipeline)), skippedReview, skippedFinalReview },
		acceptance: {
			bundleSha256: acceptanceState.bundleSha256,
			bundleFiles: acceptanceState.bundleFiles,
			closureSha256: acceptanceState.closureSha256,
			frozenFiles: acceptanceState.frozen,
			verificationInputs: charter.verificationInputs ?? [],
			productionRoots: charter.productionRoots ?? [],
			classification,
			matrix,
		},
		verification: {
			cleanRoom: { verificationId: verification.id, subjectTree: verification.subjectTree, sandboxMode: verification.sandboxMode, envFingerprint: verification.envFingerprint, ok: verification.ok, summary: verification.summary },
			evidence: evidence.map((ev) => ({
				evidenceId: ev.id,
				checkId: ev.checkId,
				kind: ev.kind,
				sha256: ev.sha256,
				subjectTree: (ev.meta as { subjectTree?: string }).subjectTree ?? null,
			})),
			mutationProofs: [...proofMap.values()],
		},
		reviews,
		humanActions: { events: events.map((e) => ({ id: e.id, at: e.at, actor: e.actor, type: e.type, data: e.data })), digest: sha256Text(JSON.stringify(events)) },
		environment: {
			appVersion: "0.1.0",
			node: process.version,
			platform: process.platform,
			arch: process.arch,
			sandboxMode: verification.sandboxMode,
			driver: verification.sandboxMode === "container" ? "container" : "local-restricted",
			envFingerprint: verification.envFingerprint,
			modelTargets: [],
		},
		risk: delivery.risk,
		assurance: { assurance: delivery.assurance, status: delivery.status, caveats: delivery.caveats, reasons: delivery.reasons, verifiedAt: delivery.verifiedAt },
	};
	const manifest = buildDeliveryManifest(data);
	const manifestJson = JSON.stringify(manifest);
	const dir = join(dataDir, "auto-runs", runId, "delivery", delivery.deliveryId);
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "manifest.json"), manifestJson, "utf8");
	const updated: AutoDeliveryRow = { ...delivery, manifestJson, manifestSha256: manifest.rootSha256 };
	store.saveDelivery(updated);
	return updated;
}

/** Local slice of acceptance state for manifest assembly (avoid circular imports). */
function readAcceptanceStateLite(store: AutoStore, runId: string): { bundleSha256: string; closureSha256: string; bundleFiles: unknown[]; frozen: Array<{ path: string; sha256: string }> } {
	const bundle = store.listAcceptanceFiles(runId);
	const frozen = store.listFrozen(runId).map((f) => ({ path: f.path, sha256: f.sha256 }));
	const bundleSha256 = sha256Text(canonicalJson(bundle.map((f) => ({ path: f.path, sha256: f.sha256, kind: f.kind })).sort((a, b) => a.path.localeCompare(b.path))));
	const closureSha256 = sha256Text(canonicalJson(frozen.slice().sort((a, b) => a.path.localeCompare(b.path))));
	return { bundleSha256, closureSha256, bundleFiles: bundle.map((f) => ({ path: f.path, sha256: f.sha256, kind: f.kind })), frozen };
}

export function verificationToRecord(row: AutoVerificationRow): AutoVerificationRecord {
	return {
		id: row.id,
		runId: row.runId,
		deliveryId: row.deliveryId,
		kind: row.kind,
		subjectTree: row.subjectTree,
		sandboxMode: row.sandboxMode,
		envFingerprint: row.envFingerprint,
		ok: row.ok,
		summary: row.summary,
		startedAt: row.startedAt,
		finishedAt: row.finishedAt,
	};
}

export function policyFromSettings(auto: { deliveryPolicy: AutoDeliveryPolicy }): AutoDeliveryPolicy {
	return auto.deliveryPolicy;
}
