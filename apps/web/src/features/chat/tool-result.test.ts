import { describe, expect, it } from "vitest";
import {
	detectResultView,
	nonZeroExitCodeOfToolResult,
	looksLikeUnifiedDiff,
	parseFileList,
	parseGrepOutput,
	parseUnifiedDiff,
	splitDisplayLines,
	tableFromJson,
	windowLines,
} from "./tool-result";

describe("tool result detection", () => {
	it("renders bash output as terminal, and error results as plain text", () => {
		expect(detectResultView({ name: "bash", args: { command: "ls" } }, "a\nb\n", false)).toEqual({ kind: "terminal", text: "a\nb\n" });
		expect(detectResultView({ name: "bg_task", args: { action: "output" } }, "log line", false).kind).toBe("terminal");
		expect(detectResultView({ name: "bash", args: { command: "ls" } }, "boom", true)).toEqual({ kind: "text", text: "boom" });
	});

	it("renders read output as syntax-highlightable code starting at the requested line offset", () => {
		const view = detectResultView({ name: "read", args: { path: "a.ts", offset: 10 } }, "line a\nline b\n", false, "typescript");
		expect(view).toEqual({ kind: "code", lines: ["line a", "line b"], startLine: 10, language: "typescript" });
		const defaultStart = detectResultView({ name: "read", args: { path: "a.ts" } }, "x", false, null);
		expect(defaultStart).toMatchObject({ kind: "code", startLine: 1 });
	});

	it("parses grep output into file groups with line numbers and notices", () => {
		const text = [
			"apps/a.ts:12: const x = MarkdownBody();",
			"apps/a.ts:30: export { MarkdownBody };",
			"apps/b.ts:7: import { MarkdownBody } from './a';",
			"",
			"[100 matches limit reached. 50KB output limit reached]",
		].join("\n");
		const parsed = parseGrepOutput(text);
		expect(parsed).toEqual({
			groups: [
				{ path: "apps/a.ts", matches: [{ line: 12, text: "const x = MarkdownBody();" }, { line: 30, text: "export { MarkdownBody };" }] },
				{ path: "apps/b.ts", matches: [{ line: 7, text: "import { MarkdownBody } from './a';" }] },
			],
			notes: ["100 matches limit reached. 50KB output limit reached"],
		});
		expect(parseGrepOutput('No matches for "zzz".')).toBeNull();
		expect(detectResultView({ name: "grep", args: { pattern: "x" } }, 'No matches for "x".', false)).toEqual({
			kind: "text",
			text: 'No matches for "x".',
		});
		const grepView = detectResultView({ name: "grep", args: { pattern: "x" } }, text, false);
		expect(grepView.kind).toBe("grep");
	});

	it("handles Windows drive letters in grep paths", () => {
		const parsed = parseGrepOutput("D:\\app\\src\\a.ts:42: hello: world");
		expect(parsed?.groups[0]).toEqual({ path: "D:\\app\\src\\a.ts", matches: [{ line: 42, text: "hello: world" }] });
	});

	it("parses find output into clickable file paths and falls back on no matches", () => {
		expect(parseFileList("apps/a.ts\napps/b.ts\n\n[1000 results limit reached]")).toEqual({
			paths: ["apps/a.ts", "apps/b.ts"],
			notes: ["1000 results limit reached"],
		});
		expect(parseFileList('No files matched "*.zzz".')).toBeNull();
		expect(detectResultView({ name: "find", args: { pattern: "*.ts" } }, "apps/a.ts\napps/b.ts", false).kind).toBe("files");
	});

	it("detects and parses unified diffs", () => {
		const diff = [
			"diff --git a/a.ts b/a.ts",
			"index 111..222 100644",
			"--- a/a.ts",
			"+++ b/a.ts",
			"@@ -1,3 +1,3 @@",
			" const a = 1;",
			"-const b = 2;",
			"+const b = 42;",
			" const c = 3;",
		].join("\n");
		expect(looksLikeUnifiedDiff(diff)).toBe(true);
		const lines = parseUnifiedDiff(diff);
		expect(lines.map((l) => l.kind)).toEqual(["meta", "meta", "meta", "meta", "hunk", "same", "del", "add", "same"]);
		expect(lines[6]).toEqual({ kind: "del", text: "const b = 2;" });
		expect(lines[7]).toEqual({ kind: "add", text: "const b = 42;" });
		expect(detectResultView({ name: "bash", args: {} }, diff, false).kind).toBe("diff");
		expect(looksLikeUnifiedDiff("+1\n-1\n")).toBe(false);
		expect(looksLikeUnifiedDiff("normal output")).toBe(false);
	});

	it("pretty-prints JSON objects and turns arrays of objects into tables", () => {
		const jsonView = detectResultView({ name: "mcp_tool", args: {} }, '{"ok":true,"count":2}', false);
		expect(jsonView).toEqual({ kind: "json", pretty: '{\n  "ok": true,\n  "count": 2\n}' });

		const table = detectResultView(
			{ name: "mcp_tool", args: {} },
			JSON.stringify([
				{ id: 1, name: "alpha", active: true },
				{ id: 2, name: "beta", meta: { x: 1 } },
			]),
			false,
		);
		expect(table).toEqual({
			kind: "table",
			columns: ["id", "name", "active", "meta"],
			rows: [
				["1", "alpha", "true", ""],
				["2", "beta", "", '{"x":1}'],
			],
		});
		expect(tableFromJson([])).toBeNull();
		expect(tableFromJson([1, 2, 3])).toBeNull();
		expect(tableFromJson([{ a: 1 }, { a: 2, b: 3 }])?.columns).toEqual(["a", "b"]);
		expect(detectResultView({ name: "fetch", args: {} }, "plain markdown", false)).toEqual({ kind: "text", text: "plain markdown" });
	});
});

describe("line windowing", () => {
	it("splits display lines and ignores a single trailing newline", () => {
		expect(splitDisplayLines("a\r\nb\r\n")).toEqual(["a", "b"]);
		expect(splitDisplayLines("a\n\n")).toEqual(["a", ""]);
		expect(splitDisplayLines("")).toEqual([]);
	});

	it("returns head / tail windows with omission counts", () => {
		const lines = Array.from({ length: 20 }, (_, i) => `L${i + 1}`);
		expect(windowLines(lines, "full", 5)).toEqual({ lines, omittedBefore: 0, omittedAfter: 0 });
		expect(windowLines(lines, "head", 5)).toEqual({ lines: ["L1", "L2", "L3", "L4", "L5"], omittedBefore: 0, omittedAfter: 15 });
		expect(windowLines(lines, "tail", 5)).toEqual({ lines: ["L16", "L17", "L18", "L19", "L20"], omittedBefore: 15, omittedAfter: 0 });
		expect(windowLines(lines.slice(0, 3), "head", 5)).toEqual({ lines: ["L1", "L2", "L3"], omittedBefore: 0, omittedAfter: 0 });
	});
});

const bashRes = (text: string, isError = true) => ({ isError, content: [{ type: "text" as const, text }] });

describe("nonZeroExitCodeOfToolResult", () => {
	it("extracts non-zero exit code from bash output ending with (exit code N)", () => {
		expect(nonZeroExitCodeOfToolResult("bash", bashRes("match line\n(exit code 1)"))).toBe(1);
		expect(nonZeroExitCodeOfToolResult("bash", bashRes("(exit code 127)"))).toBe(127);
	});
	it("returns null for timeouts, aborts, zero exit, non-bash or non-error results", () => {
		expect(nonZeroExitCodeOfToolResult("bash", bashRes("partial\n[timed out]\n(exit code 1)"))).toBeNull();
		expect(nonZeroExitCodeOfToolResult("bash", bashRes("[aborted]"))).toBeNull();
		expect(nonZeroExitCodeOfToolResult("bash", bashRes("ok\n(exit code 0)", false))).toBeNull();
		expect(nonZeroExitCodeOfToolResult("grep", bashRes("bad args\n(exit code 2)"))).toBeNull();
		expect(nonZeroExitCodeOfToolResult("bash", bashRes("command failed without code footer"))).toBeNull();
		expect(nonZeroExitCodeOfToolResult("bash", undefined)).toBeNull();
	});
});
