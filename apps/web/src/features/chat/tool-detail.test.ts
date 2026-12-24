import { describe, expect, it } from "vitest";
import {
	acpTaskIdOfToolCall,
	codemodeCodeOfToolCall,
	commandOfToolCall,
	diffLines,
	editTextsOfToolCall,
	previewableToolPath,
	toolArgChips,
	writeContentOfToolCall,
} from "./tool-detail";

describe("tool detail helpers", () => {
	it("extracts shell commands for bash and bg_task start only", () => {
		expect(commandOfToolCall({ name: "bash", args: { command: "  npm test  ", cwd: "apps/web" } })).toBe("npm test");
		expect(commandOfToolCall({ name: "bg_task", args: { action: "start", command: "npm run dev" } })).toBe("npm run dev");
		expect(commandOfToolCall({ name: "bg_task", args: { action: "output", taskId: "t1" } })).toBeNull();
		expect(commandOfToolCall({ name: "read", args: { command: "rm -rf /" } })).toBeNull();
		expect(commandOfToolCall({ name: "bash", args: { command: "   " } })).toBeNull();
		expect(commandOfToolCall({ name: "bash" })).toBeNull();
	});

	it("finds previewable file paths for read/write/edit but not for grep/find directories", () => {
		expect(previewableToolPath({ name: "read", args: { path: "apps/web/src/App.tsx", offset: 10 } })).toBe("apps/web/src/App.tsx");
		expect(previewableToolPath({ name: "write", args: { path: "a.ts", content: "x" } })).toBe("a.ts");
		expect(previewableToolPath({ name: "edit", args: { path: " a.ts ", oldText: "a", newText: "b" } })).toBe("a.ts");
		expect(previewableToolPath({ name: "grep", args: { pattern: "x", path: "src" } })).toBeNull();
		expect(previewableToolPath({ name: "read", args: { path: "  " } })).toBeNull();
		expect(previewableToolPath({ name: "bash", args: { command: "cat a.ts" } })).toBeNull();
	});

	it("extracts edit snippets and write content only for the matching tools", () => {
		expect(editTextsOfToolCall({ name: "edit", args: { path: "a.ts", oldText: "old", newText: "new" } })).toEqual({
			oldText: "old",
			newText: "new",
		});
		expect(editTextsOfToolCall({ name: "edit", args: { path: "a.ts", oldText: "old" } })).toBeNull();
		expect(editTextsOfToolCall({ name: "write", args: { oldText: "old", newText: "new" } })).toBeNull();
		expect(writeContentOfToolCall({ name: "write", args: { content: "" } })).toBe("");
		expect(writeContentOfToolCall({ name: "write", args: { content: "hello" } })).toBe("hello");
		expect(writeContentOfToolCall({ name: "edit", args: { content: "hello" } })).toBeNull();
	});

	it("extracts codemode script source only for the codemode tool", () => {
		expect(codemodeCodeOfToolCall({ name: "codemode", args: { code: "return 1" } })).toBe("return 1");
		expect(codemodeCodeOfToolCall({ name: "codemode", args: {} })).toBeNull();
		expect(codemodeCodeOfToolCall({ name: "write", args: { code: "return 1" } })).toBeNull();
		expect(codemodeCodeOfToolCall({ name: "codemode", args: { code: "" } })).toBe("");
	});

	it("extracts ACP task ids for acp_start and acp_wait details", () => {
		expect(
			acpTaskIdOfToolCall(
				{ name: "acp_start", args: { agent: "claude", prompt: "hi" } },
				JSON.stringify({ task: { id: "task_abc123", status: "running" } }),
			),
		).toBe("task_abc123");
		expect(acpTaskIdOfToolCall({ name: "acp_wait", args: { taskId: " task_wait1 ", timeoutSec: 10 } })).toBe("task_wait1");
		expect(acpTaskIdOfToolCall({ name: "mcp__app-acp__acp_start", args: {} }, '{"task":{"id":"task_legacy"}}')).toBe("task_legacy");
		expect(acpTaskIdOfToolCall({ name: "acp_start", args: {} }, '{"task":{"id":"task_trun')).toBe("task_trun");
		expect(acpTaskIdOfToolCall({ name: "acp_status", args: { taskId: "task_other" } })).toBeNull();
		expect(acpTaskIdOfToolCall({ name: "acp_start", args: { agent: "claude" } })).toBeNull();
		expect(acpTaskIdOfToolCall({ name: "bash", args: { command: "ls" } }, '{"task":{"id":"task_x"}}')).toBeNull();
	});

	it("collects compact extra argument chips", () => {
		expect(
			toolArgChips({ name: "bash", args: { command: "ls", cwd: "apps", timeoutMs: 5000 } }),
		).toEqual(["cwd: apps", "timeout: 5000ms"]);
		expect(
			toolArgChips({ name: "bg_task", args: { action: "start", name: "dev server", command: "npm run dev" } }),
		).toEqual(["action: start", "name: dev server"]);
		expect(toolArgChips({ name: "read", args: { path: "a.ts", offset: 10, limit: 20 } })).toEqual(["offset: 10", "limit: 20"]);
		expect(toolArgChips({ name: "read", args: { path: "a.ts" } })).toEqual([]);
	});

	it("diffs edited snippets with unchanged, removed and added lines", () => {
		const diff = diffLines("line1\nold\nline3\n", "line1\nnew\nline3\n");
		expect(diff).toEqual([
			{ kind: "same", text: "line1" },
			{ kind: "del", text: "old" },
			{ kind: "add", text: "new" },
			{ kind: "same", text: "line3" },
		]);
		expect(diffLines("same", "same")).toEqual([{ kind: "same", text: "same" }]);
		expect(diffLines("", "a\nb")).toEqual([
			{ kind: "add", text: "a" },
			{ kind: "add", text: "b" },
		]);
		expect(diffLines("a\nb", "")).toEqual([
			{ kind: "del", text: "a" },
			{ kind: "del", text: "b" },
		]);
		expect(diffLines("", "")).toEqual([]);
	});

	it("handles CRLF input and falls back to block diff for very large snippets", () => {
		expect(diffLines("a\r\nb\r\n", "a\r\nc\r\n")).toEqual([
			{ kind: "same", text: "a" },
			{ kind: "del", text: "b" },
			{ kind: "add", text: "c" },
		]);
		const bigOld = Array.from({ length: 401 }, (_, i) => `old-${i}`).join("\n");
		const bigNew = Array.from({ length: 401 }, (_, i) => `new-${i}`).join("\n");
		const diff = diffLines(bigOld, bigNew);
		expect(diff).toHaveLength(802);
		expect(diff.slice(0, 401).every((line) => line.kind === "del")).toBe(true);
		expect(diff.slice(401).every((line) => line.kind === "add")).toBe(true);
	});
});
