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
		component = new AcpComponent({ dataDir, config, seedDefaultPresets: false });
		await component.init();
	});

	afterAll(async () => {
		if (component) await component.dispose();
		if (tempRoot) await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
	});

	it("exposes the eight direct ACP tools and lists sanitized profiles", async () => {
		expect(component.toolDefinitions.map((tool) => tool.name)).toEqual([
			"acp_list_agents",
			"acp_start",
			"acp_wait",
			"acp_status",
			"acp_cancel",
			"acp_list_tasks",
			"acp_approvals",
			"acp_respond",
		]);
		expect(component.toolDefinitions.filter((tool) => tool.readOnly).map((tool) => tool.name)).toEqual([
			"acp_list_agents",
			"acp_wait",
			"acp_status",
			"acp_list_tasks",
			"acp_approvals",
		]);
		expect(component.delegateCallbackPort).toBeGreaterThan(0);
		const res = await component.execute("acp_list_agents");
		expect(res.isError).toBeUndefined();
		const { profiles } = parseTool<{ profiles: Array<Record<string, unknown>> }>(res.text);
		expect(profiles.map((profile) => profile.id)).toEqual(["mock", "echo", "allow", "deny"]);
		expect(JSON.stringify(profiles)).not.toContain("command");
	});

	it("starts, waits and reports an ACP task using the current workspace as default cwd", async () => {
		const started = await component.execute("acp_start", { agent: "echo", prompt: "hello" }, { defaultCwd: workspace });
		expect(started.isError).toBeUndefined();
		const task = parseTool<{ task: TaskRecord }>(started.text).task;
		expect(task.agent).toBe("echo");
		expect(task.cwd).toBe(workspace);
		const waited = await component.execute("acp_wait", { taskId: task.id, timeoutSec: 20, includeEvents: false });
		expect(waited.isError).toBeUndefined();
		const done = parseTool<{ task: Record<string, unknown> }>(waited.text).task;
		expect(done.status).toBe("done");
		expect(done.outcome).toBe("succeeded");
		expect(done.result).toBe("echo:hello");
		expect("events" in done).toBe(false);

		const status = await component.execute("acp_status", { taskId: task.id });
		const snapshot = parseTool<{ task: { events: unknown[] } }>(status.text).task;
		expect(snapshot.events.length).toBeGreaterThan(0);
		const listed = await component.execute("acp_list_tasks", { limit: 10 });
		expect(parseTool<{ tasks: Array<{ id: string }> }>(listed.text).tasks.some((item) => item.id === task.id)).toBe(true);
	});

	it("exposes read-only task and approval snapshots for host viewers", async () => {
		const started = await component.execute("acp_start", { agent: "echo", prompt: "viewer-read" }, { defaultCwd: workspace });
		const taskId = parseTool<{ task: TaskRecord }>(started.text).task.id;

		const listed = await component.listTasks(50);
		const row = listed.find((item) => item.id === taskId);
		expect(row).toMatchObject({ id: taskId, agent: "echo" });
		expect(listed.every((item) => !("delegateToken" in item))).toBe(true);

		const detail = await component.getTask(taskId);
		expect(detail).toMatchObject({ id: taskId, prompt: "viewer-read", cwd: workspace });
		expect(await component.getTask("task_missing_viewer")).toBeNull();

		const approvals = await component.listApprovals({ taskId });
		expect(Array.isArray(approvals)).toBe(true);
	});

	it("runs an independent multi-turn ACP chat on one persistent worker session", async () => {
		const chat = await component.createChat({ agent: "echo", prompt: "hello", cwd: workspace });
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

	it("exposes and updates independent chat session config options", async () => {
		const chat = await component.createChat({ agent: "echo", prompt: "hello", cwd: workspace });
		const ready = await waitFor(async () => {
			const current = await component.getChat(chat.id);
			return current && current.turns[0]?.status === "done" && current.configOptions && current.configOptions.length > 0 ? current : null;
		});
		expect(ready.configOptions).toMatchObject([
			{ id: "model", category: "model", type: "select", currentValue: "mock-1" },
			{ id: "effort", category: "thought_level", type: "select", currentValue: "low" },
		]);
		const changed = await component.setChatConfigOption(chat.id, "model", "mock-2");
		expect(changed.configOptions?.find((option) => option.id === "model")?.currentValue).toBe("mock-2");
		await expect(component.setChatConfigOption(chat.id, "model", "nope")).rejects.toMatchObject({ status: 400 });
		expect((await component.getChat(chat.id))?.configOptions?.find((option) => option.id === "model")?.currentValue).toBe("mock-2");
	});

	it("answers independent chat permission approvals and cancels an active turn", async () => {
		const chat = await component.createChat({ agent: "mock", prompt: "permission:danger", cwd: workspace });
		const waiting = await waitFor(async () => {
			const current = await component.getChat(chat.id);
			return current && current.approvals.some((approval) => approval.status === "pending") ? current : null;
		});
		const pending = waiting.approvals.find((approval) => approval.status === "pending")!;
		expect(pending.title).toBe("Run risky command");
		expect(pending.options.map((option) => option.optionId)).toEqual(["allow", "reject"]);
		await component.respondChatApproval(chat.id, pending.id, { optionId: "allow" });
		const done = await waitFor(async () => {
			const current = await component.getChat(chat.id);
			return current && current.turns[0]?.status === "done" ? current : null;
		});
		expect(done.turns[0]!.output).toBe("permission:allow");
		expect(done.approvals[0]!.status).toBe("answered");
		expect(done.approvals[0]!.response).toEqual({ outcome: "selected", optionId: "allow" });

		const sleeping = await component.createChat({ agent: "mock", prompt: "sleep:20000", cwd: workspace });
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

	it("queues and answers permission approvals through acp_approvals / acp_respond", async () => {
		const started = await component.execute("acp_start", { agent: "mock", prompt: "permission:danger" }, { defaultCwd: workspace });
		const taskId = parseTool<{ task: TaskRecord }>(started.text).task.id;
		const approval = await waitFor(async () => {
			const res = await component.execute("acp_approvals", { taskId });
			const data = parseTool<{ approvals: ApprovalRecord[] }>(res.text);
			return data.approvals[0];
		});
		expect(approval.title).toBe("Run risky command");
		const responded = await component.execute("acp_respond", { approvalId: approval.id, optionId: "allow" });
		expect(responded.isError).toBeUndefined();
		const waited = await component.execute("acp_wait", { taskId, timeoutSec: 15, includeEvents: false });
		expect(parseTool<{ task: { status: string; result: string } }>(waited.text).task).toMatchObject({
			status: "done",
			result: "permission:allow",
		});
	});

	it("cancels a running task and returns tool errors as isError results", async () => {
		const started = await component.execute("acp_start", { agent: "mock", prompt: "sleep:20000" }, { defaultCwd: workspace });
		const taskId = parseTool<{ task: TaskRecord }>(started.text).task.id;
		await waitFor(async () => {
			const res = await component.execute("acp_status", { taskId });
			const snapshot = parseTool<{ task: { events: Array<{ kind: string; text?: string }> } }>(res.text).task;
			return snapshot.events.some((event) => event.kind === "agent_message_chunk" && event.text === "sleeping");
		});
		await component.execute("acp_cancel", { taskId, cascade: true });
		const waited = await component.execute("acp_wait", { taskId, timeoutSec: 10, includeEvents: false });
		expect(parseTool<{ task: { status: string } }>(waited.text).task.status).toBe("cancelled");

		const missing = await component.execute("acp_wait", { taskId: "task_missing" });
		expect(missing.isError).toBe(true);
		expect(missing.text).toMatch(/task not found/);
		const unknown = await component.execute("acp_does_not_exist");
		expect(unknown.isError).toBe(true);
	});

	it("lets an ACP agent delegate to another ACP agent through the internal worker bridge", async () => {
		const started = await component.execute("acp_start", { agent: "mock", prompt: "delegate:echo:hello child" }, { defaultCwd: workspace });
		const parentId = parseTool<{ task: TaskRecord }>(started.text).task.id;
		const waited = await component.execute("acp_wait", { taskId: parentId, timeoutSec: 25, includeEvents: false });
		const parent = parseTool<{ task: { status: string; result: string; tools: Array<{ status?: string }> } }>(waited.text).task;
		expect(parent.status).toBe("done");
		expect(parent.result).toMatch(/^delegate:result:/);
		expect(parent.tools.some((item) => item.status === "completed")).toBe(true);

		const listed = await component.execute("acp_list_tasks", { limit: 200 });
		const tasks = parseTool<{ tasks: Array<{ id: string; parentTaskId?: string; agent: string; status: string; depth: number }> }>(listed.text).tasks;
		expect(tasks.some((item) => item.id === parentId)).toBe(true);
		const child = tasks.find((item) => item.parentTaskId === parentId);
		expect(child).toMatchObject({ agent: "echo", status: "done", depth: 1 });
	});
});
