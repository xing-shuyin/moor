import { mkdtemp, mkdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { cleanImportedUserText, ImportedMessages, toChatMessages } from "./messages.js";
import { parseConversationMarkdown, parseExportedTranscript, parseNeutralJsonl } from "./neutral.js";
import { opencodeImportSource } from "./sources/opencode.js";
import { piImportSource, UnsupportedPiSessionError } from "./sources/pi.js";
import type { ImportSessionMeta, UiMessage } from "./types.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

describe("neutral transcript parsing", () => {
	it("parses neutral JSONL and skips corrupt lines / unknown roles", () => {
		const text = [
			JSON.stringify({ role: "user", text: "hello", timestamp: 1000 }),
			"{not json",
			JSON.stringify({ role: "toolResult", text: "out", toolCallId: "c1", isError: true }),
			JSON.stringify({ role: "alien", text: "ignored" }),
			JSON.stringify({ role: "assistant", text: "  " }),
			JSON.stringify({ role: "assistant", text: "hi", timestamp: 2000 }),
		].join("\n");
		const messages = parseNeutralJsonl(text);
		expect(messages.map((m) => m.role)).toEqual(["user", "toolResult", "assistant"]);
		expect(messages[0]?.timestamp).toBe(1000);
		expect(messages[1]).toMatchObject({ toolCallId: "c1", isError: true });
	});

	it("parses Markdown exports and ignores headings inside fenced code blocks", () => {
		const text = [
			"# My title",
			"",
			"> Engine: pi · Messages: 2",
			"",
			"## 用户",
			"",
			"hello",
			"",
			"```",
			"## not a heading",
			"```",
			"",
			"## 助手 (失败)",
			"",
			"world",
		].join("\n");
		const messages = parseConversationMarkdown(text);
		expect(messages).toHaveLength(2);
		expect(messages[0]).toMatchObject({ role: "user", content: [{ type: "text", text: "hello\n\n```\n## not a heading\n```" }] });
		expect(messages[1]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "world" }] });
		// Unknown role headings stay as assistant content with the heading preserved.
		const unknown = parseConversationMarkdown("## 自定义\n\nbody");
		expect(unknown[0]).toMatchObject({ role: "assistant", content: [{ type: "text", text: "## 自定义\n\nbody" }] });
	});

	it("detects Markdown vs neutral JSONL from the first line", () => {
		expect(parseExportedTranscript("# Title\n\n## User\n\nhi")).toHaveLength(1);
		expect(parseExportedTranscript('{"role":"user","text":"hi"}')).toHaveLength(1);
		expect(parseExportedTranscript("garbage only")).toEqual([]);
	});
});

describe("conversion to app ChatMessage", () => {
	it("maps user / assistant / tool calls and resolves tool names for tool results", () => {
		const raw: UiMessage[] = [
			{ id: "1", role: "user", content: [{ type: "text", text: "fix it" }], timestamp: 10 },
			{
				id: "2",
				role: "assistant",
				timestamp: 20,
				content: [
					{ type: "thinking", thinking: "plan" },
					{ type: "text", text: "reading" },
					{ type: "toolCall", id: "call-1", name: "read_file", argumentsText: '{"path":"a.ts"}' },
					{ type: "toolCall", id: "call-2", name: "shell", argumentsText: "not json" },
				],
			},
			{ id: "3", role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "contents" }], isError: false, timestamp: 30 },
			{ id: "4", role: "system", content: [{ type: "text", text: "ignored" }] },
		];
		const out = toChatMessages(raw);
		expect(out).toHaveLength(3);
		expect(out[0]).toEqual({ role: "user", content: "fix it", timestamp: 10 });
		expect(out[1]).toMatchObject({
			role: "assistant",
			stopReason: "tool_use",
			timestamp: 20,
			content: [
				{ type: "thinking", thinking: "plan" },
				{ type: "text", text: "reading" },
				{ type: "tool_call", callId: "call-1", name: "read_file", args: { path: "a.ts" } },
				{ type: "tool_call", callId: "call-2", name: "shell", args: { raw: "not json" } },
			],
		});
		expect(out[2]).toEqual({
			role: "tool_result",
			callId: "call-1",
			toolName: "read_file",
			content: [{ type: "text", text: "contents" }],
			isError: false,
			timestamp: 30,
		});
	});

	it("marks plain assistant messages as stop and drops empty content", () => {
		const out = toChatMessages([
			{ id: "1", role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 5 },
			{ id: "2", role: "assistant", content: [] },
		]);
		expect(out).toEqual([
			{ role: "assistant", content: [{ type: "text", text: "done" }], stopReason: "stop", timestamp: 5 },
		]);
	});

	it("truncates long tool output and skips tool results without a call id", () => {
		const messages = new ImportedMessages("t");
		messages.toolResult("c1", "x".repeat(5000), false, 1);
		messages.toolResult("", "orphan", false, 2);
		const out = messages.toArray();
		expect(out).toHaveLength(1);
		const block = out[0]?.content[0];
		expect(block).toMatchObject({ type: "text", truncated: true });
		expect((block as { text: string }).text.length).toBe(4001);
	});

	it("cleans injected prompt blocks out of user text", () => {
		expect(cleanImportedUserText("<system-reminder>noise</system-reminder>")).toBe("");
		expect(cleanImportedUserText("────────── Inline Markers ──────────\ncontext\n──────────\nreal question")).toBe("real question");
		expect(cleanImportedUserText("[Skill: x]\nbody\n[User Prompt]\nactual ask")).toBe("actual ask");
	});
});

describe("pi import source", () => {
	async function withPiDir(files: Record<string, string>, run: (root: string) => Promise<void>): Promise<void> {
		const dir = await makeTempDir("app-import-pi-");
		const previous = process.env.PI_CODING_AGENT_SESSION_DIR;
		process.env.PI_CODING_AGENT_SESSION_DIR = dir;
		try {
			for (const [name, content] of Object.entries(files)) {
				const file = join(dir, name);
				await mkdir(join(file, ".."), { recursive: true });
				await writeFile(file, content, "utf8");
			}
			await run(dir);
		} finally {
			if (previous === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
			else process.env.PI_CODING_AGENT_SESSION_DIR = previous;
		}
	}

	it("lists and reads a schema v3 session, tolerating a corrupt tail line", async () => {
		const records = [
			JSON.stringify({ type: "session", version: 3, id: "sess-1", cwd: "/work/demo", timestamp: "2026-12-01T10:00:00.000Z" }),
			JSON.stringify({
				type: "message",
				timestamp: "2026-12-01T10:00:01.000Z",
				message: { role: "user", content: [{ type: "text", text: "first question" }] },
			}),
			JSON.stringify({
				type: "message",
				timestamp: "2026-12-01T10:00:02.000Z",
				message: {
					role: "assistant",
					content: [
						{ type: "text", text: "calling tool" },
						{ type: "tool_call", callId: "call-9", name: "read_file", args: { path: "a.ts" } },
					],
				},
			}),
			JSON.stringify({
				type: "message",
				timestamp: "2026-12-01T10:00:03.000Z",
				message: { role: "toolResult", toolCallId: "call-9", content: [{ type: "text", text: "file body" }], isError: false },
			}),
			'{"type":"message","timestamp":"2026-12-01T10:00:04.000Z","message":{"role":"user"', // truncated tail
		];
		await withPiDir({ "proj/2026-12-01_sess-1.jsonl": records.join("\n") }, async () => {
			const listed = await piImportSource.list(10);
			expect(listed).toHaveLength(1);
			expect(listed[0]).toMatchObject({ engine: "pi", externalId: "sess-1", cwd: "/work/demo", title: "first question" });
			const imported = await piImportSource.read(listed[0]!);
			const chat = toChatMessages(imported);
			expect(chat.map((m) => m.role)).toEqual(["user", "assistant", "tool_result"]);
			expect(chat[1]).toMatchObject({
				stopReason: "tool_use",
				content: [
					{ type: "text", text: "calling tool" },
					{ type: "tool_call", callId: "call-9", name: "read_file", args: { path: "a.ts" } },
				],
			});
			expect(chat[2]).toMatchObject({ toolName: "read_file", content: [{ type: "text", text: "file body" }] });
		});
	});

	it("orders candidates by file mtime and skips temp-directory / drive-root scratch sessions", async () => {
		const session = (id: string, cwd: string, text: string) =>
			[
				JSON.stringify({ type: "session", version: 3, id, cwd }),
				JSON.stringify({ type: "message", timestamp: "2026-12-01T10:00:01.000Z", message: { role: "user", content: [{ type: "text", text }] } }),
			].join("\n");
		await withPiDir(
			{
				// Lexically larger paths hold the older real session, so path sorting would invert the order.
				"z-real/2026-12-01_old.jsonl": session("old", "/work/real", "old question"),
				"a-real/2026-12-02_new.jsonl": session("new", "/work/real", "new question"),
				"b-junk-temp/2026-12-03_hi.jsonl": session("temp-hi", join(tmpdir(), "scratch-proj"), "hi"),
				"c-junk-root/2026-12-04_hi.jsonl": session("root-hi", "/", "hi"),
			},
			async (dir) => {
				const now = Date.now() / 1000;
				await utimes(join(dir, "z-real/2026-12-01_old.jsonl"), now - 300, now - 300);
				await utimes(join(dir, "a-real/2026-12-02_new.jsonl"), now - 100, now - 100);
				await utimes(join(dir, "b-junk-temp/2026-12-03_hi.jsonl"), now, now);
				await utimes(join(dir, "c-junk-root/2026-12-04_hi.jsonl"), now, now);
				const listed = await piImportSource.list(10);
				expect(listed.map((item) => item.externalId)).toEqual(["new", "old"]);
			},
		);
	});

	it("skips sessions with an unsupported schema version when listing and rejects them on read", async () => {
		const v4 = JSON.stringify({ type: "session", version: 4, id: "sess-v4", cwd: "/work/demo" });
		const v3 = JSON.stringify({ type: "session", version: 3, id: "sess-v3", cwd: "/work/demo" });
		const user = JSON.stringify({ type: "message", timestamp: 1, message: { role: "user", content: [{ type: "text", text: "hello" }] } });
		await withPiDir({ "a/2026-01-01_sess-v4.jsonl": `${v4}\n${user}\n`, "b/2026-01-01_sess-v3.jsonl": `${v3}\n${user}\n` }, async (dir) => {
			const listed = await piImportSource.list(10);
			expect(listed.map((m) => m.externalId)).toEqual(["sess-v3"]);
			const staleMeta: ImportSessionMeta = {
				engine: "pi",
				externalId: "sess-v4",
				title: "x",
				cwd: "/work/demo",
				createdAt: 1,
				updatedAt: 1,
				preview: "x",
				sourcePath: join(dir, "a/2026-01-01_sess-v4.jsonl"),
			};
			await expect(piImportSource.read(staleMeta)).rejects.toBeInstanceOf(UnsupportedPiSessionError);
		});
	});
});

describe("opencode import source", () => {
	it("lists and reads OpenCode V2 sessions (session_v2 / session_message / session_part)", async () => {
		const dataHome = await makeTempDir("app-import-opencode-");
		const dir = join(dataHome, "opencode");
		await mkdir(dir, { recursive: true });
		const previous = process.env.XDG_DATA_HOME;
		process.env.XDG_DATA_HOME = dataHome;
		const db = new DatabaseSync(join(dir, "opencode.db"));
		try {
			db.exec(`
				create table session_v2 (id text primary key, parent_id text, directory text, title text, time_created integer, time_updated integer);
				create table session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text);
				create table session_part (message_id text, session_id text, ordinal integer, type text, call_id text, time_created integer, time_updated integer, data text);
			`);
			db.prepare("insert into session_v2 values (?, ?, ?, ?, ?, ?)").run("ses_v2", null, "D:/demo", "V2 session", 1000, 4000);
			db.prepare("insert into session_message values (?, ?, ?, ?, ?, ?, ?)").run("msg_u", "ses_v2", "user", 1, 1100, 1100, JSON.stringify({ text: "v2 question" }));
			db.prepare("insert into session_message values (?, ?, ?, ?, ?, ?, ?)").run(
				"msg_a",
				"ses_v2",
				"assistant",
				2,
				2000,
				3000,
				JSON.stringify({ content: [] }),
			);
			const insertPart = db.prepare("insert into session_part values (?, ?, ?, ?, ?, ?, ?, ?)");
			insertPart.run("msg_a", "ses_v2", 0, "reasoning", null, 2100, 2100, JSON.stringify({ type: "reasoning", text: "plan" }));
			insertPart.run("msg_a", "ses_v2", 1, "tool", "call-1", 2200, 2500, JSON.stringify({
				type: "tool",
				id: "call-1",
				name: "shell",
				state: { status: "completed", input: { command: "echo hi" }, content: [{ type: "text", text: "hi" }] },
			}));
			insertPart.run("msg_a", "ses_v2", 2, "text", null, 2600, 2600, JSON.stringify({ type: "text", text: "v2 answer" }));
			db.prepare("insert into session_message values (?, ?, ?, ?, ?, ?, ?)").run("msg_other", "ses_other", "user", 1, 500, 500, JSON.stringify({ text: "other" }));
			db.close();

			expect(opencodeImportSource.available()).toBe(true);
			const listed = await opencodeImportSource.list(10);
			expect(listed).toHaveLength(1);
			expect(listed[0]).toMatchObject({ engine: "opencode", externalId: "ses_v2", title: "V2 session", cwd: "D:/demo", preview: "v2 question" });

			const chat = toChatMessages(await opencodeImportSource.read(listed[0]!));
			expect(chat.map((m) => m.role)).toEqual(["user", "assistant", "tool_result"]);
			expect(chat[0]).toMatchObject({ role: "user", content: "v2 question" });
			expect(chat[1]).toMatchObject({
				role: "assistant",
				stopReason: "tool_use",
				content: [
					{ type: "thinking", thinking: "plan" },
					{ type: "tool_call", callId: "call-1", name: "shell", args: { command: "echo hi" } },
					{ type: "text", text: "v2 answer" },
				],
			});
			expect(chat[2]).toMatchObject({ role: "tool_result", callId: "call-1", toolName: "shell", content: [{ type: "text", text: "hi" }] });
		} finally {
			try {
				db.close();
			} catch {}
			if (previous === undefined) delete process.env.XDG_DATA_HOME;
			else process.env.XDG_DATA_HOME = previous;
		}
	});
});
