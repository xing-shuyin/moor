import { describe, expect, it } from "vitest";
import type { ChatMessage } from "@app/protocol";
import { foldQuiet, plainTextOfMessage, summarizeFold, type MessageEntryRef } from "./quiet";

const entry = (id: string, message: ChatMessage): MessageEntryRef => ({ id, message });

const user = (id: string, text: string) => entry(id, { role: "user", content: text, timestamp: 1 });
const assistant = (id: string, content: any[], extra: Partial<Extract<ChatMessage, { role: "assistant" }>> = {}) =>
	entry(id, { role: "assistant", content, stopReason: "stop", timestamp: 2, ...extra });
const toolResult = (id: string, callId: string, toolName: string, text: string) =>
	entry(id, { role: "tool_result", callId, toolName, content: [{ type: "text", text }], isError: false, timestamp: 3 });

describe("quiet mode folding", () => {
	it("keeps the user message and only the final text reply of each turn", () => {
		const entries: MessageEntryRef[] = [
			user("u1", "check files"),
			assistant("a1", [{ type: "thinking", thinking: "hmm" }, { type: "tool_call", callId: "c1", name: "ls", args: {} }], { stopReason: "tool_use" }),
			toolResult("t1", "c1", "ls", "a.txt\nb.txt"),
			assistant("a2", [{ type: "text", text: "There are two files." }]),
		];
		const items = foldQuiet(entries);
		expect(items).toHaveLength(3);
		expect(items[0]).toMatchObject({ kind: "entry", entry: { id: "u1" } });
		expect(items[1]!.kind).toBe("fold");
		if (items[1]!.kind === "fold") {
			expect(items[1]!.entries.map((e) => e.id)).toEqual(["a1", "t1"]);
			const summary = summarizeFold(items[1]!.entries);
			expect(summary).toMatchObject({ total: 2, thinking: 1, tools: 1, results: 1, actions: ["ls"] });
		}
		expect(items[2]).toMatchObject({ kind: "entry", entry: { id: "a2" } });
	});

	it("does not fold text-only replies or error messages", () => {
		const entries: MessageEntryRef[] = [
			user("u1", "hi"),
			assistant("a1", [{ type: "text", text: "hello" }]),
			user("u2", "again"),
			assistant("a2", [], { stopReason: "error", errorMessage: "gateway down" }),
		];
		const items = foldQuiet(entries);
		expect(items.every((item) => item.kind === "entry")).toBe(true);
		expect(items.map((item) => (item.kind === "entry" ? item.entry.id : ""))).toEqual(["u1", "a1", "u2", "a2"]);
	});

	it("merges trailing internal activity into the fold row before the final reply", () => {
		const entries: MessageEntryRef[] = [
			user("u1", "do it"),
			assistant("a1", [{ type: "tool_call", callId: "c1", name: "read", args: {} }], { stopReason: "tool_use" }),
			toolResult("t1", "c1", "read", "content"),
			assistant("a2", [{ type: "text", text: "done" }]),
			assistant("a3", [{ type: "thinking", thinking: "late thought" }, { type: "tool_call", callId: "c2", name: "grep", args: {} }], { stopReason: "tool_use" }),
			toolResult("t2", "c2", "grep", "no matches"),
		];
		const items = foldQuiet(entries);
		expect(items.map((item) => item.kind)).toEqual(["entry", "fold", "entry"]);
		if (items[1]!.kind === "fold") {
			expect(items[1]!.entries.map((e) => e.id)).toEqual(["a1", "t1", "a3", "t2"]);
		}
	});

	it("places a fold row right after the user message when the turn only has reply + trailing activity", () => {
		const entries: MessageEntryRef[] = [
			user("u1", "go"),
			assistant("a1", [{ type: "text", text: "answer" }]),
			toolResult("t1", "c1", "bash", "output"),
		];
		const items = foldQuiet(entries);
		expect(items.map((item) => item.kind)).toEqual(["entry", "fold", "entry"]);
		if (items[1]!.kind === "fold") expect(items[1]!.entries.map((e) => e.id)).toEqual(["t1"]);
		if (items[2]!.kind === "entry") expect(items[2]!.entry.id).toBe("a1");
	});

	it("folds multiple turns independently", () => {
		const entries: MessageEntryRef[] = [
			user("u1", "t1"),
			assistant("a1", [{ type: "tool_call", callId: "c1", name: "ls", args: {} }], { stopReason: "tool_use" }),
			assistant("a2", [{ type: "text", text: "r1" }]),
			user("u2", "t2"),
			assistant("a3", [{ type: "text", text: "r2" }]),
		];
		const items = foldQuiet(entries);
		expect(items.map((item) => item.kind)).toEqual(["entry", "fold", "entry", "entry", "entry"]);
		expect(plainTextOfMessage(entries[4]!.message)).toBe("r2");
	});
});
