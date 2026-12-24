import { describe, expect, it } from "vitest";
import { isFenceClosed, richBlockKindForLang, splitMarkdownBlocks } from "./markdown-blocks";

describe("streaming closedBlocksOnly", () => {
	it("keeps unclosed rich and file fences in markdown until closed", () => {
		const partial = "结果如下：\n\n```echarts\n{\n  \"series\": []\n}\n";
		const streamingBlocks = splitMarkdownBlocks(partial, { closedBlocksOnly: true });
		expect(streamingBlocks.map((b) => b.type)).toEqual(["markdown"]);

		const unclosedFile = "```file\napps/web/src/App.tsx\n";
		expect(splitMarkdownBlocks(unclosedFile, { closedBlocksOnly: true }).map((b) => b.type)).toEqual(["markdown"]);

		const closed = partial + "```\n";
		expect(splitMarkdownBlocks(closed, { closedBlocksOnly: true }).map((b) => b.type)).toEqual([
			"markdown",
			"rich",
		]);
	});

	it("detects closed fences with backticks or tildes, ignoring trailing text", () => {
		expect(isFenceClosed("```mermaid\ngraph TD\nA-->B\n```\n")).toBe(true);
		expect(isFenceClosed("~~~~html\n<p>hi</p>\n~~~\n")).toBe(false);
		expect(isFenceClosed("~~~~html\n<p>hi</p>\n~~~~~\n")).toBe(true);
		expect(isFenceClosed("    const indented = 1;")).toBe(true);
	});
});

describe("markdown file blocks", () => {
	it("splits explicit file fences into file blocks and keeps surrounding markdown tokens", () => {
		const source = "改动如下：\n\n```file\napps/web/src/App.tsx:12\n- README.md\n```\n\n完成。";
		const blocks = splitMarkdownBlocks(source);
		expect(blocks.map((b) => b.type)).toEqual(["markdown", "files", "markdown"]);
		expect(blocks[1]).toEqual({ type: "files", files: ["apps/web/src/App.tsx", "README.md"] });
	});

	it("keeps ordinary code fences and invalid file block content as markdown code blocks", () => {
		const source = "```ts\nconst x = 1;\n```\n\n```file\nhttps://example.com/not-a-file\n```";
		const blocks = splitMarkdownBlocks(source);
		expect(blocks.map((b) => b.type)).toEqual(["markdown"]);
		if (blocks[0]?.type === "markdown") {
			expect(blocks[0].tokens.filter((t) => t.type === "code")).toHaveLength(2);
		}
	});
});

describe("markdown rich blocks", () => {
	it("splits mermaid, html and svg fences into rich blocks interleaved with prose", () => {
		const source = [
			"流程如下：",
			"",
			"```mermaid",
			"flowchart LR",
			"  A[输入] --> B[输出]",
			"```",
			"",
			"交互示例：",
			"",
			"```html",
			"<button onclick=\"this.textContent='ok'\">点我</button>",
			"```",
			"",
			"```svg",
			"<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 10 10\"><circle cx=\"5\" cy=\"5\" r=\"4\"/></svg>",
			"```",
			"",
			"结束。",
		].join("\n");
		const blocks = splitMarkdownBlocks(source);
		expect(blocks.map((b) => b.type)).toEqual(["markdown", "rich", "markdown", "rich", "markdown", "rich", "markdown"]);
		expect(blocks[1]).toEqual({ type: "rich", kind: "mermaid", source: "flowchart LR\n  A[输入] --> B[输出]" });
		expect(blocks[3]).toEqual({ type: "rich", kind: "html", source: "<button onclick=\"this.textContent='ok'\">点我</button>" });
		expect(blocks[5]).toMatchObject({ type: "rich", kind: "svg" });
	});

	it("splits echarts fences (and the echart alias) into rich blocks", () => {
		const option = '{\n  "xAxis": { "type": "category", "data": ["A", "B"] },\n  "series": [{ "type": "bar", "data": [1, 2] }]\n}';
		const blocks = splitMarkdownBlocks("```echarts\n" + option + "\n```\n\n```echart\n" + option + "\n```");
		const rich = blocks.filter((b) => b.type === "rich");
		expect(rich).toHaveLength(2);
		expect(rich[0]).toEqual({ type: "rich", kind: "echarts", source: option });
		expect(rich[1]).toEqual({ type: "rich", kind: "echarts", source: option });
	});

	it("normalizes htm fences and fence info strings with extra words", () => {
		expect(richBlockKindForLang("htm")).toBe("html");
		expect(richBlockKindForLang("MERMAID")).toBe("mermaid");
		expect(richBlockKindForLang("html title=demo")).toBe("html");
		expect(richBlockKindForLang("ECHARTS height=420")).toBe("echarts");
		expect(richBlockKindForLang("ts")).toBeNull();
		const blocks = splitMarkdownBlocks("```htm\n<p>hi</p>\n```");
		expect(blocks).toEqual([{ type: "rich", kind: "html", source: "<p>hi</p>" }]);
	});

	it("keeps empty rich fences as ordinary markdown code blocks", () => {
		const blocks = splitMarkdownBlocks("```mermaid\n   \n```\n\n```html\n```\n\n```echarts\n```");
		expect(blocks.map((b) => b.type)).toEqual(["markdown"]);
		if (blocks[0]?.type === "markdown") {
			expect(blocks[0].tokens.filter((t) => t.type === "code")).toHaveLength(3);
		}
	});

	it("does not treat rich fences nested inside lists or blockquotes as rich blocks", () => {
		const blocks = splitMarkdownBlocks("- item\n\n  ```mermaid\n  flowchart LR\n    A --> B\n  ```");
		expect(blocks.map((b) => b.type)).toEqual(["markdown"]);
	});
});
