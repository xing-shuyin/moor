import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ChatMessage, Conversation } from "@app/protocol";
import { openAppDatabase } from "../../infra/db/index.js";
import { ConversationsService, summarize } from "./service.js";
import type { WorkspaceService } from "../workspaces/index.js";

describe("conversation summarize", () => {
	it("uses the last non-empty text message as preview", () => {
		const messages: ChatMessage[] = [
			{ role: "user", content: "请帮我检查项目", timestamp: 1 },
			{
				role: "assistant",
				content: [{ type: "thinking", thinking: "internal" }],
				stopReason: "tool_use",
				timestamp: 2,
			},
			{
				role: "assistant",
				content: [{ type: "text", text: "已 完成\n检查，一切正常" }],
				stopReason: "stop",
				timestamp: 3,
			},
		];
		expect(summarize(messages)).toEqual({ preview: "已 完成 检查，一切正常", messageCount: 3 });
	});

	it("handles empty conversations", () => {
		expect(summarize([])).toEqual({ preview: "", messageCount: 0 });
	});
});

const baseConv: Conversation = {
	id: "conv_test",
	title: "测试对话",
	workspaceId: "ws_test",
	model: null,
	createdAt: 1,
	updatedAt: 10,
};

async function makeService(seed: Conversation[]) {
	const dir = await mkdtemp(join(tmpdir(), "app-conv-test-"));
	await writeFile(join(dir, "conversations.json"), JSON.stringify(seed), "utf8");
	const { db } = openAppDatabase(dir);
	const service = new ConversationsService(db, {} as WorkspaceService);
	return { dir, db, service };
}

describe("ConversationsService archive + permanent delete", () => {
	it("archive sets archivedAt without bumping updatedAt; unarchive clears it", async () => {
		const { service } = await makeService([baseConv]);
		const archived = await service.update(baseConv.id, { archived: true });
		expect(archived.archivedAt).toBeTypeOf("number");
		expect(archived.updatedAt).toBe(10);
		const summaries = await service.list();
		expect(summaries[0]?.archivedAt).toBe(archived.archivedAt);

		const restored = await service.update(baseConv.id, { archived: false });
		expect(restored.archivedAt).toBeUndefined();
		expect(restored.updatedAt).toBe(10);
	});

	it("normalizes legacy permission to workspace and persists permission updates", async () => {
		const { db, service } = await makeService([baseConv]);
		expect((await service.require(baseConv.id)).permission).toBe("workspace");
		expect((await service.list())[0]?.permission).toBe("workspace");

		const updated = await service.update(baseConv.id, { permission: "full" });
		expect(updated.permission).toBe("full");
		expect((await service.require(baseConv.id)).permission).toBe("full");
		expect((await service.list())[0]?.permission).toBe("full");

		const touched = await service.touch(baseConv.id, { permission: "readonly" });
		expect(touched?.permission).toBe("readonly");
		const stored = db.prepare("SELECT permission FROM conversations WHERE id = ?").get(baseConv.id) as { permission: string };
		expect(stored.permission).toBe("readonly");
	});

	it("omits inline image payloads from details and serves them lazily by entry id", async () => {
		const { service } = await makeService([baseConv]);
		const transcript = await service.transcripts.open(baseConv.id, {
			create: { id: baseConv.id, kind: "conversation", sessionId: baseConv.id },
		});
		const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
		const entry = await transcript.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "看图" },
				{ type: "image", data: bytes.toString("base64"), mimeType: "image/png" },
			] as any,
			timestamp: 20,
		});
		transcript.release();

		const detail = await service.get(baseConv.id);
		const stored = detail.entries[0]!.message;
		expect(stored.role).toBe("user");
		if (stored.role === "user" && Array.isArray(stored.content)) {
			expect(stored.content[1]).toEqual({ type: "image", data: "", mimeType: "image/png" });
		}
		expect(JSON.stringify(detail)).not.toContain(bytes.toString("base64"));

		const image = await service.getEntryImage(baseConv.id, entry.id, 0);
		expect(image.mimeType).toBe("image/png");
		expect(image.data.equals(bytes)).toBe(true);
		await expect(service.getEntryImage(baseConv.id, entry.id, 1)).rejects.toThrow();

		// Fork shares content-addressed blobs without copying bytes; deleting the source keeps the forked image.
		const forked = await service.fork(baseConv.id, { title: "副本" });
		const forkDetail = await service.get(forked.id);
		const image2 = await service.getEntryImage(forked.id, forkDetail.entries[0]!.id, 0);
		expect(image2.data.equals(bytes)).toBe(true);
	});

	it("remove runs cleanup listeners before the database cascade and deletes all rows", async () => {
		const { db, service } = await makeService([baseConv]);
		const calls: string[] = [];
		service.onDeleted(async (id) => {
			calls.push(`${id}:${await service.exists(id)}`);
		});
		await service.remove(baseConv.id);
		expect(calls).toEqual(["conv_test:true"]);
		expect(await service.list()).toEqual([]);
		expect(db.prepare("SELECT 1 AS ok FROM transcripts WHERE id = ?").get(baseConv.id)).toBeUndefined();
	});
});

describe("ConversationsService transactional entries", () => {
	it("keeps summary/stats updated, pages entries, rewinds and deletes blobs", async () => {
		const { service, db } = await makeService([]);
		(service as unknown as { workspaces: { getRecord: () => Promise<unknown> } }).workspaces = {
			getRecord: async () => ({ id: "ws_x" }),
		};
		const conv = await service.create({ title: "分页", workspaceId: "ws_x", model: "m" } as any);
		const transcript = await service.transcripts.open(conv.id, { owner: "test" });
		const message = (text: string, ts: number): ChatMessage => ({ role: "user", content: text, timestamp: ts });
		for (let i = 0; i < 5; i++) await transcript.appendMessage(message(`m${i}`, 100 + i) as any);
		transcript.release();

		const page1 = service.getDetailPage(conv.id, { limit: 2 });
		expect(page1.entries.map((e) => (e.message as any).content)).toEqual(["m3", "m4"]);
		expect(page1.hasEarlier).toBe(true);
		expect(page1.nextBeforeSeq).toBeTypeOf("number");
		expect(page1.totalEntries).toBe(5);
		const page2 = service.getDetailPage(conv.id, { limit: 10, beforeSeq: page1.nextBeforeSeq });
		expect(page2.entries.map((e) => (e.message as any).content)).toEqual(["m0", "m1", "m2"]);
		expect(page2.hasEarlier).toBe(false);
		expect(page2.preview).toBe("m4");
		expect(page2.messageCount).toBe(5);

		const third = page1.entries[1]!;
		service.transcripts.rewindBefore(conv.id, third.id);
		const after = service.getDetailPage(conv.id, { limit: 10 });
		expect(after.entries.map((e) => (e.message as any).content)).toEqual(["m0", "m1", "m2", "m3"]);
		expect((db.prepare("SELECT COUNT(*) AS c FROM transcript_entries WHERE transcript_id = ?").get(conv.id) as { c: number }).c).toBe(4);
	});
});

describe("ConversationsService.list excludeArchived", () => {
	it("excludeArchived 过滤发生在分页之前，分页不会先被子集截断", async () => {
		const { service } = await makeService([
			{ ...baseConv, id: "c1", title: "c1", updatedAt: 100 },
			{ ...baseConv, id: "c2", title: "c2", updatedAt: 400 },
			{ ...baseConv, id: "c3", title: "c3", updatedAt: 300 },
			{ ...baseConv, id: "c4", title: "c4", updatedAt: 200 },
		]);
		await service.update("c2", { archived: true });
		await service.update("c3", { archived: true });

		const all = await service.list({ limit: 2, excludeArchived: true });
		expect(all.map((c) => c.id).sort()).toEqual(["c1", "c4"]);

		const withArchived = await service.list({ limit: 2 });
		expect(withArchived.map((c) => c.id)).toEqual(["c2", "c3"]);
	});
});

describe("ConversationsService extraSystemPrompt", () => {
	it("creates, patches, clears and reloads extraSystemPrompt", async () => {
		const { service } = await makeService([]);
		(service as unknown as { workspaces: { getRecord: (id: string) => Promise<unknown> } }).workspaces = { getRecord: async (id: string) => ({ id }) };
		const created = await service.create({ workspaceId: "ws_test", extraSystemPrompt: "[来源：QQ 单聊]" });
		expect(created.extraSystemPrompt).toBe("[来源：QQ 单聊]");

		const reloaded = await service.require(created.id);
		expect(reloaded.extraSystemPrompt).toBe("[来源：QQ 单聊]");

		const updated = await service.update(created.id, { extraSystemPrompt: "[来源：QQ 群聊 group_openid=g1]" });
		expect(updated.extraSystemPrompt).toBe("[来源：QQ 群聊 group_openid=g1]");

		const cleared = await service.update(created.id, { extraSystemPrompt: null });
		expect(cleared.extraSystemPrompt).toBeUndefined();
		expect((await service.require(created.id)).extraSystemPrompt).toBeUndefined();
	});
});


describe("ConversationsService per-conversation model & thinkingLevel memory", () => {
	it("persists model and thinkingLevel independently and keeps updatedAt unchanged on preference switch", async () => {
		const changed: string[] = [];
		const dir = await mkdtemp(join(tmpdir(), "app-conv-model-"));
		await writeFile(join(dir, "conversations.json"), JSON.stringify([baseConv]), "utf8");
		const { db } = openAppDatabase(dir);
		const workspaces = { getRecord: async (id: string) => ({ id }) } as unknown as WorkspaceService;
		const service = new ConversationsService(db, workspaces, undefined, (c) => changed.push(`${c.model}:${c.thinkingLevel}`));

		const updated = await service.update(baseConv.id, { model: "prov/b", thinkingLevel: "high" });
		expect(updated.model).toBe("prov/b");
		expect(updated.thinkingLevel).toBe("high");
		expect(updated.updatedAt).toBe(10);
		expect(changed).toEqual(["prov/b:high"]);

		// Reload from a fresh service instance over the same SQLite file (restart safety).
		const { db: db2 } = openAppDatabase(dir);
		const reopened = new ConversationsService(db2, workspaces);
		const reloaded = await reopened.require(baseConv.id);
		expect(reloaded.model).toBe("prov/b");
		expect(reloaded.thinkingLevel).toBe("high");

		// A second conversation changing model does not touch this one.
		const other = await reopened.create({ workspaceId: "ws_test", model: "prov/c", thinkingLevel: "low" } as any);
		await reopened.update(other.id, { model: "prov/d", thinkingLevel: "off" });
		const again = await reopened.require(baseConv.id);
		expect(again.model).toBe("prov/b");
		expect(again.thinkingLevel).toBe("high");
		db2.close();
	});
});
