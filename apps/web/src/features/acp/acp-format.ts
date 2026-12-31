import type { MessageKey } from "./../../i18n";
import type { AcpTaskDetail, AcpTaskEvent, AcpTaskSummary, AcpToolCallRecord } from "./types";
import { t } from "../../i18n";

export function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// ---------------------------------------------------------------------------
// Status / agent visual metadata

export type StatusTone = "amber" | "blue" | "green" | "red" | "gray";

export function statusLabel(status: string): string {
	switch (status) {
		case "queued":
			return t("acp.status.queued");
		case "running":
			return t("acp.status.running");
		case "done":
			return t("acp.status.done");
		case "error":
			return t("acp.status.error");
		case "cancelled":
			return t("acp.status.cancelled");
		default:
			return status || t("acp.common.unknown");
	}
}

export function statusTone(status: string): StatusTone {
	switch (status) {
		case "queued":
			return "amber";
		case "running":
			return "blue";
		case "done":
			return "green";
		case "error":
			return "red";
		default:
			return "gray";
	}
}

export type AgentTone = "amber" | "green" | "blue" | "violet" | "pink" | "cyan";

const KNOWN_AGENT_TONES: Record<string, AgentTone> = {
	claude: "amber",
	codex: "green",
	agy: "blue",
	antigravity: "blue",
	gemini: "blue",
	opencode: "violet",
	dsh: "pink",
	pi: "cyan",
};

const AGENT_TONES: AgentTone[] = ["violet", "cyan", "pink", "amber", "green", "blue"];

/** Stable badge color per agent profile id (known profiles keep familiar colors). */
export function agentTone(agent: string): AgentTone {
	const key = agent.trim().toLowerCase();
	const known = KNOWN_AGENT_TONES[key];
	if (known) return known;
	let hash = 0;
	for (let i = 0; i < key.length; i += 1) hash = (hash * 31 + key.charCodeAt(i)) >>> 0;
	return AGENT_TONES[hash % AGENT_TONES.length]!;
}

// ---------------------------------------------------------------------------
// Provider logos

export type AgentProvider = "claude" | "openai" | "google" | "kimi" | "opencode" | "generic";

/** Profile id → vendor logo. Substring match so `claude-code`, `codex-acp`, … resolve too. */
const PROVIDER_PATTERNS: ReadonlyArray<readonly [AgentProvider, RegExp]> = [
	["claude", /claude|anthropic/],
	["openai", /codex|openai|chatgpt|\bgpt\b|gpt-|^o[134]\b/],
	["google", /agy|antigravity|gemini|google/],
	["kimi", /kimi|moonshot/],
	["opencode", /opencode/],
];

/** Which vendor logo represents an ACP agent profile (`generic` when nothing matches). */
export function agentProvider(agent: string | null | undefined): AgentProvider {
	const key = (agent ?? "").trim().toLowerCase();
	if (!key) return "generic";
	for (const [provider, pattern] of PROVIDER_PATTERNS) {
		if (pattern.test(key)) return provider;
	}
	return "generic";
}

// ---------------------------------------------------------------------------
// Time formatting

function pad2(value: number): string {
	return String(value).padStart(2, "0");
}

export function formatDateTime(ts?: number): string {
	if (ts === undefined || !Number.isFinite(ts)) return "—";
	const d = new Date(ts);
	return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatClock(ts?: number): string {
	if (ts === undefined || !Number.isFinite(ts)) return "—";
	const d = new Date(ts);
	return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

export function formatRelativeTime(ts: number, now = Date.now()): string {
	if (!Number.isFinite(ts)) return "—";
	const diff = Math.max(0, now - ts);
	if (diff < 10_000) return t("acp.format.justNow");
	if (diff < 60_000) return t("acp.format.secondsAgo", { count: Math.floor(diff / 1000) });
	if (diff < 3_600_000) return t("acp.format.minutesAgo", { count: Math.floor(diff / 60_000) });
	if (diff < 86_400_000) return t("acp.format.hoursAgo", { count: Math.floor(diff / 3_600_000) });
	if (diff < 7 * 86_400_000) return t("acp.format.daysAgo", { count: Math.floor(diff / 86_400_000) });
	const d = new Date(ts);
	const nowDate = new Date(now);
	const sameYear = d.getFullYear() === nowDate.getFullYear();
	return sameYear ? t("acp.format.monthDay", { month: d.getMonth() + 1, day: d.getDate() }) : `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function formatDuration(ms: number): string {
	if (!Number.isFinite(ms) || ms < 0) return "—";
	if (ms < 1000) return t("acp.format.durationLessThanSecond");
	const seconds = ms / 1000;
	if (seconds < 60) return t("acp.format.durationSeconds", { value: seconds.toFixed(seconds < 10 ? 1 : 0) });
	const wholeSeconds = Math.floor(seconds);
	const minutes = Math.floor(wholeSeconds / 60);
	if (minutes < 60) {
		const rest = wholeSeconds % 60;
		return rest > 0 ? t("acp.format.durationMinutesSeconds", { minutes, seconds: rest }) : t("acp.format.durationMinutes", { minutes });
	}
	const hours = Math.floor(minutes / 60);
	const restMinutes = minutes % 60;
	return restMinutes > 0 ? t("acp.format.durationHoursMinutes", { hours, minutes: restMinutes }) : t("acp.format.durationHours", { hours });
}

export function taskDuration(task: Pick<AcpTaskDetail, "status" | "createdAt" | "startedAt" | "finishedAt">, now = Date.now()): string {
	const start = task.startedAt ?? task.createdAt;
	if (task.finishedAt !== undefined && task.finishedAt >= start) return formatDuration(task.finishedAt - start);
	if (task.status === "running" && task.startedAt !== undefined) return formatDuration(Math.max(0, now - task.startedAt));
	if (task.status === "queued") return "—";
	return "—";
}

// ---------------------------------------------------------------------------
// Safe JSON / tool text

export function safeJson(value: unknown, maxChars = 24_000): string {
	if (value === undefined) return "";
	let text: string;
	try {
		const encoded = JSON.stringify(value, null, 2);
		text = encoded === undefined ? String(value) : encoded;
	} catch {
		try {
			text = String(value);
		} catch {
			text = "[unserializable]";
		}
	}
	if (maxChars > 0 && text.length > maxChars) return `${text.slice(0, maxChars)}${t("acp.format.truncated", { count: text.length })}`;
	return text;
}

export function valueText(value: unknown, maxChars = 24_000): string {
	if (value === undefined || value === null) return "";
	if (typeof value === "string") return value;
	return safeJson(value, maxChars);
}

/** Convert ACP tool content blocks / raw output into readable text without interpreting HTML. */
function contentBlockText(block: unknown): string {
	if (block === undefined || block === null) return "";
	if (typeof block === "string") return block;
	if (Array.isArray(block)) {
		return block
			.map((item) => contentBlockText(item))
			.filter((part) => part.length > 0)
			.join("\n\n");
	}
	if (!isRecord(block)) return safeJson(block, 12_000);
	if (block.type === "content" && "content" in block) return contentBlockText(block.content);
	if (block.type === "text" && typeof block.text === "string") return block.text;
	if (block.type === "diff") {
		const path = typeof block.path === "string" ? block.path : "";
		const oldText = typeof block.oldText === "string" ? block.oldText : "";
		const newText = typeof block.newText === "string" ? block.newText : "";
		const lines: string[] = [];
		if (path) lines.push(path);
		if (oldText) lines.push(...oldText.split("\n").map((line) => `- ${line}`));
		if (newText) lines.push(...newText.split("\n").map((line) => `+ ${line}`));
		return lines.join("\n");
	}
	if (typeof block.text === "string") return block.text;
	return safeJson(block, 12_000);
}

export function toolOutputText(record: AcpToolCallRecord): string {
	const fromContent = record.content !== undefined && record.content !== null ? contentBlockText(record.content).trim() : "";
	if (fromContent) return fromContent;
	const raw = record.rawOutput;
	if (typeof raw === "string") return raw;
	if (raw !== undefined && raw !== null) return safeJson(raw, 20_000);
	return "";
}

export function toolLocationsText(record: AcpToolCallRecord): string {
	const locations = record.locations;
	if (locations === undefined || locations === null) return "";
	if (Array.isArray(locations)) {
		const paths = locations
			.map((item) => {
				if (typeof item === "string") return item;
				if (!isRecord(item)) return "";
				const path = typeof item.path === "string" ? item.path : typeof item.file === "string" ? item.file : "";
				if (!path) return "";
				if (typeof item.line === "number") return `${path}:${item.line}`;
				return path;
			})
			.filter(Boolean);
		if (paths.length > 0) return paths.join("\n");
	}
	return safeJson(locations, 4_000);
}

// ---------------------------------------------------------------------------
// Plan / usage summaries

export interface PlanEntryView {
	content: string;
	status?: string;
	priority?: string;
}

export function normalizePlan(plan: unknown): PlanEntryView[] | null {
	if (!Array.isArray(plan)) return null;
	const entries: PlanEntryView[] = [];
	for (const item of plan) {
		if (!isRecord(item)) continue;
		const content = typeof item.content === "string" ? item.content : typeof item.title === "string" ? item.title : "";
		if (!content.trim()) continue;
		entries.push({
			content,
			...(typeof item.status === "string" ? { status: item.status } : {}),
			...(typeof item.priority === "string" ? { priority: item.priority } : {}),
		});
	}
	return entries.length > 0 ? entries : null;
}

function asNumber(value: unknown): number | null {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
	return null;
}

function formatNumber(value: number): string {
	return value.toLocaleString("en-US");
}

/** Compact one-line usage summary; null when the payload has no known token/cost fields. */
export function usageSummary(usage: unknown): string | null {
	if (!isRecord(usage)) return null;
	const parts: string[] = [];
	const used = asNumber(usage.used);
	const size = asNumber(usage.size);
	if (used !== null) parts.push(size !== null ? `${formatNumber(used)} / ${formatNumber(size)} tokens` : `${formatNumber(used)} tokens`);
	const input = asNumber(usage.inputTokens ?? usage.input_tokens);
	const output = asNumber(usage.outputTokens ?? usage.output_tokens);
	if (used === null && (input !== null || output !== null)) {
		const io: string[] = [];
		if (input !== null) io.push(`in ${formatNumber(input)}`);
		if (output !== null) io.push(`out ${formatNumber(output)}`);
		parts.push(`${io.join(" · ")} tokens`);
	}
	const total = asNumber(usage.totalTokens ?? usage.total_tokens);
	if (used === null && input === null && output === null && total !== null) parts.push(`${formatNumber(total)} tokens`);
	const cost = isRecord(usage.cost) ? asNumber(usage.cost.amount) : asNumber(usage.cost);
	if (cost !== null) {
		const currency = isRecord(usage.cost) && typeof usage.cost.currency === "string" ? usage.cost.currency : "";
		parts.push(currency ? `${currency} ${cost.toFixed(4)}` : `cost ${cost.toFixed(4)}`);
	}
	return parts.length > 0 ? parts.join(" · ") : null;
}

// ---------------------------------------------------------------------------
// Event timeline

export type ChunkRole = "assistant" | "thought" | "user";

export interface AcpTimelineChunk {
	type: "chunk";
	role: ChunkRole;
	text: string;
	firstSeq: number;
	lastSeq: number;
	at: number;
	count: number;
}

export interface AcpTimelineToolUpdate {
	seq: number;
	at: number;
	kind: string;
	title?: string;
	status?: string;
	raw?: unknown;
}

export interface AcpTimelineTool {
	type: "tool";
	toolCallId?: string;
	title: string;
	status?: string;
	updates: AcpTimelineToolUpdate[];
	firstSeq: number;
	lastSeq: number;
	at: number;
}

export interface AcpTimelineEvent {
	type: "event";
	event: AcpTaskEvent;
}

export type AcpTimelineItem = AcpTimelineChunk | AcpTimelineTool | AcpTimelineEvent;

function chunkRole(kind: string): ChunkRole | null {
	switch (kind) {
		case "agent_message_chunk":
			return "assistant";
		case "agent_thought_chunk":
			return "thought";
		case "user_message_chunk":
			return "user";
		default:
			return null;
	}
}

/**
 * Group the raw ACP event log into a readable timeline:
 * - consecutive text/thought chunks of the same role merge into one block;
 * - consecutive tool_call / tool_call_update events for the same tool merge into one entry;
 * - everything else (lifecycle, approvals, plan, usage, unknown raw events) stays a labeled event.
 */
export function buildTimeline(events: readonly AcpTaskEvent[]): AcpTimelineItem[] {
	const ordered = [...events].sort((a, b) => a.seq - b.seq);
	const items: AcpTimelineItem[] = [];
	for (const event of ordered) {
		const role = chunkRole(event.kind);
		if (role && typeof event.text === "string") {
			const prev = items[items.length - 1];
			if (prev && prev.type === "chunk" && prev.role === role) {
				prev.text += event.text;
				prev.lastSeq = event.seq;
				prev.at = event.at;
				prev.count += 1;
			} else {
				items.push({ type: "chunk", role, text: event.text, firstSeq: event.seq, lastSeq: event.seq, at: event.at, count: 1 });
			}
			continue;
		}
		if (event.kind === "tool_call" || event.kind === "tool_call_update") {
			const update: AcpTimelineToolUpdate = {
				seq: event.seq,
				at: event.at,
				kind: event.kind,
				...(event.title !== undefined ? { title: event.title } : {}),
				...(event.status !== undefined ? { status: event.status } : {}),
				...(event.raw !== undefined ? { raw: event.raw } : {}),
			};
			const prev = items[items.length - 1];
			if (prev && prev.type === "tool" && prev.toolCallId && prev.toolCallId === event.toolCallId) {
				prev.updates.push(update);
				prev.lastSeq = event.seq;
				prev.at = event.at;
				if (event.title) prev.title = event.title;
				if (event.status) prev.status = event.status;
			} else {
				items.push({
					type: "tool",
					...(event.toolCallId ? { toolCallId: event.toolCallId } : {}),
					title: event.title || event.toolCallId || t("acp.common.toolCall"),
					...(event.status ? { status: event.status } : {}),
					updates: [update],
					firstSeq: event.seq,
					lastSeq: event.seq,
					at: event.at,
				});
			}
			continue;
		}
		items.push({ type: "event", event });
	}
	return items;
}

const EVENT_LABEL_KEYS = [
	"agent_initialized",
	"session_created",
	"task_queued",
	"task_started",
	"task_finished",
	"task_failed",
	"task_cancelled",
	"cancel_requested",
	"approval_requested",
	"approval_resolved",
	"tool_call",
	"tool_call_update",
	"plan",
	"usage_update",
	"update_normalization_error",
	"agent_message_chunk",
	"agent_thought_chunk",
	"user_message_chunk",
] as const;

const EVENT_LABEL_MAP: Record<string, string> = Object.fromEntries(
	EVENT_LABEL_KEYS.map((kind) => [kind, `acp.event.${kind}`]),
);

export function eventLabel(kind: string): string {
	const key = EVENT_LABEL_MAP[kind];
	return key ? t((key) as MessageKey) : kind;
}

export function firstLine(text: string, max = 120): string {
	const line = (text.trim().split(/\r?\n/, 1)[0] ?? "").trim();
	if (!line) return "";
	return line.length > max ? `${line.slice(0, max)}…` : line;
}

/** Short human summary for the task list row under the prompt preview. */
export function listResultText(task: Pick<AcpTaskSummary, "status" | "error" | "resultPreview">): string {
	if (task.error) return task.error;
	if (task.resultPreview) return task.resultPreview;
	if (task.status === "running") return t("acp.format.listRunning");
	if (task.status === "queued") return t("acp.format.listQueued");
	if (task.status === "cancelled") return t("acp.format.listCancelled");
	return t("acp.common.noReplyContentParen");
}
