import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AcpComponent, type AcpChatRecord, type ChatApprovalRecord, type ChatTurnObserver, type ChatTurnRecord, type ChatTurnWaitResult, type TaskEvent } from "@app/acp";
import type { SettingsService } from "../../settings/index.js";
import type { MagpieService } from "../../magpie/index.js";
import { AutoSessions } from "./sessions.js";

const ROOT = process.platform === "win32" ? "D:\\app\\data\\auto-runs\\auto_test\\work" : "/tmp/auto_test/work";

function makeTurn(prompt: string, overrides: Partial<ChatTurnRecord> = {}): ChatTurnRecord {
	return {
		id: "turn_1",
		prompt,
		status: "running",
		createdAt: Date.now(),
		startedAt: Date.now(),
		output: "",
		thinking: "",
		tools: [],
		events: [],
		...overrides,
	};
}

function makeChat(id: string, agent: string, prompt: string, turn = makeTurn(prompt), approvals: ChatApprovalRecord[] = []): AcpChatRecord {
	const now = Date.now();
	return { id, agent, title: "auto", cwd: ROOT, createdAt: now, updatedAt: now, turns: [turn], approvals };
}

function approval(id: string, turnId: string, kind: string, rawInput: Record<string, unknown>): ChatApprovalRecord {
	return {
		id,
		chatId: "chat_1",
		turnId,
		sessionId: "sess",
		title: `${kind} tool`,
		toolCall: { kind, title: `${kind} tool`, rawInput },
		options: [
			{ optionId: "allow_once", name: "Allow once", kind: "allow_once" },
			{ optionId: "reject_once", name: "Reject once", kind: "reject_once" },
		],
		createdAt: Date.now(),
		status: "pending",
	};
}

class FakeAcp {
	chats = new Map<string, AcpChatRecord>();
	created: Array<Record<string, unknown>> = [];
	responses: Array<{ chatId: string; approvalId: string; optionId?: string; cancel?: boolean }> = [];
	deleted: string[] = [];
	canceled: string[] = [];
	onRespond: ((chat: AcpChatRecord, approvalId: string, input: { optionId?: string; cancel?: boolean }) => void) | null = null;
	pendingTurn: { chat: AcpChatRecord; turn: ChatTurnRecord } | null = null;
	private observers = new Map<string, Set<ChatTurnObserver>>();
	private waiters = new Map<string, Set<() => void>>();
	private seq = 0;

	async listProfiles() {
		return [{ id: "claude", name: "Claude Code", description: "", permissionPolicy: "ask" as const, maxConcurrent: 4 }];
	}
	async createChat(input: { agent: string; prompt: string; cwd?: string; timeoutMs?: number; permissionPolicy?: string }) {
		this.created.push({ ...input });
		const chat = this.pendingTurn?.chat ?? makeChat("chat_1", input.agent, input.prompt);
		if (!this.pendingTurn) {
			chat.cwd = input.cwd ?? ROOT;
			chat.agent = input.agent;
			chat.turns[0]!.prompt = input.prompt;
		} else {
			this.pendingTurn = null;
		}
		this.chats.set(chat.id, chat);
		return chat;
	}
	async getChat(id: string) {
		return this.chats.get(id) ?? null;
	}

	/** Mirrors ChatManager:订阅回合事件，并补发当前待决审批（真实实现里发生在回合进行中）。 */
	async observeChat(chatId: string, observer: ChatTurnObserver): Promise<() => void> {
		let set = this.observers.get(chatId);
		if (!set) {
			set = new Set();
			this.observers.set(chatId, set);
		}
		set.add(observer);
		const chat = this.chats.get(chatId);
		for (const approval of chat?.approvals ?? []) {
			if (approval.status !== "pending") continue;
			const turn = chat?.turns.find((item) => item.id === approval.turnId);
			if (!turn) continue;
			const event: TaskEvent = { seq: ++this.seq, at: Date.now(), kind: "approval_requested", approvalId: approval.id, title: approval.title, status: "pending" };
			queueMicrotask(() => observer(chat!, turn, event));
		}
		return () => {
			set!.delete(observer);
			if (set!.size === 0) this.observers.delete(chatId);
		};
	}

	/** Mirrors ChatManager:事件驱动的空闲等待（无轮询）。 */
	async waitForChatTurn(chatId: string, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<ChatTurnWaitResult> {
		const state = () => {
			const chat = this.chats.get(chatId) ?? null;
			const last = chat?.turns[chat.turns.length - 1];
			return { chat, busy: last?.status === "queued" || last?.status === "running" };
		};
		if (!state().busy) return { chat: state().chat, timedOut: false, aborted: false };
		if (options.signal?.aborted) return { chat: state().chat, timedOut: false, aborted: true };
		return new Promise<ChatTurnWaitResult>((resolvePromise) => {
			let timer: NodeJS.Timeout | null = null;
			let set = this.waiters.get(chatId);
			if (!set) {
				set = new Set();
				this.waiters.set(chatId, set);
			}
			const waiters = set;
			const cleanup = () => {
				if (timer) clearTimeout(timer);
				timer = null;
				waiters.delete(waiter);
				options.signal?.removeEventListener("abort", onAbort);
			};
			const waiter = () => {
				if (state().busy) return;
				cleanup();
				resolvePromise({ chat: state().chat, timedOut: false, aborted: false });
			};
			const onAbort = () => {
				cleanup();
				resolvePromise({ chat: state().chat, timedOut: false, aborted: true });
			};
			waiters.add(waiter);
			options.signal?.addEventListener("abort", onAbort, { once: true });
			if (typeof options.timeoutMs === "number") {
				timer = setTimeout(() => {
					cleanup();
					resolvePromise({ chat: state().chat, timedOut: true, aborted: false });
				}, options.timeoutMs);
			}
		});
	}

	private emit(chat: AcpChatRecord, turn: ChatTurnRecord | undefined, event: Omit<TaskEvent, "seq" | "at">): void {
		const full: TaskEvent = { seq: ++this.seq, at: Date.now(), ...event };
		if (turn) {
			for (const observer of [...(this.observers.get(chat.id) ?? [])]) observer(chat, turn, full);
		}
		for (const waiter of [...(this.waiters.get(chat.id) ?? [])]) waiter();
	}

	async respondChatApproval(chatId: string, approvalId: string, input: { optionId?: string; cancel?: boolean }) {
		this.responses.push({ chatId, approvalId, ...input });
		const chat = this.chats.get(chatId)!;
		const approval = chat.approvals.find((item) => item.id === approvalId);
		if (approval && approval.status === "pending") {
			approval.status = "answered";
			approval.response = input.optionId ? { outcome: "selected", optionId: input.optionId } : { outcome: "cancelled" };
		}
		this.onRespond?.(chat, approvalId, input);
		this.emit(chat, chat.turns.find((item) => item.id === approval?.turnId) ?? chat.turns[chat.turns.length - 1], {
			kind: "approval_resolved",
			approvalId,
			status: "answered",
		});
		return chat;
	}
	async cancelChat(chatId: string) {
		this.canceled.push(chatId);
		const chat = this.chats.get(chatId);
		if (chat) {
			for (const turn of chat.turns) {
				if (turn.status === "running" || turn.status === "queued") {
					turn.status = "cancelled";
					turn.finishedAt = Date.now();
					turn.output = "partial output";
					this.emit(chat, turn, { kind: "task_cancelled", status: "cancelled" });
				}
			}
			for (const approval of chat.approvals) {
				if (approval.status === "pending") approval.status = "cancelled";
			}
		}
		return chat;
	}
	async deleteChat(chatId: string) {
		this.deleted.push(chatId);
		return this.chats.delete(chatId);
	}
}

function setup(acp: FakeAcp) {
	const driver = new AutoSessions({
		magpie: {} as MagpieService,
		settings: { get: async () => ({}) } as unknown as SettingsService,
		acp: acp as unknown as AcpComponent,
	});
	return driver;
}

describe("AutoSessions ACP driver", () => {
	it("runs an ACP executor, allows safe in-root commands, records the JSON handover and deletes the chat", async () => {
		const acp = new FakeAcp();
		const chat = makeChat("chat_1", "claude", "prompt", makeTurn("prompt"));
		const turn = chat.turns[0]!;
		chat.approvals.push(approval("apr_safe", turn.id, "execute", { command: "npm test" }));
		chat.approvals.push(approval("apr_danger", turn.id, "execute", { command: "git push origin main" }));
		chat.approvals.push(approval("apr_escape", turn.id, "edit", { file_path: "D:\\pi-web-ui\\src\\x.ts" }));
		acp.pendingTurn = { chat, turn };
		let snapshotDuringRun: number | null = null;
		acp.onRespond = (current, _approvalId, _input) => {
			snapshotDuringRun = driver.liveSnapshot("session_1")?.messages.length ?? null;
			if (current.approvals.every((item) => item.status !== "pending")) {
				turn.status = "done";
				turn.tools.push({ toolCallId: "call_1", title: "bash", name: "bash", kind: "execute", rawInput: { command: "npm test" }, updatedAt: Date.now() });
				turn.thinking = "先跑测试";
				turn.output =
					'修改完成。\n```json\n{"handover":{"status":"milestone_ready","summary":"实现 add 并验证","decisions":["用加法"],"nextSteps":["收口"]}}\n```';
				turn.usage = { inputTokens: 120, outputTokens: 30 };
				turn.finishedAt = Date.now();
			}
		};
		const driver = setup(acp);
		const handovers: unknown[] = [];
		const result = await driver.run({
			sessionId: "session_1",
			runId: "run_1",
			role: "executor",
			model: { provider: "acp", id: "acp:claude" },
			root: ROOT,
			workspace: { id: "ws", name: "ws", kind: "local", path: ROOT, createdAt: 0 },
			prompt: "实现 add",
			handlers: {
				finish: async (handover) => {
					handovers.push(handover);
					return "ok";
				},
			},
			timeoutMs: 60_000,
		});
		expect(acp.created[0]).toMatchObject({ agent: "claude", cwd: ROOT, permissionPolicy: "ask", timeoutMs: 60_000 });
		expect(acp.responses).toEqual([
			{ chatId: "chat_1", approvalId: "apr_safe", optionId: "allow_once" },
			{ chatId: "chat_1", approvalId: "apr_danger", optionId: "reject_once" },
			{ chatId: "chat_1", approvalId: "apr_escape", optionId: "reject_once" },
		]);
		expect(snapshotDuringRun).toBeGreaterThanOrEqual(1);
		expect(handovers).toEqual([
			{
				status: "milestone_ready",
				summary: "实现 add 并验证",
				decisions: ["用加法"],
				nextSteps: ["收口"],
				updatedBy: "executor",
			},
		]);
		expect(result.ok).toBe(true);
		expect(result.finalText).toContain("milestone_ready");
		expect(result.usage).toEqual({ input: 120, output: 30 });
		expect(result.steps).toBe(1);
		expect(result.messages.some((message) => message.role === "assistant" && message.content.some((block) => block.type === "tool_call"))).toBe(true);
		expect(acp.deleted).toEqual(["chat_1"]);
		expect(driver.liveSnapshot("session_1")).toBeNull();
	});

	it("denies mutations for read-only roles and returns the JSON charter from a draft session", async () => {
		const acp = new FakeAcp();
		const chat = makeChat("chat_1", "claude", "prompt", makeTurn("prompt"));
		const turn = chat.turns[0]!;
		chat.approvals.push(approval("apr_edit", turn.id, "edit", { file_path: "README.md" }));
		chat.approvals.push(approval("apr_read", turn.id, "read", { file_path: "README.md" }));
		acp.pendingTurn = { chat, turn };
		acp.onRespond = (current) => {
			if (current.approvals.every((item) => item.status !== "pending")) {
				turn.status = "done";
				turn.output = '```json\n{"version":1,"goal":"实现 add","constraints":[],"checks":[],"milestones":[],"done":[]}\n```';
				turn.finishedAt = Date.now();
			}
		};
		const driver = setup(acp);
		const result = await driver.run({
			sessionId: "session_draft",
			runId: "run_draft",
			role: "draft",
			model: { provider: "acp", id: "acp:claude" },
			root: ROOT,
			workspace: { id: "ws", name: "ws", kind: "local", path: ROOT, createdAt: 0 },
			prompt: "起草章程",
			handlers: {},
			timeoutMs: 60_000,
		});
		expect(result.ok).toBe(true);
		expect(result.finalText).toContain('"goal":"实现 add"');
		expect(acp.responses).toEqual([
			{ chatId: "chat_1", approvalId: "apr_edit", optionId: "reject_once" },
			{ chatId: "chat_1", approvalId: "apr_read", optionId: "allow_once" },
		]);
		expect(acp.deleted).toEqual(["chat_1"]);
	});

	it("aborts a live ACP session via cancelChat and cleans up", async () => {
		const acp = new FakeAcp();
		const chat = makeChat("chat_1", "codex", "prompt", makeTurn("prompt"));
		const turn = chat.turns[0]!;
		acp.pendingTurn = { chat, turn };
		const driver = setup(acp);
		const running = driver.run({
			sessionId: "session_abort",
			runId: "run_abort",
			role: "auditor",
			model: { provider: "acp", id: "acp:codex" },
			root: ROOT,
			workspace: { id: "ws", name: "ws", kind: "local", path: ROOT, createdAt: 0 },
			prompt: "审计",
			handlers: {},
			timeoutMs: 60_000,
		});
		for (let i = 0; i < 40 && acp.chats.size === 0; i++) await new Promise((resolve) => setTimeout(resolve, 25));
		// Give the driver a tick to register the active session after createChat resolves.
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(driver.abort("run_abort")).toBe(true);
		const result = await running;
		expect(result.ok).toBe(false);
		expect(result.aborted).toBe(true);
		expect(acp.canceled).toContain("chat_1");
		expect(acp.deleted).toEqual(["chat_1"]);
	});

	it("runs through a real AcpComponent mock agent: read-only denies, executor allows, chat is cleaned up", { timeout: 30_000 }, async () => {
		const dir = await mkdtemp(join(tmpdir(), "app-auto-acp-real-"));
		const workspace = join(dir, "ws");
		await mkdir(workspace, { recursive: true });
		const mockAgent = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../../packages/acp/test-fixtures/mock-agent.mjs");
		const component = new AcpComponent({
			dataDir: join(dir, "acp-data"),
			seedDefaultPresets: false,
			config: {
				host: "127.0.0.1",
				port: 8799,
				token: "auto-sessions-test-token",
				cwd: workspace,
				profiles: [{ id: "mock", command: process.execPath, args: [mockAgent], permissionPolicy: "ask" }],
				limits: {
					maxDepth: 3,
					maxConcurrent: 4,
					taskTimeoutMs: 30_000,
					permissionTimeoutMs: 8_000,
					maxOutputChars: 100_000,
					maxEvents: 100,
					retainTasks: 50,
					waitMaxSec: 30,
				},
				delegateMcpEnabled: false,
			},
		});
		try {
			const driver = new AutoSessions({
				magpie: {} as MagpieService,
				settings: { get: async () => ({}) } as unknown as SettingsService,
				acp: component,
			});
			const workspaceRecord = { id: "ws", name: "ws", kind: "local" as const, path: workspace, createdAt: 0 };
			// The mock agent starts permission requests when the prompt begins with "permission"; passing it as
			// the contract override makes the composed ACP prompt start with that token.
			const draft = await driver.run({
				sessionId: "s_draft_real",
				runId: "r_draft_real",
				role: "draft",
				contract: "permission",
				model: { provider: "acp", id: "acp:mock" },
				root: workspace,
				workspace: workspaceRecord,
				prompt: "x",
				handlers: {},
				timeoutMs: 20_000,
			});
			expect(draft.ok).toBe(true);
			expect(draft.finalText).toContain("permission:reject");

			const exec = await driver.run({
				sessionId: "s_exec_real",
				runId: "r_exec_real",
				role: "executor",
				contract: "permission",
				model: { provider: "acp", id: "acp:mock" },
				root: workspace,
				workspace: workspaceRecord,
				prompt: "x",
				handlers: {},
				timeoutMs: 20_000,
			});
			expect(exec.ok).toBe(true);
			expect(exec.finalText).toContain("permission:allow");
			expect(await component.listChats()).toEqual([]);
		} finally {
			await component.dispose();
			await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	});

	it("fails cleanly when the ACP component is unavailable", async () => {
		const driver = new AutoSessions({
			magpie: {} as MagpieService,
			settings: { get: async () => ({}) } as unknown as SettingsService,
		});
		const result = await driver.run({
			sessionId: "session_missing",
			runId: "run_missing",
			role: "executor",
			model: { provider: "acp", id: "acp:claude" },
			root: ROOT,
			workspace: { id: "ws", name: "ws", kind: "local", path: ROOT, createdAt: 0 },
			prompt: "x",
			handlers: {},
			timeoutMs: 60_000,
		});
		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/ACP 组件未初始化/);
	});
});
