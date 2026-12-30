import { describe, expect, it } from "vitest";
import {
	agentProvider,
	agentTone,
	buildTimeline,
	eventLabel,
	firstLine,
	formatDuration,
	formatRelativeTime,
	listResultText,
	normalizePlan,
	safeJson,
	statusLabel,
	statusTone,
	taskDuration,
	toolLocationsText,
	toolOutputText,
	usageSummary,
} from "./acp-format";
import type { AcpTaskEvent, AcpToolCallRecord } from "./types";

describe("ACP viewer formatting helpers", () => {
	it("maps statuses and agents to display metadata", () => {
		expect(statusLabel("running")).toBe("运行中");
		expect(statusLabel("custom")).toBe("custom");
		expect(statusTone("done")).toBe("green");
		expect(statusTone("error")).toBe("red");
		expect(agentTone("claude")).toBe("amber");
		expect(agentTone("codex")).toBe("green");
		expect(agentTone("agy")).toBe("blue");
		expect(agentTone("unknown-profile-x")).toBe(agentTone("unknown-profile-x"));
	});

	it("resolves the vendor logo for an agent profile id", () => {
		expect(agentProvider("claude")).toBe("claude");
		expect(agentProvider("claude-code")).toBe("claude");
		expect(agentProvider("codex")).toBe("openai");
		expect(agentProvider("CODEX-ACP")).toBe("openai");
		expect(agentProvider("agy")).toBe("google");
		expect(agentProvider("antigravity")).toBe("google");
		expect(agentProvider("kimi")).toBe("kimi");
		expect(agentProvider("opencode")).toBe("opencode");
		expect(agentProvider("dsh")).toBe("generic");
		expect(agentProvider("")).toBe("generic");
		expect(agentProvider(undefined)).toBe("generic");
	});

	it("formats durations, relative times and task durations", () => {
		expect(formatDuration(420)).toBe("<1 秒");
		expect(formatDuration(1234)).toBe("1.2 秒");
		expect(formatDuration(12_300)).toBe("12 秒");
		expect(formatDuration(65_000)).toBe("1 分 5 秒");
		expect(formatDuration(3_660_000)).toBe("1 小时 1 分");
		expect(formatDuration(Number.NaN)).toBe("—");
		expect(formatRelativeTime(1000, 5000)).toBe("刚刚");
		expect(formatRelativeTime(1000, 16_000)).toBe("15 秒前");
		expect(formatRelativeTime(1000, 121_000)).toBe("2 分钟前");
		expect(formatRelativeTime(1000, 3_601_000)).toBe("1 小时前");
		expect(taskDuration({ status: "done", createdAt: 1000, startedAt: 1500, finishedAt: 4000 })).toBe("2.5 秒");
		expect(taskDuration({ status: "queued", createdAt: 1000 }, 5000)).toBe("—");
	});

	it("serializes JSON safely and truncates long text", () => {
		expect(safeJson({ a: 1 })).toBe('{\n  "a": 1\n}');
		expect(safeJson("abcdefghij", 10)).toContain('"abcdefgh');
		expect(safeJson("abcdefghij", 10)).toContain("已截断");
		expect(safeJson(undefined)).toBe("");
		const loop: Record<string, unknown> = {};
		loop.self = loop;
		expect(safeJson(loop)).toContain("object");
	});

	it("extracts readable tool output from nested content blocks and diffs", () => {
		const record: AcpToolCallRecord = {
			toolCallId: "call_1",
			title: "Read file",
			content: [{ type: "content", content: { type: "text", text: "hello tool" } }],
			rawOutput: "ignored duplicate",
		};
		expect(toolOutputText(record)).toBe("hello tool");

		const diffRecord: AcpToolCallRecord = {
			toolCallId: "call_2",
			title: "Edit",
			content: [{ type: "diff", path: "a.ts", oldText: "old", newText: "new\nline" }, { type: "text", text: "done" }],
		};
		expect(toolOutputText(diffRecord)).toBe("a.ts\n- old\n+ new\n+ line\n\ndone");
		expect(toolOutputText({ toolCallId: "call_3", title: "Run", rawOutput: { stdout: "ok", exitCode: 0 } })).toContain('"stdout": "ok"');
		expect(toolOutputText({ toolCallId: "call_4", title: "Run", rawOutput: "plain" })).toBe("plain");
		expect(toolOutputText({ toolCallId: "call_5", title: "Empty" })).toBe("");
	});

	it("formats tool locations as a compact list", () => {
		expect(
			toolLocationsText({
				toolCallId: "call_1",
				title: "Read",
				locations: [{ path: "D:/a.ts", line: 12 }, { file: "D:/b.ts" }, "D:/c.ts", { nope: true }],
			}),
		).toBe("D:/a.ts:12\nD:/b.ts\nD:/c.ts");
		expect(toolLocationsText({ toolCallId: "call_1", title: "Read", locations: { path: "x" } })).toContain('"path": "x"');
	});

	it("summarizes plan entries and usage payloads", () => {
		expect(normalizePlan([{ content: "Step 1", status: "in_progress", priority: "high" }, { title: "Step 2" }, { nope: 1 }])).toEqual([
			{ content: "Step 1", status: "in_progress", priority: "high" },
			{ content: "Step 2" },
		]);
		expect(normalizePlan({ not: "an array" })).toBeNull();
		expect(normalizePlan([])).toBeNull();
		expect(usageSummary({ used: 20352, size: 272000, cost: { amount: 0.337573, currency: "USD" } })).toBe("20,352 / 272,000 tokens · USD 0.3376");
		expect(usageSummary({ inputTokens: 10, outputTokens: 20 })).toBe("in 10 · out 20 tokens");
		expect(usageSummary({ total_tokens: 42 })).toBe("42 tokens");
		expect(usageSummary("nope")).toBeNull();
	});

	it("merges consecutive chunks and tool updates into a readable timeline", () => {
		const events: AcpTaskEvent[] = [
			{ seq: 4, at: 40, kind: "agent_message_chunk", text: "你" },
			{ seq: 5, at: 50, kind: "agent_message_chunk", text: "好" },
			{ seq: 6, at: 60, kind: "tool_call", toolCallId: "c1", title: "Read file", status: "pending" },
			{ seq: 7, at: 70, kind: "tool_call_update", toolCallId: "c1", title: "Read file", status: "completed" },
			{ seq: 8, at: 80, kind: "agent_thought_chunk", text: "hmm" },
			{ seq: 9, at: 90, kind: "agent_message_chunk", text: "done" },
			{ seq: 10, at: 100, kind: "usage_update", raw: { used: 10, size: 100 } },
		];
		const timeline = buildTimeline(events);
		expect(timeline).toHaveLength(5);
		expect(timeline[0]).toMatchObject({ type: "chunk", role: "assistant", text: "你好", firstSeq: 4, lastSeq: 5, count: 2 });
		expect(timeline[1]).toMatchObject({ type: "tool", toolCallId: "c1", title: "Read file", status: "completed", firstSeq: 6, lastSeq: 7 });
		expect((timeline[1] as { updates: unknown[] }).updates).toHaveLength(2);
		expect(timeline[2]).toMatchObject({ type: "chunk", role: "thought", text: "hmm" });
		expect(timeline[3]).toMatchObject({ type: "chunk", role: "assistant", text: "done" });
		expect(timeline[4]).toMatchObject({ type: "event", event: { kind: "usage_update" } });
	});

	it("keeps chunk events without text and unknown events as raw events", () => {
		const timeline = buildTimeline([
			{ seq: 1, at: 1, kind: "agent_message_chunk", raw: { sessionUpdate: "agent_message_chunk", content: { type: "image" } } },
			{ seq: 2, at: 2, kind: "future_vendor_update", raw: { x: 1 } },
		]);
		expect(timeline).toHaveLength(2);
		expect(timeline[0]).toMatchObject({ type: "event" });
		expect(timeline[1]).toMatchObject({ type: "event" });
		expect(eventLabel("future_vendor_update")).toBe("future_vendor_update");
		expect(eventLabel("task_finished")).toBe("任务完成");
	});

	it("derives list fallbacks and first lines", () => {
		expect(listResultText({ status: "running", resultPreview: "" })).toBe("正在执行…");
		expect(listResultText({ status: "queued", resultPreview: "" })).toBe("等待调度…");
		expect(listResultText({ status: "done", resultPreview: "ok" })).toBe("ok");
		expect(listResultText({ status: "error", error: "boom", resultPreview: "" })).toBe("boom");
		expect(firstLine("  first line \nsecond line", 20)).toBe("first line");
		expect(firstLine("x".repeat(30), 10)).toBe("xxxxxxxxxx…");
		expect(firstLine("")).toBe("");
	});
});
