import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Transcript } from "@app/engine";
import { openAppDatabase } from "./index.js";
import { TranscriptRepository } from "./transcript-repository.js";

const IMAGE_BYTES = Buffer.from("89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c489", "hex");

async function makeLegacyFixture() {
	const dir = await mkdtemp(join(tmpdir(), "app-migrate-test-"));
	await mkdir(join(dir, "conversations"), { recursive: true });
	await mkdir(join(dir, "subagents"), { recursive: true });

	// Conversation transcript with image, usage/timing and a compaction entry.
	const t1 = await Transcript.create(join(dir, "conversations", "conv_1.jsonl"), { sessionId: "conv_1" });
	await t1.appendMessage({
		role: "user",
		content: [
			{ type: "text", text: "请分析这张图片和超长上下文" },
			{ type: "image", data: IMAGE_BYTES.toString("base64"), mimeType: "image/png" },
		] as any,
		timestamp: 100,
	});
	await t1.appendMessage({
		role: "assistant",
		content: [{ type: "text", text: "这是一段中文回复，用于验证 FTS 搜索。" }],
		stopReason: "stop",
		usage: { input: 10, output: 20, cacheRead: 5, cacheWrite: 2, totalTokens: 37, costTotal: 0.01 },
		timing: { ttftMs: 120, durationMs: 1120 },
		timestamp: 200,
	} as any);
	await t1.appendCompaction("压缩摘要", null);
	t1.release();
	await appendFile(join(dir, "conversations", "conv_1.jsonl"), "{broken-json-line\n", "utf8");

	// Second conversation has no transcript file (legacy readEntries returned []).
	await writeFile(
		join(dir, "conversations.json"),
		JSON.stringify([
			{
				id: "conv_1",
				title: "长对话",
				workspaceId: "ws_1",
				model: "p/m",
				permission: "full",
				createdAt: 100,
				updatedAt: 300,
				archivedAt: 400,
				importedFrom: { engine: "pi", externalId: "sess-1", cwd: "/work", sourcePath: "/tmp/sess-1" },
			},
			{ id: "conv_empty", title: "空对话", workspaceId: "ws_1", model: null, createdAt: 10, updatedAt: 20 },
		]),
		"utf8",
	);

	// Subagent run + transcript with image.
	const st = await Transcript.create(join(dir, "subagents", "sub_1.jsonl"), { sessionId: "sub_1" });
	await st.appendMessage({ role: "user", content: "子代理任务", timestamp: 150 } as any);
	await st.appendMessage({
		role: "assistant",
		content: [
			{ type: "text", text: "子代理结果" },
			{ type: "image", data: IMAGE_BYTES.toString("base64"), mimeType: "image/png" },
		],
		stopReason: "stop",
		timestamp: 160,
	} as any);
	st.release();
	const usage = { inputTokens: 3, outputTokens: 4 };
	await writeFile(
		join(dir, "subagents.json"),
		JSON.stringify([
			{
				id: "sub_1",
				parentConversationId: "conv_1",
				parentCallId: "call_1",
				title: "子代理",
				task: "做点事",
				readOnly: false,
				background: true,
				model: "p/m",
				depth: 1,
				status: "done",
				startedAt: 150,
				finishedAt: 200,
				durationMs: 50,
				summary: "完成",
				steps: 2,
				usage,
				lastActivity: "已完成",
			},
		]),
		"utf8",
	);

	await writeFile(join(dir, "todos.json"), JSON.stringify({ conv_1: [{ id: "td1", content: "要做的事", status: "pending" }] }), "utf8");
	await writeFile(
		join(dir, "inbox.json"),
		JSON.stringify([{ id: "inb1", conversationId: "conv_1", kind: "subagent", title: "通知", body: "内容", sourceId: "sub_1", createdAt: 250 }]),
		"utf8",
	);
	await writeFile(
		join(dir, "links.json"),
		JSON.stringify([
			{
				id: "msg1",
				fromConversationId: "conv_1",
				toConversationId: "conv_empty",
				message: "你好",
				wait: false,
				hop: 0,
				status: "running",
				createdAt: 260,
			},
		]),
		"utf8",
	);
	await writeFile(
		join(dir, "prompt-history.json"),
		JSON.stringify({ ws_1: [{ text: "历史输入", refs: [], ts: 5 }], global: [{ text: "全局输入", refs: [{ kind: "file", path: "a.ts", label: "a.ts" }], ts: 6 }] }),
		"utf8",
	);
	await writeFile(
		join(dir, "schedules.json"),
		JSON.stringify([
			{
				id: "sch1",
				name: "每日",
				cron: "0 9 * * *",
				timezone: null,
				prompt: "总结",
				workspaceId: "ws_1",
				model: null,
				reuseConversation: true,
				conversationId: "conv_1",
				enabled: true,
				createdAt: 1,
				updatedAt: 2,
			},
		]),
		"utf8",
	);
	await writeFile(
		join(dir, "schedule-runs.json"),
		JSON.stringify([{ id: "run1", scheduleId: "sch1", status: "ok", conversationId: "conv_1", startedAt: 7, finishedAt: 8 }]),
		"utf8",
	);
	await writeFile(
		join(dir, "imports.json"),
		JSON.stringify([{ id: "imp1", at: 9, engine: "pi", applied: [], skipped: [], failed: [] }]),
		"utf8",
	);
	await writeFile(join(dir, "memory.json"), JSON.stringify({ global: "记住偏好", "workspace:ws_1": "项目约定" }), "utf8");
	await writeFile(
		join(dir, "workspaces.json"),
		JSON.stringify([{ id: "ws_1", name: "项目", kind: "local", path: "/work", createdAt: 1 }]),
		"utf8",
	);
	await writeFile(
		join(dir, "ssh-connections.json"),
		JSON.stringify([
			{ id: "conn1", name: "dev@host", host: "host", port: 22, username: "dev", authType: "password", createdAt: 1, updatedAt: 2 },
		]),
		"utf8",
	);
	await writeFile(join(dir, "secrets.json"), JSON.stringify({ conn1: { password: "secret" } }), "utf8");
	await writeFile(join(dir, "settings.json"), JSON.stringify({ disabledTools: ["bash"], subagentMaxDepth: 2 }), "utf8");
	return dir;
}

describe("legacy JSON/JSONL -> SQLite migration", () => {
	it("migrates all app business data atomically, archives legacy files and serves images/FTS", async () => {
		const dir = await makeLegacyFixture();
		const { db, migrated } = openAppDatabase(dir);
		expect(migrated).toBe(true);
		expect(existsSync(join(dir, "app.db"))).toBe(true);
		const archived = (await readdir(dir)).filter((name) => name.startsWith("legacy-json-"));
		expect(archived).toHaveLength(1);
		expect(existsSync(join(dir, "conversations.json"))).toBe(false);

		const repo = new TranscriptRepository(db);
		expect(repo.listConversationSummaries(new Set()).map((c) => c.id).sort()).toEqual(["conv_1", "conv_empty"]);
		const conv = repo.getConversationRow("conv_1")!;
		expect(conv.title).toBe("长对话");
		expect(conv.permission).toBe("full");
		expect(Number(conv.archived_at)).toBe(400);
		expect(conv.preview).toBe("这是一段中文回复，用于验证 FTS 搜索。");
		expect(Number(conv.message_count)).toBe(2);
		expect(JSON.parse(String(conv.stats_json)).contextTokens).toBe(37);

		// Dynamic pagination returns the whole current turn even if it exceeds the requested entry count.
		const page = repo.getEntryPage("conv_1", { limit: 1 });
		expect(page.entries).toHaveLength(2);
		expect(page.hasEarlier).toBe(false);
		expect(page.totalEntries).toBe(2);
		const firstPage = repo.getEntryPage("conv_1", { limit: 10 });
		expect(firstPage.entries.map((e) => e.message.role)).toEqual(["user", "assistant"]);
		expect(firstPage.compactions).toHaveLength(1);
		expect(firstPage.compactions[0]?.summary).toContain("压缩摘要");
		const detailPage = repo.getConversationDetailPage("conv_1", { limit: 10 });
		expect(detailPage.compactions).toHaveLength(1);
		const userEntry = firstPage.entries[0]!;
		const storedUser = userEntry.message as any;
		expect(storedUser.content[1]).toEqual({ type: "image", data: "", mimeType: "image/png" });
		const image = repo.getEntryImage("conv_1", userEntry.id, 0);
		expect(image?.data.equals(IMAGE_BYTES)).toBe(true);
		expect(image?.sha256).toMatch(/^[0-9a-f]{64}$/);
		// Blob is shared by the subagent transcript image.
		const subPage = repo.getEntryPage("sub_1", { limit: 10 });
		expect(subPage.entries).toHaveLength(2);
		const subImage = repo.getEntryImage("sub_1", subPage.entries[1]!.id, 0);
		expect(subImage?.sha256).toBe(image?.sha256);
		expect((db.prepare("SELECT COUNT(*) AS c FROM blobs").get() as { c: number }).c).toBe(1);

		// Hydrated engine view restores image base64 for the model; compaction entry is preserved.
		const transcript = await repo.open("conv_1");
		const branch = transcript.getBranchPath() as any[];
		expect(branch.map((e) => e.type)).toEqual(["message", "message", "compaction"]);
		const content = branch[0]!.message.content as any[];
		expect(content[1].data).toBe(IMAGE_BYTES.toString("base64"));
		const active = transcript.getActiveMessages() as any[];
		expect(active[0]).toMatchObject({ role: "user" });
		expect(String(active[0]!.content)).toContain("压缩摘要");
		transcript.release();

		// Other business tables migrated.
		expect((db.prepare("SELECT COUNT(*) AS c FROM subagent_runs").get() as { c: number }).c).toBe(1);
		const runRow = db.prepare("SELECT * FROM subagent_runs WHERE id = 'sub_1'").get() as Record<string, unknown>;
		expect(runRow.status).toBe("done");
		expect(JSON.parse(String(runRow.usage_json))).toEqual({ inputTokens: 3, outputTokens: 4 });
		expect((db.prepare("SELECT items_json FROM conversation_todos WHERE conversation_id = 'conv_1'").get() as any).items_json).toContain("要做的事");
		expect((db.prepare("SELECT COUNT(*) AS c FROM inbox_items").get() as { c: number }).c).toBe(1);
		expect((db.prepare("SELECT COUNT(*) AS c FROM letters").get() as { c: number }).c).toBe(1);
		expect((db.prepare("SELECT COUNT(*) AS c FROM prompt_history").get() as { c: number }).c).toBe(2);
		expect((db.prepare("SELECT name FROM schedules WHERE id = 'sch1'").get() as any).name).toBe("每日");
		expect((db.prepare("SELECT COUNT(*) AS c FROM schedule_runs").get() as { c: number }).c).toBe(1);
		expect((db.prepare("SELECT COUNT(*) AS c FROM import_runs").get() as { c: number }).c).toBe(1);
		expect((db.prepare("SELECT content FROM memories WHERE scope_key = 'global'").get() as any).content).toBe("记住偏好");
		expect((db.prepare("SELECT name FROM workspaces WHERE id = 'ws_1'").get() as any).name).toBe("项目");
		expect((db.prepare("SELECT host FROM ssh_connections WHERE id = 'conn1'").get() as any).host).toBe("host");
		expect((db.prepare("SELECT value FROM app_secrets WHERE key = 'workspace:conn1'").get() as any).value).toContain("secret");
		expect((db.prepare("SELECT data_json FROM app_settings WHERE id = 1").get() as any).data_json).toContain("disabledTools");

		// FTS / fallback search finds Chinese content.
		const hits = repo.searchMessages({ query: "中文回复" });
		expect(hits.some((hit) => hit.conversationId === "conv_1" && hit.entryId === firstPage.entries[1]!.id)).toBe(true);
		const shortHits = repo.searchMessages({ query: "中文" });
		expect(shortHits.some((hit) => hit.conversationId === "conv_1")).toBe(true);

		// Reopening uses the existing database and does not migrate/duplicate again.
		db.close();
		const reopened = openAppDatabase(dir);
		expect(reopened.migrated).toBe(false);
		expect((reopened.db.prepare("SELECT COUNT(*) AS c FROM conversations").get() as { c: number }).c).toBe(2);
		reopened.db.close();
	});

	it("leaves legacy files untouched when migration fails (unsupported transcript version)", async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-migrate-fail-"));
		await writeFile(join(dir, "conversations.json"), JSON.stringify([{ id: "bad", title: "bad", workspaceId: "ws", createdAt: 1, updatedAt: 1 }]));
		await mkdir(join(dir, "conversations"), { recursive: true });
		await writeFile(join(dir, "conversations", "bad.jsonl"), JSON.stringify({ type: "header", schemaVersion: 999, sessionId: "bad" }) + "\n", "utf8");
		expect(() => openAppDatabase(dir)).toThrow();
		expect(existsSync(join(dir, "app.db"))).toBe(false);
		expect(existsSync(join(dir, "app.db.migrating"))).toBe(false);
		expect(existsSync(join(dir, "conversations.json"))).toBe(true);
		expect(existsSync(join(dir, "conversations", "bad.jsonl"))).toBe(true);
	});
});
