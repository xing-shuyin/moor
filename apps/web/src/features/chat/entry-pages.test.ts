import { describe, expect, it } from "vitest";
import type { CompactionMark, MessageEntry } from "@app/protocol";
import {
	earliestLoadedSeq,
	interleaveCompactionMarks,
	loadedServerCount,
	mergeCompactionMarks,
	mergeEarlierEntries,
	mergeLatestEntries,
} from "./entry-pages";

const entry = (id: string, seq?: number): MessageEntry => ({
	id,
	...(seq !== undefined ? { seq } : {}),
	message: { role: "user", content: id, timestamp: seq ?? 0 },
});

describe("conversation entry page merging", () => {
	it("merges the latest page into loaded history without duplicates and drops local temp entries", () => {
		const previous = [entry("a", 1), entry("b", 2), entry("c", 3), entry("optimistic-1")];
		const latest = [entry("b", 2), entry("c", 3), entry("d", 4)];
		const merged = mergeLatestEntries(previous, latest);
		expect(merged.map((e) => e.id)).toEqual(["a", "b", "c", "d"]);
		expect(loadedServerCount(merged)).toBe(4);
		expect(earliestLoadedSeq(merged)).toBe(1);
	});

	it("handles a latest page that completely replaced the tail (rewind/reask)", () => {
		const previous = [entry("a", 1), entry("b", 2), entry("c", 3)];
		const latest = [entry("a", 1), entry("b2", 2), entry("x", 3)];
		const merged = mergeLatestEntries(previous, latest);
		// Older shared entries are de-duplicated; stale tail entries not present in the new page remain only
		// if they are older than the new page (here sorted by seq keeps server truth for overlapping ids).
		expect(merged.map((e) => e.id)).toEqual(["a", "b", "b2", "c", "x"]);
	});

	it("prepends earlier pages while keeping local optimistic tail", () => {
		const earlier = [entry("a", 1), entry("b", 2)];
		const loaded = [entry("c", 3), entry("optimistic-1")];
		const merged = mergeEarlierEntries(earlier, loaded);
		expect(merged.map((e) => e.id)).toEqual(["a", "b", "c", "optimistic-1"]);
		expect(earliestLoadedSeq(merged)).toBe(1);
	});

	it("reports null cursor for local-only entries", () => {
		expect(earliestLoadedSeq([entry("optimistic-1")])).toBeNull();
		expect(loadedServerCount([entry("optimistic-1")])).toBe(0);
	});

	it("merges compaction marks from pages without duplicates, sorted by seq", () => {
		const mark = (id: string, seq: number): CompactionMark => ({
			id,
			seq,
			timestamp: seq,
			summary: `summary ${id}`,
			keepFromId: null,
		});
		const merged = mergeCompactionMarks([mark("c2", 5), mark("c1", 2)], [mark("c2", 5), mark("c3", 9)]);
		expect(merged.map((m) => m.id)).toEqual(["c1", "c2", "c3"]);
	});

	it("interleaves compaction marks before the next entry by seq and appends trailing marks", () => {
		const entries = [entry("a", 1), entry("b", 3), entry("c", 4)];
		const marks: CompactionMark[] = [
			{ id: "c1", seq: 2, timestamp: 2, summary: "first", keepFromId: null },
			{ id: "c2", seq: 5, timestamp: 5, summary: "trailing", keepFromId: null },
			{ id: "c0", seq: 0, timestamp: 0, summary: "leading", keepFromId: null },
		];
		const items = interleaveCompactionMarks(entries, marks);
		expect(items.map((item) => (item.kind === "compaction" ? `mark:${item.mark.id}` : `entry:${item.entry.id}`))).toEqual([
			"mark:c0",
			"entry:a",
			"mark:c1",
			"entry:b",
			"entry:c",
			"mark:c2",
		]);
		expect(interleaveCompactionMarks(entries, undefined).map((item) => item.kind)).toEqual(["entry", "entry", "entry"]);
	});

	it("carries stable render keys from optimistic/live entries onto their persisted server entries", () => {
		const liveMessage = { role: "assistant" as const, content: [{ type: "text" as const, text: "tool step" }], stopReason: "tool_use" as const, timestamp: 20 };
		const previous: MessageEntry[] = [
			entry("ent_1", 1),
			{ id: "live-1", message: liveMessage },
		];
		const latest: MessageEntry[] = [
			entry("ent_1", 1),
			{ id: "ent_2", seq: 2, message: liveMessage },
		];
		const merged = mergeLatestEntries(previous, latest);
		expect(merged.map((e) => e.id)).toEqual(["ent_1", "ent_2"]);
		expect(merged[1]!.stableKey).toBe("live-1");
		// A later refresh keeps the carried key on the same persisted entry.
		const next = mergeLatestEntries(merged, [
			entry("ent_1", 1),
			{ id: "ent_2", seq: 2, message: liveMessage },
			{ id: "ent_3", seq: 3, message: { role: "assistant", content: [{ type: "text", text: "final" }], stopReason: "stop", timestamp: 30 } },
		]);
		expect(next.find((e) => e.id === "ent_2")?.stableKey).toBe("live-1");
		// Optimistic user entry matches the persisted user entry by role (timestamp/content may differ).
		const withOptimistic = mergeLatestEntries(
			[entry("ent_1", 1), { id: "optimistic-user", message: { role: "user", content: "hello", timestamp: 1 } }],
			[entry("ent_1", 1), { id: "ent_user", seq: 2, message: { role: "user", content: "hello", timestamp: 2 } }],
		);
		expect(withOptimistic.find((e) => e.id === "ent_user")?.stableKey).toBe("optimistic-user");
	});
});
