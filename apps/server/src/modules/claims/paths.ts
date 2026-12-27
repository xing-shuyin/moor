import path from "node:path";

/** True when the path contains glob syntax (`*` or `?`). */
export function isGlobPath(value: string): boolean {
	return /[*?]/.test(value);
}

function isAbsolutePosix(value: string): boolean {
	return value.startsWith("/") || /^[A-Za-z]:\//.test(value);
}

function normalizeRoot(root: string): string {
	const slashed = root.trim().replace(/\\/g, "/");
	if (!slashed) return "";
	let normalized = path.posix.normalize(slashed);
	while (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
	return normalized === "." ? "" : normalized;
}

function relativeInside(root: string, full: string): string | null {
	if (!root) return null;
	const r = root.toLowerCase();
	const f = full.toLowerCase();
	if (f === r) return ".";
	if (f.startsWith(`${r}/`)) return full.slice(root.length + 1);
	return null;
}

/**
 * Normalize one claimed path into a comparable posix form.
 * - backslashes → `/`; `./` and trailing slashes removed
 * - inside the workspace root → workspace-relative (`src/a.ts`)
 * - outside the workspace root (or with no root) → normalized absolute posix path
 * Returns null for empty paths.
 */
export function normalizeClaimPath(root: string, raw: string): string | null {
	const trimmed = raw.trim().replace(/\\/g, "/");
	if (!trimmed) return null;
	const rootPosix = normalizeRoot(root);
	const absolute = isAbsolutePosix(trimmed);
	const joined = absolute ? trimmed : rootPosix ? `${rootPosix}/${trimmed}` : trimmed;
	let normalized = path.posix.normalize(joined);
	if (normalized.length > 1 && normalized.endsWith("/")) normalized = normalized.slice(0, -1);
	if (!normalized || normalized === ".") return null;
	if (rootPosix && normalized.toLowerCase() === rootPosix.toLowerCase()) return ".";
	return relativeInside(rootPosix, normalized) ?? normalized;
}

/** True when `dir` equals `target` or is an ancestor directory of it. `.` is the workspace root. */
function containsPath(dir: string, target: string): boolean {
	const d = dir.toLowerCase();
	const t = target.toLowerCase();
	if (d === ".") return true;
	return t === d || t.startsWith(`${d}/`);
}

/** The literal directory prefix before the first glob wildcard (`src/**\/*.ts` → `src`). */
/** Normalize a workspace / cwd root to a canonical lowercase posix key (Windows drive letters unified). */
export function rootKey(root: string | undefined): string {
	if (!root) return "";
	const normalized = normalizeRoot(root);
	return normalized.toLowerCase();
}

function toComparablePath(root: string | undefined, claimPath: string): string {
	const rootPosix = normalizeRoot(root ?? "");
	if (isAbsolutePosix(claimPath)) return claimPath;
	if (!rootPosix) return claimPath;
	return claimPath === "." ? rootPosix : `${rootPosix}/${claimPath}`;
}

/**
 * True when two claims (from possibly different workspaces/roots) refer to overlapping locations.
 * Paths that are absolute or share the same physical root are always comparable, regardless of
 * `workspaceId` — a conversation from another workspace editing files in this directory is visible.
 */
export function claimPathUnderRoot(root: string | undefined, claimPath: string): string {
	return toComparablePath(root, claimPath);
}

export function claimPathsOverlap(
	aRoot: string | undefined,
	a: string,
	bRoot: string | undefined,
	b: string,
): boolean {
	const sameRoot = rootKey(aRoot) !== "" && rootKey(aRoot) === rootKey(bRoot);
	if (sameRoot) return claimsOverlap(a, b);
	return claimsOverlap(toComparablePath(aRoot, a), toComparablePath(bRoot, b));
}

export function globBase(glob: string): string {
	const lowered = glob.toLowerCase();
	const first = lowered.search(/[*?]/);
	const head = first < 0 ? lowered : lowered.slice(0, first);
	const cut = head.lastIndexOf("/");
	if (first < 0) return head;
	return cut < 0 ? "." : head.slice(0, cut) || "/";
}

/** Compile a `*` / `**` / `?` glob into an anchored regular expression (posix separators, case-insensitive). */
export function globToRegExp(glob: string): RegExp {
	const source = glob.toLowerCase();
	let out = "";
	for (let i = 0; i < source.length; i += 1) {
		const ch = source[i]!;
		if (ch === "*") {
			if (source[i + 1] === "*") {
				if (source[i + 2] === "/") {
					out += "(?:.*/)?";
					i += 2;
				} else {
					out += ".*";
					i += 1;
				}
			} else {
				out += "[^/]*";
			}
		} else if (ch === "?") {
			out += "[^/]";
		} else {
			out += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		}
	}
	return new RegExp(`^${out}$`);
}

/** True when two normalized claim paths could touch the same file (advisory: globs over-report). */
export function claimsOverlap(a: string, b: string): boolean {
	const x = a.toLowerCase();
	const y = b.toLowerCase();
	if (x === y) return true;
	const xGlob = isGlobPath(x);
	const yGlob = isGlobPath(y);
	if (!xGlob && !yGlob) return containsPath(x, y) || containsPath(y, x);
	if (xGlob && yGlob) return containsPath(globBase(x), globBase(y)) || containsPath(globBase(y), globBase(x));
	const glob = xGlob ? x : y;
	const literal = xGlob ? y : x;
	const base = globBase(glob);
	// The literal can only collide when it is a directory holding the glob's matches,
	// or when it matches the glob pattern itself.
	if (containsPath(literal, base)) return true;
	return globToRegExp(glob).test(literal);
}

/** Normalize a list of raw claims, dropping empties and duplicates (case-insensitive key). */
export function normalizeClaimPaths(root: string, raw: readonly string[]): string[] {
	const seen = new Set<string>();
	const out: string[] = [];
	for (const entry of raw) {
		const normalized = normalizeClaimPath(root, entry);
		if (!normalized) continue;
		const key = normalized.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(normalized);
	}
	return out;
}
