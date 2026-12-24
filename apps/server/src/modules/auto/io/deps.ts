import { createHash } from "node:crypto";
import { cp, mkdir, readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/** Baseline v1 read-only dependency cache for Node.js workspaces (npm/pnpm/yarn lockfiles). */

export interface DependencyEnvironment {
	kind: "node" | "none";
	cacheKey: string;
	cacheDir: string;
	cacheNodeModules: string;
	fingerprint: Record<string, unknown>;
}

export type DependencyPrepareResult =
	| { ok: true; env: DependencyEnvironment }
	| { ok: false; reason: string };

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

export async function prepareDependencyEnvironment(input: { dataDir: string; workspaceRoot: string }): Promise<DependencyPrepareResult> {
	const pkgPath = join(input.workspaceRoot, "package.json");
	if (!(await exists(pkgPath))) {
		// No package.json: a script-only workspace with no declared dependencies needs no dependency cache.
		return {
			ok: true,
			env: {
				kind: "none",
				cacheKey: "none",
				cacheDir: "",
				cacheNodeModules: "",
				fingerprint: { kind: "none", nodeVersion: process.version, platform: process.platform, arch: process.arch },
			},
		};
	}
	let lockfile: string | null = null;
	for (const candidate of ["package-lock.json", "pnpm-lock.yaml", "yarn.lock"]) {
		if (await exists(join(input.workspaceRoot, candidate))) {
			lockfile = candidate;
			break;
		}
	}
	if (!lockfile) return { ok: false, reason: "未找到 lockfile（package-lock.json / pnpm-lock.yaml / yarn.lock），无法准备只读依赖缓存" };
	const lockText = await readFile(join(input.workspaceRoot, lockfile), "utf8");
	const pkgText = await readFile(pkgPath, "utf8");
	const lockSha = createHash("sha256").update(lockText, "utf8").digest("hex");
	const pkgSha = createHash("sha256").update(pkgText, "utf8").digest("hex");
	const nodeMajor = process.version.split(".")[0] ?? `v${process.versions.node.split(".")[0]}`;
	const cacheKey = createHash("sha256")
		.update([lockfile, lockSha, pkgSha, nodeMajor, process.platform, process.arch, "local-restricted"].join("|"))
		.digest("hex")
		.slice(0, 32);
	const cacheDir = join(input.dataDir, "auto-deps-cache", cacheKey);
	const cacheNodeModules = join(cacheDir, "node_modules");
	const cacheReady = await exists(cacheNodeModules);
	if (!cacheReady) {
		const sourceNodeModules = join(input.workspaceRoot, "node_modules");
		if (!(await exists(sourceNodeModules))) {
			return {
				ok: false,
				reason: "缺少只读依赖缓存，且真实工作区没有已安装的 node_modules（首期不联网安装依赖；请先在工作区安装依赖后重试）",
			};
		}
		await mkdir(cacheDir, { recursive: true });
		await cp(sourceNodeModules, cacheNodeModules, { recursive: true, dereference: false, force: true, errorOnExist: false });
		await cp(pkgPath, join(cacheDir, "package.json"), { force: true });
		await cp(join(input.workspaceRoot, lockfile), join(cacheDir, lockfile), { force: true });
	}
	return {
		ok: true,
		env: {
			kind: "node",
			cacheKey,
			cacheDir,
			cacheNodeModules,
			fingerprint: {
				kind: "node",
				nodeVersion: process.version,
				platform: process.platform,
				arch: process.arch,
				packageManager: lockfile,
				lockfileSha256: lockSha,
				cacheDigest: cacheKey,
			},
		},
	};
}

/** Materialize dependencies into an isolated tree from the read-only cache (never from a writable shadow node_modules). */
export async function materializeDependencies(env: DependencyEnvironment, targetRoot: string): Promise<void> {
	if (env.kind === "none") return;
	await cp(env.cacheNodeModules, join(targetRoot, "node_modules"), { recursive: true, dereference: false, force: true, errorOnExist: false });
}

/** Standalone fallback for verification contexts that only have a fingerprint (e.g. baseline before prepare finished). */
export function dependencySandboxFingerprint(sandboxMode: "local-restricted" | "container"): Record<string, unknown> {
	return { kind: "none", sandboxMode, nodeVersion: process.version, platform: process.platform, arch: process.arch };
}
