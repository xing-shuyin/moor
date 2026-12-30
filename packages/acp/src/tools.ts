import type { ApprovalRecord, PublicTask, TaskEvent } from "./types.js";

/** Result shape understood by host tool adapters (App maps it to its engine ToolResult). */
export interface AcpToolResult {
	text: string;
	isError?: boolean;
}

export interface AcpToolContext {
	/** Working directory used when ACP start omits cwd (App passes the current workspace root). */
	defaultCwd?: string;
	/** Current main conversation id (when invoked from a main conversation's toolset). */
	conversationId?: string;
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
		"acp_chat",
		`Unified tool for talking to ACP agents (Claude Code, Codex, ...). Call action="agents" to list available agent profile ids along with each agent’s selectable models (models + defaultModel; pass refreshModels=true to re-probe, includeModels=false to skip). Use start with agent + prompt to launch work; pass model (e.g. \"opus\", \"deepseek\") to pick a different model on that session so you can run orchestrator and worker agents on different models. To switch an existing chat model later, call action=\"config\" with chatId and model (or configId + value for effort/mode). persistent=true (default) opens a durable multi-turn session that remembers context so you can follow up with send; persistent=false runs a one-shot fire-and-forget task (pass wait=false to fire in background and poll later with wait/read by taskId). list returns both kinds, each item tagged temporary: false (persistent chat) or temporary: true (one-shot task). Actions: start, send (chatId follow-up), read (chat turns or task status/result/approvals via chatId or taskId), list, wait (block until done or timeoutSec, max 85s), cancel (taskId/chatId; cascade for task descendants), respond (answer permission approvalId with optionId or cancel=true; works for both chats and tasks), approvals (permission approvals). start/send/respond default wait=false: they return immediately and the ACP reply is delivered back to your conversation inbox automatically (steered into your running turn when busy, or waking you); pass wait=true only when you cannot continue without the result (blocks up to timeoutSec, default 85s). Peer ACP chats also receive their own MCP bridge tool acp_chat (action=list/send) so they can talk to each other directly without you relaying: to arrange a direct ACP-to-ACP conversation, tell each side the other peer's chatId and ask them to use their built-in acp_chat tool with action="send", wait=true (inline reply, no duplicate push) — do NOT relay their messages yourself and do NOT tell them to use main-conversation tools like send_to_conversation or list_conversations. Never wait for a peer or a subagent with shell sleep or polling loops (bash sleep, ping, while-loops, repeated read/wait calls): either end your turn (the pushed reply starts a new turn and wakes you) or make one blocking call (acp_chat action=\"wait\" / send with wait=true / wait_subagent).`,
		false,
		{
			action: {
				type: "string",
				enum: ["agents", "list", "read", "start", "send", "wait", "cancel", "respond", "approvals", "config"],
				description: "Operation to perform.",
			},
			refreshModels: {
				type: "boolean",
				description: "For action=agents: re-probe each agent’s model list instead of using the cached result.",
			},
			includeModels: {
				type: "boolean",
				description: "For action=agents: include selectable model lists per profile (default true).",
			},
			model: {
				type: "string",
				description: "Model for the ACP session (e.g. \"opus\", \"sonnet\", \"deepseek-v4\" — exact id, name or unambiguous substring of the agent session configOptions). For action=start: applied before the first prompt; if invalid, start fails and returns the available models. For action=config on an existing chat: switches its model live. Omit to use the agent default.",
			},
			persistent: {
				type: "boolean",
				description: "For start: true (default) = persistent multi-turn chat, false = one-shot task. For list: filter by temporary=false/true.",
			},
			chatId: {
				type: "string",
				description: "Persistent chat id (or acp:<id>).",
			},
			taskId: {
				type: "string",
				description: "One-shot task id from a persistent=false start. Use to target one-shot tasks in read/wait/cancel/respond/approvals.",
			},
			agent: {
				type: "string",
				description: "ACP profile id from action=agents (required for start).",
			},
			prompt: {
				type: "string",
				description: "Message or task prompt (required for start/send).",
			},
			cwd: {
				type: "string",
				description: "Working directory for start (absolute, or relative to current workspace).",
			},
			limit: {
				type: "number",
				description: "For list: max items (1-200, default 20). For read: max recent chat turns (1-50, default 10).",
			},
			wait: {
				type: "boolean",
				description: "For start/send/respond: block until the ACP turn finishes and return its result inline (no auto-pushed reply). Default false — reply is delivered automatically to the caller's inbox. Pass true when you cannot continue without the result (max timeoutSec).",
			},
			timeoutSec: {
				type: "number",
				description: "Max seconds to wait in wait/start/send/respond (0-85, default 85).",
			},
			cursor: {
				type: "number",
				description: "For task read/wait: only include events with seq greater than this cursor.",
			},
			includeEvents: {
				type: "boolean",
				description: "For task read/wait: include event log page.",
			},
			maxEvents: {
				type: "number",
				description: "For task read/wait: max events per page (1-100).",
			},
			cascade: {
				type: "boolean",
				description: "For cancel on a task: also cancel descendant tasks (default true).",
			},
			status: {
				type: "string",
				enum: ["pending", "answered", "cancelled", "timeout", "all"],
				description: "For approvals: filter task approvals by status (default pending).",
			},
			approvalId: {
				type: "string",
				description: "Approval id to answer (for respond).",
			},
			optionId: {
				type: "string",
				description: "Approval option id to select (for respond).",
			},
			cancel: {
				type: "boolean",
				description: "For respond: cancel the permission request instead of selecting optionId.",
			},
		},
		["action"],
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
	return {
		text: `${text.slice(0, head)}\n...[truncated ${text.length - max} chars]...\n${text.slice(-tail)}`,
		truncated: true,
	};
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
	options: {
		cursor?: number;
		includeEvents?: boolean;
		maxEvents?: number;
	} = {},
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
	const outcome = task.status === "done" ? "succeeded" : task.status === "error" ? "failed" : task.status === "cancelled" ? "cancelled" : "pending";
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
