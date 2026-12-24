import type { AcpComponent, ApprovalRecord, PublicTask, TaskStatus } from "@app/acp";
import { notFound } from "../../infra/errors.js";

/** The read-only slice of AcpComponent used by the standalone ACP conversation viewer. */
export type AcpViewerSource = Pick<AcpComponent, "listTasks" | "getTask" | "listApprovals">;

/** Bounded list row; full prompt/output/tools/events stay in the detail endpoint. */
export interface AcpTaskSummary {
	id: string;
	agent: string;
	status: TaskStatus;
	parentTaskId?: string;
	depth: number;
	promptPreview: string;
	resultPreview: string;
	cwd: string;
	createdAt: number;
	startedAt?: number;
	finishedAt?: number;
	sessionId?: string;
	stopReason?: string;
	error?: string;
	eventCount: number;
	toolCount: number;
	pendingApprovalCount: number;
}

export interface AcpTaskListResult {
	tasks: AcpTaskSummary[];
}

export interface AcpTaskDetailResult {
	task: PublicTask;
	approvals: ApprovalRecord[];
	children: AcpTaskSummary[];
}

const LIST_LIMIT_MAX = 200;
const DETAIL_LIMIT_MAX = 500;

function clipPreview(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Parse the `limit` query parameter; invalid values fall back to the default and huge ones are clamped. */
export function parseViewerLimit(raw: unknown, fallback = 100): number {
	const value = typeof raw === "string" ? Number(raw) : typeof raw === "number" ? raw : Number.NaN;
	if (!Number.isFinite(value)) return fallback;
	return Math.min(Math.max(Math.floor(value), 1), LIST_LIMIT_MAX);
}

function toSummary(task: PublicTask, pendingApprovalCount: number): AcpTaskSummary {
	const resultText = task.result ?? task.output ?? "";
	return {
		id: task.id,
		agent: task.agent,
		status: task.status,
		...(task.parentTaskId ? { parentTaskId: task.parentTaskId } : {}),
		depth: task.depth,
		promptPreview: clipPreview(task.prompt, 160),
		resultPreview: clipPreview(resultText, 220),
		cwd: task.cwd,
		createdAt: task.createdAt,
		...(task.startedAt !== undefined ? { startedAt: task.startedAt } : {}),
		...(task.finishedAt !== undefined ? { finishedAt: task.finishedAt } : {}),
		...(task.sessionId ? { sessionId: task.sessionId } : {}),
		...(task.stopReason ? { stopReason: task.stopReason } : {}),
		...(task.error ? { error: task.error } : {}),
		eventCount: task.events?.length ?? 0,
		toolCount: task.tools?.length ?? 0,
		pendingApprovalCount,
	};
}

function pendingCounts(approvals: readonly ApprovalRecord[]): Map<string, number> {
	const counts = new Map<string, number>();
	for (const approval of approvals) {
		if (approval.status !== "pending") continue;
		counts.set(approval.taskId, (counts.get(approval.taskId) ?? 0) + 1);
	}
	return counts;
}

/**
 * Independent, read-only projection over the ACP component ledger.
 * It deliberately knows nothing about ChatRuntime, conversations, the engine or the event bus.
 */
export class AcpViewerService {
	constructor(private readonly acp: AcpViewerSource) {}

	async list(limit = 100): Promise<AcpTaskListResult> {
		const bound = Math.min(Math.max(Math.floor(Number.isFinite(limit) ? limit : 100), 1), LIST_LIMIT_MAX);
		const [tasks, pending] = await Promise.all([
			this.acp.listTasks(bound),
			this.acp.listApprovals({ status: "pending" }),
		]);
		const counts = pendingCounts(pending);
		return { tasks: tasks.map((task) => toSummary(task, counts.get(task.id) ?? 0)) };
	}

	async get(taskId: string): Promise<AcpTaskDetailResult> {
		const id = taskId.trim();
		if (!id) throw notFound("ACP task");
		const task = await this.acp.getTask(id);
		if (!task) throw notFound(`ACP task ${id}`);
		const [approvals, allTasks, pending] = await Promise.all([
			this.acp.listApprovals({ taskId: id }),
			this.acp.listTasks(DETAIL_LIMIT_MAX),
			this.acp.listApprovals({ status: "pending" }),
		]);
		const counts = pendingCounts(pending);
		const children = allTasks
			.filter((candidate) => candidate.parentTaskId === id)
			.map((child) => toSummary(child, counts.get(child.id) ?? 0));
		return { task, approvals, children };
	}
}
