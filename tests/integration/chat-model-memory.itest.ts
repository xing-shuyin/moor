import { describe, expect, it } from "vitest";
import { WebSocket } from "ws";
import type { Conversation } from "@app/protocol";
import { createTestEnv, waitFor } from "../../apps/server/testkit/harness.js";

describe("对话级模型与思考强度记忆", () => {
	it("切换模型立即持久化、不顶起 updatedAt，并通过 WS 广播给其他客户端", async () => {
		const env = await createTestEnv({
			gateway: { models: [{ id: "fake-a", name: "Fake A" }, { id: "fake-b", name: "Fake B" }] } as never,
		});
		const convA = await env.api<Conversation>("/api/conversations", {
			method: "POST",
			json: { workspaceId: env.workspaceId, model: "fake-a", thinkingLevel: "low", title: "A" },
		});
		const convB = await env.api<Conversation>("/api/conversations", {
			method: "POST",
			json: { workspaceId: env.workspaceId, model: "fake-b", thinkingLevel: "high", title: "B" },
		});

		// Second observer client receives broadcast without subscribing to the conversation.
		const wsUrl = env.baseUrl.replace(/^http:/, "ws:") + "/ws";
		const obs = new WebSocket(wsUrl);
		await new Promise<void>((resolve) => obs.once("open", () => resolve()));
		const events: Array<{ conversationId?: string; model?: string | null; thinkingLevel?: string | null }> = [];
		obs.on("message", (raw) => {
			const frame = JSON.parse(String(raw));
			if (frame.channel === "conversations") events.push(frame);
		});
		try {
			const patched = await env.api<Conversation>(`/api/conversations/${convB.id}`, {
				method: "PATCH",
				json: { model: "fake-a", thinkingLevel: "medium" },
			});
			expect(patched.model).toBe("fake-a");
			expect(patched.thinkingLevel).toBe("medium");
			expect(patched.updatedAt).toBe(convB.updatedAt);

			await waitFor(async () => events.find((e) => e.conversationId === convB.id) ?? null, 3000, "model broadcast");

			// Conversation A untouched; switching back reads its own persisted model/thinkingLevel.
			const detailA = await env.api<Conversation>(`/api/conversations/${convA.id}`);
			expect(detailA.model).toBe("fake-a");
			expect(detailA.thinkingLevel).toBe("low");
		} finally {
			obs.close();
		}
	});

	it("思考强度随轮次落库并在下一轮未显式指定时继承", async () => {
		const env = await createTestEnv({
			scripts: [
				{ reply: { type: "text", text: "回复一" } },
				{ reply: { type: "text", text: "回复二" } },
			],
		});
		const conv = await env.createConversation({ model: env.modelId });
		await env.api(`/api/conversations/${conv.id}`, { method: "PATCH", json: { thinkingLevel: "high" } });

		// Explicit turn thinkingLevel overrides and persists onto conversation metadata.
		await env.runTurn(conv.id, "第一轮", { thinkingLevel: "minimal" });
		const after1 = await env.api<Conversation>(`/api/conversations/${conv.id}`);
		expect(after1.thinkingLevel).toBe("minimal");

		// Turn without explicit thinkingLevel falls back to the remembered conversation preference.
		await env.runTurn(conv.id, "第二轮", { thinkingLevel: undefined });
		const after2 = await env.api<Conversation>(`/api/conversations/${conv.id}`);
		expect(after2.thinkingLevel).toBe("minimal");
	});
});
