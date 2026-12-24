import { describe, expect, it } from "vitest";
import { detectComposerTrigger, filterSlashCommands, parseSlashInvocation } from "./composer-triggers";

const COMMANDS = [
	{ name: "help", order: 10 },
	{ name: "new", order: 20 },
	{ name: "rename", order: 30 },
	{ name: "model", order: 40 },
	{ name: "thinking", order: 50 },
	{ name: "permission", order: 60 },
	{ name: "copy", order: 70 },
];

describe("composer triggers", () => {
	it("detects slash commands only while the whole input is a single /query token", () => {
		expect(detectComposerTrigger("/", 1)).toEqual({ kind: "slash", start: 0, end: 1, query: "" });
		expect(detectComposerTrigger("/he", 3)).toEqual({ kind: "slash", start: 0, end: 3, query: "he" });
		expect(detectComposerTrigger("/help me", 8)).toBeNull();
		expect(detectComposerTrigger("hello /he", 9)).toBeNull();
		expect(detectComposerTrigger("/he", 2)).toBeNull();
	});

	it("detects @ mentions with word boundaries and stops at whitespace", () => {
		expect(detectComposerTrigger("请 @sr", 5)).toEqual({ kind: "at", start: 2, end: 5, query: "sr" });
		expect(detectComposerTrigger("@", 1)).toEqual({ kind: "at", start: 0, end: 1, query: "" });
		expect(detectComposerTrigger("mail a@b", 8)).toBeNull();
		expect(detectComposerTrigger("@src/app.ts", 11)).toEqual({
			kind: "at",
			start: 0,
			end: 11,
			query: "src/app.ts",
		});
		expect(detectComposerTrigger("@src app", 8)).toBeNull();
		expect(detectComposerTrigger("@@src", 5)).toBeNull();
		expect(detectComposerTrigger("请看 @文件", 6)).toEqual({ kind: "at", start: 3, end: 6, query: "文件" });
	});

	it("parses slash invocation with arguments and rejects ordinary prose", () => {
		expect(parseSlashInvocation("/rename 新标题")).toEqual({
			name: "rename",
			args: "新标题",
			raw: "/rename 新标题",
		});
		expect(parseSlashInvocation("/model")).toEqual({ name: "model", args: "", raw: "/model" });
		expect(parseSlashInvocation("hello /model")).toBeNull();
		expect(parseSlashInvocation("/model gpt 4")).toEqual({ name: "model", args: "gpt 4", raw: "/model gpt 4" });
	});

	it("filters commands by prefix, segment, includes and subsequence while preserving order for empty query", () => {
		expect(filterSlashCommands(COMMANDS, "").map((c) => c.name)).toEqual(COMMANDS.map((c) => c.name));
		expect(filterSlashCommands(COMMANDS, "he").map((c) => c.name)).toEqual(["help"]);
		expect(filterSlashCommands(COMMANDS, "mod").map((c) => c.name)).toEqual(["model"]);
		expect(filterSlashCommands(COMMANDS, "hi").map((c) => c.name)).toEqual(["thinking"]);
		expect(filterSlashCommands(COMMANDS, "zzz")).toEqual([]);
	});
});
