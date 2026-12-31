import { describe, expect, it } from "vitest";
import { buildSplitRows, computeGraph, countHunks, diffStat, splitPatchByFile } from "./diff-utils";

describe("buildSplitRows", () => {
	it("pairs deletions with additions inside a hunk and keeps meta/hunk lines full-width", () => {
		const diff = [
			"diff --git a/x.txt b/x.txt",
			"--- a/x.txt",
			"+++ b/x.txt",
			"@@ -1,3 +1,3 @@",
			" keep",
			"-old-1",
			"-old-2",
			"+new-1",
			" ctx",
			"",
		].join("\n");
		const rows = buildSplitRows(diff);
		expect(rows[0]).toMatchObject({ kind: "full", cls: "diff-meta" });
		expect(rows[3]).toMatchObject({ kind: "full", cls: "diff-hunk" });
		// context line appears on both sides
		expect(rows[4]).toMatchObject({ kind: "pair", left: { text: " keep" }, right: { text: " keep" } });
		// paired change row
		expect(rows[5]).toMatchObject({ kind: "pair", left: { text: "-old-1", cls: "diff-del" }, right: { text: "+new-1", cls: "diff-add" } });
		// second deletion has no counterpart
		expect(rows[6]).toMatchObject({ kind: "pair", left: { text: "-old-2", cls: "diff-del" } });
		expect(rows[6] && rows[6].kind === "pair" ? rows[6].right : "x").toBeUndefined();
		expect(rows.at(-1)).toMatchObject({ kind: "pair", left: { text: " ctx" } });
	});
});

describe("computeGraph", () => {
	it("keeps linear history in one lane and widens for merges", () => {
		const linear = computeGraph([
			{ hash: "c", parents: ["b"] },
			{ hash: "b", parents: ["a"] },
			{ hash: "a", parents: [] },
		]);
		expect(linear.map((r) => r.lane)).toEqual([0, 0, 0]);
		expect(linear.every((r) => r.width === 1)).toBe(true);

		// Merge commit with two parents allocates a second lane for the side branch
		const merged = computeGraph([
			{ hash: "m", parents: ["a", "b"] },
			{ hash: "b", parents: ["base"] },
			{ hash: "a", parents: ["base"] },
			{ hash: "base", parents: [] },
		]);
		expect(merged[0]).toMatchObject({ lane: 0, width: 1 });
		expect(merged[1]!.lane).toBe(1);
		expect(merged[1]!.width).toBe(2);
		expect(merged[2]).toMatchObject({ lane: 0, width: 2 });
		expect(merged[3]).toMatchObject({ lane: 0, width: 1 });
	});
});

describe("diff extras", () => {
	it("counts hunks and added/removed lines (ignoring file headers)", () => {
		const diff = ["diff --git a/x b/x", "--- a/x", "+++ b/x", "@@ -1 +1 @@", "-a", "+b", "@@ -9 +9 @@", "+c", "+d", ""].join("\n");
		expect(countHunks(diff)).toBe(2);
		expect(diffStat(diff)).toEqual({ additions: 3, deletions: 1 });
		expect(diffStat("")).toEqual({ additions: 0, deletions: 0 });
	});

	it("splits a multi-file patch into per-file sections", () => {
		const patch = [
			"commit abc",
			"    subject",
			"",
			"diff --git a/src/a.ts b/src/a.ts",
			"--- a/src/a.ts",
			"+++ b/src/a.ts",
			"@@ -1 +1 @@",
			"-old",
			"+new",
			"diff --git a/src/b.ts b/src/b.ts",
			"@@ -0,0 +1 @@",
			"+added",
			"",
		].join("\n");
		const parts = splitPatchByFile(patch);
		expect(parts.map((p) => p.path)).toEqual(["src/a.ts", "src/b.ts"]);
		expect(parts[0]!.diff).toContain("+new");
		expect(parts[0]!.diff).not.toContain("+added");
		expect(parts[1]!.diff).toContain("+added");
		expect(splitPatchByFile("")).toEqual([]);
	});
});
