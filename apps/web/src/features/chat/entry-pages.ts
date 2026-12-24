import type { CompactionMark, MessageEntry } from "@app/protocol";

function seqOf(entry: MessageEntry): number {
	return typeof entry.seq === "number" && Number.isFinite(entry.seq) ? entry.seq : Number.MAX_SAFE_INTEGER;
}

function compareEntries(a: MessageEntry, b: MessageEntry): number {
	const diff = seqOf(a) - seqOf(b);
	if (diff !== 0) return diff;
	return a.id.localeCompare(b.id);
}

/**
 * Merge a freshly fetched latest page into already-loaded history (used by silent refreshes / streaming
 * turn boundaries). Server entries are de-duplicated by id and sorted by seq; temporary optimistic/live
 * entries are dropped because the refreshed page now contains the persisted versions.
 */
export function mergeLatestEntries(previous: readonly MessageEntry[], latest: readonly MessageEntry[]): MessageEntry[] {
	// Keep previously loaded persisted pages (latest is only the tail page), then overlay the fresh server
	// entries. Temporary optimistic/live entries (no seq) are not kept themselves, but their render key is
	// carried onto the matching new persisted entry so React keeps the same DOM/flow nodes (no flicker and
	// no remount of expanded tool capsules when a live assistant step becomes a persisted server entry).
	const map = new Map<string, MessageEntry>();
	for (const entry of previous) {
		if (typeof entry.seq === "number") map.set(entry.id, entry);
	}
	const previousById = new Map<string, MessageEntry>();
	for (const entry of previous) if (typeof entry.seq === "number") previousById.set(entry.id, entry);
	const localEntries = previous.filter((entry) => typeof entry.seq !== "number");
	const usedLocal = new Set<number>();
	for (const entry of latest) {
		const old = previousById.get(entry.id);
		let stableKey: string | undefined = old?.stableKey && old.stableKey !== entry.id ? old.stableKey : undefined;
		if (!old && localEntries.length > 0) {
			let matchIndex = -1;
			for (let i = 0; i < localEntries.length; i++) {
				if (usedLocal.has(i)) continue;
				const local = localEntries[i]!;
				if (local.message.role !== entry.message.role) continue;
				try {
					if (JSON.stringify(local.message) === JSON.stringify(entry.message)) {
						matchIndex = i;
						break;
					}
				} catch {}
			}
			if (matchIndex < 0) {
				for (let i = 0; i < localEntries.length; i++) {
					if (usedLocal.has(i)) continue;
					if (localEntries[i]!.message.role === entry.message.role) {
						matchIndex = i;
						break;
					}
				}
			}
			if (matchIndex >= 0) {
				usedLocal.add(matchIndex);
				const local = localEntries[matchIndex]!;
				const candidateKey = local.stableKey ?? local.id;
				stableKey = candidateKey && candidateKey !== entry.id ? candidateKey : undefined;
			}
		}
		map.set(entry.id, stableKey ? { ...entry, stableKey } : entry);
	}
	return [...map.values()].sort(compareEntries);
}

/** Prepend an older server page while keeping already-loaded entries (and any local optimistic tail) intact. */
export function mergeEarlierEntries(earlier: readonly MessageEntry[], loaded: readonly MessageEntry[]): MessageEntry[] {
	const map = new Map<string, MessageEntry>();
	for (const entry of loaded) map.set(entry.id, entry);
	for (const entry of earlier) map.set(entry.id, entry);
	return [...map.values()].sort(compareEntries);
}

/** Merge compaction marks from an older page with already-loaded marks (dedupe by id, sort by transcript seq). */
export function mergeCompactionMarks(
	loaded: readonly CompactionMark[],
	incoming: readonly CompactionMark[],
): CompactionMark[] {
	const map = new Map<string, CompactionMark>();
	for (const mark of loaded) map.set(mark.id, mark);
	for (const mark of incoming) map.set(mark.id, mark);
	return [...map.values()].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
}

export type TranscriptRenderItem<T> =
	| { readonly kind: "entry"; readonly entry: T }
	| { readonly kind: "compaction"; readonly mark: CompactionMark };

/**
 * Interleave persisted compaction marks with transcript entries in normal mode: a divider is placed before
 * the first entry whose seq is greater than the mark's seq (or at the end when no later entry is loaded).
 */
export function interleaveCompactionMarks<T extends { readonly seq?: number }>(
	entries: readonly T[],
	marks: readonly CompactionMark[] | undefined,
): Array<TranscriptRenderItem<T>> {
	const sorted = [...(marks ?? [])].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
	const out: Array<TranscriptRenderItem<T>> = [];
	let markIndex = 0;
	for (const entry of entries) {
		const seq = typeof entry.seq === "number" ? entry.seq : Number.MAX_SAFE_INTEGER;
		while (markIndex < sorted.length && sorted[markIndex]!.seq < seq) {
			out.push({ kind: "compaction", mark: sorted[markIndex]! });
			markIndex++;
		}
		out.push({ kind: "entry", entry });
	}
	while (markIndex < sorted.length) {
		out.push({ kind: "compaction", mark: sorted[markIndex]! });
		markIndex++;
	}
	return out;
}

/** Number of persisted (seq-bearing) entries currently loaded. */
export function loadedServerCount(entries: readonly MessageEntry[]): number {
	let count = 0;
	for (const entry of entries) if (typeof entry.seq === "number") count++;
	return count;
}

/** Smallest loaded seq, used as the `beforeSeq` cursor for the next older page. */
export function earliestLoadedSeq(entries: readonly MessageEntry[]): number | null {
	let min: number | null = null;
	for (const entry of entries) {
		if (typeof entry.seq !== "number") continue;
		min = min === null ? entry.seq : Math.min(min, entry.seq);
	}
	return min;
}
