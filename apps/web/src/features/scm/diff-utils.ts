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
