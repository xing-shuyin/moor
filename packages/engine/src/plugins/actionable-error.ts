/**
 * Actionable error helpers: "did you mean" suggestions for edit oldText misses
 * and missing file paths. Pure string logic plus an injected directory lister.
 */

export function levenshtein(a: string, b: string): number {
	if (a === b) return 0;
	if (a.length === 0) return b.length;
	if (b.length === 0) return a.length;

	// Trim common prefix and suffix to keep near-matches cheap.
	let start = 0;
	const maxStart = Math.min(a.length, b.length);
	while (start < maxStart && a.charCodeAt(start) === b.charCodeAt(start)) start++;
	let endA = a.length;
	let endB = b.length;
	while (endA > start && endB > start && a.charCodeAt(endA - 1) === b.charCodeAt(endB - 1)) {
		endA--;
		endB--;
	}

	const s = a.slice(start, endA);
	const t = b.slice(start, endB);
	if (s.length === 0) return t.length;
	if (t.length === 0) return s.length;

	let prev = new Array<number>(t.length + 1);
	let curr = new Array<number>(t.length + 1);
	for (let j = 0; j <= t.length; j++) prev[j] = j;

	for (let i = 1; i <= s.length; i++) {
		curr[0] = i;
		const sc = s.charCodeAt(i - 1);
		for (let j = 1; j <= t.length; j++) {
			const cost = sc === t.charCodeAt(j - 1) ? 0 : 1;
			const del = prev[j] + 1;
			const ins = curr[j - 1] + 1;
			const sub = prev[j - 1] + cost;
			curr[j] = Math.min(del, ins, sub);
		}
		const tmp = prev;
		prev = curr;
		curr = tmp;
	}
	return prev[t.length];
}

function normalizedSimilarity(a: string, b: string): number {
	if (a === b) return 1;
	const maxLen = Math.max(a.length, b.length);
	if (maxLen === 0) return 1;
	return Math.max(0, 1 - levenshtein(a, b) / maxLen);
}

export function suggestSimilarLines(content: string, oldText: string, maxLines?: number): string {
	if (!content) return "";
	const fileLines = content.split(/\r?\n/);
	const oldLines = oldText.split(/\r?\n/);
	const limit =
		maxLines !== undefined && Number.isFinite(maxLines)
			? Math.max(1, Math.floor(maxLines))
			: Math.min(10, Math.max(oldLines.length, 5));
	const windowSize = Math.max(1, Math.min(oldLines.length, limit, fileLines.length));
	if (windowSize <= 0 || fileLines.length === 0) return "";

	const trimmedFile = fileLines.map((l) => l.trim());
	const trimmedOld = oldLines.slice(0, windowSize).map((l) => l.trim());

	// Cache similarities of each file line against every oldText line so a sliding
	// window costs O(fileLines * windowSize) line comparisons instead of O(N * W^2).
	const simCache: Array<number[] | undefined> = new Array(fileLines.length);
	const lineSims = (lineIdx: number): number[] => {
		let row = simCache[lineIdx];
		if (!row) {
			row = trimmedOld.map((ol) => normalizedSimilarity(trimmedFile[lineIdx], ol));
			simCache[lineIdx] = row;
		}
		return row;
	};

	let bestScore = -1;
	let bestStart = 0;
	for (let start = 0; start + windowSize <= fileLines.length; start++) {
		let sum = 0;
		for (let offset = 0; offset < windowSize; offset++) {
			sum += lineSims(start + offset)[offset];
		}
		const score = sum / windowSize;
		if (score > bestScore) {
			bestScore = score;
			bestStart = start;
		}
	}

	if (bestScore < 0.25) return "";
	const endExclusive = bestStart + windowSize;
	const body = fileLines
		.slice(bestStart, endExclusive)
		.map((line, i) => {
			const clipped = line.length > 160 ? line.slice(0, 159) + "…" : line;
			return `${bestStart + i + 1}| ${clipped}`;
		})
		.join("\n");

	return (
		`Closest match in file (lines ${bestStart + 1}-${endExclusive}, similarity ${Math.round(bestScore * 100)}%):\n` +
		body
	);
}

function isDirKind(kind: string): boolean {
	return kind === "directory" || kind === "dir";
}

export async function suggestSimilarPaths(
	backend: { cwd: string; listDir(path?: string): Promise<readonly { name: string; kind: string }[]> },
	missingPath: string,
	opts?: { maxDepth?: number; maxSuggestions?: number },
): Promise<string> {
	try {
		const normalizedMissing = missingPath.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
		const missingSegments = normalizedMissing.split("/").filter(Boolean);
		const baseName = missingSegments[missingSegments.length - 1] ?? "";
		if (!baseName) return "";

		const maxDepth = opts?.maxDepth !== undefined ? Math.max(0, opts.maxDepth) : 4;
		const maxSuggestions = opts?.maxSuggestions !== undefined ? Math.max(0, opts.maxSuggestions) : 3;
		if (maxSuggestions === 0) return "";

		const targetDirSegments = missingSegments.slice(0, -1).map((s) => s.toLowerCase());
		const lowerBase = baseName.toLowerCase();
		const maxEntriesBudget = 400;
		const maxDirsBudget = 120;
		let entriesVisited = 0;

		interface Candidate {
			path: string;
			score: number;
		}
		const candidates: Candidate[] = [];
		// Seed BFS with the target's parent dir and ancestors first (most typos are same-directory filename typos),
		// then the workspace root so deep packages/... paths are not starved by the root entry budget.
		const ancestorSeeds: Array<{ rel: string; depth: number }> = [];
		for (let i = targetDirSegments.length; i >= 1; i--) {
			ancestorSeeds.push({ rel: targetDirSegments.slice(0, i).join("/"), depth: 0 });
		}
		ancestorSeeds.push({ rel: "", depth: 0 });
		const queue: Array<{ rel: string; depth: number }> = ancestorSeeds;
		let dirsVisited = 0;

		while (queue.length > 0 && entriesVisited < maxEntriesBudget && dirsVisited < maxDirsBudget) {
			const next = queue.shift();
			if (!next || next.depth > maxDepth) continue;
			dirsVisited++;

			let entries: readonly { name: string; kind: string }[];
			try {
				entries = await backend.listDir(next.rel === "" ? undefined : next.rel);
			} catch {
				if (next.rel === "") return "";
				continue;
			}
			if (!Array.isArray(entries)) continue;

			for (const entry of entries) {
				if (entriesVisited >= maxEntriesBudget) break;
				if (!entry || typeof entry.name !== "string" || !entry.name) continue;
				entriesVisited++;

				const relPath = next.rel ? `${next.rel}/${entry.name}` : entry.name;
				if (isDirKind(entry.kind)) {
					if (
						next.depth < maxDepth &&
						entry.name !== "node_modules" &&
						entry.name !== ".git" &&
						!entry.name.startsWith(".")
					) {
						queue.push({ rel: relPath, depth: next.depth + 1 });
					}
					continue;
				}

				const baseSim = Math.max(normalizedSimilarity(entry.name, baseName), normalizedSimilarity(entry.name.toLowerCase(), lowerBase));
				if (baseSim < 0.45) continue;

				const dirSegments = (next.rel ? next.rel.split("/") : []).map((s) => s.toLowerCase());
				const shared = targetDirSegments.filter((seg, idx) => dirSegments[idx] === seg).length;
				const unionLen = Math.max(targetDirSegments.length, dirSegments.length, 1);
				const pathSim = shared / unionLen;
				const score = baseSim * 0.75 + pathSim * 0.25;
				candidates.push({ path: relPath, score });
			}
		}

		candidates.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
		const top = candidates.slice(0, maxSuggestions);
		if (top.length === 0) return "";
		return "Did you mean:\n" + top.map((c) => `  - ${c.path}`).join("\n");
	} catch {
		return "";
	}
}
