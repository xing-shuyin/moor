import { randomUUID } from "node:crypto";
import { resolveSubagentMaxSteps, type SubagentTurnInput } from "@app/protocol";
import type {
	ChatMessage,
	ConversationPermission,
	MessageEntry,
	SubagentDetail,
	SubagentRun,
	SubagentUpdateInput,
	SubagentUsage,
	ThinkingLevel,
} from "@app/protocol";
import {
	PluginHost,
	textResult,
	type AgentSession,
	type ModelRef,
	type SubagentSpawnInput,
	type ToolResult,
	type TranscriptStore,
	type TurnEvent,
} from "@app/engine";
import { HttpError, badRequest, describeError, notFound } from "../../infra/errors.js";
import type { EventBus } from "../../infra/events.js";
import type { AppDatabase } from "../../infra/db/database.js";
import { rowToSubagentRun } from "../../infra/db/transcript-repository.js";
import type { EntryPage } from "../../infra/db/transcript-repository.js";
import type { AcpComponent } from "@app/acp";
import type { ParallelWorkCoordinator, ParallelWorkCursor } from "../claims/index.js";
import type { SubagentCallerContext, SubagentFacade } from "../chat/agent-contracts.js";
import { createHostApprovalPlugin } from "../chat/host-approval.js";
import { MagpieTransport } from "../chat/magpie-transport.js";
import type { ChatRuntime } from "../chat/runtime.js";
import { createHostAgentSession } from "../chat/session-config.js";
import type { ConversationsService } from "../conversations/index.js";
import type { MagpieService } from "../magpie/index.js";
import type { McpService } from "../mcp/index.js";
import type { MemoryService } from "../memory/index.js";
import { prepareSessionPrompt, skillBody, type PromptSection } from "../prompts/index.js";
import type { SettingsService, StoredSettings } from "../settings/index.js";
import {
	buildSessionToolPolicy,
	buildSessionToolset,
	resolveDeferredPolicy,
	SUBAGENT_UNAVAILABLE_TOOLS,
	type SessionHostToolOptions,
} from "../tools/index.js";
import type { WorkspaceRecord, WorkspaceService } from "../workspaces/index.js";

export interface SubagentManagerDeps {
	readonly dataDir: string;
	readonly db: AppDatabase;
	readonly chat: ChatRuntime;
	readonly conversations: ConversationsService;
	readonly workspaces: WorkspaceService;
	readonly magpie: MagpieService;
	readonly settings: SettingsService;
	readonly mcp: McpService;
	readonly acp?: AcpComponent;
	readonly memory: MemoryService;
	readonly events: EventBus;
	/** Shared parallel-work coordination — subagents are peers of conversations and of each other. */
	readonly parallel: ParallelWorkCoordinator;
	readonly extraSessionPlugins?: readonly import("@app/engine").PluginDef[];
}

export interface SubagentOutcome {
	readonly ok: boolean;
	readonly status: "done" | "error" | "cancelled";
	readonly summary: string;
	readonly steps: number;
	readonly error?: string;
}

const NO_TEXT_OUTPUT_SUMMARY = "(子代理没有返回文本输出)";
const MAX_STEPS_EXHAUSTED_PREFIX = "已达到步数上限";

interface LiveRun {
	readonly run: SubagentRun;
	readonly session: AgentSession;
	readonly host: PluginHost;
	readonly done: Promise<SubagentOutcome>;
}

const MAX_CONCURRENT_PER_CONVERSATION = 6;

const MAX_STORED_RUNS = 500;

function truncate(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function formatDuration(ms: number | undefined): string {
	if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "—";
	if (ms < 1000) return `${Math.round(ms)}ms`;
	if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 2 : 1)}s`;
	const m = Math.floor(ms / 60_000);
	const s = Math.round((ms % 60_000) / 1000);
	return `${m}m ${s}s`;
}

function summarizeArgs(name: string, args: Record<string, unknown>): string {
	const candidate =
		(typeof args.path === "string" && args.path) ||
		(typeof args.command === "string" && args.command) ||
		(typeof args.pattern === "string" && args.pattern) ||
		(typeof args.query === "string" && args.query) ||
		(typeof args.task === "string" && args.task) ||
		(typeof args.name === "string" && args.name) ||
		"";
	return truncate(`${name} ${candidate}`.trim(), 90);
}

function usageOf(session: AgentSession): SubagentUsage | undefined {
	const snap = session.meter.getSnapshot();
	const inputTokens = snap.tokens.input + snap.tokens.cacheRead + snap.tokens.cacheWrite;
	const outputTokens = snap.tokens.output;
	if (inputTokens === 0 && outputTokens === 0) return undefined;
	return { inputTokens, outputTokens };
}

function messageText(message: { content: readonly { type: string; text?: string }[] }): string {
	return message.content
		.filter((b) => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text!)
		.join("\n");
}

function buildSubagentPersona(run: SubagentRun, maxDepth: number, permission: ConversationPermission): string {
	const readOnly = permission === "readonly";
	const lines = [
		"## 子代理身份（IMPORTANT）",
		`你是父对话派发的${readOnly ? "只读调研" : ""}子代理「${run.title}」，嵌套深度 ${run.depth}/${maxDepth}。`,
		"- 你拥有独立的上下文，看不到父对话的历史；只根据分配的任务与工作区内容工作。",
		"- 你不能向用户提问（没有 question 工具）。遇到歧义或阻碍时，做最合理的假设并在最终答复中说明。",
		"- 你不能联系其他对话，也不能操作定时任务或通知。",
		run.depth < maxDepth
			? "- 如果任务确实需要拆分，可以用 spawn_subagent 派生下级子代理（深度 +1）；不要滥用嵌套。"
			: "- 已达到子代理嵌套深度上限，不能再派生下级子代理，请直接完成任务。",
		"- 最终回复只写结论：做了什么 / 发现了什么 / 改了哪些文件（路径）/ 未解决项与建议。不要客套或重复任务描述。",
	];
	if (readOnly) {
		lines.push("- 只读模式：写文件、执行命令等有副作用的工具已被禁用，只做阅读、搜索与分析。");
	} else if (permission === "full") {
		lines.push("- 完全权限：文件工具与命令可访问工作区外的路径（相对路径仍从工作区根开始）。");
	}
	return lines.join("\n");
}

function statusLabel(status: SubagentRun["status"]): string {
	return status === "done" ? "已完成" : status === "cancelled" ? "已取消" : status === "error" ? "失败" : "运行中";
}

/**
 * Host-managed subagent runtime. Each subagent gets its own long-lived PluginHost + AgentSession +
 * Transcript, so background runs survive the parent turn's host disposal. Nested delegation is allowed
 * while depth <= settings.subagentMaxDepth (default 3). Background completions are reported to the root
 * conversation's inbox through ChatRuntime.notifyConversation (auto-continue by default).
 */
export class SubagentManager implements SubagentFacade {
	private readonly db: AppDatabase;
	private readonly transport: MagpieTransport;
	private readonly runs = new Map<string, SubagentRun>();
	private readonly live = new Map<string, LiveRun>();

	private get repo() {
		return this.deps.conversations.transcripts;
	}

	constructor(private readonly deps: SubagentManagerDeps) {
		this.db = deps.db;
		this.transport = new MagpieTransport(async () => {
			const ready = await deps.magpie.ensureReady();
			return { baseUrl: ready.baseUrl, models: ready.models };
		});
	}

	async init(): Promise<void> {
		const now = Date.now();
		this.db
			.prepare(
				`UPDATE subagent_runs SET status = 'error', error = COALESCE(error, ?), finished_at = ?, duration_ms = MAX(0, ? - started_at), current_tool = NULL, last_activity = ?
				 WHERE status = 'running'`,
			)
			.run("Interrupted by server restart", now, now, "已中断（服务重启）");
		const rows = this.db.prepare("SELECT * FROM subagent_runs ORDER BY started_at ASC").all() as Array<Record<string, unknown>>;
		this.runs.clear();
		for (const row of rows) {
			const run = rowToSubagentRun(row);
			this.runs.set(run.id, run);
		}
	}

	// ---- read APIs ----

	listForConversation(conversationId: string): SubagentRun[] {
		return [...this.runs.values()]
			.filter((run) => run.parentConversationId === conversationId)
			.sort((a, b) => a.startedAt - b.startedAt)
			.map((run) => ({ ...run }));
	}

	/** All subagent runs (for the sidebar tree across conversations), newest last. */
	listAll(limit = 500): SubagentRun[] {
		return [...this.runs.values()]
			.sort((a, b) => a.startedAt - b.startedAt)
			.slice(-limit)
			.map((run) => ({ ...run }));
	}

	getRun(id: string): SubagentRun {
		const run = this.runs.get(id);
		if (!run) throw notFound("Subagent");
		return { ...run };
	}

	private readTranscriptEntries(id: string): MessageEntry[] {
		return this.repo.getBranchMessageEntries(id);
	}

	async getDetail(id: string): Promise<SubagentDetail> {
		const run = this.getRun(id);
		const entries = this.readTranscriptEntries(id);
		return { run, entries };
	}

	getEntryPage(id: string, options: { limit?: number; beforeSeq?: number | null } = {}): EntryPage & { run: SubagentRun } {
		const run = this.getRun(id);
		return { ...this.repo.getEntryPage(id, options), run };
	}

	/** Raw image block for one transcript entry (0-based image index within that entry's content). */
	async getEntryImage(id: string, entryId: string, index: number): Promise<{ data: Buffer; mimeType: string; sha256: string }> {
		this.getRun(id);
		if (!Number.isInteger(index) || index < 0) throw badRequest("Invalid image index");
		const image = this.repo.getEntryImage(id, entryId, index);
		if (!image) throw notFound("Image");
		return image;
	}

	/** Cancel a running subagent from the UI (no caller-scope checks: the app is single-user). */
	cancelById(id: string): { ok: boolean } {
		const entry = this.live.get(id);
		if (!entry) return { ok: false };
		entry.session.abort();
		return { ok: true };
	}

	/**
	 * Continue a finished subagent with a follow-up user message: reopens its transcript, builds a fresh
	 * host/session for the same run and executes the message (the subagent is just a conversation).
	 */
	async continueRun(id: string, input: SubagentTurnInput): Promise<{ ok: true }> {
		const run = this.runs.get(id);
		if (!run) throw notFound("Subagent");
		if (this.live.has(id) || run.status === "running") {
			throw new HttpError(409, "Subagent is already running", "subagent_busy");
		}
		const text = input.text.trim();
		if (!text) throw new HttpError(400, "Message is empty", "empty_message");
		const settings = await this.deps.settings.get();
		const parentConv = await this.deps.conversations.require(run.parentConversationId);
		const workspaceId = parentConv.workspaceId;

		// Resolve the model (explicit override or the subagent's current model).
		let ready: Awaited<ReturnType<MagpieService["ensureReady"]>>;
		try {
			ready = await this.deps.magpie.ensureReady();
		} catch (error) {
			throw new HttpError(503, `No model gateway available: ${describeError(error)}`, "magpie_unavailable");
		}
		const wanted = input.model?.trim() || run.model;
		const found =
			ready.models.find((m) => m.id === wanted) ?? ready.models.find((m) => m.id.toLowerCase() === wanted.toLowerCase());
		if (!found) {
			throw new HttpError(400, `Model "${wanted}" is not available. Available models: ${ready.models.map((m) => m.id).join(", ") || "(none)"}`, "model_unavailable");
		}
		const modelRef: ModelRef = { provider: found.provider, id: found.id };

		let transcript: TranscriptStore;
		try {
			transcript = await this.repo.open(id, { owner: `subagent:${id}` });
		} catch (error) {
			throw new HttpError(500, `Could not reopen the subagent transcript: ${describeError(error)}`, "transcript_unavailable");
		}

		const thinkingLevel: ThinkingLevel | undefined = input.thinkingLevel;
		const caller: SubagentCallerContext = {
			rootConversationId: run.parentConversationId,
			conversationId: run.parentConversationId,
			...(run.parentSubagentId ? { parentSubagentId: run.parentSubagentId } : {}),
			parentCallId: "",
			depth: run.depth,
			workspaceId,
			model: modelRef,
			permission: parentConv.permission ?? "workspace",
			...(thinkingLevel ? { thinkingLevel } : {}),
			interactive: false,
		};

		// Reset the run record for the new turn before starting the session.
		run.model = modelRef.id;
		run.status = "running";
		run.startedAt = Date.now();
		run.finishedAt = undefined;
		run.durationMs = undefined;
		run.error = undefined;
		run.summary = undefined;
		run.steps = 0;
		run.currentTool = undefined;
		run.lastActivity = "正在思考…";
		await this.persist(run);
		this.publish(run);

		try {
			// The follow-up message becomes the new user turn in the subagent's transcript.
			await this.startChild(run, caller, modelRef, settings, undefined, transcript, text);
			return { ok: true };
		} catch (error) {
			run.status = "error";
			run.error = describeError(error);
			run.finishedAt = Date.now();
			run.durationMs = Math.max(0, run.finishedAt - run.startedAt);
			await this.persist(run).catch(() => {});
			this.publish(run);
			throw error instanceof HttpError ? error : new HttpError(500, run.error, "subagent_continue_failed");
		}
	}

	/** Rename or archive a subagent run (sidebar row parity with normal conversations). */
	async updateRun(id: string, input: SubagentUpdateInput): Promise<SubagentRun> {
		const run = this.runs.get(id);
		if (!run) throw notFound("Subagent");
		if (input.title !== undefined) run.title = input.title.trim().slice(0, 200) || run.title;
		if (input.archived === true) run.archivedAt = run.archivedAt ?? Date.now();
		else if (input.archived === false) delete run.archivedAt;
		await this.persist(run);
		this.publish(run);
		return { ...run };
	}

	/** Fork a subagent into a sibling subagent run with a copy of its transcript (can continue as a conversation). */
	async forkRun(id: string): Promise<SubagentRun> {
		const source = this.runs.get(id);
		if (!source) throw notFound("Subagent");
		const newId = `sub-${randomUUID()}`;
		const now = Date.now();
		const { archivedAt: _archivedAt, error: _error, ...rest } = source;
		const copy: SubagentRun = {
			...rest,
			id: newId,
			parentCallId: `fork:${source.id}:${newId}`,
			title: `${source.title} 副本`.slice(0, 200),
			background: false,
			status: "done",
			startedAt: now,
			finishedAt: now,
			durationMs: 0,
			lastActivity: "已分支",
		};
		delete copy.currentTool;
		this.db.transaction(() => {
			this.repo.createTranscriptRow({
				id: newId,
				kind: "subagent",
				sessionId: newId,
				ownerConversationId: source.parentConversationId,
				parentSession: source.id,
				createdAt: now,
				updatedAt: now,
			});
			const sourceRow = this.repo.getTranscriptRow(source.id);
			if (sourceRow && sourceRow.entry_count > 0) {
				try {
					this.repo.copyBranch(source.id, newId);
				} catch {
					// Source branch may be empty after corruption/rewind: fork starts with an empty transcript.
				}
			}
			this.upsertRunRow(copy);
		});
		this.runs.set(newId, copy);
		this.publish(copy);
		return { ...copy };
	}

	/** Delete one subagent run and all nested descendants, aborting live runs first. */
	async removeRun(id: string): Promise<{ ok: true; removed: string[] }> {
		const root = this.runs.get(id);
		if (!root) throw notFound("Subagent");
		const ids = new Set<string>([id]);
		let grew = true;
		while (grew) {
			grew = false;
			for (const run of this.runs.values()) {
				if (ids.has(run.id)) continue;
				if (run.parentConversationId === root.parentConversationId && run.parentSubagentId && ids.has(run.parentSubagentId)) {
					ids.add(run.id);
					grew = true;
				}
			}
		}
		const related = [...ids].map((runId) => this.runs.get(runId)).filter((run): run is SubagentRun => Boolean(run));
		for (const run of related) {
			const entry = this.live.get(run.id);
			if (entry) entry.session.abort();
		}
		await Promise.allSettled(related.map((run) => this.live.get(run.id)?.done).filter(Boolean));
		for (const run of related) {
			this.live.delete(run.id);
			this.deps.parallel.leave(run.id, "removed");
			this.runs.delete(run.id);
		}
		this.repo.deleteTranscripts(related.map((run) => run.id));
		return { ok: true, removed: [...ids] };
	}

	/** Delete every subagent run belonging to a conversation; returns how many were removed. */
	async removeForConversation(conversationId: string): Promise<number> {
		const related = [...this.runs.values()].filter((run) => run.parentConversationId === conversationId);
		for (const run of related) {
			const entry = this.live.get(run.id);
			if (entry) entry.session.abort();
		}
		// Wait for aborted runs to finish their finalization so they cannot re-persist after deletion.
		await Promise.allSettled(related.map((run) => this.live.get(run.id)?.done).filter(Boolean));
		for (const run of related) {
			this.live.delete(run.id);
			this.deps.parallel.leave(run.id, "removed");
			this.runs.delete(run.id);
		}
		this.repo.deleteTranscripts(related.map((run) => run.id));
		return related.length;
	}

	async shutdown(): Promise<void> {
		const entries = [...this.live.values()];
		for (const entry of entries) entry.session.abort();
		await Promise.allSettled(entries.map((entry) => entry.done));
	}

	// ---- SubagentFacade (tools) ----

	async spawn(input: SubagentSpawnInput, caller: SubagentCallerContext, signal?: AbortSignal): Promise<ToolResult> {
		const task = input.task.trim();
		if (!task) return textResult("spawn_subagent requires a non-empty task.", true);
		const settings = await this.deps.settings.get();
		const depth = caller.depth + 1;
		const maxDepth = settings.subagentMaxDepth;
		if (maxDepth <= 0) {
			return textResult("Subagent spawning is disabled (subagent max depth is 0 in Settings → Collaboration).", true);
		}
		if (depth > maxDepth) {
			return textResult(
				`Subagent nesting depth limit reached (${caller.depth}/${maxDepth}). Complete the task directly at this level instead of spawning another subagent.`,
				true,
			);
		}
		const running = [...this.runs.values()].filter(
			(run) => run.parentConversationId === caller.rootConversationId && run.status === "running",
		).length;
		if (running >= MAX_CONCURRENT_PER_CONVERSATION) {
			return textResult(
				`Too many subagents are already running for this conversation (limit ${MAX_CONCURRENT_PER_CONVERSATION}). Wait for one to finish or cancel one first.`,
				true,
			);
		}

		// Resolve the model (default: inherit the caller's model; optional override validated against magpie).
		let modelRef: ModelRef = caller.model;
		let ready: Awaited<ReturnType<MagpieService["ensureReady"]>>;
		try {
			ready = await this.deps.magpie.ensureReady();
		} catch (error) {
			return textResult(`No model gateway available for the subagent: ${describeError(error)}`, true);
		}
		if (input.model) {
			const wanted = input.model.trim();
			const found =
				ready.models.find((m) => m.id === wanted) ??
				ready.models.find((m) => m.id.toLowerCase() === wanted.toLowerCase()) ??
				ready.models.find((m) => m.name === wanted);
			if (!found) {
				const available = ready.models.map((m) => m.id).join(", ") || "(none)";
				return textResult(`Model "${wanted}" is not available. Available models: ${available}`, true);
			}
			modelRef = { provider: found.provider, id: found.id };
		} else {
			const inherited = ready.models.find((m) => m.id === caller.model.id);
			if (inherited) modelRef = { provider: inherited.provider, id: inherited.id };
		}

		const readOnly = input.readOnly === true;
		const background = input.background === true;
		const title = input.title?.trim() || truncate(task.split(/\r?\n/)[0] ?? task, 28) || `子代理 ${depth}`;
		const id = `sub-${randomUUID()}`;
		const run: SubagentRun = {
			id,
			parentConversationId: caller.rootConversationId,
			...(caller.parentSubagentId ? { parentSubagentId: caller.parentSubagentId } : {}),
			parentCallId: caller.parentCallId,
			title,
			task,
			readOnly,
			background,
			model: modelRef.id,
			depth,
			status: "running",
			startedAt: Date.now(),
			steps: 0,
			lastActivity: "准备中…",
		};
		this.runs.set(id, run);
		if (!this.repo.getTranscriptRow(id)) {
			this.repo.createTranscriptRow({
				id,
				kind: "subagent",
				sessionId: id,
				ownerConversationId: run.parentConversationId,
				createdAt: run.startedAt,
				updatedAt: run.startedAt,
			});
		}
		await this.persist(run);
		this.publish(run);

		let live: LiveRun;
		try {
			live = await this.startChild(run, caller, modelRef, settings, input.maxSteps);
		} catch (error) {
			const message = describeError(error);
			run.status = "error";
			run.error = message;
			run.finishedAt = Date.now();
			run.durationMs = run.finishedAt - run.startedAt;
			run.lastActivity = "启动失败";
			await this.persist(run);
			this.publish(run);
			return textResult(`Failed to start subagent "${title}": ${message}`, true, { subagentSessionId: id, status: "error" });
		}

		if (background) {
			return textResult(
				`Delegated to background subagent ${id} ("${title}", model ${run.model}${readOnly ? ", read-only" : ""}). It runs independently; its result will be delivered to this conversation as a notification when it finishes. Use wait_subagent or list_subagents to check on it.`,
				false,
				{ subagentSessionId: id, background: true, status: "running", title, model: run.model },
			);
		}

		// Foreground: wait for completion; aborting the parent tool call aborts the child.
		const onAbort = () => live.session.abort();
		if (signal) {
			if (signal.aborted) live.session.abort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		const outcome = await live.done;
		signal?.removeEventListener("abort", onAbort);
		const current = this.runs.get(id) ?? run;
		return textResult(this.outcomeText(current, outcome), !outcome.ok, {
			subagentSessionId: id,
			status: outcome.status,
			steps: outcome.steps,
			usage: current.usage,
			model: current.model,
			durationMs: current.durationMs,
		});
	}

	async cancel(sessionId: string, caller: SubagentCallerContext): Promise<ToolResult> {
		const run = this.runs.get(sessionId);
		if (!run || run.parentConversationId !== caller.rootConversationId) {
			return textResult(`No subagent "${sessionId}" in this conversation.`, true);
		}
		const entry = this.live.get(sessionId);
		if (!entry || run.status !== "running") {
			return textResult(`Subagent ${sessionId} ("${run.title}") is not running (status: ${run.status}).`, true);
		}
		entry.session.abort();
		return textResult(`Cancelled subagent ${sessionId} ("${run.title}").`, false, { subagentSessionId: sessionId });
	}

	async list(filter: { status?: "running" | "done" | "all" }, caller: SubagentCallerContext): Promise<ToolResult> {
		const status = filter.status ?? "all";
		const runs = this.listForConversation(caller.rootConversationId).filter((run) =>
			status === "running" ? run.status === "running" : status === "done" ? run.status !== "running" : true,
		);
		if (runs.length === 0) return textResult("No subagents match.", false, { runs: [] });
		const lines = runs.map((run) => {
			const elapsed = run.durationMs ?? (run.status === "running" ? Date.now() - run.startedAt : undefined);
			const parts = [
				`- ${run.id} "${run.title}" [${statusLabel(run.status)}]`,
				`depth ${run.depth}`,
				run.background ? "background" : "foreground",
				run.readOnly ? "read-only" : "full",
				`model ${run.model}`,
				elapsed !== undefined ? `elapsed ${formatDuration(elapsed)}` : "",
				run.steps !== undefined ? `steps ${run.steps}` : "",
				run.currentTool ? `now ${run.currentTool}` : "",
				run.status === "running" ? "" : run.summary ? `result: ${truncate(run.summary, 240)}` : run.error ? `error: ${truncate(run.error, 240)}` : "",
			].filter(Boolean);
			return parts.join(" · ");
		});
		return textResult(lines.join("\n"), false, { runs });
	}

	async wait(sessionId: string, timeoutMs: number, caller: SubagentCallerContext, signal: AbortSignal): Promise<ToolResult> {
		const run = this.runs.get(sessionId);
		if (!run || run.parentConversationId !== caller.rootConversationId) {
			return textResult(`No subagent "${sessionId}" in this conversation.`, true);
		}
		if (run.status !== "running") {
			const outcome: SubagentOutcome = {
				ok: run.status === "done",
				status: run.status,
				summary: run.summary ?? "",
				steps: run.steps ?? 0,
				...(run.error ? { error: run.error } : {}),
			};
			return textResult(this.outcomeText(run, outcome), !outcome.ok, {
				subagentSessionId: sessionId,
				status: run.status,
				steps: run.steps,
				usage: run.usage,
				model: run.model,
			});
		}
		const entry = this.live.get(sessionId);
		if (!entry) {
			return textResult(`Subagent ${sessionId} is marked running but has no live session (it may have been interrupted).`, true);
		}
		let timedOut = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<void>((resolve) => {
			timer = setTimeout(() => {
				timedOut = true;
				resolve();
			}, timeoutMs);
			timer.unref?.();
		});
		let onAbort: (() => void) | undefined;
		const abortPromise = new Promise<void>((resolve) => {
			if (signal.aborted) {
				resolve();
				return;
			}
			onAbort = () => resolve();
			signal.addEventListener("abort", onAbort, { once: true });
		});
		await Promise.race([entry.done.then(() => undefined), timeout, abortPromise]);
		if (timer) clearTimeout(timer);
		if (onAbort) signal.removeEventListener("abort", onAbort);
		const aborted = signal.aborted;
		const current = this.runs.get(sessionId) ?? run;
		if (current.status !== "running") {
			const outcome: SubagentOutcome = {
				ok: current.status === "done",
				status: current.status,
				summary: current.summary ?? "",
				steps: current.steps ?? 0,
				...(current.error ? { error: current.error } : {}),
			};
			return textResult(this.outcomeText(current, outcome), !outcome.ok, {
				subagentSessionId: sessionId,
				status: current.status,
				steps: current.steps,
				usage: current.usage,
				model: current.model,
			});
		}
		if (aborted) {
			return textResult(`Stopped waiting for subagent ${sessionId} ("${current.title}"); it is still running.`, true, {
				subagentSessionId: sessionId,
				status: "running",
				timedOut: false,
			});
		}
		if (timedOut) {
			return textResult(
				`Subagent ${sessionId} ("${current.title}") is still running after ${formatDuration(timeoutMs)}. Last activity: ${current.lastActivity ?? "—"}. Keep working and wait again later, or cancel it.`,
				false,
				{ subagentSessionId: sessionId, status: "running", timedOut: true },
			);
		}
		return textResult(`Subagent ${sessionId} finished.`, false, { subagentSessionId: sessionId, status: current.status });
	}

	// ---- child session lifecycle ----

	private async startChild(
		run: SubagentRun,
		caller: SubagentCallerContext,
		modelRef: ModelRef,
		settings: StoredSettings,
		maxStepsInput: number | undefined,
		existingTranscript?: TranscriptStore,
		initialMessage?: string,
	): Promise<LiveRun> {
		const workspace = await this.deps.workspaces.getRecord(caller.workspaceId);
		const permission: ConversationPermission = run.readOnly ? "readonly" : (caller.permission ?? "workspace");
		const backend = await this.deps.workspaces.getBackend(caller.workspaceId, permission === "full" ? "full" : "workspace");
		const persona: PromptSection = {
			id: "subagent-persona",
			title: "子代理身份",
			priority: 12,
			content: buildSubagentPersona(run, settings.subagentMaxDepth, permission),
		};
		const prompt = await prepareSessionPrompt({
			settings,
			workspace,
			backend,
			permission,
			memory: this.deps.memory,
			prefixSections: [persona],
		});

		const transcript =
			existingTranscript ??
			(await this.repo.open(run.id, {
				owner: `subagent:${run.id}`,
				create: {
					id: run.id,
					kind: "subagent",
					sessionId: run.id,
					ownerConversationId: run.parentConversationId,
					parentSession: caller.parentSubagentId ?? run.parentSubagentId ?? null,
					cwd: workspace.path,
				},
			}));
		if (!existingTranscript) {
			this.db
				.prepare("UPDATE transcripts SET cwd = COALESCE(cwd, ?), parent_session = COALESCE(parent_session, ?) WHERE id = ?")
				.run(workspace.path, caller.parentSubagentId ?? run.parentSubagentId ?? null, run.id);
		}

		let sessionRef: AgentSession | null = null;
		const deferred = resolveDeferredPolicy(settings, { exclude: SUBAGENT_UNAVAILABLE_TOOLS });
		// 停用的技能只是不进提示词清单；子代理的 `skill` 工具仍可加载。
		const skills = prompt.skills;
		const hostTools: SessionHostToolOptions = {
			skill: {
				list: async () => skills.map((s) => ({ name: s.name, description: s.description })),
				read: async (name) => {
					const skill = skills.find((s) => s.name === name);
					if (!skill) return null;
					return {
						name: skill.name,
						description: skill.description,
						content: skillBody(skill.content),
						filePath: skill.filePath,
					};
				},
			},
			modelList: {
				list: async () => {
					try {
						const ready = await this.deps.magpie.ensureReady();
						return {
							current: modelRef.id,
							models: ready.models.map((m) => ({
								id: m.id,
								name: m.name,
								provider: m.provider,
								contextWindow: m.contextWindow,
								reasoning: m.reasoning,
							})),
						};
					} catch {
						return { current: modelRef.id, models: [] };
					}
				},
			},
		};
		// Parallel-work parity with conversations: a subagent claims paths, joins the shared peer list and
		// gets the same `[Parallel work]` reminders. It just has no send_to_conversation to message peers.
		const parallelActor = {
			id: run.id,
			title: `子代理「${run.title}」`,
			workspaceId: workspace.id,
			root: workspace.path,
		};
		const parallelCursor: ParallelWorkCursor = { lastReminderStep: 0 };
		// A read-only run never writes, so it stays claim-free: it only watches its peers.
		if (permission !== "readonly") {
			hostTools.claimFiles = {
				claim: (input) => this.deps.parallel.claimFiles(parallelActor, input),
				canMessage: false,
			};
			hostTools.fileProduction = {
				beforeWrite: (path, _tool, force, forceReason) =>
					this.deps.parallel.checkWriteBefore(parallelActor, path, force, forceReason),
				onProduced: (path) => this.deps.parallel.touchProduced(parallelActor, path),
			};
		}

		if (run.depth < settings.subagentMaxDepth) {
			const childBase = {
				rootConversationId: caller.rootConversationId,
				conversationId: caller.conversationId,
				parentSubagentId: run.id,
				depth: run.depth,
				workspaceId: workspace.id,
				model: modelRef,
				permission,
				...(caller.thinkingLevel ? { thinkingLevel: caller.thinkingLevel } : {}),
				interactive: false,
			};
			hostTools.subagents = {
				spawn: (input, execCtx) =>
					this.spawn(input, { ...childBase, parentCallId: execCtx.callId }, input.background ? undefined : execCtx.signal),
				cancel: (sessionId, execCtx) => this.cancel(sessionId, { ...childBase, parentCallId: execCtx.callId }),
				list: (filter, execCtx) => this.list(filter, { ...childBase, parentCallId: execCtx.callId }),
				wait: (sessionId, timeoutMs, execCtx) =>
					this.wait(sessionId, timeoutMs, { ...childBase, parentCallId: execCtx.callId }, execCtx.signal),
			};
		}

		const plugins = buildSessionToolset({
			backend,
			promptSections: prompt.promptSections,
			context: prompt.contextStrategy,
			disabledTools: settings.disabledTools,
			readOnly: permission === "readonly",
			// Subagents cannot ask the user: risky shell commands are denied instead of prompting.
			// When tool approval is turned off in Settings → 工具审批, subagents allow those commands directly.
			approval: createHostApprovalPlugin({
				settings,
				mode: "unattended",
				denyHint: "子代理不能请求用户审批；如需执行危险操作，请交给主对话在用户批准后运行，或在设置中关闭工具审批。",
				unattendedReason: "Subagents cannot request user approval.",
			}),
			mcp: this.deps.mcp,
			...(this.deps.acp ? { acp: { component: this.deps.acp, defaultCwd: workspace.path } } : {}),
			deferred,
			hooks: {
				promoteTools: (names) => sessionRef?.promoteTools(names),
				getPolicy: () => sessionRef?.getPolicy() ?? {},
				...(prompt.modelCompactionEnabled
					? {
							requestCompaction: (input, execCtx) =>
								sessionRef
									? sessionRef.requestCompaction(input, { callId: execCtx.callId })
									: { ok: false as const, reason: "The session is not active." },
						}
					: {}),
			},
			hostTools,
		});

		const host = new PluginHost(this.deps.extraSessionPlugins?.length ? [...plugins, ...this.deps.extraSessionPlugins] : plugins);
		host.preProvide("transport", this.transport);
		await host.start();
		// Prime the model catalog before the session asks getModelInfo() (soft-cap compaction on the very first turn).
		await this.transport.listModels().catch(() => {});

		const session = createHostAgentSession({
			id: run.id,
			host,
			cwd: workspace.path,
			model: modelRef,
			...(caller.thinkingLevel ? { thinkingLevel: caller.thinkingLevel } : {}),
			policy: buildSessionToolPolicy({ disabledTools: settings.disabledTools, deferred, readOnly: permission === "readonly" }),
			transcript,
			maxSteps: resolveSubagentMaxSteps(maxStepsInput, settings.subagentMaxSteps),
			runtime: prompt,
			getModelInfo: (model) => this.transport.getModelInfo(model),
			getEphemeralMessages: (step) => {
				const text = this.deps.parallel.reminder(run.id, {
					workspaceId: workspace.id,
					workspaceName: workspace.name,
					root: workspace.path,
					step,
					cursor: parallelCursor,
				});
				return text ? [{ role: "user", content: text, timestamp: Date.now() }] : undefined;
			},
		});
		sessionRef = session;

		let resolveDone!: (outcome: SubagentOutcome) => void;
		const done = new Promise<SubagentOutcome>((resolve) => {
			resolveDone = resolve;
		});
		const live: LiveRun = { run, session, host, done };
		// Register before launching so a fast finish can never race the map insertion.
		this.live.set(run.id, live);
		this.deps.parallel.enter(run.id, {
			workspaceId: workspace.id,
			title: parallelActor.title,
			root: workspace.path,
			kind: "subagent",
			canClaim: permission !== "readonly",
		});

		session.subscribe((event) => this.handleChildEvent(run, session, event));
		void this.runChild(live, modelRef, resolveDone, initialMessage ?? run.task).catch((error) => {
			const message = describeError(error);
			resolveDone({ ok: false, status: "error", summary: "", steps: run.steps ?? 0, error: message });
			void this.failRun(live, modelRef, message).catch(() => {});
		});
		return live;
	}

	/** Finalize a live run that threw outside runChild's inner try: mark error, unregister, persist and dispose. */
	private async failRun(live: LiveRun, modelRef: ModelRef, message: string): Promise<void> {
		const { run, session, host } = live;
		if (this.live.get(run.id) === live) {
			this.live.delete(run.id);
			this.deps.parallel.leave(run.id, "finished");
		}
		if (run.status === "running") {
			run.status = "error";
			run.error = message;
			run.finishedAt = Date.now();
			run.durationMs = Math.max(0, run.finishedAt - run.startedAt);
			run.currentTool = undefined;
			run.lastActivity = "失败";
			await this.persist(run).catch(() => {});
			this.publish(run);
		}
		let usage: ReturnType<typeof usageOf> | undefined;
		try {
			usage = usageOf(session);
		} catch {}
		try {
			await session.dispose();
		} catch {}
		try {
			await host.dispose();
		} catch {}
		if (run.background) void this.notifyParent(run, usage, modelRef).catch(() => {});
	}

	private async runChild(
		live: LiveRun,
		modelRef: ModelRef,
		resolveDone: (outcome: SubagentOutcome) => void,
		message: string = live.run.task,
	): Promise<void> {
		const { run, session, host } = live;
		let outcome: SubagentOutcome;
		try {
			run.lastActivity = "正在思考…";
			this.publish(run);
			const res = await session.submit(message, "prompt");
			const text = res.finalMessage ? messageText(res.finalMessage).trim() : "";
			const aborted = res.aborted || res.finalMessage?.stopReason === "aborted";
			const exhausted = !aborted && res.maxStepsReached;
			const errored = !aborted && !exhausted && (res.finalMessage?.stopReason === "error" || res.overflow);
			const ok = !aborted && !exhausted && !errored;
			const exhaustedError = `${MAX_STEPS_EXHAUSTED_PREFIX}（${res.steps} 步），工具循环被截停，未产出最终总结`;
			outcome = {
				ok,
				status: aborted ? "cancelled" : exhausted || errored ? "error" : "done",
				summary: text || (ok || exhausted ? NO_TEXT_OUTPUT_SUMMARY : ""),
				steps: res.steps,
				...(exhausted ? { error: exhaustedError } : errored ? { error: res.finalMessage?.errorMessage ?? "Subagent failed" } : {}),
			};
		} catch (error) {
			outcome = {
				ok: false,
				status: "error",
				summary: NO_TEXT_OUTPUT_SUMMARY,
				steps: run.steps ?? 0,
				error: describeError(error),
			};
		}

		const usage = usageOf(session);
		run.status = outcome.status;
		run.finishedAt = Date.now();
		run.durationMs = Math.max(0, run.finishedAt - run.startedAt);
		run.steps = outcome.steps || run.steps || 0;
		run.summary = outcome.summary;
		if (outcome.error) run.error = outcome.error;
		if (usage) run.usage = usage;
		run.currentTool = undefined;
		run.lastActivity =
			outcome.error && outcome.error.startsWith(MAX_STEPS_EXHAUSTED_PREFIX)
				? "步数耗尽"
				: { done: "已完成", cancelled: "已取消", error: "失败" }[outcome.status];
		this.live.delete(run.id);
		// Release claims, drop the peer entry and unblock waiters before the result is published.
		this.deps.parallel.leave(run.id, "finished");
		await this.persist(run).catch(() => {});
		this.publish(run);

		try {
			await session.dispose();
		} catch {}
		try {
			await host.dispose();
		} catch {}

		resolveDone(outcome);

		if (run.background) {
			void this.notifyParent(run, usage, modelRef).catch(() => {});
		}
	}

	private handleChildEvent(run: SubagentRun, session: AgentSession, event: TurnEvent): void {
		switch (event.type) {
			case "turn_start":
				run.steps = Math.max(run.steps ?? 0, event.step);
				run.lastActivity = event.step > 1 ? `第 ${event.step} 步：正在思考…` : "正在思考…";
				this.publish(run);
				break;
			case "tool_exec_start":
				run.currentTool = event.name;
				run.lastActivity = summarizeArgs(event.name, event.args);
				this.publish(run);
				break;
			case "tool_exec_end":
				run.currentTool = undefined;
				run.lastActivity = `${event.name} ${event.result.isError ? "失败" : "完成"}`;
				if (session.meter) {
					const usage = usageOf(session);
					if (usage) run.usage = usage;
				}
				this.publish(run);
				break;
			case "assistant_message": {
				const usage = usageOf(session);
				if (usage) run.usage = usage;
				break;
			}
			case "model_retry":
				run.lastActivity = `连接中断，正在重试（${event.attempt}/${event.maxRetries}）…`;
				this.publish(run);
				break;
			default:
				break;
		}
	}

	private async notifyParent(run: SubagentRun, usage: SubagentUsage | undefined, _modelRef: ModelRef): Promise<void> {
		const exists = await this.deps.conversations.exists(run.parentConversationId);
		if (!exists) return;
		const exhausted = run.status === "error" && run.error?.startsWith(MAX_STEPS_EXHAUSTED_PREFIX);
		const label = exhausted ? "步数耗尽未完成" : statusLabel(run.status);
		const lines: string[] = [
			"[后台子代理完成通知]",
			`子代理「${run.title}」（${run.id}）${label} · 用时 ${formatDuration(run.durationMs)} · 步数 ${run.steps ?? 0} · 模型 ${run.model}${run.readOnly ? " · 只读" : ""}${run.depth > 1 ? ` · 深度 ${run.depth}` : ""}${usage ? ` · tokens ${usage.inputTokens}/${usage.outputTokens}` : ""}`,
		];
		if (run.status === "error") {
			// 失败通知保持精简：不重复塞入整段任务描述与失败的空输出，避免多条失败通知刷屏 / 撑爆上下文。
			lines.push(`错误：${truncate(run.error ?? "未知错误", 240)}`);
			lines.push(
				exhausted
					? "提示：该子代理在工具循环中被步数上限截停，未给出最终结论；请追问它直接汇总结论、或在左侧栏查看转录后接管剩余工作，不要把它当作已完成审查。"
					: "提示：可在左侧栏点击该子代理查看转录并继续追问或让它重试（未产生结果，不代表任务失败）。",
			);
		} else {
			lines.push(`任务：${truncate(run.task, 300)}`);
			lines.push("结果摘要：", run.summary?.trim() || NO_TEXT_OUTPUT_SUMMARY);
		}
		lines.push(
			"",
			"（这是系统自动投递的后台子代理完成通知。请根据以上结果继续推进当前任务，必要时向用户汇报；如还有其他后台子代理，可用 list_subagents / wait_subagent 查看。）",
		);
		await this.deps.chat.notifyConversation(run.parentConversationId, {
			kind: "subagent",
			title: `子代理「${run.title}」${label}`,
			body: lines.join("\n"),
			sourceId: run.id,
		});
	}

	private outcomeText(run: SubagentRun, outcome: SubagentOutcome): string {
		if (outcome.status === "done") return outcome.summary || "(subagent returned empty output)";
		if (outcome.status === "cancelled") return outcome.summary || `Subagent "${run.title}" was cancelled.`;
		const parts = [`Subagent "${run.title}" failed${outcome.error ? `: ${outcome.error}` : "."}`];
		if (outcome.summary) parts.push("", outcome.summary);
		return parts.join("\n");
	}

	// ---- persistence & events ----

	private upsertRunRow(run: SubagentRun): void {
		this.db
			.prepare(
				`INSERT INTO subagent_runs(id, parent_conversation_id, parent_subagent_id, parent_call_id, title, task, read_only, background, model, depth, status, started_at, finished_at, duration_ms, summary, error, steps, usage_json, last_activity, current_tool, archived_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
				 ON CONFLICT(id) DO UPDATE SET
				   parent_conversation_id=excluded.parent_conversation_id, parent_subagent_id=excluded.parent_subagent_id,
				   parent_call_id=excluded.parent_call_id, title=excluded.title, task=excluded.task,
				   read_only=excluded.read_only, background=excluded.background, model=excluded.model, depth=excluded.depth,
				   status=excluded.status, started_at=excluded.started_at, finished_at=excluded.finished_at,
				   duration_ms=excluded.duration_ms, summary=excluded.summary, error=excluded.error, steps=excluded.steps,
				   usage_json=excluded.usage_json, last_activity=excluded.last_activity, current_tool=excluded.current_tool,
				   archived_at=excluded.archived_at`,
			)
			.run(
				run.id,
				run.parentConversationId,
				run.parentSubagentId ?? null,
				run.parentCallId,
				run.title,
				run.task,
				run.readOnly ? 1 : 0,
				run.background ? 1 : 0,
				run.model,
				run.depth,
				run.status,
				run.startedAt,
				run.finishedAt ?? null,
				run.durationMs ?? null,
				run.summary ?? null,
				run.error ?? null,
				run.steps ?? null,
				run.usage ? JSON.stringify(run.usage) : null,
				run.lastActivity ?? null,
				run.currentTool ?? null,
				run.archivedAt ?? null,
			);
	}

	private async persist(run: SubagentRun): Promise<void> {
		this.upsertRunRow({ ...run });
	}

	private async persistAll(): Promise<void> {
		this.db.transaction(() => {
			for (const run of this.runs.values()) this.upsertRunRow(run);
		});
	}

	private pruneStoredRuns(): void {
		const rows = this.db.prepare("SELECT id FROM subagent_runs ORDER BY started_at DESC LIMIT -1 OFFSET ?").all(MAX_STORED_RUNS) as Array<{ id: string }>;
		if (rows.length === 0) return;
		const ids = rows.map((r) => r.id);
		for (const id of ids) this.db.prepare("DELETE FROM subagent_runs WHERE id = ?").run(id);
	}

	private publish(run: SubagentRun): void {
		this.deps.events.publish({
			channel: "subagent",
			parentConversationId: run.parentConversationId,
			subagent: { ...run },
		});
	}
}

export { statusLabel as subagentStatusLabel };
