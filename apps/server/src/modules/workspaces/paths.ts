import { existsSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";

export class PathBoundaryError extends Error {
	readonly code = "path_outside_workspace";
	readonly status = 400;

	constructor(target: string, root: string) {
		super(`Path "${target}" is outside the workspace root "${root}"`);
		this.name = "PathBoundaryError";
	}
}

function sameOrInside(candidate: string, root: string): boolean {
	if (candidate === root) return true;
	const prefix = root.endsWith(sep) ? root : root + sep;
	return candidate.startsWith(prefix);
}

function normalizeForCompare(p: string): string {
	return process.platform === "win32" ? p.toLowerCase() : p;
}

/**
 * Resolve a path inside a local workspace root and enforce the boundary.
 * Lexical check first, then a realpath check on the nearest existing ancestor so symlinks cannot escape.
 */
export function resolveLocalInside(root: string, input: string): string {
	const absRoot = resolve(root);
	const target = isAbsolute(input) ? resolve(input) : resolve(absRoot, input);
	if (!sameOrInside(normalizeForCompare(target), normalizeForCompare(absRoot))) {
		throw new PathBoundaryError(target, absRoot);
	}
	let probe = target;
	while (!existsSync(probe)) {
		const parent = dirname(probe);
		if (parent === probe) break;
		probe = parent;
	}
	if (existsSync(probe)) {
		try {
			const real = realpathSync(probe);
			const realRoot = existsSync(absRoot) ? realpathSync(absRoot) : absRoot;
			if (!sameOrInside(normalizeForCompare(real), normalizeForCompare(realRoot))) {
				throw new PathBoundaryError(target, absRoot);
			}
		} catch (error) {
			if (error instanceof PathBoundaryError) throw error;
		}
	}
	return target;
}

/** Local PathGuard for the engine's LocalExecutionBackend. */
export function createLocalPathGuard(root: string): (absolutePath: string) => boolean {
	return (absolutePath: string) => {
		try {
			resolveLocalInside(root, absolutePath);
			return true;
		} catch {
			return false;
		}
	};
}

/** Normalize the remote workspace root (POSIX absolute path). */
export function normalizeRemoteRoot(remotePath: string): string {
	const cleaned = posix.normalize(remotePath.trim().replace(/\\/g, "/"));
	if (!cleaned.startsWith("/")) throw new PathBoundaryError(remotePath, "/");
	return cleaned.length > 1 ? cleaned.replace(/\/+$/, "") : "/";
}

/** Resolve a remote path inside the remote workspace root and enforce the boundary. */
export function resolveRemoteInside(root: string, input: string): string {
	const absRoot = normalizeRemoteRoot(root);
	const cleanedInput = input.replace(/\\/g, "/");
	const target = cleanedInput.startsWith("/") ? posix.normalize(cleanedInput) : posix.resolve(absRoot, cleanedInput);
	const inside = absRoot === "/" ? target.startsWith("/") : target === absRoot || target.startsWith(`${absRoot}/`);
	if (!inside) throw new PathBoundaryError(target, absRoot);
	return target;
}

/** Resolve a remote path without the workspace boundary (full-permission mode). Relative inputs start at the workspace root. */
export function resolveRemoteAny(root: string, input: string): string {
	const absRoot = normalizeRemoteRoot(root);
	const cleanedInput = input.replace(/\\/g, "/");
	return cleanedInput.startsWith("/") ? posix.normalize(cleanedInput) : posix.resolve(absRoot, cleanedInput);
}

/** Convert an absolute path inside the root to a POSIX-style relative path ("" for root). */
export function toRelativePosix(root: string, absolute: string): string {
	const rel = relative(root, absolute).split(sep).join("/");
	return rel === "." ? "" : rel;
}

/** POSIX single-quote escaping for remote shell commands. */
export function shellQuote(value: string): string {
	return `'${value.replace(/'/g, `'\\''`)}'`;
}
