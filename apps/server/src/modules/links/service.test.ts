import { describe, expect, it } from "vitest";
import { openMemoryDatabase, type AppDatabase } from "../../infra/db/database.js";
import { EventBus } from "../../infra/events.js";
import type { Conversation } from "@app/protocol";
import type { SettingsView } from "@app/protocol";
import { ConversationLinkService } from "./service.js";

interface MockTurn {
	conversationId: string;
	text: string;
	letterKind?: string;
	delivery?: string;
	resolve: (outcome: { conversationId: string; finalText: string; error?: string }) => void;
}

interface Harness {
	dir: string;
	db: AppDatabase;
	service: ConversationLinkService;
	turns: MockTurn[];
	notifications: Array<{ conversationId: string; kind: string; title: string; body: string; sourceId?: string }>;
	notifyImpl: (conversationId: string, input: { kind: string; title: string; body: string; sourceId?: string }) => Promise<unknown>;
	insertConversation: (id: string, workspaceId?: string) => void;
	caller: { conversationId: string; hop: number; isSubagent: boolean; requestApproval: (c: unknown) => Promise<never> };
}



function makeHarness(): Harness {
	const db = openMemoryDatabase();
	const events = new EventBus();
	const settingsValue = {
		linkCrossWorkspace: true,
		linkAutoContinue: false,
		linkReplyAutoContinue: true,
		subagentAutoContinue: false,
	} as unknown as SettingsView;

	const insertConversation = (id: string, workspaceId = "ws1") => {
		const now = Date.now();
		db.prepare(
			`INSERT OR IGNORE INTO workspaces(id, name, path, kind, created_at, updated_at) VALUES (?, ?, ?, 'local', ?, ?)`,
		).run(workspaceId, workspaceId, `/tmp/${workspaceId}`, now, now);
		db.prepare(`INSERT OR IGNORE INTO transcripts(id, kind, schema_version, session_id, created_at, updated_at) VALUES (?, 'conversation', 1, ?, ?, ?)`)
			.run(id, `sess-${id}`, now, now);
		db.prepare(`INSERT OR IGNORE INTO conversations(id, title, workspace_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`)
			.run(id, `对话-${id}`, workspaceId, now, now);
	};
	insertConversation("conv-a");
	insertConversation("conv-b");
	insertConversation("conv-c");

	const convObj = (id: string) =>
		({ id, title: `对话-${id}`, workspaceId: "ws1", model: "m1", permission: "workspace" }) as unknown as Conversation;

	const turns: MockTurn[] = [];
	const notifications: Harness["notifications"] = [];
	let notifyImpl: Harness["notifyImpl"] = async (conversationId, input) => {
		notifications.push({ conversationId, kind: input.kind, title: input.title, body: input.body, sourceId: input.sourceId });
	};

	const chatMock = {
		isBusy: () => false,
		getRecentMessages: () => [],
		deliverInbound: (conversationId: string, input: { text: string; letterKind?: string; delivery?: string }) => {
			return new Promise<{ conversationId: string; finalText: string }>((resolve) => {
				turns.push({ conversationId, text: input.text, letterKind: input.letterKind, delivery: input.delivery, resolve: (o) => resolve(o) });
			});
		},
		notifyConversation: async (conversationId: string, input: { kind: string; title: string; body: string; sourceId?: string }) => {
			return notifyImpl(conversationId, input);
		},
	};

	const settingsMock = { get: async () => settingsValue };
	const conversationsMock = {
		require: async (id: string) => convObj(id),
		exists: async (id: string) => Boolean(db.prepare("SELECT 1 FROM conversations WHERE id = ?").get(id)),
		create: async (input: { title: string; workspaceId: string }) => {
			const id = `conv-new-${Math.random().toString(36).slice(2, 6)}`;
			insertConversation(id, input.workspaceId);
			return convObj(id);
		},
	};
	const workspacesMock = {
		getRecord: async (id: string) => ({ id, name: id, path: `/tmp/${id}`, kind: "local" }),
		list: async () => [{ id: "ws1", name: "ws1", kind: "local" }],
	};

	const service = new ConversationLinkService({
		db,
		chat: chatMock,
		conversations: conversationsMock,
		workspaces: workspacesMock,
		settings: settingsMock,
		events,
	} as never);

	return {
		db,
		service,
		turns,
		notifications,
		get notifyImpl() {
			return notifyImpl;
		},
		set notifyImpl(fn) {
			notifyImpl = fn;
		},
		insertConversation,
		caller: {
			conversationId: "conv-a",
			hop: 0,
			isSubagent: false,
			requestApproval: async () => {
				throw new Error("approval not expected");
			},
		},
	} as unknown as Harness;
}

describe("ConversationLinkService (paired collaboration)", () => {
	it("sync ask returns the dedicated turn reply and does NOT also post an inbox item", async () => {
		const h = makeHarness();
		const promise = h.service.send(
			{ conversationId: "conv-b", message: "1+1 等于几？", wait: true, timeoutMs: 5000 } as never,
			h.caller as never,
			new AbortController().signal,
		);
		await new Promise((r) => setTimeout(r, 20));
		expect(h.turns).toHaveLength(1);
		expect(h.turns[0]!.letterKind).toBe("ask");
		// ask 与 notify 一样默认 steer（插进目标当前回合）；显式 delivery:"queue" 才排队。
		expect(h.turns[0]!.delivery).toBe("steer");
		const letterId = h.turns[0]!.text.match(/对话来信 #(msg_\w+)/)?.[1];
		expect(letterId).toBeTruthy();

		h.turns[0]!.resolve({ conversationId: "conv-b", finalText: "答案是 2" });
		const res = await promise;
		expect(res.isError).not.toBe(true);
		expect(res.content[0]).toMatchObject({ text: "答案是 2" });
		expect(h.notifications).toHaveLength(0);
	});

	it("mode=notify uses steer delivery, resolves as delivered and writes no reply inbox item", async () => {
		const h = makeHarness();
		const res = await h.service.send(
			{ conversationId: "conv-b", message: "顺手同步一下：分支已合并", mode: "notify" } as never,
			h.caller as never,
			new AbortController().signal,
		);
		expect(h.turns).toHaveLength(1);
		expect(h.turns[0]!.delivery).toBe("steer");
		expect(res.isError).not.toBe(true);
		h.turns[0]!.resolve({ conversationId: "conv-b", finalText: "收到" });
		await new Promise((r) => setTimeout(r, 20));
		expect(h.notifications).toHaveLength(0);
		expect((res.details as { status: string }).status).toBe("delivered");
	});

	it("timeout async ask delivers a paired link_reply inbox item once, without sender confirmation loop", async () => {
		const h = makeHarness();
		const res = await h.service.send(
			{ conversationId: "conv-b", message: "查一下线上状态", wait: true, timeoutMs: 1100, threadId: "th-1" } as never,
			h.caller as never,
			new AbortController().signal,
		);
		expect(res.details).toMatchObject({ pending: true, status: "pending" });

		// Target finishes AFTER the timeout: reply must land in sender's inbox with kind='link_reply'.
		await new Promise((r) => setTimeout(r, 1150));
		h.turns[0]!.resolve({ conversationId: "conv-b", finalText: "线上一切正常" });
		await new Promise((r) => setTimeout(r, 50));

		expect(h.notifications).toHaveLength(1);
		expect(h.notifications[0]!.kind).toBe("link_reply");
		expect(h.notifications[0]!.sourceId).toMatch(/^reply:msg_/);
		expect(h.notifications[0]!.body).toContain("线上一切正常");

		// Idempotency: a second settle attempt must not produce a duplicate inbox item.
		h.turns[0]!.resolve({ conversationId: "conv-b", finalText: "重复的回复" });
		await new Promise((r) => setTimeout(r, 20));
		expect(h.notifications).toHaveLength(1);
	});

	it("dedupeKey reuses an open letter instead of sending a second copy", async () => {
		const h = makeHarness();
		const first = h.service.send(
			{ conversationId: "conv-b", message: "生成报表", wait: false, dedupeKey: "report-1" } as never,
			h.caller as never,
			new AbortController().signal,
		);
		await first;
		const second = await h.service.send(
			{ conversationId: "conv-b", message: "生成报表", wait: false, dedupeKey: "report-1" } as never,
			h.caller as never,
			new AbortController().signal,
		);
		expect(h.turns).toHaveLength(1);
		expect((second.details as { deduplicated?: boolean }).deduplicated).toBe(true);
		h.turns[0]!.resolve({ conversationId: "conv-b", finalText: "报表好了" });
		await new Promise((r) => setTimeout(r, 30));
	});

	it("reply_to_conversation settles an ask once and rejects notify letters or non-recipient callers", async () => {
		const h = makeHarness();
		// 1) A background ask to conv-b
		await h.service.send(
			{ conversationId: "conv-b", message: "写个方案", wait: false } as never,
			h.caller as never,
			new AbortController().signal,
		);
		const letterId = (await (async () => {
			const row = h.db.prepare("SELECT id FROM letters LIMIT 1").get() as { id: string };
			return row.id;
		})())!;

		const callerB = { ...h.caller, conversationId: "conv-b" };
		// Wrong recipient (conv-c) is rejected
		const wrong = await h.service.reply({ letterId, reply: "我是 C" }, { ...h.caller, conversationId: "conv-c" } as never);
		expect(wrong.isError).toBe(true);

		// Correct recipient replies explicitly
		const ok = await h.service.reply({ letterId, reply: "方案已写好：第一步..." , status: "partial" }, callerB as never);
		expect(ok.isError).not.toBe(true);
		await new Promise((r) => setTimeout(r, 30));
		expect(h.notifications).toHaveLength(1);
		expect(h.notifications[0]!.body).toContain("方案已写好");
		expect(h.notifications[0]!.body).toContain("partial");

		// Turn finishes later with its finalText -> must NOT deliver a second reply or wake sync waiter wrongly.
		h.turns[0]!.resolve({ conversationId: "conv-b", finalText: "方案已写好：第一步..." });
		await new Promise((r) => setTimeout(r, 30));
		expect(h.notifications).toHaveLength(1);

		// Replaying reply_to_conversation is a no-op error (no duplicate delivery).
		const again = await h.service.reply({ letterId, reply: "再发一次" }, callerB as never);
		expect(again.isError).toBe(true);
		expect(h.notifications).toHaveLength(1);

		// Notify letters refuse reply_to_conversation (anti-loop guard).
		await h.service.send(
			{ conversationId: "conv-b", message: "知会一声", mode: "notify" } as never,
			h.caller as never,
			new AbortController().signal,
		);
		const notifyRow = h.db
			.prepare("SELECT id FROM letters WHERE kind = 'notify' LIMIT 1")
			.get() as { id: string };
		const notifyReply = await h.service.reply({ letterId: notifyRow.id, reply: "确认" }, callerB as never);
		expect(notifyReply.isError).toBe(true);
	});

	it("recoverInterruptedLetters marks stale running letters interrupted and posts failure reply", () => {
		const h = makeHarness();
		const now = Date.now();
		h.db
			.prepare(
				`INSERT INTO letters(id, from_conversation_id, to_conversation_id, message, wait, hop, status, created_at, kind)
				 VALUES ('msg_stale', 'conv-a', 'conv-b', '没答完的问题', 0, 0, 'running', ?, 'ask')`,
			)
			.run(now);
		const count = h.service.recoverInterruptedLetters();
		expect(count).toBe(1);
		const row = h.db.prepare("SELECT status FROM letters WHERE id = 'msg_stale'").get() as { status: string };
		expect(row.status).toBe("interrupted");
		// deliverReplyToInbox is async and calls notifyConversation.
		return new Promise<void>((resolve) => setTimeout(() => {
			expect(h.notifications).toHaveLength(1);
			expect(h.notifications[0]!.kind).toBe("link_reply");
			resolve();
		}, 30));
	});
});
