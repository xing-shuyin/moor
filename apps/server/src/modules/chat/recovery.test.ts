import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMemoryDatabase, type AppDatabase } from "../../infra/db/index.js";
import { TranscriptRepository } from "../../infra/db/transcript-repository.js";
import { recoverInterruptedToolCalls } from "./recovery.js";

describe("recoverInterruptedToolCalls", () => {
	let db: AppDatabase;

	beforeEach(() => {
		db = openMemoryDatabase();
	});
	afterEach(() => {
		db.close();
	});

	it("为未闭合的 tool_call 补中断 tool_result，已闭合和文本消息不受影响", async () => {
		const repo = new TranscriptRepository(db);
		const t = await repo.open("conv_1", { create: { id: "conv_1", kind: "conversation", sessionId: "s1" } });
		try {
			await t.appendMessage({ role: "user", content: [{ type: "text", text: "重启服务" }], timestamp: Date.now() });
			await t.appendMessage({
				role: "assistant",
				content: [
					{ type: "text", text: "我来重启" },
					{ type: "tool_call", callId: "call_done", name: "bash", args: { command: "ls" } },
					{ type: "tool_call", callId: "call_orphan", name: "bash", args: { command: "kill" } },
				],
				timestamp: Date.now(),
			} as never);
			await t.appendMessage({
				role: "tool_result",
				callId: "call_done",
				toolName: "bash",
				content: [{ type: "text", text: "ok" }],
				isError: false,
				timestamp: Date.now(),
			});
		} finally {
			t.release();
		}

		const repaired = await recoverInterruptedToolCalls(db);
		expect(repaired).toBe(1);
		expect(await recoverInterruptedToolCalls(db)).toBe(0);

		const reopened = await repo.open("conv_1");
		try {
			const branch = reopened.getBranchPath().filter((e) => e.type === "message").map((e) => e.message as { role: string; callId?: string; isError?: boolean });
			expect(branch.map((m) => m.role)).toEqual(["user", "assistant", "tool_result", "tool_result"]);
			const last = branch[branch.length - 1];
			expect(last.callId).toBe("call_orphan");
			expect(last.isError).toBe(true);
		} finally {
			reopened.release();
		}
	});
});
