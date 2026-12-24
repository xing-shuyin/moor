import type { AutoCheck, AutoCheckResult, AutoCharter } from "@app/protocol";
import type { AutoStore } from "../store.js";
import { canonicalJson, sha256Hex } from "../pure/manifest.js";
import type { AcceptanceState, ClosureViolation, TamperEntry } from "./acceptance.js";
import {
	cleanupWorkcell,
	copyTreeIsolated,
	createTempWorkcell,
	exportGitTree,
	inspectAcceptanceTree,
	overlayTrustedFiles,
	readAcceptanceState,
} from "./acceptance.js";
import { dependencySandboxFingerprint, materializeDependencies, type DependencyEnvironment } from "./deps.js";
import { currentSandboxMode, execCheckInSandbox, type AutoSandboxMode } from "./sandbox.js";
import { CHECK_RESULT_SEMANTICS_VERSION } from "./checks.js";

/** Authoritative check runner: isolated temp copy + bundle/closure overlay + dependency cache + sandbox + cache. */

export class AcceptanceViolationError extends Error {
	constructor(
		readonly kind: "tamper" | "closure_violation",
		readonly tamper: TamperEntry[],
		readonly violations: ClosureViolation[],
	) {
		super(
			kind === "tamper"
				? `验收工件/冻结闭包被修改：${tamper.map((t) => t.path).slice(0, 5).join(", ")}`
				: `依赖闭包违规：${violations.map((v) => v.file).slice(0, 5).join(", ")}`,
		);
		this.name = "AcceptanceViolationError";
	}
}

export interface AuthoritativeChecksInput {
	store: AutoStore;
	dataDir: string;
	runId: string;
	iterationIdx: number;
	charter: AutoCharter;
	checks: readonly AutoCheck[];
	/** Source tree to verify (exact git tree in the shadow repo or a plain directory). */
	source: { kind: "git_tree"; gitRoot: string; treeish: string } | { kind: "dir"; root: string };
	/** Identity of the subject (tree sha or "dir:<hash>"); bound into evidence + cache keys. */
	subjectTree: string;
	/** Cache discriminator per run of the checks (e.g. baseline, iter-3, final-0, clean-r0). */
	cacheScope: string;
	env: DependencyEnvironment | null;
	sandboxMode?: AutoSandboxMode;
	timeoutMs: number;
	signal?: AbortSignal;
	enforceAcceptance: boolean;
	/** Evidence iteration index (defaults to iterationIdx). */
	evidenceIterationIdx?: number;
}

export interface AuthoritativeChecksResult {
	results: AutoCheckResult[];
	envFingerprint: Record<string, unknown>;
	state: AcceptanceState;
}

function commandHash(check: AutoCheck): string {
	return sha256Hex(
		canonicalJson({
			cmd: check.cmd ?? null,
			reporter: check.reporter ?? null,
			minTests: check.minTests ?? null,
			minAsserts: check.minAsserts ?? null,
			successMarker: check.successMarker ?? null,
			expect: check.expect ?? null,
			negative: check.negative ?? null,
			checkFiles: check.checkFiles ?? null,
		}),
	);
}

export async function runAuthoritativeChecks(input: AuthoritativeChecksInput): Promise<AuthoritativeChecksResult> {
	const mode = input.sandboxMode ?? currentSandboxMode();
	const envFingerprint = input.env?.fingerprint ?? dependencySandboxFingerprint(mode);
	const state = readAcceptanceState(input.store, input.runId);
	const cell = await createTempWorkcell();
	try {
		if (input.source.kind === "git_tree") await exportGitTree(input.source.gitRoot, input.source.treeish, cell);
		else await copyTreeIsolated(input.source.root, cell);

		if (input.enforceAcceptance) {
			const inspected = await inspectAcceptanceTree({
				store: input.store,
				dataDir: input.dataDir,
				runId: input.runId,
				charter: input.charter,
				subjectRoot: cell,
			});
			if (inspected.tamper.length > 0) throw new AcceptanceViolationError("tamper", inspected.tamper, inspected.violations);
			if (inspected.violations.length > 0) throw new AcceptanceViolationError("closure_violation", inspected.tamper, inspected.violations);
		}
		await overlayTrustedFiles({ store: input.store, dataDir: input.dataDir, runId: input.runId, destRoot: cell });
		if (input.env) await materializeDependencies(input.env, cell);

		const results: AutoCheckResult[] = [];
		const evidenceIterationIdx = input.evidenceIterationIdx ?? input.iterationIdx;
		for (const check of input.checks) {
			if (input.signal?.aborted) break;
			const cmdHash = commandHash(check);
			const cacheKey = sha256Hex(
				canonicalJson({
					runId: input.runId,
					scope: input.cacheScope,
					checkId: check.id,
					subjectTree: input.subjectTree,
					bundleSha: state.bundleSha256,
					closureSha: state.closureSha256,
					sandboxMode: mode,
					envFingerprint,
					commandHash: cmdHash,
					resultSemantics: CHECK_RESULT_SEMANTICS_VERSION,
				}),
			);
			const cached = input.store.getCheckCache(cacheKey);
			if (cached) {
				results.push({ ...cached.result, basis: "cached" });
				continue;
			}
			const result = await execCheckInSandbox({
				check,
				root: cell,
				...(input.signal ? { signal: input.signal } : {}),
				timeoutMs: check.timeoutMs ?? input.timeoutMs,
				evidence: ({ kind, content, meta }) => {
					const inserted = input.store.insertEvidence({
						runId: input.runId,
						iterationIdx: evidenceIterationIdx,
						checkId: check.id,
						kind,
						content,
						meta: {
							...meta,
							subjectTree: input.subjectTree,
							cacheScope: input.cacheScope,
							commandHash: cmdHash,
							envFingerprint,
							bundleSha: state.bundleSha256,
							closureSha: state.closureSha256,
							sandboxMode: mode,
						},
						now: Date.now(),
					});
					return inserted.id;
				},
			});
			const fresh: AutoCheckResult = { ...result, basis: "fresh" };
			if (fresh.reason !== "aborted" && !input.signal?.aborted) {
				input.store.putCheckCache({
					cacheKey,
					runId: input.runId,
					checkId: check.id,
					result: fresh,
					evidenceMeta: { subjectTree: input.subjectTree, cacheScope: input.cacheScope },
					createdAt: Date.now(),
				});
			}
			results.push(fresh);
		}
		return { results, envFingerprint, state };
	} finally {
		await cleanupWorkcell(cell);
	}
}
