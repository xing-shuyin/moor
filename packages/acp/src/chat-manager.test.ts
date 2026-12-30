import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatManager } from "./chat-manager.js";
import type { ChatWorkerHandle, StartChatWorkerOptions } from "./chat-runner.js";
import type { AcpChatRecord, GatewayConfig } from "./types.js";

async function waitFor<T>(check: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 4000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("waitFor timed out");
}

function fakeWorkerFactory(options?: StartChatWorkerOptions): ChatWorkerHandle {
	let resolveClosed: () => void = () => {};
	const closed = new Promise<void>((resolve) => {
		resolveClosed = resolve;
	});
	return {
		async prompt(job) {
			options?.onInit?.({ protocolVersion: 1, agentInfo: { name: "fake" }, authMethods: [] });
			options?.onSession?.(`sess_fake_${Math.random().toString(16).slice(2, 8)}`);
			options?.onConfigOptions?.([
				{ id: "model", name: "Model", category: "model", type: "select", currentValue: "m1", options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
			]);
			job.onUpdate({
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: `reply:${job.prompt}` },
			} as never);
			return { stopReason: "end_turn", protocolVersion: 1 };
		},
		async setConfigOption(configId, value) {
			return [
				{ id: configId, name: "Model", category: "model", type: "select", currentValue: String(value), options: [{ value: "m1", name: "M1" }, { value: "m2", name: "M2" }] },
			];
		},
		cancel() {},
		close() {
			resolveClosed();
		},
		closed,
	};
}

describe("ChatManager persistence", () => {
	let dir = "";
	const config: GatewayConfig = {
		host: "127.0.0.1",
		port: 1,
		token: "chat-manager-test",
		cwd: process.cwd(),
		profiles: [{ id: "fake", command: "fake", args: [], permissionPolicy: "ask" }],
		limits: {
			maxDepth: 3,
			maxConcurrent: 4,
			taskTimeoutMs: 5000,
			permissionTimeoutMs: 5000,
			maxOutputChars: 10000,
			maxEvents: 50,
			retainTasks: 50,
			waitMaxSec: 30,
		},
		delegateMcpEnabled: false,
	};

	beforeAll(async () => {
		dir = await mkdtemp(join(tmpdir(), "app-acp-chat-"));
	});

	afterAll(async () => {
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
	});

	it("supports per-chat permissionPolicy/timeoutMs overrides and deleteChat", async () => {
		const permWorker = (options?: StartChatWorkerOptions): ChatWorkerHandle => {
			let resolveClosed: () => void = () => {};
			const closed = new Promise<void>((resolve) => {
				resolveClosed = resolve;
			});
			return {
				async prompt(job) {
					options?.onInit?.({ protocolVersion: 1, agentInfo: { name: "fake" }, authMethods: [] });
					options?.onSession?.("sess_perm");
					const response = await job.onPermission({
						sessionId: "sess_perm",
						toolCall: { toolCallId: "tc1", title: "Run tests", kind: "execute", status: "pending", rawInput: { command: "npm test" } },
						options: [
							{ optionId: "allow", name: "Allow", kind: "allow_once" },
							{ optionId: "reject", name: "Reject", kind: "reject_once" },
						],
					} as never);
					const outcome = response.outcome as { outcome: string; optionId?: string };
					job.onUpdate({
						sessionUpdate: "agent_message_chunk",
						content: { type: "text", text: `perm:${outcome.outcome === "selected" ? outcome.optionId : "cancelled"}` },
					} as never);
					return { stopReason: "end_turn", protocolVersion: 1 };
				},
				async setConfigOption() {
					return [];
				},
				cancel() {},
				close() {
					resolveClosed();
				},
				closed,
			};
		};
		// Profile default is "allow", but the per-chat override "ask" must keep the request pending for the host.
		const allowConfig: GatewayConfig = { ...config, profiles: [{ id: "fake", command: "fake", args: [], permissionPolicy: "allow" }] };
		const manager = new ChatManager(allowConfig, dir, { workerFactory: permWorker });
		await manager.init();
		const chat = manager.createChat({ agent: "fake", prompt: "hi", permissionPolicy: "ask" });
		const pending = await waitFor(async () => {
			const current = manager.getChat(chat.id);
			return current && current.approvals.some((item) => item.status === "pending") ? current : null;
		});
		expect(pending.turns[0]!.status).toBe("running");
		manager.respondApproval(chat.id, pending.approvals[0]!.id, { optionId: "allow" });
		const done = await waitFor(async () => {
			const current = manager.getChat(chat.id);
			return current && current.turns[0]?.status === "done" ? current : null;
		});
		expect(done.turns[0]!.output).toBe("perm:allow");
		expect(manager.deleteChat(chat.id)).toBe(true);
		expect(manager.getChat(chat.id)).toBeNull();
		expect(manager.deleteChat(chat.id)).toBe(false);
		await manager.shutdown();

		let rejectPrompt: ((error: Error) => void) | null = null;
		const hungWorker = (): ChatWorkerHandle => {
			let resolveClosed: () => void = () => {};
			const closed = new Promise<void>((resolve) => {
				resolveClosed = resolve;
			});
			return {
				prompt() {
					return new Promise((_resolve, reject) => {
						rejectPrompt = reject;
					});
				},
				async setConfigOption() {
					return [];
				},
				cancel() {
					rejectPrompt?.(new Error("task cancelled"));
					rejectPrompt = null;
				},
				close() {
					rejectPrompt?.(new Error("worker closed"));
					rejectPrompt = null;
					resolveClosed();
				},
				closed,
			};
		};
		const dir2 = await mkdtemp(join(tmpdir(), "app-acp-chat-timeout-"));
		const manager2 = new ChatManager(config, dir2, { workerFactory: hungWorker });
		try {
			await manager2.init();
			const slow = manager2.createChat({ agent: "fake", prompt: "slow", timeoutMs: 1_000 });
			const failed = await waitFor(async () => {
				const current = manager2.getChat(slow.id);
				return current && current.turns[0]?.status === "error" ? current : null;
			}, 4_000);
			expect(failed.turns[0]!.error).toBe("turn timed out after 1000ms");
			manager2.deleteChat(slow.id);
			await manager2.shutdown();
		} finally {
			await rm(dir2, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("persists completed turns and recovers stale running turns/approvals on restart", async () => {
		const manager = new ChatManager(config, dir, { workerFactory: fakeWorkerFactory });
		await manager.init();
		const chat = manager.createChat({ agent: "fake", prompt: "hello" });
		const done = await waitFor(async () => {
			const current = manager.getChat(chat.id);
			return current && current.turns[0]?.status === "done" ? current : null;
		});
		expect(done.turns[0]!.output).toBe("reply:hello");
		expect(done.sessionId).toBeTruthy();
		await manager.flushSave();
		await manager.shutdown();

		// Simulate a crash mid-turn with a pending permission request left in the ledger.
		const raw = JSON.parse(await readFile(join(dir, "chats.json"), "utf8")) as AcpChatRecord[];
		const stored = raw.find((item) => item.id === chat.id)!;
		stored.turns[0]!.status = "running";
		stored.turns[0]!.finishedAt = undefined;
		stored.approvals.push({
			id: "apr_stale",
			chatId: chat.id,
			turnId: stored.turns[0]!.id,
			sessionId: "sess",
			title: "Stale approval",
			options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
			createdAt: Date.now(),
			status: "pending",
		});
		await writeFile(join(dir, "chats.json"), JSON.stringify(raw, null, 2), "utf8");

		const restarted = new ChatManager(config, dir, { workerFactory: fakeWorkerFactory });
		await restarted.init();
		const loaded = restarted.getChat(chat.id)!;
		expect(loaded.turns[0]!.status).toBe("error");
		expect(loaded.turns[0]!.error).toBe("service restarted before turn completed");
		expect(loaded.turns[0]!.output).toBe("reply:hello");
		expect(loaded.approvals[0]!.status).toBe("cancelled");
		expect(loaded.approvals[0]!.response).toEqual({ outcome: "cancelled" });
		await restarted.shutdown();
	});

	it("supports injected ChatPersistence and restores permissionPolicy/timeoutMs overrides from it", async () => {
		const records = new Map<string, AcpChatRecord>();
		const persistence = {
			async load() {
				return structuredClone([...records.values()]);
			},
			async saveChats(chats: readonly AcpChatRecord[]) {
				for (const chat of chats) records.set(chat.id, structuredClone(chat));
			},
			async deleteChats(ids: readonly string[]) {
				for (const id of ids) records.delete(id);
			},
		};
		const m1 = new ChatManager(config, join(dir, "custom-p1"), { workerFactory: fakeWorkerFactory, persistence });
		await m1.init();
		const created = m1.createChat({
			agent: "fake",
			prompt: "hello",
			workspaceId: "ws_1",
			permissionPolicy: "allow",
			timeoutMs: 30_000,
		});
		await waitFor(() => m1.getChat(created.id)?.turns[0]?.status === "done");
		await m1.flushSave();
		await m1.shutdown();
		expect(records.has(created.id)).toBe(true);

		const m2 = new ChatManager(config, join(dir, "custom-p2"), { workerFactory: fakeWorkerFactory, persistence });
		await m2.init();
		const restored = m2.getChat(created.id)!;
		expect(restored.workspaceId).toBe("ws_1");
		expect(restored.permissionPolicy).toBe("allow");
		expect(restored.timeoutMs).toBe(30_000);
		expect(restored.turns[0]!.seq).toBe(1);
		expect(m2.deleteChat(created.id)).toBe(true);
		await m2.flushSave();
		await m2.shutdown();
		expect(records.has(created.id)).toBe(false);
	});
});
