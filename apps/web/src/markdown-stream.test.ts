import { describe, expect, it } from "vitest";
import { repairStreamingTail, splitStreamingBlocks, streamingSplitState } from "./markdown-stream";

describe("splitStreamingBlocks", () => {
	it("keeps closed paragraphs frozen and isolates the growing tail", () => {
		const a = splitStreamingBlocks("第一段。\n\n第二");
		expect(a.frozen).toEqual(["第一段。\n"]);
		expect(a.tail).toBe("第二");
		const b = splitStreamingBlocks("第一段。\n\n第二段变长了");
		expect(b.frozen[0]).toBe(a.frozen[0]); // frozen strings identical -> React.memo skips re-parse
		expect(b.tail).toBe("第二段变长了");
	});

	it("never freezes inside an unclosed fenced code block or math block", () => {
		const src = "前文\n\n```ts\nconst a = 1;\n\nconst b = 2;";
		const split = splitStreamingBlocks(src);
		expect(split.frozen).toEqual(["前文\n"]);
		expect(split.tail).toContain("const b = 2;");
		expect(splitStreamingBlocks("$$\nx=1\n\ny=2").frozen).toEqual([]);
	});

	it("returns an empty tail right after a block separator", () => {
		expect(splitStreamingBlocks("hello\n\n").tail).toBe("");
	});

	it("reuses the frozen prefix and matches a full scan when streamed character by character", () => {
		const source =
			"开场白。\n\n```ts\nconst a = 1;\n\nconst b = 2;\n```\n\n**加粗** 段落\n\n> 引用\n\n$$\nx=1\n\ny=2\n$$\n\n结尾";
		let state = streamingSplitState("");
		for (let i = 1; i <= source.length; i++) {
			const next = streamingSplitState(source.slice(0, i), state);
			const full = splitStreamingBlocks(source.slice(0, i));
			expect([...next.frozen]).toEqual(full.frozen);
			expect(source.slice(0, i).slice(next.tailStart)).toBe(full.tail);
			// Frozen blocks keep their identity while streaming (React.memo on each block's source).
			if (next.frozen.length > 0) expect(next.frozen[0]).toBe(full.frozen[0]);
			state = next;
		}
	});

	it("falls back to a full scan when the text is replaced or shrinks", () => {
		const prev = streamingSplitState("第一段。\n\n第二");
		const replaced = streamingSplitState("完全不同的内容\n\n新的段落", prev);
		expect([...replaced.frozen]).toEqual(["完全不同的内容\n"]);
		expect("完全不同的内容\n\n新的段落".slice(replaced.tailStart)).toBe("新的段落");
	});
});

describe("repairStreamingTail", () => {
	it("auto-closes open code fences without mutating the source", () => {
		const fixed = repairStreamingTail("```ts\nconst x = 1;");
		expect(fixed.openFence).toBe(true);
		expect(fixed.text).toBe("```ts\nconst x = 1;\n```");
	});

	it("auto-closes odd ** emphasis but ignores inline code and complete bold", () => {
		expect(repairStreamingTail("这是 **加粗").text).toBe("这是 **加粗**");
		expect(repairStreamingTail("这是 **加粗** 完成").text).toBe("这是 **加粗** 完成");
		expect(repairStreamingTail("代码 `**` 和 **粗").text).toBe("代码 `**` 和 **粗**");
	});
});
