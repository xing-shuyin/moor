import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AcpComponent, type AcpChatRecord } from "@app/acp";
import { type AppDatabase } from "../../infra/db/database.js";
import { openAppDatabase } from "../../infra/db/index.js";
import { SqliteAcpChatStore } from "./store.js";

const dirs: string[] = [];
const dbs: AppDatabase[] = [];

afterEach(async () => {
	for (const db of dbs.splice(0)) db.close();
	for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function makeDb() {
	const dir = await mkdtemp(join(tmpdir(), "app-acp-store-"));
	dirs.push(dir);
	const { db } = openAppDatabase(dir);
	dbs.push(db);
	return { db, dir };
}

function chat(id: string, cwd: string, turns: number): AcpChatRecord {
	return {
		id,
		agent: "claude",
		title: `标题 ${id}`,
		cwd,
		createdAt: 1000,
		updatedAt: 2000,
		sessionId: "sess_1",
		permissionPolicy: "ask",
		timeoutMs: 45_000,
		turns: Array.from({ length: turns }, (_, i) => ({
			id: `turn_${i + 1}`,
			seq: i + 1,
			prompt: `问题 ${i + 1}`,
			status: i === turns - 1 ? "done" : "done",
			createdAt: 1000 + i * 10,
			finishedAt: 1010 + i * 10,
			output: `回答 ${i + 1}`,
			thinking: "",
			tools: [{ toolCallId: `tc_${i}`, title: "Read", status: "completed" }],
			events: [{ seq: 1, at: 1005, kind: "task_finished" }],
		})),
		approvals: [
			{
				id: "apr_1",
				chatId: id,
				turnId: "turn_1",
				sessionId: "sess_1",
				title: "Run bash",
				options: [{ optionId: "a", name: "Allow", kind: "allow_once" }],
				createdAt: 1100,
				status: "answered",
				response: { outcome: "selected", optionId: "a" },
			},
			{
				id: "apr_2",
				chatId: id,
				turnId: "turn_3",
				sessionId: "sess_1",
				title: "Write file",
				options: [{ optionId: "b", name: "Allow", kind: "allow_once" }],
				createdAt: 1200,
				status: "pending",
			},
		],
	};
}

describe("SqliteAcpChatStore", () => {
	it("upserts conversations(kind='acp') without touching transcript_entries, pages turns and persists approvals", async () => {
		const { db } = await makeDb();
		const workspaceRoot = join(db.dataDir, "proj");
		await mkdir(workspaceRoot, { recursive: true });
		const wsId = "ws_local_1";
		db.prepare("INSERT INTO workspaces(id, name, path, kind, created_at, updated_at) VALUES (?, ?, ?, 'local', 1, 1)").run(wsId, "proj", workspaceRoot);

		const store = new SqliteAcpChatStore(db);
		const record = chat("chat_a", workspaceRoot, 5);
		await store.saveChats([record]);

		const convRow = db.prepare("SELECT * FROM conversations WHERE id = ?").get("chat_a") as Record<string, unknown>;
		expect(convRow.kind).toBe("acp");
		expect(convRow.workspace_id).toBe(wsId);
		expect(convRow.agent ?? undefined).toBeUndefined();
		const entryCount = db.prepare("SELECT COUNT(*) AS c FROM transcript_entries WHERE transcript_id = ?").get("chat_a") as { c: number };
		expect(entryCount.c).toBe(0);

		const loaded = await store.load();
		expect(loaded).toHaveLength(1);
		expect(loaded[0]!.permissionPolicy).toBe("ask");
		expect(loaded[0]!.timeoutMs).toBe(45_000);
		expect(loaded[0]!.sessionId).toBe("sess_1");
		expect(loaded[0]!.turns).toHaveLength(5);

		const p1 = store.getTurnPage("chat_a", { limit: 2 });
		expect(p1.turns.map((t) => t.seq)).toEqual([4, 5]);
		expect(p1.hasEarlier).toBe(true);
		expect(p1.nextBeforeSeq).toBe(4);
		expect(p1.totalTurns).toBe(5);
		// Pending approval outside the current page is still surfaced.
		expect(p1.pendingApprovals.map((a) => a.id)).toEqual(["apr_2"]);

		const p2 = store.getTurnPage("chat_a", { limit: 2, beforeSeq: p1.nextBeforeSeq });
		expect(p2.turns.map((t) => t.seq)).toEqual([2, 3]);
		expect(p2.hasEarlier).toBe(true);

		// Live overlay must not pull earlier turns into the latest page.
		const liveAll = (await store.load())[0]!.turns;
		const overlaid = store.getTurnPage("chat_a", { limit: 2, overlayTurns: liveAll });
		expect(overlaid.turns.map((t) => t.seq)).toEqual([4, 5]);

		const p3 = store.getTurnPage("chat_a", { limit: 2, beforeSeq: p2.nextBeforeSeq });
		expect(p3.turns.map((t) => t.seq)).toEqual([1]);
		expect(p3.hasEarlier).toBe(false);
		expect(p3.nextBeforeSeq).toBeNull();

		// Host archive must survive subsequent runtime upserts.
		db.prepare("UPDATE conversations SET archived_at = 5555 WHERE id = ?").run("chat_a");
		record.updatedAt = 3000;
		await store.saveChats([record]);
		const after = db.prepare("SELECT archived_at FROM conversations WHERE id = ?").get("chat_a") as { archived_at: number | null };
		expect(after.archived_at).toBe(5555);

		// Cascade delete via conversations FK removes turns & approvals and leaves transcripts clean.
		await store.deleteChats(["chat_a"]);
		expect(db.prepare("SELECT COUNT(*) AS c FROM acp_turns WHERE conversation_id = ?").get("chat_a")).toEqual({ c: 0 });
		expect(db.prepare("SELECT COUNT(*) AS c FROM acp_approvals WHERE conversation_id = ?").get("chat_a")).toEqual({ c: 0 });
	});

	it("migrates legacy chats.json once, preserves original ids, and archives the json file", async () => {
		const { db, dir } = await makeDb();
		const acpHome = join(dir, "acp");
		await mkdir(acpHome, { recursive: true });
		const legacy = [
			{
				id: "chat_legacy1",
				agent: "codex",
				title: "旧对话",
				cwd: join(dir, "unknown-cwd"),
				createdAt: 100,
				updatedAt: 200,
				turns: [
					{ id: "t1", prompt: "hi", status: "done", createdAt: 100, output: "hello", thinking: "", tools: [], events: [] },
					{ id: "t2", prompt: "again", status: "running", createdAt: 150, output: "part", thinking: "", tools: [], events: [] },
				],
				approvals: [{ id: "ap1", chatId: "chat_legacy1", turnId: "t2", sessionId: "", title: "p", options: [], createdAt: 160, status: "pending" }],
			},
		];
		await writeFile(join(acpHome, "chats.json"), JSON.stringify(legacy), "utf8");

		const store = new SqliteAcpChatStore(db);
		expect(store.migrateLegacyChatsJson(acpHome)).toBe(1);
		expect(existsSync(join(acpHome, "chats.json"))).toBe(false);
		expect(existsSync(join(acpHome, "chats.json.migrated"))).toBe(true);

		// Second call is a no-op (file archived).
		expect(store.migrateLegacyChatsJson(acpHome)).toBe(0);
		const loaded = await store.load();
		expect(loaded).toHaveLength(1);
		expect(loaded[0]!.id).toBe("chat_legacy1");
		expect(loaded[0]!.turns.map((t) => t.seq)).toEqual([1, 2]);
		// Non-terminal turn and pending approval reconciled after restart.
		expect(loaded[0]!.turns[1]!.status).toBe("error");
		expect(loaded[0]!.approvals[0]!.status).toBe("cancelled");
	});

	it("persists real AcpComponent worker turns into acp_turns (not transcript_entries) and reloads after restart", { timeout: 30_000 }, async () => {
		const { db, dir } = await makeDb();
		const store = new SqliteAcpChatStore(db);
		const acpDir = join(dir, "acp");
		await mkdir(acpDir, { recursive: true });
		const mockAgent = join(process.cwd(), "packages/acp/test-fixtures/mock-agent.mjs");
		const makeComponent = () =>
			new AcpComponent({
				dataDir: acpDir,
				seedDefaultPresets: false,
				chatPersistence: store,
				config: {
					host: "127.0.0.1",
					port: 0,
					token: "t",
					cwd: dir,
					profiles: [{ id: "mock", command: process.execPath, args: [mockAgent], permissionPolicy: "ask" }],
					limits: {
						maxDepth: 3,
						maxConcurrent: 4,
						taskTimeoutMs: 20_000,
						permissionTimeoutMs: 8_000,
						maxOutputChars: 100_000,
						maxEvents: 100,
						retainTasks: 50,
						waitMaxSec: 30,
					},
					delegateMcpEnabled: false,
				},
			});

		const comp = makeComponent();
		try {
			const created = await comp.createChat({ agent: "mock", prompt: "hello from db", cwd: dir });
			const deadline = Date.now() + 15_000;
			while (Date.now() < deadline) {
				const c = await comp.getChat(created.id);
				if (c?.turns[0]?.status === "done") break;
				await new Promise((r) => setTimeout(r, 100));
			}
			const done = await comp.getChat(created.id);
			expect(done?.turns[0]?.status).toBe("done");
			expect(done?.turns[0]?.output).toBeTruthy();
			// Flush remaining debounced writes before disposing.
			await new Promise((r) => setTimeout(r, 350));
		} finally {
			await comp.dispose();
		}

		expect(db.prepare("SELECT kind FROM conversations WHERE id = (SELECT id FROM conversations WHERE kind = 'acp' LIMIT 1)").get()).toEqual({ kind: "acp" });
		expect(db.prepare("SELECT COUNT(*) AS c FROM transcript_entries").get()).toEqual({ c: 0 });

		const comp2 = makeComponent();
		try {
			const reloaded = await comp2.listChats();
			expect(reloaded).toHaveLength(1);
			expect(reloaded[0]!.turns[0]!.output).toBeTruthy();
		} finally {
			await comp2.dispose();
		}
	});
});
