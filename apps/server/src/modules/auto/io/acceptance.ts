import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import type { AutoAcceptanceFile, AutoCharter } from "@app/protocol";
import type { AutoAcceptanceFileRow, AutoStore } from "../store.js";
import { extractCommandFiles, normalizeRelativePath } from "../pure/charter.js";
import {
	ACCEPTANCE_LIMITS,
	DEFAULT_PRODUCTION_ROOTS,
	isProductionCodeFile,
	isTestInfraPath,
	matchesVerificationPattern,
	normalizeProductionRoot,
	normalizeVerificationInput,
} from "../pure/acceptance.js";
import { canonicalJson, sha256Hex } from "../pure/manifest.js";

const execFileAsync = promisify(execFile);

const SKIP_DIRS = new Set([".git", "node_modules", ".app", ".tmp", "dist", "build", ".next", ".nuxt", "coverage"]);

function sha256Text(text: string): string {
	return createHash("sha256").update(text, "utf8").digest("hex");
}

export function runDirOf(dataDir: string, runId: string): string {
	return join(dataDir, "auto-runs", runId);
}

export function acceptanceBlobPath(dataDir: string, runId: string, sha256: string): string {
	return join(runDirOf(dataDir, runId), "acceptance", "blobs", sha256);
}

export function deliveryDirOf(dataDir: string, runId: string): string {
	return join(runDirOf(dataDir, runId), "delivery");
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

/** Recursively list workspace-relative POSIX files (skipping .git/node_modules/.app/cache dirs). */
export async function walkWorkspaceFiles(root: string, limit = 20_000): Promise<string[]> {
	const out: string[] = [];
	const visit = async (absDir: string, relDir: string): Promise<void> => {
		if (out.length >= limit) return;
		let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean; isSymbolicLink(): boolean }>;
		try {
			entries = await (await import("node:fs/promises")).readdir(absDir, { withFileTypes: true });
		} catch {
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			if (out.length >= limit) return;
			if (entry.isSymbolicLink()) continue;
			const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
			if (entry.isDirectory()) {
				if (SKIP_DIRS.has(entry.name)) continue;
				await visit(join(absDir, entry.name), rel);
			} else if (entry.isFile()) {
				out.push(rel);
			}
		}
	};
	await visit(root, "");
	return out;
}

async function workspaceFileSet(root: string): Promise<Set<string>> {
	return new Set(await walkWorkspaceFiles(root));
}

function dirOfRel(rel: string): string {
	const idx = rel.lastIndexOf("/");
	return idx < 0 ? "" : rel.slice(0, idx);
}

const IMPORT_RE = /(?:from\s+|import\s*\(\s*|require\s*\(\s*)["']([^"']+)["']/g;

function relativeImportsOf(text: string): string[] {
	const out: string[] = [];
	for (const match of text.matchAll(IMPORT_RE)) {
		const spec = match[1];
		if (spec && spec.startsWith(".")) out.push(spec);
	}
	return out;
}

function resolveRelativeImport(fromRel: string, spec: string, files: ReadonlySet<string>): string | null {
	const baseDir = dirOfRel(fromRel);
	let joined = baseDir ? `${baseDir}/${spec}` : spec;
	const segments: string[] = [];
	for (const seg of joined.replace(/\\/g, "/").split("/")) {
		if (!seg || seg === ".") continue;
		if (seg === "..") {
			if (segments.length === 0) return null;
			segments.pop();
		} else segments.push(seg);
	}
	joined = segments.join("/");
	if (!joined || joined.startsWith("..")) return null;
	const candidates = [
		joined,
		`${joined}.ts`,
		`${joined}.tsx`,
		`${joined}.js`,
		`${joined}.jsx`,
		`${joined}.mjs`,
		`${joined}.cjs`,
		`${joined}/index.ts`,
		`${joined}/index.tsx`,
		`${joined}/index.js`,
		`${joined}/index.mjs`,
	];
	for (const candidate of candidates) {
		const normalized = normalizeRelativePath(candidate);
		if (normalized && files.has(normalized)) return normalized;
	}
	return null;
}

export interface AcceptanceState {
	bundleFiles: AutoAcceptanceFileRow[];
	bundleMap: Map<string, AutoAcceptanceFileRow>;
	frozen: Array<{ path: string; sha256: string }>;
	trustedPaths: Set<string>;
	bundleSha256: string;
	closureSha256: string;
}

export function readAcceptanceState(store: AutoStore, runId: string): AcceptanceState {
	const bundleFiles = store.listAcceptanceFiles(runId);
	const bundleMap = new Map(bundleFiles.map((f) => [f.path, f]));
	const frozen = store.listFrozen(runId).map((f) => ({ path: f.path, sha256: f.sha256 }));
	const trustedPaths = new Set<string>([...frozen.map((f) => f.path), ...bundleFiles.map((f) => f.path)]);
	const bundleSha256 = sha256Hex(canonicalJson(bundleFiles.map((f) => ({ path: f.path, sha256: f.sha256, kind: f.kind })).sort((a, b) => a.path.localeCompare(b.path))));
	const closureSha256 = sha256Hex(canonicalJson(frozen.map((f) => ({ path: f.path, sha256: f.sha256 })).sort((a, b) => a.path.localeCompare(b.path))));
	return { bundleFiles, bundleMap, frozen, trustedPaths, bundleSha256, closureSha256 };
}

export async function readBlob(dataDir: string, runId: string, sha256: string): Promise<string | null> {
	try {
		return await readFile(acceptanceBlobPath(dataDir, runId, sha256), "utf8");
	} catch {
		return null;
	}
}

/** Snapshot acceptanceFiles + frozen closure at charter confirmation (host-owned bundle + closure blobs). */
export async function snapshotAcceptance(input: {
	store: AutoStore;
	dataDir: string;
	runId: string;
	charter: AutoCharter;
	workspaceRoot: string;
	now: number;
}): Promise<{ ok: true; bundleFiles: number; closureFiles: number; closureBytes: number } | { ok: false; errors: string[] }> {
	const { store, dataDir, runId, charter, workspaceRoot, now } = input;
	const errors: string[] = [];
	const allFiles = await workspaceFileSet(workspaceRoot);
	const bundleFiles = charter.acceptanceFiles ?? [];
	const bundlePaths = new Set(bundleFiles.map((f) => f.path));
	const roots: string[] = [];
	for (const check of charter.checks) {
		// freeze:"review-on-change" / "mutable" check inputs stay editable (audited via report caveat), never frozen.
		if ((check.freeze ?? "immutable") !== "immutable") continue;
		for (const file of extractCommandFiles(check.cmd ?? "")) roots.push(file);
		for (const file of check.checkFiles ?? []) roots.push(file);
	}
	const verificationInputs = (charter.verificationInputs ?? []).map(normalizeVerificationInput).filter((p): p is string => p !== null);
	for (const pattern of verificationInputs) {
		for (const rel of allFiles) if (matchesVerificationPattern(rel, pattern)) roots.push(rel);
	}
	const productionRoots = (charter.productionRoots?.length ? charter.productionRoots : [...DEFAULT_PRODUCTION_ROOTS]).map((r) => normalizeProductionRoot(r)).filter((r): r is string => r !== null);

	const frozenMap = new Map<string, string>(); // path -> content
	const productionRootsList = productionRoots;
	const queue: Array<{ rel: string; forceFreeze: boolean }> = [];
	const enqueueRoot = (raw: string): void => {
		const normalized = normalizeRelativePath(raw);
		if (!normalized || bundlePaths.has(normalized)) return;
		if (allFiles.has(normalized) && !frozenMap.has(normalized)) queue.push({ rel: normalized, forceFreeze: true });
	};
	for (const r of roots) enqueueRoot(r);
	// A check with no explicit file roots still benefits from freezing declared verification inputs (handled above).
	const seen = new Set<string>();
	while (queue.length > 0) {
		const { rel, forceFreeze } = queue.shift()!;
		if (seen.has(rel)) continue;
		seen.add(rel);
		if (!forceFreeze && isProductionCodeFile(rel, productionRootsList) && !verificationInputs.some((p) => matchesVerificationPattern(rel, p))) continue;
		let content: string;
		try {
			content = await readFile(join(workspaceRoot, rel), "utf8");
		} catch {
			continue;
		}
		frozenMap.set(rel, content);
		for (const spec of relativeImportsOf(content)) {
			const dep = resolveRelativeImport(rel, spec, allFiles);
			if (!dep || frozenMap.has(dep) || seen.has(dep)) continue;
			if (isProductionCodeFile(dep, productionRootsList) && !verificationInputs.some((p) => matchesVerificationPattern(dep, p))) continue;
			queue.push({ rel: dep, forceFreeze: false });
		}
	}

	let closureBytes = 0;
	for (const content of frozenMap.values()) closureBytes += Buffer.byteLength(content, "utf8");
	if (frozenMap.size > 300) errors.push(`冻结闭包展开后超过 300 个文件（${frozenMap.size}）：请收窄 verificationInputs / checkFiles`);
	if (closureBytes > 20 * 1024 * 1024) errors.push("冻结闭包内容超过 20MB：请收窄 verificationInputs / checkFiles");
	if (errors.length > 0) return { ok: false, errors };

	// Store bundle snapshot.
	const rows: Array<{ path: string; sha256: string; content: string; kind: AutoAcceptanceFileRow["kind"]; source: string }> = [];
	for (const file of bundleFiles) {
		const content = file.content;
		rows.push({
			path: file.path,
			sha256: sha256Text(content),
			content,
			kind: file.kind,
			source: allFiles.has(file.path) ? "bundle_overwrite" : "bundle",
		});
	}
	store.replaceAcceptanceFiles(runId, rows, now);

	// Store closure blobs + frozen rows.
	store.clearFrozen(runId);
	const blobsDir = join(runDirOf(dataDir, runId), "acceptance", "blobs");
	await mkdir(blobsDir, { recursive: true });
	for (const [rel, content] of frozenMap) {
		const sha = sha256Text(content);
		const blobPath = join(blobsDir, sha);
		if (!(await exists(blobPath))) await writeFile(blobPath, content, "utf8");
		store.upsertFrozen(runId, rel, sha, "confirm", now);
	}
	return { ok: true, bundleFiles: rows.length, closureFiles: frozenMap.size, closureBytes };
}

/** Overlay host-owned bundle + frozen closure contents onto a target tree (restores trusted versions). */
export async function overlayTrustedFiles(input: { store: AutoStore; dataDir: string; runId: string; destRoot: string }): Promise<AcceptanceState> {
	const state = readAcceptanceState(input.store, input.runId);
	for (const file of state.bundleFiles) {
		const abs = join(input.destRoot, ...file.path.split("/"));
		await mkdir(dirname(abs), { recursive: true });
		await writeFile(abs, file.content, "utf8");
	}
	for (const frozen of state.frozen) {
		if (state.bundleMap.has(frozen.path)) continue;
		const content = await readBlob(input.dataDir, input.runId, frozen.sha256);
		if (content === null) continue;
		const abs = join(input.destRoot, ...frozen.path.split("/"));
		await mkdir(dirname(abs), { recursive: true });
		await writeFile(abs, content, "utf8");
	}
	return state;
}

/** Restore host-owned bundle / frozen closure files into a working tree (used by auto-restore and keep_frozen). */
export async function restoreFrozenFilesFromHost(input: {
	store: AutoStore;
	dataDir: string;
	runId: string;
	root: string;
	paths: readonly string[];
}): Promise<{ restored: string[]; missing: string[] }> {
	const state = readAcceptanceState(input.store, input.runId);
	const restored: string[] = [];
	const missing: string[] = [];
	for (const path of input.paths) {
		let content: string | null = null;
		const bundle = state.bundleMap.get(path);
		if (bundle) content = bundle.content;
		else {
			const frozen = state.frozen.find((f) => f.path === path);
			if (frozen) content = await readBlob(input.dataDir, input.runId, frozen.sha256);
		}
		if (content === null) {
			missing.push(path);
			continue;
		}
		const abs = join(input.root, ...path.split("/"));
		await mkdir(dirname(abs), { recursive: true });
		await writeFile(abs, content, "utf8");
		restored.push(path);
	}
	return { restored, missing };
}

/**
 * Accept tampered files from the shadow tree as a host-owned amendment: bundle files get a new
 * content/hash row, frozen closure files get a new blob + hash. Closure/bundle hashes are derived
 * from these rows, so the next checks see the amended snapshot immediately (no follow-up "refresh"
 * question). Callers record the charter revision + event.
 */
export async function acceptTamperedFilesFromShadow(input: {
	store: AutoStore;
	dataDir: string;
	runId: string;
	root: string;
	paths: readonly string[];
	commitSha: string | null;
	now: number;
}): Promise<{ accepted: string[]; missing: string[] }> {
	const { store, dataDir, runId, root, paths, commitSha, now } = input;
	const accepted: string[] = [];
	const missing: string[] = [];
	const bundleRows = store.listAcceptanceFiles(runId);
	const bundleByPath = new Map(bundleRows.map((f) => [f.path, f]));
	let bundleChanged = false;
	for (const path of paths) {
		const content = await readFile(join(root, ...path.split("/")), "utf8").catch(() => null);
		if (content === null) {
			missing.push(path);
			continue;
		}
		const sha = sha256Text(content);
		const bundle = bundleByPath.get(path);
		if (bundle) {
			bundleByPath.set(path, { ...bundle, sha256: sha, content, source: "bundle_overwrite" });
			bundleChanged = true;
		} else {
			const blobPath = acceptanceBlobPath(dataDir, runId, sha);
			await mkdir(dirname(blobPath), { recursive: true });
			if (!(await exists(blobPath))) await writeFile(blobPath, content, "utf8");
			store.upsertFrozen(runId, path, sha, commitSha ?? "accepted", now);
		}
		accepted.push(path);
	}
	if (bundleChanged) {
		store.replaceAcceptanceFiles(
			runId,
			[...bundleByPath.values()].map((f) => ({ path: f.path, sha256: f.sha256, content: f.content, kind: f.kind, source: f.source })),
			now,
		);
	}
	return { accepted, missing };
}

export interface TamperEntry {
	path: string;
	expected: string;
	actual: string | null;
}

export interface ClosureViolation {
	file: string;
	importer?: string;
	reason: string;
}

/** Detect tamper (trusted paths modified/deleted) and closure violations on a subject tree. */
export async function inspectAcceptanceTree(input: {
	store: AutoStore;
	dataDir: string;
	runId: string;
	charter: AutoCharter;
	subjectRoot: string;
}): Promise<{ tamper: TamperEntry[]; violations: ClosureViolation[] }> {
	const { store, dataDir, runId, charter, subjectRoot } = input;
	const state = readAcceptanceState(store, runId);
	const tamper: TamperEntry[] = [];
	const violations: ClosureViolation[] = [];
	const overlayContents = new Map<string, string>();

	for (const file of state.bundleFiles) overlayContents.set(file.path, file.content);
	for (const frozen of state.frozen) {
		if (overlayContents.has(frozen.path)) continue;
		const content = await readBlob(dataDir, runId, frozen.sha256);
		if (content !== null) overlayContents.set(frozen.path, content);
	}

	for (const frozen of state.frozen) {
		if (state.bundleMap.has(frozen.path)) continue;
		let actual: string | null = null;
		try {
			actual = sha256Text(await readFile(join(subjectRoot, ...frozen.path.split("/")), "utf8"));
		} catch {
			actual = null;
		}
		if (actual !== frozen.sha256) tamper.push({ path: frozen.path, expected: frozen.sha256, actual });
	}
	for (const file of state.bundleFiles) {
		let actual: string | null = null;
		try {
			actual = sha256Text(await readFile(join(subjectRoot, ...file.path.split("/")), "utf8"));
		} catch {
			continue; // host-owned new bundle file may not exist in the subject tree yet (overlaid for checks)
		}
		if (actual !== file.sha256) tamper.push({ path: file.path, expected: file.sha256, actual });
	}

	const subjectFiles = await walkWorkspaceFiles(subjectRoot);
	const subjectSet = new Set(subjectFiles);
	const frozenPaths = new Set(state.frozen.map((f) => f.path));
	const patterns = (charter.verificationInputs ?? []).map(normalizeVerificationInput).filter((p): p is string => p !== null);
	for (const pattern of patterns) {
		for (const rel of subjectFiles) {
			if (!matchesVerificationPattern(rel, pattern)) continue;
			if (frozenPaths.has(rel) || state.bundleMap.has(rel)) continue;
			violations.push({ file: rel, reason: `新增文件命中冻结 verificationInputs（${pattern}），不在验收 bundle/冻结闭包内` });
		}
	}

	// Static dependency check from trusted roots: trusted content is the host snapshot, so executor edits cannot
	// redirect imports; new untrusted files imported by trusted test infrastructure are violations.
	const productionRoots = (charter.productionRoots?.length ? charter.productionRoots : [...DEFAULT_PRODUCTION_ROOTS])
		.map((r) => normalizeProductionRoot(r))
		.filter((r): r is string => r !== null);
	const visited = new Set<string>();
	const queue = [...overlayContents.keys()];
	while (queue.length > 0) {
		const rel = queue.shift()!;
		if (visited.has(rel)) continue;
		visited.add(rel);
		const content = overlayContents.get(rel) ?? "";
		if (!content) continue;
		for (const spec of relativeImportsOf(content)) {
			const dep = resolveRelativeImport(rel, spec, subjectSet);
			if (!dep) continue;
			if (state.trustedPaths.has(dep)) {
				if (!visited.has(dep)) queue.push(dep);
				continue;
			}
			if (isProductionCodeFile(dep, productionRoots)) continue;
			violations.push({ file: dep, importer: rel, reason: `被可信测试基础设施 ${rel} 引用的文件不在 bundle/冻结闭包/生产代码根内` });
		}
	}
	return { tamper, violations };
}

/** Write the last `count` lines of stdout for smoke diagnostics (unused helper kept for tests/dev). */
export function tailLines(text: string, count = 20): string {
	return text.split(/\r?\n/).slice(-count).join("\n");
}

async function runGitEnv(cwd: string, args: string[], env: NodeJS.ProcessEnv): Promise<void> {
	await execFileAsync("git", args, { cwd, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
}

/** Export an exact git tree into an empty directory (no untracked/shadow leftovers, no .git). */
export async function exportGitTree(repoRoot: string, treeish: string, destDir: string): Promise<void> {
	await mkdir(destDir, { recursive: true });
	const indexDir = await mkdtemp(join(tmpdir(), "app-auto-index-"));
	const indexFile = join(indexDir, "index");
	const env = { ...process.env, GIT_INDEX_FILE: indexFile };
	try {
		await runGitEnv(repoRoot, ["-c", "core.autocrlf=false", "read-tree", treeish], env);
		const prefix = destDir.endsWith(sep) ? destDir : `${destDir}${sep}`;
		await runGitEnv(repoRoot, ["-c", "core.autocrlf=false", "checkout-index", "-a", "-f", `--prefix=${prefix}`], env);
	} finally {
		await rm(indexDir, { recursive: true, force: true }).catch(() => {});
	}
}

/** Copy a working tree into an isolated tmp workcell (skipping .git, node_modules, caches, etc.). */
export async function copyTreeIsolated(sourceRoot: string, destDir: string): Promise<void> {
	await mkdir(destDir, { recursive: true });
	await cp(sourceRoot, destDir, {
		recursive: true,
		force: true,
		dereference: false,
		errorOnExist: false,
		filter: (src) => {
			const rel = relative(sourceRoot, src).replace(/\\/g, "/");
			if (!rel) return true;
			const first = rel.split("/")[0]!;
			if (SKIP_DIRS.has(first)) return false;
			return true;
		},
	});
}

export async function createTempWorkcell(prefix = "app-auto-cell-"): Promise<string> {
	return await mkdtemp(join(tmpdir(), prefix));
}

export async function cleanupWorkcell(dir: string): Promise<void> {
	await rm(dir, { recursive: true, force: true, maxRetries: 4, retryDelay: 60 }).catch(() => {});
}

export { ACCEPTANCE_LIMITS, resolve };
