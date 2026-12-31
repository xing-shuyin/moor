/** Pure helpers for the SCM diff / graph views (no React, unit-testable). */

export type SplitRow =
	| { kind: "full"; text: string; cls: string }
	| { kind: "pair"; left?: { text: string; cls: string }; right?: { text: string; cls: string } };

const META_PREFIXES = ["+++", "---", "diff ", "index ", "new file", "deleted file", "similarity", "rename ", "old mode", "new mode", "Binary files"];

/** Build aligned left/right rows from a unified diff (paired deletions/additions). */
export function buildSplitRows(text: string): SplitRow[] {
	const rows: SplitRow[] = [];
	const lines = text.split("\n");
	let dels: string[] = [];
	let adds: string[] = [];
	const flush = () => {
		const n = Math.max(dels.length, adds.length);
		for (let i = 0; i < n; i++) {
			rows.push({
				kind: "pair",
				left: dels[i] !== undefined ? { text: dels[i]!, cls: "diff-del" } : undefined,
				right: adds[i] !== undefined ? { text: adds[i]!, cls: "diff-add" } : undefined,
			});
		}
		dels = [];
		adds = [];
	};
	lines.forEach((line, i) => {
		if (i === lines.length - 1 && line === "") return;
		if (line.startsWith("@@")) {
			flush();
			rows.push({ kind: "full", text: line, cls: "diff-hunk" });
		} else if (META_PREFIXES.some((p) => line.startsWith(p))) {
			flush();
			rows.push({ kind: "full", text: line, cls: "diff-meta" });
		} else if (line.startsWith("-")) {
			dels.push(line);
		} else if (line.startsWith("+")) {
			adds.push(line);
		} else {
			flush();
			rows.push({ kind: "pair", left: { text: line, cls: "" }, right: { text: line, cls: "" } });
		}
	});
	flush();
	return rows;
}

export interface GraphRow {
	lane: number;
	width: number;
}

/** Number of `@@` hunks in a unified diff (used for per-file hunk actions / stats). */
export function countHunks(text: string): number {
	let n = 0;
	for (const line of text.split("\n")) if (line.startsWith("@@")) n++;
	return n;
}

/** Parse a `git show --stat --patch` / `gh pr diff` header path (`a/x b/x` → `x`). */
function headerPath(line: string): string {
	const rest = line.slice("diff --git ".length).trim();
	const match = rest.match(/^a\/(.+?) b\/(.+)$/);
	if (match) return match[2] ?? match[1] ?? rest;
	const parts = rest.split(" ");
	return parts[parts.length - 1] ?? rest;
}

/**
 * Split a multi-file patch into per-file sections. Each part keeps the `diff --git` header so it can
 * still be rendered by `DiffView`. Text before the first header (commit message, stat) is dropped.
 */
export function splitPatchByFile(patch: string): { path: string; diff: string }[] {
	const lines = patch.split("\n");
	const files: { path: string; diff: string }[] = [];
	let current: { path: string; lines: string[] } | null = null;
	for (const line of lines) {
		if (line.startsWith("diff --git ")) {
			if (current) files.push({ path: current.path, diff: current.lines.join("\n") });
			current = { path: headerPath(line), lines: [line] };
		} else if (current) {
			current.lines.push(line);
		}
	}
	if (current) files.push({ path: current.path, diff: current.lines.join("\n") });
	return files;
}

/** Count added / removed lines in a unified diff (ignores `+++`/`---` headers). */
export function diffStat(text: string): { additions: number; deletions: number } {
	let additions = 0;
	let deletions = 0;
	for (const line of text.split("\n")) {
		if (line.startsWith("+++") || line.startsWith("---")) continue;
		if (line.startsWith("+")) additions++;
		else if (line.startsWith("-")) deletions++;
	}
	return { additions, deletions };
}

/** Simple lane assignment for the commit graph: each row keeps its first parent in the same lane. */
export function computeGraph(entries: { hash: string; parents: string[] }[], maxLanes = 6): GraphRow[] {
	const lanes: string[] = [];
	const rows: GraphRow[] = [];
	for (const entry of entries) {
		let lane = lanes.indexOf(entry.hash);
		if (lane === -1) {
			lane = lanes.length;
			lanes.push(entry.hash);
		}
		rows.push({ lane: Math.min(lane, maxLanes - 1), width: Math.min(Math.max(lanes.length, lane + 1), maxLanes) });
		const [first, ...rest] = entry.parents;
		if (first) {
			const existing = lanes.indexOf(first);
			// The parent is already tracked by another lane (branch merged back): collapse this lane into it.
			if (existing !== -1 && existing !== lane) lanes.splice(lane, 1);
			else lanes[lane] = first;
		} else {
			lanes.splice(lane, 1);
		}
		for (const parent of rest) {
			if (!lanes.includes(parent) && lanes.length < maxLanes) lanes.push(parent);
		}
	}
	return rows;
}
