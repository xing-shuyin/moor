#!/usr/bin/env node
// Standalone ACP worker delegate bridge (stdio MCP, zero dependencies).
// Injected by the @app/acp runner into each ACP session's mcpServers. It talks to the component's
// private loopback HTTP callback server with a per-task delegate token.
import { createInterface } from "node:readline";

const BASE_URL = (process.env.ACP_GATEWAY_URL || "").trim();
const TOKEN = (process.env.ACP_GATEWAY_DELEGATE_TOKEN || "").trim();
const WAIT_MAX_SEC = Number(process.env.ACP_GATEWAY_WAIT_MAX_SEC) > 0 ? Number(process.env.ACP_GATEWAY_WAIT_MAX_SEC) : 85;
const MAX_EVENTS = 40;

function send(payload) {
	process.stdout.write(`${JSON.stringify(payload)}\n`);
}

function clampWait(value, fallback) {
	const raw = typeof value === "number" && Number.isFinite(value) ? value : fallback;
	return Math.min(Math.max(raw, 0), WAIT_MAX_SEC);
}

function str(args, name, required = true) {
	const value = args[name];
	if (typeof value === "string" && value.trim()) return value;
	if (required) throw new Error(`Missing required argument "${name}"`);
	return undefined;
}

function num(args, name) {
	const value = args[name];
	if (value === undefined || value === null || value === "") return undefined;
	const parsed = typeof value === "number" ? value : Number(value);
	if (!Number.isFinite(parsed)) throw new Error(`Argument "${name}" must be a number`);
	return parsed;
}

function bool(args, name) {
	const value = args[name];
	if (value === undefined || value === null) return undefined;
	if (typeof value === "boolean") return value;
	if (value === "true") return true;
	if (value === "false") return false;
	throw new Error(`Argument "${name}" must be a boolean`);
}

async function api(path, { method = "GET", body, timeoutMs = 30000 } = {}) {
	let response;
	try {
		response = await fetch(`${BASE_URL.replace(/\/+$/, "")}${path}`, {
			method,
			headers: {
				Authorization: `Bearer ${TOKEN}`,
				...(body === undefined ? {} : { "Content-Type": "application/json" }),
			},
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		throw new Error(`ACP delegate bridge unreachable (${error instanceof Error ? error.message : String(error)})`);
	}
	const text = await response.text();
	let parsed = null;
	if (text.trim()) {
		try {
			parsed = JSON.parse(text);
		} catch {
			parsed = { error: text.slice(0, 400) };
		}
	}
	if (!response.ok) {
		const detail = parsed && typeof parsed === "object" && typeof parsed.error === "string" ? parsed.error : `HTTP ${response.status}`;
		throw new Error(detail);
	}
	return parsed;
}

function truncateMiddle(text, max) {
	if (text.length <= max) return { text, truncated: false };
	const head = Math.floor(max * 0.45);
	const tail = max - head;
	return { text: `${text.slice(0, head)}\n...[truncated ${text.length - max} chars]...\n${text.slice(-tail)}`, truncated: true };
}

function boundRaw(raw) {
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

function compactEvent(event) {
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

async function pendingForTask(taskId) {
	try {
		const data = await api(`/v1/approvals?status=pending&taskId=${encodeURIComponent(taskId)}`);
		return Array.isArray(data?.approvals) ? data.approvals : [];
	} catch {
		return [];
	}
}

async function taskView(task, args, includeEventsDefault = true) {
	const pending = await pendingForTask(task.id);
	const cursor = Math.max(0, Math.floor(num(args, "cursor") ?? 0));
	const includeEvents = bool(args, "includeEvents") ?? includeEventsDefault;
	const afterCursor = (task.events ?? []).filter((event) => event.seq > cursor);
	const maxEvents = Math.min(Math.max(Math.floor(num(args, "maxEvents") ?? MAX_EVENTS), 1), 100);
	const page = includeEvents ? afterCursor.slice(0, maxEvents) : [];
	const lastSeq = task.events?.length ? task.events[task.events.length - 1].seq : cursor;
	const resultText = task.result ?? task.output ?? "";
	const result = truncateMiddle(resultText, 12000);
	const outcome = task.status === "done" ? "succeeded" : task.status === "error" ? "failed" : task.status === "cancelled" ? "cancelled" : "pending";
	const summary = {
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
		result: result.text,
		resultTruncated: result.truncated,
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
		pendingApprovals: pending.map((approval) => ({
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
					nextCursor: page.length > 0 ? page[page.length - 1].seq : cursor,
					moreEvents: afterCursor.length > page.length,
					latestCursor: lastSeq,
				}
			: { latestCursor: lastSeq }),
	};
	return JSON.stringify({ task: summary }, null, 2);
}

const TOOLS = [
	{
		name: "list_agents",
		description: "List the other ACP agent profiles you can delegate work to through the gateway.",
		inputSchema: { type: "object", properties: {}, additionalProperties: false },
	},
	{
		name: "call_agent",
		description:
			`Delegate a task to another ACP agent profile. The call waits for completion by default (up to ${Math.min(60, WAIT_MAX_SEC)}s, or the waitSec you pass, max ${WAIT_MAX_SEC}s) and returns its status/result. ` +
			"Use background=true to return immediately with a task id, then poll with task_wait/task_status. Delegated tasks inherit a working directory inside your workspace; cycles (A->A, A->B->A) and excessive depth are rejected.",
		inputSchema: {
			type: "object",
			properties: {
				agent: { type: "string", description: "Target ACP agent profile id from list_agents." },
				prompt: { type: "string", description: "Task prompt for the target agent." },
				cwd: { type: "string", description: "Optional working directory inside your current workspace (absolute or relative to your workspace)." },
				background: { type: "boolean", description: "Return immediately with a task id instead of waiting (default false)." },
				waitSec: { type: "number", description: `Wait timeout when not background (default ${Math.min(60, WAIT_MAX_SEC)}, clamped to 0-${WAIT_MAX_SEC}).` },
			},
			required: ["agent", "prompt"],
			additionalProperties: false,
		},
	},
	{
		name: "task_status",
		description: "Get the current state, result excerpt and (optionally) new events for a delegated task. Only tasks in your own delegation tree are visible.",
		inputSchema: {
			type: "object",
			properties: {
				taskId: { type: "string", description: "Delegated task id returned by call_agent with background=true." },
				cursor: { type: "number", description: "Only include events with seq greater than this cursor." },
				includeEvents: { type: "boolean", description: "Include event log page (default true)." },
			},
			required: ["taskId"],
			additionalProperties: false,
		},
	},
	{
		name: "task_wait",
		description: `Wait for a delegated task to finish (up to ${WAIT_MAX_SEC}s, default ${Math.min(60, WAIT_MAX_SEC)}s) and return its latest state/result.`,
		inputSchema: {
			type: "object",
			properties: {
				taskId: { type: "string", description: "Delegated task id." },
				timeoutSec: { type: "number", description: `Optional wait timeout in seconds (clamped to 0-${WAIT_MAX_SEC}).` },
				cursor: { type: "number", description: "Only include events with seq greater than this cursor." },
				includeEvents: { type: "boolean", description: "Include event log page (default true)." },
			},
			required: ["taskId"],
			additionalProperties: false,
		},
	},
	{
		name: "task_cancel",
		description: "Cancel a delegated task (and by default its descendants). Only tasks in your own delegation tree can be cancelled.",
		inputSchema: {
			type: "object",
			properties: {
				taskId: { type: "string", description: "Delegated task id." },
				cascade: { type: "boolean", description: "Cancel descendant tasks too (default true)." },
			},
			required: ["taskId"],
			additionalProperties: false,
		},
	},
];

async function runTool(name, args) {
	switch (name) {
		case "list_agents": {
			const data = await api("/v1/profiles");
			return JSON.stringify({ agents: data.profiles }, null, 2);
		}
		case "call_agent": {
			const agent = str(args, "agent");
			const prompt = str(args, "prompt");
			const cwd = str(args, "cwd", false);
			const background = bool(args, "background") ?? false;
			const waitSec = background ? 0 : clampWait(num(args, "waitSec"), Math.min(60, WAIT_MAX_SEC));
			const task = await api("/v1/tasks", {
				method: "POST",
				body: { agent, prompt, ...(cwd ? { cwd } : {}), waitSec },
				timeoutMs: waitSec * 1000 + 15000,
			});
			return taskView(task, {}, true);
		}
		case "task_status": {
			const task = await api(`/v1/tasks/${encodeURIComponent(str(args, "taskId"))}`);
			return taskView(task, args, true);
		}
		case "task_wait": {
			const timeoutSec = clampWait(num(args, "timeoutSec"), Math.min(60, WAIT_MAX_SEC));
			const task = await api(`/v1/tasks/${encodeURIComponent(str(args, "taskId"))}/wait`, {
				method: "POST",
				body: { timeoutSec },
				timeoutMs: timeoutSec * 1000 + 15000,
			});
			return taskView(task, args, true);
		}
		case "task_cancel": {
			const cascade = bool(args, "cascade") ?? true;
			const task = await api(`/v1/tasks/${encodeURIComponent(str(args, "taskId"))}/cancel`, {
				method: "POST",
				body: { cascade },
			});
			return taskView(task, {}, false);
		}
		default:
			throw new Error(`Unknown tool: ${name}`);
	}
}

async function handleRequest(msg) {
	const id = msg.id;
	if (id === undefined || id === null) return; // notification
	const method = typeof msg.method === "string" ? msg.method : "";
	const respond = (result) => send({ jsonrpc: "2.0", id, result });
	const fail = (code, message) => send({ jsonrpc: "2.0", id, error: { code, message } });
	try {
		if (method === "initialize") {
			respond({
				protocolVersion: "2025-06-18",
				capabilities: { tools: {} },
				serverInfo: { name: "app-acp-delegate", version: "0.1.0" },
			});
			return;
		}
		if (method === "ping") {
			respond({});
			return;
		}
		if (method === "tools/list") {
			respond({ tools: TOOLS });
			return;
		}
		if (method === "tools/call") {
			const params = msg.params && typeof msg.params === "object" ? msg.params : {};
			const toolName = typeof params.name === "string" ? params.name : "";
			if (!TOOLS.some((tool) => tool.name === toolName)) {
				fail(-32602, `Unknown tool: ${toolName}`);
				return;
			}
			const args = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments) ? params.arguments : {};
			try {
				const text = await runTool(toolName, args);
				respond({ content: [{ type: "text", text }] });
			} catch (error) {
				respond({ content: [{ type: "text", text: `Error: ${error instanceof Error ? error.message : String(error)}` }], isError: true });
			}
			return;
		}
		fail(-32601, `Method not found: ${method}`);
	} catch (error) {
		fail(-32603, error instanceof Error ? error.message : String(error));
	}
}

if (!BASE_URL || !TOKEN) {
	console.error("app-acp delegate bridge must be launched by the ACP component (missing callback URL/token)");
	process.exit(1);
}

const inflight = new Set();
const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
	const trimmed = line.trim();
	if (!trimmed) return;
	let msg;
	try {
		msg = JSON.parse(trimmed);
	} catch {
		send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
		return;
	}
	if (!msg || typeof msg !== "object") return;
	const task = handleRequest(msg).finally(() => inflight.delete(task));
	inflight.add(task);
});
rl.on("close", () => {
	void Promise.allSettled([...inflight]).finally(() => process.exit(0));
});
