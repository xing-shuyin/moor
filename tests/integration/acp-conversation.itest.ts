import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startApp, type AppHandle } from "../../apps/server/src/start-app.js";
import { startFakeGateway } from "../../apps/server/testkit/fake-gateway.js";
import { FakeMagpieService } from "../../apps/server/testkit/fake-magpie.js";

describe("ACP 对话共用 conversations 表与分页接口", () => {
	let cleanup: (() => Promise<void>) | null = null;
	afterEach(async () => {
		if (cleanup) await cleanup();
		cleanup = null;
	});

	it("chats.json 迁移入库后在统一列表混排、turn 分页正确且拒绝主引擎回合、删除级联清理", async () => {
		const root = await mkdtemp(join(tmpdir(), "app-acp-itest-"));
		const dataDir = join(root, "data");
		const wsDir = join(root, "workspace");
		await mkdir(join(dataDir, "acp"), { recursive: true });
		await mkdir(wsDir, { recursive: true });
		await writeFile(
			join(dataDir, "workspaces.json"),
			JSON.stringify([{ id: "ws_acp_test", name: "workspace", kind: "local", path: wsDir, createdAt: 1 }]),
			"utf8",
		);
		const turns = Array.from({ length: 25 }, (_, i) => ({
			id: `turn_${i + 1}`,
			prompt: `第 ${i + 1} 轮问题`,
			status: "done",
			createdAt: 1000 + i * 10,
			finishedAt: 1010 + i * 10,
			output: `第 ${i + 1} 轮回复`,
			thinking: "",
			tools: [],
			events: [],
		}));
		await writeFile(
			join(dataDir, "acp", "chats.json"),
			JSON.stringify([
				{
					id: "chat_legacy_it",
					agent: "claude",
					title: "旧 ACP 会话",
					cwd: wsDir,
					createdAt: 500,
					updatedAt: 9999,
					turns,
					approvals: [],
				},
			]),
			"utf8",
		);

		const fake = await startFakeGateway();
		let app: AppHandle | null = null;
		cleanup = async () => {
			if (app) await app.close();
			await fake.close();
			await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
		};
		app = await startApp({
			port: 0,
			host: "127.0.0.1",
			dataDir,
			magpie: new FakeMagpieService(fake),
			autostartExternal: false,
			acquireLock: false,
		});

		const call = async (path: string, init?: RequestInit) => {
			const res = await fetch(`${app!.baseUrl}${path}`, {
				...init,
				headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
			});
			const body = await res.json().catch(() => null);
			return { status: res.status, body };
		};

		expect(existsSync(join(dataDir, "acp", "chats.json"))).toBe(false);

		// 侧栏混排接口（kind=all）返回 main + acp（按 updated_at 排序）；默认接口仍只回主对话。
		const list = await call("/api/conversations?workspaceId=ws_acp_test&limit=10&kind=all");
		expect(list.status).toBe(200);
		const acpSummary = (list.body as Array<{ id: string; kind?: string; agent?: string; preview?: string }>).find((c) => c.id === "chat_legacy_it");
		expect(acpSummary).toBeTruthy();
		expect(acpSummary!.kind).toBe("acp");
		expect(acpSummary!.agent).toBe("claude");
		const defaultList = await call("/api/conversations?workspaceId=ws_acp_test&limit=10");
		expect((defaultList.body as Array<{ id: string }>).some((c) => c.id === "chat_legacy_it")).toBe(false);

		// 内部引擎默认列表（kind 未传 = main）不会把 ACP 暴露给 list_conversations 工具。
		const mainOnly = await call("/api/conversations?kind=main");
		expect((mainOnly.body as Array<{ id: string }>).some((c) => c.id === "chat_legacy_it")).toBe(false);

		// 分页：第一页 20 轮（seq 6..25），第二页 beforeSeq=6 拿 seq 1..5。
		const page1 = await call("/api/acp/chats/chat_legacy_it/turns?limit=20");
		expect(page1.status).toBe(200);
		expect(page1.body.turns).toHaveLength(20);
		expect(page1.body.hasEarlier).toBe(true);
		expect(page1.body.nextBeforeSeq).toBe(6);
		expect(page1.body.totalTurns).toBe(25);
		expect(page1.body.meta.agent).toBe("claude");

		const page2 = await call(`/api/acp/chats/chat_legacy_it/turns?limit=20&beforeSeq=${page1.body.nextBeforeSeq}`);
		expect(page2.body.turns.map((t: { seq: number }) => t.seq)).toEqual([1, 2, 3, 4, 5]);
		expect(page2.body.hasEarlier).toBe(false);

		// 主引擎路由拒绝驱动 ACP 对话。
		const mainTurn = await call("/api/conversations/chat_legacy_it/turns", {
			method: "POST",
			body: JSON.stringify({ text: "不能走主引擎" }),
		});
		expect(mainTurn.status).toBe(400);

		// 归档 + 重命名走统一 conversations 接口。
		const patched = await call("/api/conversations/chat_legacy_it", {
			method: "PATCH",
			body: JSON.stringify({ title: "新标题", archived: true }),
		});
		expect(patched.status).toBe(200);
		expect(patched.body.title).toBe("新标题");
		expect(patched.body.archivedAt).toBeTypeOf("number");

		// 删除：级联清掉 turns/approvals/conversations/transcripts。
		const del = await call("/api/conversations/chat_legacy_it", { method: "DELETE" });
		expect(del.status).toBe(200);
		const after = await call("/api/acp/chats/chat_legacy_it/turns?limit=20");
		expect(after.body.turns).toEqual([]);
	});
});
