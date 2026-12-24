import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import type { ApprovalRecord, PublicTask } from "@app/acp";
import { afterAll, describe, expect, it } from "vitest";
import { registerAcpViewerRoutes } from "./routes.js";
import { AcpViewerService, parseViewerLimit, type AcpViewerSource } from "./service.js";

function fakeTask(overrides: Partial<PublicTask> & Pick<PublicTask, "id" | "agent" | "status">): PublicTask {
	return {
		prompt: "",
		cwd: "D:/workspace",
		depth: 0,
		output: "",
		thinking: "",
		tools: [],
		events: [],
		createdAt: 1000,
		...overrides,
	};
}

function fakeApproval(overrides: Partial<ApprovalRecord> & Pick<ApprovalRecord, "id" | "taskId" | "status">): ApprovalRecord {
	return {
		sessionId: "s1",
		title: "Run command",
		options: [],
		createdAt: 1500,
		...overrides,
	};
}

const PARENT = fakeTask({
	id: "task_parent",
	agent: "claude",
	status: "done",
	prompt: "  Please inspect\n the project\tcarefully.  ",
	output: "First line\n\nSecond line",
	result: "Final answer",
	depth: 0,
	createdAt: 1000,
	startedAt: 1100,
	finishedAt: 1900,
	sessionId: "sess-parent",
	stopReason: "end_turn",
	tools: [{ toolCallId: "call_1", title: "ls", status: "completed" }],
	events: [
		{ seq: 1, at: 1100, kind: "task_started", status: "running" },
		{ seq: 2, at: 1900, kind: "task_finished", status: "done" },
	],
});

const CHILD = fakeTask({
	id: "task_child",
	agent: "codex",
	status: "running",
	prompt: "child work",
	parentTaskId: "task_parent",
	depth: 1,
	createdAt: 1200,
});

function source(tasks: PublicTask[], approvals: ApprovalRecord[]): AcpViewerSource & { calls: Array<Record<string, unknown>> } {
	const calls: Array<Record<string, unknown>> = [];
	return {
		calls,
		async listTasks(limit?: number) {
			calls.push({ method: "listTasks", limit });
			return tasks.slice(0, limit ?? tasks.length);
		},
		async getTask(taskId: string) {
			calls.push({ method: "getTask", taskId });
			return tasks.find((task) => task.id === taskId) ?? null;
		},
		async listApprovals(filter?: { status?: string; taskId?: string }) {
			calls.push({ method: "listApprovals", filter });
			return approvals.filter((approval) => {
				if (filter?.status && approval.status !== filter.status) return false;
				if (filter?.taskId && approval.taskId !== filter.taskId) return false;
				return true;
			});
		},
	};
}

describe("AcpViewerService", () => {
	it("parses limits into a bounded integer", () => {
		expect(parseViewerLimit("25")).toBe(25);
		expect(parseViewerLimit("9999")).toBe(200);
		expect(parseViewerLimit("0")).toBe(1);
		expect(parseViewerLimit(undefined)).toBe(100);
		expect(parseViewerLimit("abc")).toBe(100);
	});

	it("projects bounded list summaries with pending approval counts", async () => {
		const approvals = [
			fakeApproval({ id: "apr_1", taskId: "task_child", status: "pending" }),
			fakeApproval({ id: "apr_2", taskId: "task_child", status: "answered" }),
			fakeApproval({ id: "apr_3", taskId: "task_parent", status: "pending" }),
		];
		const acp = source([PARENT, CHILD], approvals);
		const viewer = new AcpViewerService(acp);
		const result = await viewer.list(10);
		expect(result.tasks).toHaveLength(2);
		expect(result.tasks[0]).toMatchObject({
			id: "task_parent",
			agent: "claude",
			status: "done",
			promptPreview: "Please inspect the project carefully.",
			resultPreview: "Final answer",
			eventCount: 2,
			toolCount: 1,
			pendingApprovalCount: 1,
			stopReason: "end_turn",
		});
		expect(result.tasks[0]).not.toHaveProperty("prompt");
		expect(result.tasks[0]).not.toHaveProperty("events");
		expect(result.tasks[1]).toMatchObject({ id: "task_child", parentTaskId: "task_parent", depth: 1, pendingApprovalCount: 1 });
		expect(acp.calls).toContainEqual({ method: "listTasks", limit: 10 });
		expect(acp.calls).toContainEqual({ method: "listApprovals", filter: { status: "pending" } });
	});

	it("truncates long previews and falls back to output when result is absent", async () => {
		const longPrompt = "p".repeat(300);
		const longOutput = "o".repeat(400);
		const viewer = new AcpViewerService(source([fakeTask({ id: "task_long", agent: "agy", status: "error", prompt: longPrompt, output: longOutput, error: "boom" })], []));
		const result = await viewer.list(5);
		expect(result.tasks[0]!.promptPreview).toBe(`${"p".repeat(160)}…`);
		expect(result.tasks[0]!.resultPreview).toBe(`${"o".repeat(220)}…`);
		expect(result.tasks[0]!.error).toBe("boom");
	});

	it("returns the full task, its approvals and child summaries", async () => {
		const approvals = [fakeApproval({ id: "apr_parent", taskId: "task_parent", status: "answered" })];
		const acp = source([PARENT, CHILD], approvals);
		const viewer = new AcpViewerService(acp);
		const detail = await viewer.get("task_parent");
		expect(detail.task).toBe(PARENT);
		expect(detail.approvals).toHaveLength(1);
		expect(detail.approvals[0]!.id).toBe("apr_parent");
		expect(detail.children.map((child) => child.id)).toEqual(["task_child"]);
		expect(acp.calls).toContainEqual({ method: "listTasks", limit: 500 });
		expect(acp.calls).toContainEqual({ method: "listApprovals", filter: { taskId: "task_parent" } });
	});

	it("maps a missing task to a 404 HttpError", async () => {
		const viewer = new AcpViewerService(source([], []));
		await expect(viewer.get("task_missing")).rejects.toMatchObject({ status: 404, code: "not_found" });
	});
});

describe("ACP viewer routes", () => {
	const acp = source([PARENT, CHILD], [fakeApproval({ id: "apr_child", taskId: "task_child", status: "pending" })]);
	const app = express();
	registerAcpViewerRoutes(app, acp);
	const server = createServer(app);
	let baseUrl = "";

	afterAll(async () => {
		await new Promise<void>((resolve) => server.close(() => resolve()));
	});

	it("serves read-only task list and detail endpoints", async () => {
		await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
		baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

		const listRes = await fetch(`${baseUrl}/api/acp/tasks?limit=999`);
		expect(listRes.status).toBe(200);
		const listBody = (await listRes.json()) as { tasks: Array<{ id: string }> };
		expect(listBody.tasks.map((task) => task.id)).toEqual(["task_parent", "task_child"]);
		expect(acp.calls).toContainEqual({ method: "listTasks", limit: 200 });

		const detailRes = await fetch(`${baseUrl}/api/acp/tasks/task_parent`);
		expect(detailRes.status).toBe(200);
		const detailBody = (await detailRes.json()) as { task: { id: string }; children: Array<{ id: string }> };
		expect(detailBody.task.id).toBe("task_parent");
		expect(detailBody.children.map((child) => child.id)).toEqual(["task_child"]);

		const missingRes = await fetch(`${baseUrl}/api/acp/tasks/task_missing`);
		expect(missingRes.status).toBe(404);
		expect(await missingRes.json()).toMatchObject({ error: { code: "not_found" } });
	});
});
