import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ChatManager, type ChatTurnWaitResult } from "./chat-manager.js";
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

/** Worker whose first `agent_message_chunk` is emitted immediately, then blocks until `release(prompt)` is called. */
function gatedWorkerFactory() {
	const gates = new Map<string, { promise: Promise<void>; resolve: () => void }>();
	const gate = (key: string) => {
		let entry = gates.get(key);
		if (!entry) {
			let resolve: () => void = () => {};
			const promise = new Promise<void>((resolvePromise) => {
				resolve = resolvePromise;
			});
			entry = { promise, resolve };
			gates.set(key, entry);
		}
		return entry;
	};
	const factory = (options?: StartChatWorkerOptions): ChatWorkerHandle => {
		let resolveClosed: () => void = () => {};
		const closed = new Promise<void>((resolve) => {
			resolveClosed = resolve;
		});
		return {
			async prompt(job) {
				options?.onInit?.({ protocolVersion: 1, agentInfo: { name: "fake" }, authMethods: [] });
				options?.onSession?.(`sess_${job.prompt}`);
				// Emit off the createChat stack so observers registered right after createChat see the stream.
				await new Promise((resolve) => setTimeout(resolve, 0));
				job.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `working:${job.prompt}` } } as never);
				await gate(job.prompt).promise;
				job.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: `done:${job.prompt}` } } as never);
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
	return { factory, release: (key: string) => gate(key).resolve() };
}

describe("ChatManager event-driven waiting", () => {
	let dir = "";
	const config: GatewayConfig = {
		host: "127.0.0.1",
		port: 1,
		token: "chat-manager-wait-test",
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
		dir = await mkdtemp(join(tmpdir(), "app-acp-chat-wait-"));
	});

	afterAll(async () => {
		if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {});
	});

	it("wakes waiters and observers from turn events, and honours timeout/abort/delete", async () => {
		const { factory, release } = gatedWorkerFactory();
		const manager = new ChatManager(config, join(dir, "wait-1"), { workerFactory: factory });
		await manager.init();
		try {
			const seen: string[] = [];
			const chat = manager.createChat({ agent: "fake", prompt: "slow" });
			const unsubscribe = manager.observeChat(chat.id, (_chat, _turn, event) => seen.push(event.kind));
			let settled: ChatTurnWaitResult | null = null;
			const waiting = manager.waitForChatTurn(chat.id, { timeoutMs: 5000 }).then((result) => {
				settled = result;
				return result;
			});
			// `task_started` fires inside createChat (before the subscriber exists); the streamed chunk proves the turn is live.
			await waitFor(() => seen.includes("agent_message_chunk"));
			// Parked on the event, not spinning: nothing resolves while the turn is still running.
			await new Promise((resolve) => setTimeout(resolve, 40));
			expect(settled).toBeNull();
			release("slow");
			const result = await waiting;
			expect(result.timedOut).toBe(false);
			expect(result.chat?.turns[result.chat.turns.length - 1]?.status).toBe("done");
			expect(seen).toContain("task_finished");

			// Already idle → resolves immediately (no waiting, no timeout flag).
			const idle = await manager.waitForChatTurn(chat.id, { timeoutMs: 5000 });
			expect(idle.timedOut).toBe(false);
			expect(idle.chat?.turns[idle.chat.turns.length - 1]?.status).toBe("done");

			// Timeout while busy → timedOut flag with the live (still running) chat.
			manager.sendPrompt(chat.id, "hang", { mode: "queue" });
			await waitFor(() => manager.getChat(chat.id)?.turns.some((turn) => turn.prompt === "hang" && turn.status === "running"));
			const timedOut = await manager.waitForChatTurn(chat.id, { timeoutMs: 30 });
			expect(timedOut.timedOut).toBe(true);
			expect(timedOut.chat?.turns[timedOut.chat.turns.length - 1]?.status).toBe("running");

			// AbortSignal → resolves with aborted flag.
			const abort = new AbortController();
			const abortedWait = manager.waitForChatTurn(chat.id, { timeoutMs: 5000, signal: abort.signal });
			abort.abort();
			const aborted = await abortedWait;
			expect(aborted.aborted).toBe(true);

			// deleteChat releases a pending wait with chat: null instead of hanging.
			const deleting = manager.waitForChatTurn(chat.id, { timeoutMs: 5000 });
			manager.deleteChat(chat.id);
			const deleted = await deleting;
			expect(deleted.chat).toBeNull();
			unsubscribe();
			release("hang");
		} finally {
			release("slow");
			release("hang");
			await manager.shutdown().catch(() => {});
		}
	});

	it("stops delivering turn events after unsubscribe", async () => {
		const { factory, release } = gatedWorkerFactory();
		const manager = new ChatManager(config, join(dir, "wait-2"), { workerFactory: factory });
		await manager.init();
		try {
			const seen: string[] = [];
			const chat = manager.createChat({ agent: "fake", prompt: "fast" });
			const unsubscribe = manager.observeChat(chat.id, (_chat, _turn, event) => seen.push(event.kind));
			release("fast");
			await manager.waitForChatTurn(chat.id, { timeoutMs: 5000 });
			await waitFor(() => seen.includes("task_finished"));
			unsubscribe();
			const before = seen.length;
			manager.sendPrompt(chat.id, "fast-2", { mode: "queue" });
			release("fast-2");
			await manager.waitForChatTurn(chat.id, { timeoutMs: 5000 });
			await new Promise((resolve) => setTimeout(resolve, 20));
			expect(seen.length).toBe(before);
		} finally {
			await manager.shutdown().catch(() => {});
		}
	});
});
