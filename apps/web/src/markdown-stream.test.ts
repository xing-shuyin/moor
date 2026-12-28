import { describe, expect, it } from "vitest";
import { repairStreamingTail, splitStreamingBlocks } from "./markdown-stream";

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
