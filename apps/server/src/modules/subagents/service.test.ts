import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SubagentRun } from "@app/protocol";
import { openAppDatabase } from "../../infra/db/index.js";
import { FileClaimService, ParallelWorkCoordinator } from "../claims/index.js";
import { SubagentManager } from "./service.js";

const tempDirs: string[] = [];
const dbs: Array<{ close(): void }> = [];

afterEach(() => {
	for (const db of dbs.splice(0)) db.close();
	for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeManager() {
	const dir = mkdtempSync(join(tmpdir(), "subagent-service-test-"));
	tempDirs.push(dir);
	const { db } = openAppDatabase(dir);
	dbs.push(db);
	const chat = { notifyConversation: vi.fn(async (_conversationId: string, _input: { title: string; body: string }) => undefined) };
	const conversations = { exists: vi.fn(async () => true) };
	const events = { publish: vi.fn() };
	const claims = new FileClaimService();
	const manager = new SubagentManager({
		dataDir: dir,
		db,
		chat,
		conversations,
		events,
		claims,
		parallel: new ParallelWorkCoordinator(claims),
	} as unknown as ConstructorParameters<typeof SubagentManager>[0]);
	return { manager, chat };
}

function makeRun(id: string): SubagentRun {
	return {
		id,
		parentConversationId: "conv_parent",
		parentCallId: "call_1",
		title: "审查 PR #1237",
		task: "审查代码",
		readOnly: true,
		background: true,
		model: "test-model",
		depth: 1,
		status: "running",
		startedAt: Date.now() - 1000,
	};
}

function fakeSession(res: Record<string, unknown>) {
	return {
		submit: vi.fn(async () => res),
		dispose: vi.fn(async () => undefined),
		meter: { getSnapshot: () => ({ tokens: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 } }) },
		signal: { aborted: false },
	};
}

function fakeHost() {
	return { dispose: vi.fn(async () => undefined) };
}

async function runChildWith(res: Record<string, unknown>) {
	const { manager, chat } = makeManager();
	const run = makeRun(`sub-test-${Math.random().toString(36).slice(2, 8)}`);
	const session = fakeSession(res);
	const host = fakeHost();
	type OutcomeShape = { ok: boolean; status: string; summary: string; error?: string };
	const outcome = await new Promise<OutcomeShape>((resolve) => {
		void (manager as unknown as {
			runChild: (live: unknown, modelRef: unknown, resolveDone: (o: OutcomeShape) => void) => Promise<void>;
		}).runChild({ run, session, host }, {}, (o) => resolve(o));
	});
	await vi.waitFor(() => expect(chat.notifyConversation).toHaveBeenCalledTimes(1));
	const body = chat.notifyConversation.mock.calls[0]![1].body as string;
	const title = chat.notifyConversation.mock.calls[0]![1].title as string;
	return { outcome, run, body, title };
}

describe("SubagentManager.runChild 结算", () => {
	it("maxSteps 耗尽时不判 done：记为 error，通知标注步数耗尽并提醒不要当作已完成", async () => {
		const { outcome, run, body, title } = await runChildWith({
			finalMessage: {
				role: "assistant",
				content: [{ type: "thinking", thinking: "还在看代码" }, { type: "toolCall", id: "t1", name: "read", arguments: {} }],
				stopReason: "toolUse",
			},
			steps: 40,
			maxStepsReached: true,
			aborted: false,
			overflow: false,
		});

		expect(outcome.status).toBe("error");
		expect(outcome.ok).toBe(false);
		expect(run.status).toBe("error");
		expect(run.error).toContain("已达到步数上限");
		expect(run.lastActivity).toBe("步数耗尽");
		expect(title).toContain("步数耗尽未完成");
		expect(body).not.toContain("(无文本输出)");
		expect(body).toContain("不要把它当作已完成审查");
	});

	it("maxSteps 耗尽但已有部分文本时仍判 error 并保留文本摘要", async () => {
		const { outcome, run } = await runChildWith({
			finalMessage: { role: "assistant", content: [{ type: "text", text: "目前看到 2 个问题" }], stopReason: "toolUse" },
			steps: 5,
			maxStepsReached: true,
			aborted: false,
			overflow: false,
		});
		expect(outcome.status).toBe("error");
		expect(run.status).toBe("error");
		expect(run.summary).toBe("目前看到 2 个问题");
	});

	it("正常产出正文且未撞步数上限时判 done", async () => {
		const { outcome, run, title } = await runChildWith({
			finalMessage: { role: "assistant", content: [{ type: "text", text: "审查结论：通过" }], stopReason: "stop" },
			steps: 3,
			maxStepsReached: false,
			aborted: false,
			overflow: false,
		});
		expect(outcome.status).toBe("done");
		expect(run.status).toBe("done");
		expect(run.error).toBeUndefined();
		expect(title).toContain("已完成");
	});
});
