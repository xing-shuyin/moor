import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AcpComponent } from "./component.js";
import type { GatewayConfig, ApprovalRecord, TaskRecord } from "./types.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const MOCK_AGENT = resolve(HERE, "..", "test-fixtures", "mock-agent.mjs");

function parseTool<T = Record<string, unknown>>(text: string): T {
	return JSON.parse(text) as T;
}

async function waitFor<T>(check: () => Promise<T | null | undefined | false> | T | null | undefined | false, timeoutMs = 8000, intervalMs = 50): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await check();
		if (value) return value;
		await new Promise((resolvePromise) => setTimeout(resolvePromise, intervalMs));
	}
	throw new Error("waitFor timed out");
}

describe("AcpComponent embedded tools", () => {
	let tempRoot = "";
	let workspace = "";
	let dataDir = "";
	let component: AcpComponent;

	beforeAll(async () => {
		tempRoot = await mkdtemp(join(tmpdir(), "app-acp-component-"));
		workspace = join(tempRoot, "workspace");
		dataDir = join(tempRoot, "acp-data");
		await mkdir(workspace, { recursive: true });
		const base = {
			command: process.execPath,
			args: [MOCK_AGENT],
			permissionPolicy: "allow" as const,
		};
		const config: GatewayConfig = {
			host: "127.0.0.1",
			port: 8799,
			token: "component-test-token-0123456789",
			cwd: workspace,
			profiles: [
				{ ...base, id: "mock", permissionPolicy: "ask" },
				{ ...base, id: "echo" },
				{ ...base, id: "allow", permissionPolicy: "allow" },
				{ ...base, id: "deny", permissionPolicy: "deny" },
			],
			limits: {
				maxDepth: 3,
				maxConcurrent: 4,
				taskTimeoutMs: 30_000,
				permissionTimeoutMs: 8000,
				maxOutputChars: 100_000,
				maxEvents: 100,
				retainTasks: 50,
				waitMaxSec: 30,
			},
			delegateMcpEnabled: true,
		};
		component = new AcpComponent({
			dataDir,
			config,
			seedDefaultPresets: false,
		});
		await component.init();
	});

	afterAll(async () => {
		if (component) await component.dispose();
		if (tempRoot) await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
	});

	it("exposes the direct ACP tools and lists sanitized profiles", async () => {
		expect(component.toolDefinitions.map((tool) => tool.name)).toEqual(["acp_chat"]);
		expect(component.toolDefinitions[0]!.readOnly).toBe(false);
		expect(component.toolDefinitions.filter((tool) => tool.readOnly).map((tool) => tool.name)).toEqual([]);
		expect(component.delegateCallbackPort).toBeGreaterThan(0);
		const res = await component.execute("acp_chat", { action: "agents" });
		expect(res.isError).toBeUndefined();
		const { profiles } = parseTool<{
			profiles: Array<Record<string, unknown>>;
		}>(res.text);
		expect(profiles.map((profile) => profile.id)).toEqual(["mock", "echo", "allow", "deny"]);
		expect(JSON.stringify(profiles)).not.toContain("command");
	});

	it("starts, waits, lists and reports a one-shot ACP task with temporary=true", async () => {
		const started = await component.execute("acp_chat", { action: "start", persistent: false, agent: "echo", prompt: "hello" }, { defaultCwd: workspace });
		expect(started.isError).toBeUndefined();
		const task = parseTool<{ id: string; cwd: string; temporary: boolean }>(started.text);
		expect(task.temporary).toBe(true);
		expect(task.cwd).toBe(workspace);

		const waited = await component.execute("acp_chat", {
			action: "wait",
			taskId: task.id,
			timeoutSec: 20,
			includeEvents: false,
		});
		expect(waited.isError).toBeUndefined();
		const done = parseTool<
			{
				status: string;
				outcome: string;
				result: string;
				temporary: boolean;
			} & Record<string, unknown>
		>(waited.text);
		expect(done).toMatchObject({
			status: "done",
			outcome: "succeeded",
			result: "echo:hello",
			temporary: true,
		});
		expect("events" in done).toBe(false);

		const status = await component.execute("acp_chat", {
			action: "read",
			taskId: task.id,
		});
		const snapshot = parseTool<{ events: unknown[]; temporary: boolean }>(status.text);
		expect(snapshot.temporary).toBe(true);
		expect(snapshot.events.length).toBeGreaterThan(0);

		const listed = await component.execute("acp_chat", {
			action: "list",
			limit: 10,
		});
		const items = parseTool<{
			items: Array<{ id: string; temporary: boolean }>;
		}>(listed.text).items;
		const item = items.find((entry) => entry.id === task.id);
		expect(item).toMatchObject({ id: task.id, temporary: true });
		const onlyTasks = await component.execute("acp_chat", {
			action: "list",
			persistent: false,
		});
		expect(parseTool<{ items: Array<{ temporary: boolean }> }>(onlyTasks.text).items.every((entry) => entry.temporary === true)).toBe(true);
	});

	it("exposes read-only task and approval snapshots for host viewers", async () => {
		const started = await component.execute(
			"acp_chat",
			{
				action: "start",
				persistent: false,
				agent: "echo",
				prompt: "viewer-read",
			},
			{ defaultCwd: workspace },
		);
		const taskId = parseTool<{ id: string }>(started.text).id;

		const listed = await component.listTasks(50);
		const row = listed.find((item) => item.id === taskId);
		expect(row).toMatchObject({ id: taskId, agent: "echo" });
		expect(listed.every((item) => !("delegateToken" in item))).toBe(true);

		const detail = await component.getTask(taskId);
		expect(detail).toMatchObject({
			id: taskId,
			prompt: "viewer-read",
			cwd: workspace,
		});
		expect(await component.getTask("task_missing_viewer")).toBeNull();

		const approvals = await component.listApprovals({ taskId });
		expect(Array.isArray(approvals)).toBe(true);
	});

	it("runs an independent multi-turn ACP chat on one persistent worker session", async () => {
		const chat = await component.createChat({
			agent: "echo",
			prompt: "hello",
			cwd: workspace,
		});
		expect(chat.title).toBe("hello");
		const first = await waitFor(async () => {
			const current = await component.getChat(chat.id);
			return current && current.turns[0]?.status === "done" ? current : null;
		});
		expect(first.turns[0]!.output).toBe("echo:hello");
		expect(first.sessionId).toBeTruthy();
		const sessionId = first.sessionId;

		await component.sendChatPrompt(chat.id, "again");
		const second = await waitFor(async () => {
			const current = await component.getChat(chat.id);
			return current && current.turns.length === 2 && current.turns[1]!.status === "done" ? current : null;
		});
		expect(second.turns[1]!.output).toBe("echo:again");
		expect(second.sessionId).toBe(sessionId);
		expect(second.turns.map((turn) => turn.prompt)).toEqual(["hello", "again"]);
		expect((await component.listChats(10)).some((item) => item.id === chat.id)).toBe(true);
	});

	it("supports multi-turn conversation, listing, reading and approvals through the acp_chat tool", async () => {
		type ChatToolReply = {
			id: string;
			ref: string;
			status: string;
			turnCount: number;
			hasMoreTurns: boolean;
			timedOut?: boolean;
			turns: Array<{ prompt: string; result: string; status: string }>;
			pendingApprovals: Array<{
				approvalId: string;
				options: Array<{ optionId: string }>;
			}>;
		};

		const started = await component.execute(
			"acp_chat",
			{
				action: "start",
				agent: "echo",
				prompt: "hello from tool",
				timeoutSec: 20,
				wait: true,
			},
			{ defaultCwd: workspace },
		);
		expect(started.isError).toBeUndefined();
		const first = parseTool<ChatToolReply>(started.text);
		expect(first.status).toBe("done");
		expect(first.turns[0]).toMatchObject({
			prompt: "hello from tool",
			result: "echo:hello from tool",
		});

		const followUp = await component.execute("acp_chat", {
			action: "send",
			chatId: first.ref,
			prompt: "second turn",
			timeoutSec: 20,
			wait: true,
		});
		const second = parseTool<ChatToolReply>(followUp.text);
		expect(second.id).toBe(first.id);
		expect(second.turns.at(-1)?.result).toBe("echo:second turn");

		const read = parseTool<ChatToolReply>(
			(
				await component.execute("acp_chat", {
					action: "read",
					chatId: first.id,
					limit: 1,
				})
			).text,
		);
		expect(read.turnCount).toBe(2);
		expect(read.hasMoreTurns).toBe(true);
		expect(read.turns).toHaveLength(1);

		const list = parseTool<{
			items: Array<{ id: string; temporary: boolean }>;
		}>((await component.execute("acp_chat", { action: "list", limit: 50 })).text);
		expect(list.items.find((item) => item.id === first.id)).toMatchObject({
			temporary: false,
		});

		const permissionStart = parseTool<ChatToolReply>(
			(
				await component.execute("acp_chat", {
					action: "start",
					agent: "mock",
					prompt: "permission:danger",
					wait: false,
				})
			).text,
		);
		const waiting = await waitFor(async () => {
			const detail = parseTool<ChatToolReply>(
				(
					await component.execute("acp_chat", {
						action: "read",
						chatId: permissionStart.id,
					})
				).text,
			);
			return detail.pendingApprovals.length ? detail : null;
		});
		expect(waiting.status).toBe("waiting_approval");
		const responded = parseTool<ChatToolReply>(
			(
				await component.execute("acp_chat", {
					action: "respond",
					approvalId: waiting.pendingApprovals[0]!.approvalId,
					optionId: "allow",
					timeoutSec: 20,
					wait: true,
				})
			).text,
		);
		expect(responded.turns.at(-1)?.result).toBe("permission:allow");

		const sleeping = parseTool<ChatToolReply>(
			(
				await component.execute("acp_chat", {
					action: "start",
					agent: "mock",
					prompt: "sleep:20000",
					wait: false,
				})
			).text,
		);
		await waitFor(async () => (await component.getChat(sleeping.id))?.sessionId);
		const stillRunning = parseTool<ChatToolReply>(
			(
				await component.execute("acp_chat", {
					action: "wait",
					chatId: sleeping.id,
					timeoutSec: 0,
				})
			).text,
		);
		expect(stillRunning.timedOut).toBe(true);
		const cancelled = parseTool<ChatToolReply>(
			(
				await component.execute("acp_chat", {
					action: "cancel",
					chatId: sleeping.id,
				})
			).text,
		);
		expect(cancelled.turns.at(-1)?.status).toBe("cancelled");
	}, 60_000);

	it("exposes and updates independent chat session config options", async () => {
		const chat = await component.createChat({
			agent: "echo",
			prompt: "hello",
			cwd: workspace,
		});
		const ready = await waitFor(async () => {
			const current = await component.getChat(chat.id);
			return current && current.turns[0]?.status === "done" && current.configOptions && current.configOptions.length > 0 ? current : null;
		});
		expect(ready.configOptions).toMatchObject([
			{
				id: "model",
				category: "model",
				type: "select",
				currentValue: "mock-1",
			},
			{
				id: "effort",
				category: "thought_level",
				type: "select",
				currentValue: "low",
			},
		]);
		const changed = await component.setChatConfigOption(chat.id, "model", "mock-2");
		expect(changed.configOptions?.find((option) => option.id === "model")?.currentValue).toBe("mock-2");
		await expect(component.setChatConfigOption(chat.id, "model", "nope")).rejects.toMatchObject({ status: 400 });
		expect((await component.getChat(chat.id))?.configOptions?.find((option) => option.id === "model")?.currentValue).toBe("mock-2");
	});

	it("lists selectable models alongside agent profiles via action=agents", async () => {
		const listed = parseTool<{ profiles: Array<{ id: string; models?: Array<{ value: string }>; defaultModel?: string }> }>(
			(await component.execute("acp_chat", { action: "agents", agent: "echo" })).text,
		);
		expect(listed.profiles).toHaveLength(1);
		expect(listed.profiles[0]!.id).toBe("echo");
		expect(listed.profiles[0]!.models?.map((m) => m.value)).toEqual(["mock-1", "mock-2"]);
		expect(listed.profiles[0]!.defaultModel).toBe("mock-1");
		// Temp probe chat is cleaned up and hidden from user-facing list.
		const chats = await component.listChats();
		expect(chats.some((c) => c.agent === "echo" && c.turns.length === 0)).toBe(false);
	}, 60_000);

	it("selects model at start before the first prompt and supports config action", async () => {
		const started = parseTool<{ id: string; reply: string }>(
			(await component.execute("acp_chat", { action: "start", agent: "echo", prompt: "model?", model: "mock-2", persistent: true, wait: true })).text,
		);
		expect(started.id).toBeTruthy();
		expect(started.reply).toContain("model=mock-2");

		// Switch model on the live chat and verify follow-up turns use it.
		const configured = parseTool<{ currentModel?: string }>(
			(await component.execute("acp_chat", { action: "config", chatId: started.id, model: "Mock One" })).text,
		);
		expect(configured.currentModel).toBe("mock-1");
		const followed = parseTool<{ reply: string }>(
			(await component.execute("acp_chat", { action: "send", chatId: started.id, prompt: "model?", wait: true })).text,
		);
		expect(followed.reply).toContain("model=mock-1");

		// Invalid model fails synchronously and lists available options instead of burning a default-model turn.
		const invalid = await component.execute("acp_chat", { action: "start", agent: "echo", prompt: "hi", model: "does-not-exist", persistent: true });
		expect(invalid.isError).toBe(true);
		expect(invalid.text).toContain("mock-1");
		expect(invalid.text).toContain("mock-2");
	}, 60_000);

	it("answers independent chat permission approvals and cancels an active turn", async () => {
		const chat = await component.createChat({
			agent: "mock",
			prompt: "permission:danger",
			cwd: workspace,
		});
		const waiting = await waitFor(async () => {
			const current = await component.getChat(chat.id);
			return current && current.approvals.some((approval) => approval.status === "pending") ? current : null;
		});
		const pending = waiting.approvals.find((approval) => approval.status === "pending")!;
		expect(pending.title).toBe("Run risky command");
		expect(pending.options.map((option) => option.optionId)).toEqual(["allow", "reject"]);
		await component.respondChatApproval(chat.id, pending.id, {
			optionId: "allow",
		});
		const done = await waitFor(async () => {
			const current = await component.getChat(chat.id);
			return current && current.turns[0]?.status === "done" ? current : null;
		});
		expect(done.turns[0]!.output).toBe("permission:allow");
		expect(done.approvals[0]!.status).toBe("answered");
		expect(done.approvals[0]!.response).toEqual({
			outcome: "selected",
			optionId: "allow",
		});

		const sleeping = await component.createChat({
			agent: "mock",
			prompt: "sleep:20000",
			cwd: workspace,
		});
		await waitFor(async () => {
			const current = await component.getChat(sleeping.id);
			return current?.sessionId ? current : null;
		});
		await component.cancelChat(sleeping.id);
		const cancelled = await waitFor(async () => {
			const current = await component.getChat(sleeping.id);
			return current && current.turns[0]?.status === "cancelled" ? current : null;
		}, 6000);
		expect(cancelled.turns[0]!.stopReason).toBe("cancelled");

		await component.sendChatPrompt(sleeping.id, "after-cancel");
		const followed = await waitFor(async () => {
			const current = await component.getChat(sleeping.id);
			return current && current.turns.length === 2 && current.turns[1]!.status === "done" ? current : null;
		}, 8000);
		expect(followed.turns[1]!.output).toBe("echo:after-cancel");
	});

	it("queues and answers permission approvals through acp_chat approvals / respond", async () => {
		const started = await component.execute(
			"acp_chat",
			{
				action: "start",
				persistent: false,
				agent: "mock",
				prompt: "permission:danger",
			},
			{ defaultCwd: workspace },
		);
		const taskId = parseTool<{ id: string }>(started.text).id;
		const approval = await waitFor(async () => {
			const res = await component.execute("acp_chat", {
				action: "approvals",
				taskId,
			});
			const data = parseTool<{ approvals: ApprovalRecord[] }>(res.text);
			return data.approvals[0];
		});
		expect(approval.title).toBe("Run risky command");
		const responded = await component.execute("acp_chat", {
			action: "respond",
			approvalId: approval.id,
			optionId: "allow",
			wait: false,
		});
		expect(responded.isError).toBeUndefined();
		const waited = await component.execute("acp_chat", {
			action: "wait",
			taskId,
			timeoutSec: 15,
			includeEvents: false,
		});
		expect(parseTool<{ status: string; result: string }>(waited.text)).toMatchObject({
			status: "done",
			result: "permission:allow",
		});
	});

	it("cancels a running task and returns tool errors as isError results", async () => {
		const started = await component.execute(
			"acp_chat",
			{
				action: "start",
				persistent: false,
				agent: "mock",
				prompt: "sleep:20000",
			},
			{ defaultCwd: workspace },
		);
		const taskId = parseTool<{ id: string }>(started.text).id;
		await waitFor(async () => {
			const res = await component.execute("acp_chat", {
				action: "read",
				taskId,
			});
			const snapshot = parseTool<{
				events: Array<{ kind: string; text?: string }>;
			}>(res.text);
			return snapshot.events.some((event) => event.kind === "agent_message_chunk" && event.text === "sleeping");
		});
		await component.execute("acp_chat", {
			action: "cancel",
			taskId,
			cascade: true,
		});
		const waited = await component.execute("acp_chat", {
			action: "wait",
			taskId,
			timeoutSec: 10,
			includeEvents: false,
		});
		expect(parseTool<{ status: string }>(waited.text).status).toBe("cancelled");

		const missing = await component.execute("acp_chat", {
			action: "wait",
			taskId: "task_missing",
		});
		expect(missing.isError).toBe(true);
		const unknown = await component.execute("acp_does_not_exist");
		expect(unknown.isError).toBe(true);
	});

	it("lets an ACP agent delegate to another ACP agent through the internal worker bridge", async () => {
		const started = await component.execute(
			"acp_chat",
			{
				action: "start",
				persistent: false,
				agent: "mock",
				prompt: "delegate:echo:hello child",
			},
			{ defaultCwd: workspace },
		);
		const parentId = parseTool<{ id: string }>(started.text).id;
		const waited = await component.execute("acp_chat", {
			action: "wait",
			taskId: parentId,
			timeoutSec: 25,
			includeEvents: false,
		});
		const parent = parseTool<{
			status: string;
			result: string;
			tools: Array<{ status?: string }>;
		}>(waited.text);
		expect(parent.status).toBe("done");
		expect(parent.result).toMatch(/^delegate:result:/);
		expect(parent.tools.some((item) => item.status === "completed")).toBe(true);

		const listed = await component.execute("acp_chat", {
			action: "list",
			persistent: false,
			limit: 200,
		});
		const tasks = parseTool<{
			items: Array<{
				id: string;
				parentTaskId?: string;
				agent: string;
				status: string;
				depth: number;
				temporary: boolean;
			}>;
		}>(listed.text).items;
		expect(tasks.find((item) => item.id === parentId)).toMatchObject({
			temporary: true,
		});
		const child = tasks.find((item) => item.parentTaskId === parentId);
		expect(child).toMatchObject({
			agent: "echo",
			status: "done",
			depth: 1,
			temporary: true,
		});
	});

	it("supports steer interruption and queue mode on a busy persistent chat", async () => {
		const chat = await component.createChat({ agent: "mock", prompt: "sleep:30000" });
		await waitFor(async () => {
			const c = await component.getChat(chat.id);
			return c?.turns.some((t) => t.status === "running" && t.events.some((e) => e.text === "sleeping"));
		}, 10_000);

		// queue mode: does not interrupt running turn
		await component.execute("acp_chat", { action: "send", chatId: chat.id, prompt: "queued-later", mode: "queue", wait: false });
		let c = await component.getChat(chat.id);
		expect(c?.turns.at(-2)?.status).toBe("running");
		expect(c?.turns.at(-1)?.status).toBe("queued");

		// steer mode: interrupts running turn and runs new prompt next
		const steerRes = await component.execute("acp_chat", { action: "send", chatId: chat.id, prompt: "steer-now", mode: "steer", timeoutSec: 20, wait: true }, { defaultCwd: workspace });
		expect(steerRes.isError).toBeUndefined();
		c = await component.getChat(chat.id);
		const steerTurn = c?.turns.find((t) => t.prompt === "steer-now");
		expect(steerTurn?.status).toBe("done");
		const cancelledTurns = c?.turns.filter((t) => t.status === "cancelled") ?? [];
		expect(cancelledTurns.some((t) => t.stopReason === "steer")).toBe(true);
	}, 40_000);

	it("delivers peer replies and one-shot parallel task completions back to the host conversation inbox", async () => {
		type InboxNotice = { conversationId: string; title: string; body: string };
		const notices: InboxNotice[] = [];
		((component as unknown as Record<string, unknown>).options as Record<string, unknown>).notifyConversation = async (conversationId: string, msg: { title: string; body: string }) => {
			notices.push({ conversationId, ...msg });
		};

		const context = { defaultCwd: workspace, conversationId: "conv_main_1" };
		const started = await component.execute("acp_chat", { action: "start", agent: "echo", prompt: "async hello", wait: false }, context);
		const chatId = parseTool<{ id: string }>(started.text).id;

		await waitFor(async () => (await component.getChat(chatId))?.turns[0]?.status === "done", 10_000);
		notices.length = 0;
		const sent = await component.execute("acp_chat", { action: "send", chatId, prompt: "async ping", wait: false }, context);
		expect(sent.isError).toBeUndefined();

		await waitFor(() => notices.some((n) => n.body.includes("echo:async ping")), 15_000);
		expect(notices.every((n) => n.conversationId === "conv_main_1")).toBe(true);

		notices.length = 0;
		await component.execute("acp_chat", { action: "start", persistent: false, agent: "echo", prompt: "parallel job", wait: false }, context);
		await waitFor(() => notices.some((n) => n.title.includes("并行任务") && n.body.includes("echo:parallel job")), 15_000);
	}, 40_000);

	it("supports ACP-to-ACP automatic reply routing without polling", async () => {
		const bridgeFn = (component as unknown as { handleBridgeToolCall: (sender: string, args: Record<string, unknown>) => Promise<{ text: string }> }).handleBridgeToolCall.bind(component);
		const peerRes = await component.execute("acp_chat", { action: "start", agent: "echo", prompt: "peer init", wait: true, timeoutSec: 20 });
		const peerId = parseTool<{ id: string }>(peerRes.text).id;
		const callerRes = await component.execute("acp_chat", { action: "start", agent: "echo", prompt: "caller init", wait: true, timeoutSec: 20 });
		const callerId = parseTool<{ id: string }>(callerRes.text).id;

		// Default bridge peer send is non-interrupting queue + async push.
		await bridgeFn(callerId, { action: "send", chatId: peerId, prompt: "from-caller" });
		const peerQueued = await component.getChat(peerId);
		expect(peerQueued?.turns.some((t) => t.prompt === "from-caller" && t.deliveryMode === "queue")).toBe(true);
		await waitFor(async () => {
			const full = await component.getChat(callerId);
			return full?.turns.some((t) => t.prompt.includes("来自 ACP 会话") && (t.result || "").includes("echo:from-caller"));
		}, 15_000);

		// Synchronous wait=true returns peer reply inline without pushing a duplicate reply turn.
		const callerBefore = await component.getChat(callerId);
		const syncRes = parseTool<{ reply: string; replyStatus: string }>((await bridgeFn(callerId, { action: "send", chatId: peerId, prompt: "sync-hello", wait: true, timeoutSec: 15 })).text);
		expect(syncRes.reply).toContain("echo:sync-hello");
		expect(syncRes.replyStatus).toBe("done");
		const peerAfterSync = await component.getChat(peerId);
		expect(peerAfterSync?.turns.some((t) => t.prompt === "sync-hello" && !t.replyTo)).toBe(true);
		// action=wait via bridge is available and returns current status without error.
		const bridgeWait = parseTool<{ id: string }>((await bridgeFn(callerId, { action: "wait", chatId: peerId, timeoutSec: 5 })).text);
		expect(bridgeWait.id).toBe(peerId);

		// noReply=true async send delivers to peer without pushing a reply back to caller.
		const callerBeforeNoReply = callerBefore?.turns.length ?? 0;
		await bridgeFn(callerId, { action: "send", chatId: peerId, prompt: "closing-note", noReply: true });
		await new Promise((r) => setTimeout(r, 800));
		const callerAfter = await component.getChat(callerId);
		expect(callerAfter?.turns.some((t) => t.prompt.includes("closing-note"))).toBe(false);
		expect((callerBeforeNoReply ?? 0) >= 0).toBe(true);
	}, 40_000);

	it("lets a bridge caller deliver a message to its origin main conversation via targetConversation or chatId=main", async () => {
		const notices: Array<{ conversationId: string; body: string }> = [];
		((component as unknown as Record<string, unknown>).options as Record<string, unknown>).notifyConversation = async (conversationId: string, msg: { title: string; body: string }) => {
			notices.push({ conversationId, body: msg.body });
		};
		const context = { defaultCwd: workspace, conversationId: "conv_origin_main" };
		const callerRes = await component.execute("acp_chat", { action: "start", agent: "echo", prompt: "origin main worker", wait: true, timeoutSec: 20 }, context);
		const callerId = parseTool<{ id: string }>(callerRes.text).id;
		const bridgeFn = (component as unknown as { handleBridgeToolCall: (sender: string, args: Record<string, unknown>) => Promise<{ text: string }> }).handleBridgeToolCall.bind(component);

		await bridgeFn(callerId, { action: "send", targetConversation: true, prompt: "hello-from-worker-1" });
		await bridgeFn(callerId, { action: "send", chatId: "main", prompt: "hello-from-worker-2" });

		await waitFor(() => notices.length >= 2, 10_000);
		expect(notices.every((n) => n.conversationId === "conv_origin_main")).toBe(true);
		expect(notices.map((n) => n.body).join(String.fromCharCode(10))).toContain("hello-from-worker-1");
	}, 40_000);
});

describe("chat-bridge MCP stdio script", () => {
	it("advertises peer-to-peer direct chat and on-demand loading guidance", async () => {
		const { spawn } = await import("node:child_process");
		const script = join(import.meta.dirname, "chat-bridge-mcp.mjs");
		const child = spawn(process.execPath, [script], {
			env: { ...process.env, ACP_CHAT_BRIDGE_URL: "http://127.0.0.1:1", ACP_CHAT_BRIDGE_TOKEN: "tok" },
			stdio: ["pipe", "pipe", "pipe"],
		});
		try {
			const replies = new Map<number, Record<string, unknown>>();
			let buf = "";
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				buf += chunk;
				let idx;
				while ((idx = buf.indexOf(String.fromCharCode(10))) >= 0) {
					const line = buf.slice(0, idx).trim();
					buf = buf.slice(idx + 1);
					if (line) {
						const msg = JSON.parse(line);
						if (msg.id) replies.set(msg.id, msg.result as Record<string, unknown>);
					}
				}
			});
			const call = (id: number, method: string, params?: unknown) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + String.fromCharCode(10));
			call(1, "initialize", { protocolVersion: "2025-06-18" });
			call(2, "tools/list");
			await waitFor(() => replies.has(1) && replies.has(2), 10_000);
			expect(String(replies.get(1)?.instructions)).toContain("tool_search");
			const tools = (replies.get(2)?.tools as Array<{ name: string; description: string; inputSchema?: { properties?: Record<string, unknown> } }>).filter((t) => t.name === "acp_chat");
			expect(tools).toHaveLength(1);
			expect(tools[0].description).toContain("peer-to-peer");
			expect(tools[0].description).toContain("targetConversation=true");
			expect(tools[0].description).toContain('wait=true');
			const props = tools[0].inputSchema?.properties ?? {};
			for (const key of ["wait", "noReply", "timeoutSec", "mode", "model"]) {
				expect(props).toHaveProperty(key);
			}
			const actionSchema = props.action as { enum?: string[] };
			expect(actionSchema.enum).toContain("wait");

			// Keep guide.ts constants in sync with the standalone MCP script strings.
			const { ACP_BRIDGE_TOOL_DESCRIPTION } = await import("./chat-bridge-guide.js");
			expect(tools[0].description).toBe(ACP_BRIDGE_TOOL_DESCRIPTION);
		} finally {
			child.kill();
		}
	});

	it("forwards wait=true and default queue mode through the stdio bridge HTTP callback", async () => {
		const http = await import("node:http");
		const { spawn } = await import("node:child_process");
		const received: Array<Record<string, unknown>> = [];
		const server = http.createServer((req, res) => {
			let body = "";
			req.on("data", (c) => (body += c));
			req.on("end", () => {
				received.push(JSON.parse(body || "{}") as Record<string, unknown>);
				res.writeHead(200, { "Content-Type": "application/json" });
				res.end(JSON.stringify({ text: JSON.stringify({ reply: "pong", replyStatus: "done" }) }));
			});
		});
		await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise()));
		const addr = server.address();
		const port = typeof addr === "object" && addr ? addr.port : 0;
		const script = join(import.meta.dirname, "chat-bridge-mcp.mjs");
		const child = spawn(process.execPath, [script], {
			env: { ...process.env, ACP_CHAT_BRIDGE_URL: `http://127.0.0.1:${port}`, ACP_CHAT_BRIDGE_TOKEN: "tok" },
			stdio: ["pipe", "pipe", "pipe"],
		});
		try {
			const replies = new Map<number, { result?: { content?: Array<{ text: string }> } }>();
			let buf = "";
			child.stdout.setEncoding("utf8");
			child.stdout.on("data", (chunk: string) => {
				buf += chunk;
				let idx;
				while ((idx = buf.indexOf(String.fromCharCode(10))) >= 0) {
					const line = buf.slice(0, idx).trim();
					buf = buf.slice(idx + 1);
					if (line) {
						const msg = JSON.parse(line);
						if (msg.id) replies.set(msg.id, msg);
					}
				}
			});
			const call = (id: number, method: string, params?: unknown) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }) + String.fromCharCode(10));
			call(10, "tools/call", { name: "acp_chat", arguments: { action: "send", chatId: "peer_x", prompt: "hi", wait: true, timeoutSec: 30 } });
			call(11, "tools/call", { name: "acp_chat", arguments: { action: "wait", chatId: "peer_x", timeoutSec: 5 } });
			await waitFor(() => replies.has(10) && replies.has(11), 10_000);
			expect(received).toHaveLength(2);
			expect(received[0]).toMatchObject({ action: "send", chatId: "peer_x", wait: true, mode: "queue", timeoutSec: 30 });
			expect(received[1]).toMatchObject({ action: "wait", chatId: "peer_x" });
			expect(replies.get(10)?.result?.content?.[0]?.text).toContain("pong");
		} finally {
			child.kill();
			await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
		}
	}, 20_000);
});
