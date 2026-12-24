import { describe, expect, it } from "vitest";
import { parseThinkingBlocks, parseThinkingInline } from "./thinking-markdown";

describe("thinking lightweight markdown", () => {
	it("parses paragraphs, headings, hr, quotes and fenced code (including unclosed / streaming fences)", () => {
		const blocks = parseThinkingBlocks(
			["## 分析", "", "第一段第一行", "第一段第二行", "", "> 引用一", "> 引用二", "", "---", "", "```ts", "const x = 1;", "```", "", "```", "still streaming"].join("\n"),
		);
		expect(blocks.map((b) => b.kind)).toEqual(["heading", "paragraph", "quote", "hr", "code", "code"]);
		expect(blocks[0]).toEqual({ kind: "heading", level: 2, text: "分析" });
		expect(blocks[1]).toEqual({ kind: "paragraph", text: "第一段第一行\n第一段第二行" });
		expect(blocks[2]).toEqual({ kind: "quote", text: "引用一\n引用二" });
		expect(blocks[4]).toEqual({ kind: "code", lang: "ts", text: "const x = 1;" });
		expect(blocks[5]).toEqual({ kind: "code", lang: "", text: "still streaming" });
	});

	it("parses unordered and ordered lists with indentation depth", () => {
		const blocks = parseThinkingBlocks("- 一\n- 二\n  - 子项\n\n1. 第一\n2. 第二");
		expect(blocks).toEqual([
			{
				kind: "list",
				ordered: false,
				items: [
					{ text: "一", depth: 0 },
					{ text: "二", depth: 0 },
					{ text: "子项", depth: 1 },
				],
			},
			{
				kind: "list",
				ordered: true,
				items: [
					{ text: "第一", depth: 0 },
					{ text: "第二", depth: 0 },
				],
			},
		]);
		expect(parseThinkingBlocks("")).toEqual([]);
		expect(parseThinkingBlocks("   \n\n")).toEqual([]);
		expect(parseThinkingBlocks("####### not heading")).toEqual([{ kind: "paragraph", text: "####### not heading" }]);
	});

	it("tokenizes inline code, bold, strike and italic while keeping unmatched markers as text", () => {
		expect(parseThinkingInline("看 `code` 和 **加粗** 以及 __另一种__、~~删除~~、*斜体*。")).toEqual([
			{ kind: "text", text: "看 " },
			{ kind: "code", text: "code" },
			{ kind: "text", text: " 和 " },
			{ kind: "bold", text: "加粗" },
			{ kind: "text", text: " 以及 " },
			{ kind: "bold", text: "另一种" },
			{ kind: "text", text: "、" },
			{ kind: "strike", text: "删除" },
			{ kind: "text", text: "、" },
			{ kind: "italic", text: "斜体" },
			{ kind: "text", text: "。" },
		]);
		expect(parseThinkingInline("**未闭合 bold")).toEqual([{ kind: "text", text: "**未闭合 bold" }]);
		expect(parseThinkingInline("a_b_c snake_case")).toEqual([{ kind: "text", text: "a_b_c snake_case" }]);
		expect(parseThinkingInline("")).toEqual([{ kind: "text", text: "" }]);
	});
});
