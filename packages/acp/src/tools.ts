import type { ApprovalRecord, PublicTask, TaskEvent } from "./types.js";

/** Result shape understood by host tool adapters (App maps it to its engine ToolResult). */
export interface AcpToolResult {
	text: string;
	isError?: boolean;
}

export interface AcpToolContext {
	/** Working directory used when acp_start omits cwd (App passes the current workspace root). */
	defaultCwd?: string;
}

export interface AcpToolDefinition {
	name: string;
	description: string;
	parameters: Record<string, unknown>;
	readOnly: boolean;
}

const MAX_WAIT_SEC = 85;

function tool(name: string, description: string, readOnly: boolean, properties: Record<string, unknown>, required: string[] = []): AcpToolDefinition {
	return {
		name,
		description,
		parameters: {
			type: "object",
			properties,
			...(required.length > 0 ? { required } : {}),
			additionalProperties: false,
		},
		readOnly,
	};
}

export const ACP_TOOL_DEFINITIONS: readonly AcpToolDefinition[] = [
	tool(
		"acp_list_agents",
		"List configured ACP agent profiles (Claude Code, Codex, Antigravity, ...) available through App's built-in ACP component.",
		true,
		{},
	),
	tool(
		"acp_start",
		"Start a new ACP agent task asynchronously. Returns a task id immediately; use acp_wait or acp_status to collect progress/result. When cwd is omitted the current workspace is used. ACP agents run headless in their own worker process and can call other ACP agents through the delegate tools.",
		false,
		{
			agent: { type: "string", description: "ACP agent profile id from acp_list_agents (e.g. claude, codex, agy, kimi)." },
			prompt: { type: "string", description: "Task prompt sent to the ACP agent." },
			cwd: { type: "string", description: "Optional working directory (absolute, or relative to the current workspace). Defaults to the current workspace." },
		},
		["agent", "prompt"],
	),
	tool(
		"acp_wait",
		`Wait for an ACP task to finish (or for the timeout, max ${MAX_WAIT_SEC}s). Returns the latest task state, result, pending approvals and new events. Use nextCursor with acp_status to page more events.`,
		true,
		{
			taskId: { type: "string", description: "Task id returned by acp_start." },
			timeoutSec: { type: "number", description: `Optional wait timeout in seconds (clamped to 0-${MAX_WAIT_SEC}).` },
			cursor: { type: "number", description: "Only include events with seq greater than this cursor." },
			includeEvents: { type: "boolean", description: "Include event log page (default true)." },
		},
		["taskId"],
	),
	tool(
		"acp_status",
		"Get a bounded snapshot of an ACP task: status, outcome, result excerpt, tools, plan, usage, pending approvals and an event page. Omit cursor (or pass nextCursor) to poll incrementally; set includeEvents=false for status only.",
		true,
		{
			taskId: { type: "string", description: "Task id." },
			cursor: { type: "number", description: "Only include events with seq greater than this cursor." },
			includeEvents: { type: "boolean", description: "Include event log page (default true)." },
			maxEvents: { type: "number", description: "Maximum events in this page (1-100, default 40)." },
		},
		["taskId"],
	),
	tool(
		"acp_cancel",
		"Cancel a running or queued ACP task. By default also cancels all descendant tasks started through delegate calls.",
		false,
		{
			taskId: { type: "string", description: "Task id to cancel." },
			cascade: { type: "boolean", description: "Cancel descendant tasks too (default true)." },
		},
		["taskId"],
	),
	tool(
		"acp_list_tasks",
		"List recent ACP tasks known to App (newest first).",
		true,
		{ limit: { type: "number", description: "Maximum number of tasks (1-200, default 20)." } },
	),
	tool(
		"acp_approvals",
		'List ACP permission approvals waiting for a decision. Defaults to pending approvals; use acp_respond with an approval id and optionId to answer.',
		true,
		{
			status: { type: "string", enum: ["pending", "answered", "cancelled", "timeout", "all"], description: "Filter by approval status (default pending)." },
			taskId: { type: "string", description: "Optional task id filter." },
		},
	),
	tool(
		"acp_respond",
		"Answer a pending ACP permission approval with a selected optionId (from acp_approvals) or cancel it.",
		false,
		{
			approvalId: { type: "string", description: "Approval id from acp_approvals / pendingApprovals." },
			optionId: { type: "string", description: "Option id to select (e.g. an allow_once option)." },
			cancel: { type: "boolean", description: "Cancel the permission request instead of selecting an option." },
		},
		["approvalId"],
	),
];

export const ACP_TOOL_NAMES: readonly string[] = ACP_TOOL_DEFINITIONS.map((definition) => definition.name);

export function stringArg(args: Record<string, unknown>, name: string, required = true): string | undefined {
	const value = args[name];
	if (typeof value === "string" && value.trim()) return value;
	if (required) throw new Error(`Missing required argument "${name}"`);
	return undefined;
}

export function numberArg(args: Record<string, unknown>, name: string): number | undefined {
	const value = args[name];
	if (value === undefined || value === null || value === "") return undefined;
	const num = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(num)) throw new Error(`Argument "${name}" must be a number`);
	return num;
}

export function booleanArg(args: Record<string, unknown>, name: string): boolean | undefined {
	const value = args[name];
	if (value === undefined || value === null) return undefined;
	if (typeof value === "boolean") return value;
	if (value === "true") return true;
	if (value === "false") return false;
	throw new Error(`Argument "${name}" must be a boolean`);
}

function truncateMiddle(text: string, max: number): { text: string; truncated: boolean } {
	if (text.length <= max) return { text, truncated: false };
	const head = Math.floor(max * 0.45);
	const tail = max - head;
	return { text: `${text.slice(0, head)}\n...[truncated ${text.length - max} chars]...\n${text.slice(-tail)}`, truncated: true };
}

function boundRaw(raw: unknown): unknown {
	if (raw === undefined) return undefined;
	try {
		const encoded = JSON.stringify(raw);
		if (encoded === undefined) return undefined;
		if (encoded.length <= 4000) return raw;
		return { truncated: true, preview: encoded.slice(0, 4000) };
	} catch {
		return { truncated: true, preview: String(raw).slice(0, 1000) };
	}
}

function compactEvent(event: TaskEvent): Record<string, unknown> {
	return {
		seq: event.seq,
		at: event.at,
		kind: event.kind,
		...(event.text !== undefined ? { text: event.text } : {}),
		...(event.toolCallId !== undefined ? { toolCallId: event.toolCallId } : {}),
		...(event.title !== undefined ? { title: event.title } : {}),
		...(event.status !== undefined ? { status: event.status } : {}),
		...(event.approvalId !== undefined ? { approvalId: event.approvalId } : {}),
		...(event.optionId !== undefined ? { optionId: event.optionId } : {}),
		...(event.raw !== undefined ? { raw: boundRaw(event.raw) } : {}),
	};
}

export function summarizeTask(
	task: PublicTask,
	pendingApprovals: ApprovalRecord[],
	options: { cursor?: number; includeEvents?: boolean; maxEvents?: number } = {},
): Record<string, unknown> {
	const cursor = Math.max(0, Math.floor(options.cursor ?? 0));
	const includeEvents = options.includeEvents !== false;
	const maxEvents = Math.min(Math.max(Math.floor(options.maxEvents ?? 40), 1), 100);
	const afterCursor = (task.events ?? []).filter((event) => event.seq > cursor);
	const page = includeEvents ? afterCursor.slice(0, maxEvents) : [];
	const lastTaskSeq = task.events.length > 0 ? task.events[task.events.length - 1]!.seq : cursor;
	const resultText = task.result ?? task.output ?? "";
	const result = truncateMiddle(resultText, 12_000);
	const thinking = task.thinking ? truncateMiddle(task.thinking, 2_000) : undefined;
	const outcome =
		task.status === "done" ? "succeeded" : task.status === "error" ? "failed" : task.status === "cancelled" ? "cancelled" : "pending";
	return {
		id: task.id,
		agent: task.agent,
		status: task.status,
		outcome,
		parentTaskId: task.parentTaskId,
		depth: task.depth,
		cwd: task.cwd,
		sessionId: task.sessionId,
		stopReason: task.stopReason,
		error: task.error,
		createdAt: task.createdAt,
		startedAt: task.startedAt,
		finishedAt: task.finishedAt,
		result: result.text,
		resultTruncated: result.truncated,
		...(thinking ? { thinking: thinking.text, thinkingTruncated: thinking.truncated } : {}),
		tools: (task.tools ?? []).map((item) => ({
			toolCallId: item.toolCallId,
			title: item.title,
			name: item.name,
			kind: item.kind,
			status: item.status,
			updatedAt: item.updatedAt,
		})),
		plan: task.plan,
		usage: task.usage,
		pendingApprovals: pendingApprovals.map((approval) => ({
			id: approval.id,
			taskId: approval.taskId,
			title: approval.title,
			toolCall: approval.toolCall,
			options: approval.options,
			...(approval.warning ? { warning: approval.warning } : {}),
			createdAt: approval.createdAt,
		})),
		...(includeEvents
			? {
					events: page.map(compactEvent),
					nextCursor: page.length > 0 ? page[page.length - 1]!.seq : cursor,
					moreEvents: afterCursor.length > page.length,
					latestCursor: lastTaskSeq,
				}
			: { latestCursor: lastTaskSeq }),
	};
}

export function compactTask(task: PublicTask): Record<string, unknown> {
	const resultText = task.result ?? task.output ?? "";
	return {
		id: task.id,
		agent: task.agent,
		status: task.status,
		parentTaskId: task.parentTaskId,
		depth: task.depth,
		createdAt: task.createdAt,
		finishedAt: task.finishedAt,
		stopReason: task.stopReason,
		error: task.error,
		resultPreview: resultText.length > 600 ? `${resultText.slice(0, 600)}…` : resultText,
	};
}
