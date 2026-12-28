import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve, sep } from "node:path";
import * as acp from "@agentclientprotocol/sdk";
import { defaultHome } from "./config.js";
import { extractPermissionWarning, normalizeDialectUpdate } from "./dialects.js";
import { GatewayError, errorMessage } from "./errors.js";
import { runAcpTask, type DelegateRuntime, type RunHandle, type RunOutcome } from "./runner.js";
import { JsonStore } from "./store.js";
import type {
	AgentDialect,
	ApprovalOption,
	ApprovalRecord,
	GatewayConfig,
	ProfileConfig,
	PublicTask,
	TaskEvent,
	TaskRecord,
	TaskStatus,
	ToolCallRecord,
} from "./types.js";
import { publicTask } from "./types.js";

export type Principal = { kind: "main" } | { kind: "delegate"; taskId: string };

export interface StartTaskInput {
	agent: string;
	prompt: string;
	cwd?: string;
	parentTaskId?: string;
	model?: string;
}

export interface SanitizedProfile {
	id: string;
	name: string;
	description: string;
	permissionPolicy: "ask" | "deny" | "allow";
	maxConcurrent: number;
	cwd?: string;
	authMethodId?: string;
	dialect?: AgentDialect;
}

/** Standalone Node script injected into ACP workers as their delegate MCP tool bridge. */
export function defaultChatBridgeMcpScript(): string {
	const seaScript = process.env.MOOR_CHAT_BRIDGE_MCP_SCRIPT?.trim();
	if (seaScript) return seaScript;
	return join(dirname(fileURLToPath(import.meta.url)), "chat-bridge-mcp.mjs");
}

export function defaultDelegateMcpScript(): string {
	return process.env.APP_ACP_DELEGATE_MCP?.trim() || fileURLToPath(new URL("./delegate-mcp.mjs", import.meta.url));
}

const TERMINAL_STATUSES: ReadonlySet<TaskStatus> = new Set(["done", "error", "cancelled"]);

function isTerminal(status: TaskStatus): boolean {
	return TERMINAL_STATUSES.has(status);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function newId(prefix: string): string {
	return `${prefix}_${randomBytes(8).toString("hex")}`;
}

function isInside(parentDir: string, candidate: string): boolean {
	const parent = resolve(parentDir);
	const child = resolve(candidate);
	const parentCmp = process.platform === "win32" ? parent.toLowerCase() : parent;
	const childCmp = process.platform === "win32" ? child.toLowerCase() : child;
	return childCmp === parentCmp || childCmp.startsWith(parentCmp.endsWith(sep) ? parentCmp : `${parentCmp}${sep}`);
}

function autoPermissionResponse(options: ApprovalOption[], policy: "allow" | "deny"): acp.RequestPermissionResponse {
	const prefs = policy === "allow" ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
	const prefix = policy === "allow" ? "allow" : "reject";
	let picked: ApprovalOption | undefined;
	for (const kind of prefs) {
		picked = options.find((option) => option.kind === kind);
		if (picked) break;
	}
	if (!picked) picked = options.find((option) => option.kind.startsWith(prefix));
	if (!picked) return { outcome: { outcome: "cancelled" } };
	return { outcome: { outcome: "selected", optionId: picked.optionId } };
}

function boundedText(value: string, max: number): string {
	return value.length > max ? value.slice(-max) : value;
}

function safeEqualText(a: string, b: string): boolean {
	const left = Buffer.from(a, "utf8");
	const right = Buffer.from(b, "utf8");
	if (left.length !== right.length || left.length === 0) return false;
	return timingSafeEqual(left, right);
}

/**
 * Owns task queue, run ledger, approvals/permission policy, persistence and delegate authorization.
 * It has no HTTP or stdio code; component.ts (direct embedded API) and server.ts (delegate callback
 * HTTP endpoints for injected worker MCP) drive it.
 */
export class GatewayManager {
	private readonly tasks = new Map<string, TaskRecord>();
	private readonly approvals = new Map<string, ApprovalRecord>();
	private readonly queue: string[] = [];
	private readonly running = new Map<string, RunHandle>();
	private readonly cancelReasons = new Map<string, "user" | "timeout">();
	private readonly timeouts = new Map<string, NodeJS.Timeout>();
	private readonly approvalWaiters = new Map<string, { resolve: (response: acp.RequestPermissionResponse) => void; timer: NodeJS.Timeout }>();
	private readonly waiters = new Map<string, Set<() => void>>();
	private readonly taskStore: JsonStore<PublicTask[]>;
	private readonly approvalStore: JsonStore<ApprovalRecord[]>;
	private readonly home: string;
	private readonly delegateMcpScript: string;
	private delegateUrl: string;
	private saveTimer: NodeJS.Timeout | null = null;
	private initialized = false;
	private shuttingDown = false;

	constructor(
		public readonly config: GatewayConfig,
		home = defaultHome(),
		delegateMcpScript = defaultDelegateMcpScript(),
	) {
		this.home = home;
		this.delegateMcpScript = delegateMcpScript;
		this.taskStore = new JsonStore<PublicTask[]>(resolve(home, "tasks.json"), () => []);
		this.approvalStore = new JsonStore<ApprovalRecord[]>(resolve(home, "approvals.json"), () => []);
		const host = config.host === "0.0.0.0" || config.host === "::" ? "127.0.0.1" : config.host || "127.0.0.1";
		const formattedHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
		this.delegateUrl = `http://${formattedHost}:${config.port}`;
	}

	/** Point injected ACP worker delegate tools at the embedded loopback callback server. */
	setDelegateBaseUrl(url: string): void {
		this.delegateUrl = url.replace(/\/+$/, "");
	}

	async init(): Promise<void> {
		const savedTasks = await this.taskStore.read().catch((error) => {
			console.warn(`[acp-gateway] failed to read tasks ledger: ${errorMessage(error)}`);
			return [] as PublicTask[];
		});
		const now = Date.now();
		let changed = false;
		if (Array.isArray(savedTasks)) {
			for (const raw of savedTasks) {
				const task = this.normalizeStoredTask(raw);
				if (!task || this.tasks.has(task.id)) continue;
				this.tasks.set(task.id, task);
				if (!isTerminal(task.status)) {
					// A previous daemon exited while this task was queued/running.
					task.status = "error";
					task.error = "gateway restarted before task completed";
					task.finishedAt = now;
					task.result = task.output;
					this.emit(task, { kind: "task_failed", status: "error", text: task.error });
					changed = true;
				}
			}
		}

		const savedApprovals = await this.approvalStore.read().catch((error) => {
			console.warn(`[acp-gateway] failed to read approvals ledger: ${errorMessage(error)}`);
			return [] as ApprovalRecord[];
		});
		if (Array.isArray(savedApprovals)) {
			for (const raw of savedApprovals) {
				const approval = this.normalizeStoredApproval(raw);
				if (!approval || this.approvals.has(approval.id)) continue;
				this.approvals.set(approval.id, approval);
				if (approval.status === "pending") {
					approval.status = "cancelled";
					approval.response = { outcome: "cancelled" };
					changed = true;
				}
			}
		}

		this.initialized = true;
		if (changed) await this.flushSave();
	}

	private normalizeStoredTask(raw: unknown): TaskRecord | null {
		if (!raw || typeof raw !== "object") return null;
		const r = raw as Record<string, unknown>;
		if (typeof r.id !== "string" || typeof r.agent !== "string") return null;
		const status: TaskStatus = r.status === "queued" || r.status === "running" || r.status === "done" || r.status === "error" || r.status === "cancelled" ? r.status : "error";
		const tools = Array.isArray(r.tools) ? (r.tools as ToolCallRecord[]) : [];
		const events = Array.isArray(r.events)
			? (r.events as TaskEvent[]).filter((event) => event && typeof event === "object" && typeof event.seq === "number")
			: [];
		return {
			id: r.id,
			agent: r.agent,
			prompt: typeof r.prompt === "string" ? r.prompt : "",
			cwd: typeof r.cwd === "string" ? r.cwd : this.config.cwd,
			status,
			parentTaskId: typeof r.parentTaskId === "string" ? r.parentTaskId : undefined,
			depth: typeof r.depth === "number" && Number.isFinite(r.depth) ? r.depth : 0,
			sessionId: typeof r.sessionId === "string" ? r.sessionId : undefined,
			protocolVersion: typeof r.protocolVersion === "number" ? r.protocolVersion : undefined,
			stopReason: typeof r.stopReason === "string" ? r.stopReason : undefined,
			result: typeof r.result === "string" ? r.result : undefined,
			error: typeof r.error === "string" ? r.error : undefined,
			output: typeof r.output === "string" ? r.output : "",
			thinking: typeof r.thinking === "string" ? r.thinking : "",
			tools,
			plan: r.plan,
			usage: r.usage,
			events,
			createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
			startedAt: typeof r.startedAt === "number" ? r.startedAt : undefined,
			finishedAt: typeof r.finishedAt === "number" ? r.finishedAt : undefined,
		};
	}

	private normalizeStoredApproval(raw: unknown): ApprovalRecord | null {
		if (!raw || typeof raw !== "object") return null;
		const r = raw as Record<string, unknown>;
		if (typeof r.id !== "string" || typeof r.taskId !== "string") return null;
		const options: ApprovalOption[] = Array.isArray(r.options)
			? (r.options as unknown[])
					.filter((item): item is Record<string, unknown> => Boolean(item && typeof item === "object"))
					.map((item) => ({
						optionId: String(item.optionId ?? ""),
						name: String(item.name ?? ""),
						kind: String(item.kind ?? ""),
					}))
					.filter((option) => option.optionId.length > 0)
			: [];
		const status: ApprovalRecord["status"] =
			r.status === "pending" || r.status === "answered" || r.status === "cancelled" || r.status === "timeout" ? r.status : "cancelled";
		return {
			id: r.id,
			taskId: r.taskId,
			sessionId: typeof r.sessionId === "string" ? r.sessionId : "",
			title: typeof r.title === "string" ? r.title : "Permission request",
			toolCall: r.toolCall,
			options,
			...(typeof r.warning === "string" && r.warning.trim() ? { warning: r.warning } : {}),
			createdAt: typeof r.createdAt === "number" ? r.createdAt : Date.now(),
			status,
			response: r.response && typeof r.response === "object" ? (r.response as ApprovalRecord["response"]) : undefined,
		};
	}

	// ---------------------------------------------------------------------
	// Profiles

	getProfile(agent: string): ProfileConfig | undefined {
		return this.config.profiles.find((profile) => profile.id === agent);
	}

	listProfiles(): SanitizedProfile[] {
		return this.config.profiles.map((profile) => ({
			id: profile.id,
			name: profile.name ?? profile.id,
			description: profile.description ?? "",
			permissionPolicy: profile.permissionPolicy ?? "ask",
			maxConcurrent: profile.maxConcurrent && profile.maxConcurrent > 0 ? profile.maxConcurrent : this.config.limits.maxConcurrent,
			...(profile.cwd ? { cwd: profile.cwd } : {}),
			...(profile.authMethodId ? { authMethodId: profile.authMethodId } : {}),
			...(profile.dialect ? { dialect: profile.dialect } : {}),
		}));
	}

	// ---------------------------------------------------------------------
	// Tasks

	startTask(principal: Principal, input: StartTaskInput): PublicTask {
		if (this.shuttingDown) throw new GatewayError(503, "gateway is shutting down");
		const agent = typeof input.agent === "string" ? input.agent.trim() : "";
		const prompt = typeof input.prompt === "string" ? input.prompt : "";
		if (!agent) throw new GatewayError(400, 'missing required field "agent"');
		const profile = this.getProfile(agent);
		if (!profile) {
			const ids = this.config.profiles.map((item) => item.id).join(", ") || "none configured";
			throw new GatewayError(400, `unknown agent profile "${agent}" (available: ${ids})`);
		}
		if (!prompt.trim()) throw new GatewayError(400, 'missing required field "prompt"');

		let parent: TaskRecord | undefined;
		if (principal.kind === "delegate") {
			parent = this.tasks.get(principal.taskId);
			if (!parent) throw new GatewayError(403, "delegate token is not bound to a task");
			if (parent.status !== "running" || this.cancelReasons.has(parent.id)) {
				throw new GatewayError(409, "parent task is not accepting delegated work");
			}
		} else if (typeof input.parentTaskId === "string" && input.parentTaskId.trim()) {
			parent = this.tasks.get(input.parentTaskId.trim());
			if (!parent) throw new GatewayError(404, `parent task not found: ${input.parentTaskId}`);
		}

		const depth = parent ? parent.depth + 1 : 0;
		const limits = this.config.limits;
		if (depth > limits.maxDepth) {
			throw new GatewayError(400, `delegation depth ${depth} exceeds maxDepth ${limits.maxDepth}`);
		}
		if (parent) {
			if (this.cancelReasons.has(parent.id)) throw new GatewayError(409, "parent task is being cancelled");
			// Reject cycles before any process is spawned: A -> A, A -> B -> A, etc.
			const chain: string[] = [];
			let cursor: TaskRecord | undefined = parent;
			const seen = new Set<string>();
			while (cursor && !seen.has(cursor.id)) {
				seen.add(cursor.id);
				chain.unshift(cursor.agent);
				if (cursor.agent === profile.id) {
					throw new GatewayError(400, `delegation cycle rejected: ${[...chain, profile.id].join(" -> ")}`);
				}
				cursor = cursor.parentTaskId ? this.tasks.get(cursor.parentTaskId) : undefined;
			}
		}

		const baseCwd = parent ? resolve(parent.cwd) : resolve(this.config.cwd);
		const requestedCwd =
			typeof input.cwd === "string" && input.cwd.trim() ? input.cwd.trim() : !parent && profile.cwd ? profile.cwd : baseCwd;
		const cwd = resolve(baseCwd, requestedCwd);
		if (parent && !isInside(parent.cwd, cwd)) {
			throw new GatewayError(403, `delegate cwd "${cwd}" is outside parent workspace "${parent.cwd}"`);
		}
		if (!existsSync(cwd)) throw new GatewayError(400, `working directory does not exist: ${cwd}`);
		let isDirectory = false;
		try {
			isDirectory = statSync(cwd).isDirectory();
		} catch {}
		if (!isDirectory) throw new GatewayError(400, `working directory is not a directory: ${cwd}`);

		const now = Date.now();
		const task: TaskRecord = {
			id: newId("task"),
			agent: profile.id,
			prompt,
			cwd,
			status: "queued",
			...(input.model?.trim() ? { model: input.model.trim() } : {}),
			depth,
			...(parent ? { parentTaskId: parent.id } : {}),
			output: "",
			thinking: "",
			tools: [],
			events: [],
			createdAt: now,
		};
		this.tasks.set(task.id, task);
		this.queue.push(task.id);
		this.emit(task, { kind: "task_queued", status: "queued", text: `queued on ${profile.id}` });
		this.scheduleSave();
		this.pump();
		return publicTask(task);
	}

	private pump(): void {
		if (this.shuttingDown) return;
		const limits = this.config.limits;
		for (;;) {
			const queued = this.queue
				.map((id) => this.tasks.get(id))
				.filter((task): task is TaskRecord => Boolean(task && task.status === "queued"))
				.sort((a, b) => b.depth - a.depth || a.createdAt - b.createdAt);
			if (queued.length === 0) return;

			let launched = false;
			for (const task of queued) {
				const index = this.queue.indexOf(task.id);
				if (index < 0) continue;
				const profile = this.getProfile(task.agent);
				if (!profile) {
					this.queue.splice(index, 1);
					this.cancelReasons.delete(task.id);
					task.status = "error";
					task.error = `agent profile "${task.agent}" no longer exists`;
					task.finishedAt = Date.now();
					this.emit(task, { kind: "task_failed", status: "error", text: task.error });
					this.notifyWaiters(task.id);
					this.scheduleSave();
					launched = true;
					break;
				}

				const profileCap = profile.maxConcurrent && profile.maxConcurrent > 0 ? profile.maxConcurrent : limits.maxConcurrent;
				const runningTotal = this.running.size;
				let runningSameProfile = 0;
				for (const runningId of this.running.keys()) {
					if (this.tasks.get(runningId)?.agent === task.agent) runningSameProfile++;
				}

				const globalBlocked = runningTotal >= limits.maxConcurrent;
				const profileBlocked = runningSameProfile >= profileCap;
				if (!globalBlocked && !profileBlocked) {
					this.queue.splice(index, 1);
					this.launch(task, profile);
					launched = true;
					break;
				}

				// If every running slot is held by this task's own ancestors, no unrelated task can finish
				// to free capacity: fail fast instead of waiting forever.
				if (globalBlocked && runningTotal > 0) {
					let allAncestors = true;
					for (const runningId of this.running.keys()) {
						if (!this.isAncestor(runningId, task.id)) {
							allAncestors = false;
							break;
						}
					}
					if (allAncestors) {
						this.queue.splice(index, 1);
						this.cancelReasons.delete(task.id);
						task.status = "error";
						task.error = `concurrency deadlock: all ${runningTotal} running slots are held by ancestor tasks; increase limits.maxConcurrent or reduce limits.maxDepth`;
						task.finishedAt = Date.now();
						this.emit(task, { kind: "task_failed", status: "error", text: task.error });
						this.notifyWaiters(task.id);
						this.scheduleSave();
						launched = true;
						break;
					}
				}
			}
			if (!launched) return;
		}
	}

	private isAncestor(possibleAncestorId: string, taskId: string): boolean {
		let cursor = this.tasks.get(taskId);
		const seen = new Set<string>();
		while (cursor?.parentTaskId && !seen.has(cursor.id)) {
			seen.add(cursor.id);
			if (cursor.parentTaskId === possibleAncestorId) return true;
			cursor = this.tasks.get(cursor.parentTaskId);
		}
		return false;
	}

	private delegateRuntime(task: TaskRecord): DelegateRuntime | undefined {
		if (!this.config.delegateMcpEnabled) return undefined;
		if (!task.delegateToken) task.delegateToken = randomBytes(24).toString("hex");
		return {
			url: this.delegateUrl,
			token: task.delegateToken,
			mcpScript: this.delegateMcpScript,
			waitMaxSec: this.config.limits.waitMaxSec,
		};
	}

	private launch(task: TaskRecord, profile: ProfileConfig): void {
		task.status = "running";
		task.startedAt = Date.now();
		this.emit(task, { kind: "task_started", status: "running", text: `started on ${profile.id}` });
		this.scheduleSave();

		const delegate = this.delegateRuntime(task);
		const handle = runAcpTask({
			task,
			profile,
			limits: this.config.limits,
			delegate,
			onInit: (info) => {
				task.protocolVersion = info.protocolVersion;
				this.emit(task, {
					kind: "agent_initialized",
					raw: { protocolVersion: info.protocolVersion, agentInfo: info.agentInfo, authMethods: info.authMethods },
				});
			},
			onSession: (sessionId) => {
				task.sessionId = sessionId;
				this.emit(task, { kind: "session_created", text: sessionId });
				this.scheduleSave();
			},
			onModelApplied: (model) => {
				task.model = model;
				this.scheduleSave();
			},
			onUpdate: (update) => this.applyUpdate(task, update),
			onPermission: (params) => this.requestPermission(task, params),
		});
		this.running.set(task.id, handle);

		const timer = setTimeout(() => {
			this.timeouts.delete(task.id);
			if (task.status !== "running") return;
			this.cancelOne(task, "timeout");
			for (const descendant of this.collectDescendants(task.id)) {
				if (descendant.status === "queued" || descendant.status === "running") this.cancelOne(descendant, "user");
			}
		}, this.config.limits.taskTimeoutMs);
		this.timeouts.set(task.id, timer);

		handle.promise.then(
			(outcome) => this.completeRun(task, { ok: true, outcome }),
			(error) => this.completeRun(task, { ok: false, error: errorMessage(error) }),
		);
	}

	private completeRun(task: TaskRecord, result: { ok: true; outcome: RunOutcome } | { ok: false; error: string }): void {
		if (isTerminal(task.status)) return;
		this.running.delete(task.id);
		const timer = this.timeouts.get(task.id);
		if (timer) {
			clearTimeout(timer);
			this.timeouts.delete(task.id);
		}
		this.cancelPendingApprovals(task.id);
		const reason = this.cancelReasons.get(task.id);
		this.cancelReasons.delete(task.id);
		task.finishedAt = Date.now();
		task.delegateToken = undefined;

		if (reason === "timeout") {
			task.status = "error";
			task.error = `task timed out after ${this.config.limits.taskTimeoutMs}ms`;
			if (result.ok) task.stopReason = result.outcome.stopReason;
			task.result = task.output;
			this.emit(task, { kind: "task_failed", status: "error", text: task.error });
		} else if (reason === "user") {
			task.status = "cancelled";
			task.stopReason = result.ok ? result.outcome.stopReason : "cancelled";
			task.result = task.output;
			this.emit(task, { kind: "task_cancelled", status: "cancelled", text: "task cancelled" });
		} else if (!result.ok) {
			task.status = "error";
			task.error = result.error;
			task.result = task.output;
			this.emit(task, { kind: "task_failed", status: "error", text: result.error });
		} else {
			task.status = "done";
			task.stopReason = result.outcome.stopReason;
			if (result.outcome.protocolVersion) task.protocolVersion = result.outcome.protocolVersion;
			task.result = task.output;
			this.emit(task, { kind: "task_finished", status: "done", text: `stopReason=${result.outcome.stopReason}` });
		}
		this.notifyWaiters(task.id);
		this.scheduleSave();
		queueMicrotask(() => this.pump());
	}

	private finalizeQueuedCancel(task: TaskRecord, reason: "user" | "timeout"): void {
		this.cancelPendingApprovals(task.id);
		this.cancelReasons.delete(task.id);
		task.finishedAt = Date.now();
		task.result = task.output;
		if (reason === "timeout") {
			task.status = "error";
			task.error = `task timed out after ${this.config.limits.taskTimeoutMs}ms`;
			this.emit(task, { kind: "task_failed", status: "error", text: task.error });
		} else {
			task.status = "cancelled";
			this.emit(task, { kind: "task_cancelled", status: "cancelled", text: "task cancelled before start" });
		}
		this.notifyWaiters(task.id);
		this.scheduleSave();
	}

	private cancelOne(task: TaskRecord, reason: "user" | "timeout"): void {
		if (isTerminal(task.status)) return;
		if (this.cancelReasons.has(task.id)) return;
		this.cancelReasons.set(task.id, reason);
		this.cancelPendingApprovals(task.id);
		if (task.status === "queued") {
			const index = this.queue.indexOf(task.id);
			if (index >= 0) this.queue.splice(index, 1);
			this.finalizeQueuedCancel(task, reason);
			return;
		}
		this.emit(task, { kind: "cancel_requested", status: "cancelling", text: reason === "timeout" ? "timeout" : "cancel requested" });
		const handle = this.running.get(task.id);
		if (handle) handle.cancel(reason);
	}

	cancelTask(principal: Principal, taskId: string, cascade = true): PublicTask {
		const task = this.requireVisibleTask(principal, taskId);
		const descendants = cascade ? this.collectDescendants(task.id) : [];
		if (task.status === "queued" || task.status === "running") this.cancelOne(task, "user");
		for (const descendant of descendants) {
			if (descendant.status === "queued" || descendant.status === "running") this.cancelOne(descendant, "user");
		}
		// If the task was already terminal, still cancel any lingering background descendants.
		if (cascade && isTerminal(task.status)) {
			for (const descendant of descendants) {
				if (descendant.status === "queued" || descendant.status === "running") this.cancelOne(descendant, "user");
			}
		}
		return publicTask(task);
	}

	async waitTask(principal: Principal, taskId: string, timeoutSec?: number): Promise<PublicTask> {
		const task = this.requireVisibleTask(principal, taskId);
		const raw = typeof timeoutSec === "number" && Number.isFinite(timeoutSec) ? timeoutSec : this.config.limits.waitMaxSec;
		const timeout = Math.min(Math.max(raw, 0), this.config.limits.waitMaxSec);
		if (isTerminal(task.status) || timeout <= 0) return publicTask(task);
		await new Promise<void>((resolvePromise) => {
			let set = this.waiters.get(taskId);
			if (!set) {
				set = new Set();
				this.waiters.set(taskId, set);
			}
			const done = () => {
				clearTimeout(timer);
				set!.delete(done);
				resolvePromise();
			};
			const timer = setTimeout(done, timeout * 1000);
			set!.add(done);
		});
		return publicTask(task);
	}

	getTask(principal: Principal, taskId: string): PublicTask {
		return publicTask(this.requireVisibleTask(principal, taskId));
	}

	listTasks(principal: Principal, limit = 50): PublicTask[] {
		const max = Math.min(Math.max(Math.floor(Number.isFinite(limit) ? limit : 50), 1), 500);
		const tasks = [...this.tasks.values()].filter((task) => this.canSee(principal, task));
		tasks.sort((a, b) => b.createdAt - a.createdAt);
		return tasks.slice(0, max).map(publicTask);
	}

	// ---------------------------------------------------------------------
	// ACP update normalization

	private appendCapped(current: string, addition: string, max: number): string {
		if (!addition) return current;
		if (addition.length >= max) return addition.slice(-max);
		const next = current + addition;
		return next.length > max ? next.slice(-max) : next;
	}

	private emit(task: TaskRecord, event: Omit<TaskEvent, "seq" | "at">): TaskEvent {
		const lastSeq = task.events.length > 0 ? task.events[task.events.length - 1]!.seq : 0;
		const ev: TaskEvent = { seq: lastSeq + 1, at: Date.now(), ...event };
		if (typeof ev.text === "string" && ev.text.length > 8000) ev.text = `${ev.text.slice(0, 8000)}…`;
		task.events.push(ev);
		const maxEvents = Math.max(1, this.config.limits.maxEvents);
		if (task.events.length > maxEvents) task.events.splice(0, task.events.length - maxEvents);
		return ev;
	}

	private applyToolFields(record: ToolCallRecord, source: Record<string, unknown>): void {
		if (typeof source.title === "string") record.title = source.title;
		if ("name" in source && (typeof source.name === "string" || source.name === null)) {
			record.name = typeof source.name === "string" ? source.name : undefined;
		}
		if ("kind" in source && (typeof source.kind === "string" || source.kind === null)) {
			record.kind = typeof source.kind === "string" ? source.kind : undefined;
		}
		if ("status" in source && (typeof source.status === "string" || source.status === null)) {
			record.status = typeof source.status === "string" ? source.status : undefined;
		}
		if ("content" in source) record.content = source.content ?? undefined;
		if ("locations" in source) record.locations = source.locations ?? undefined;
		if ("rawInput" in source) record.rawInput = source.rawInput;
		if ("rawOutput" in source) record.rawOutput = source.rawOutput;
		record.updatedAt = Date.now();
	}

	private upsertTool(task: TaskRecord, update: Record<string, unknown>): ToolCallRecord {
		const toolCallId = typeof update.toolCallId === "string" ? update.toolCallId : `tool_${task.tools.length + 1}`;
		let record = task.tools.find((tool) => tool.toolCallId === toolCallId);
		if (!record) {
			record = { toolCallId, title: typeof update.title === "string" ? update.title : toolCallId };
			task.tools.push(record);
		}
		this.applyToolFields(record, update);
		return record;
	}

	private applyUpdate(task: TaskRecord, rawUpdate: acp.SessionUpdate): void {
		const profile = this.getProfile(task.agent);
		const normalized = normalizeDialectUpdate(profile?.dialect, rawUpdate as unknown as Record<string, unknown>);
		const update = normalized;
		const kind = typeof update?.sessionUpdate === "string" ? update.sessionUpdate : "unknown_update";
		const limits = this.config.limits;
		try {
			switch (kind) {
				case "agent_message_chunk": {
					const content = update.content as Record<string, unknown> | undefined;
					if (content && content.type === "text" && typeof content.text === "string") {
						task.output = this.appendCapped(task.output, content.text, limits.maxOutputChars);
						this.emit(task, { kind, text: content.text });
					} else {
						this.emit(task, { kind, raw: rawUpdate });
					}
					break;
				}
				case "agent_thought_chunk": {
					const content = update.content as Record<string, unknown> | undefined;
					if (content && content.type === "text" && typeof content.text === "string") {
						task.thinking = this.appendCapped(task.thinking, content.text, limits.maxOutputChars);
						this.emit(task, { kind, text: content.text });
					} else {
						this.emit(task, { kind, raw: rawUpdate });
					}
					break;
				}
				case "user_message_chunk": {
					const content = update.content as Record<string, unknown> | undefined;
					const text = content && content.type === "text" && typeof content.text === "string" ? content.text : undefined;
					this.emit(task, { kind, ...(text !== undefined ? { text } : { raw: rawUpdate }) });
					break;
				}
				case "tool_call": {
					const record = this.upsertTool(task, update);
					this.emit(task, {
						kind,
						toolCallId: record.toolCallId,
						title: record.title,
						...(record.status ? { status: record.status } : {}),
					});
					break;
				}
				case "tool_call_update": {
					const record = this.upsertTool(task, update);
					this.emit(task, {
						kind,
						toolCallId: record.toolCallId,
						title: record.title,
						...(record.status ? { status: record.status } : {}),
					});
					break;
				}
				case "plan": {
					task.plan = update.entries ?? null;
					this.emit(task, { kind, text: `plan (${Array.isArray(update.entries) ? update.entries.length : 0} entries)` });
					break;
				}
				case "plan_update": {
					const plan = isRecord(update.plan) ? update.plan : undefined;
					if (plan?.type === "items" && Array.isArray(plan.entries)) {
						task.plan = plan.entries;
						this.emit(task, { kind, text: `plan_update (${plan.entries.length} entries)` });
					} else {
						this.emit(task, { kind, raw: rawUpdate });
					}
					break;
				}
				case "plan_removed": {
					task.plan = null;
					this.emit(task, { kind, text: "plan removed" });
					break;
				}
				case "usage_update": {
					const { sessionUpdate: _ignored, ...usage } = update;
					task.usage = usage;
					this.emit(task, { kind, raw: usage });
					break;
				}
				default: {
					// Preserve unknown/newer ACP update variants verbatim for forward compatibility.
					this.emit(task, { kind, raw: rawUpdate });
					break;
				}
			}
		} catch (error) {
			this.emit(task, { kind: "update_normalization_error", text: errorMessage(error), raw: rawUpdate });
		}
	}

	// ---------------------------------------------------------------------
	// Permissions / approvals

	private async requestPermission(task: TaskRecord, params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
		const cancelled: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };
		if (task.status !== "running" || this.cancelReasons.has(task.id) || this.shuttingDown) return cancelled;

		const options: ApprovalOption[] = Array.isArray(params.options)
			? params.options
					.map((option) => ({ optionId: String(option?.optionId ?? ""), name: String(option?.name ?? option?.optionId ?? ""), kind: String(option?.kind ?? "") }))
					.filter((option) => option.optionId.length > 0)
			: [];
		// Malformed permission request with no usable options can only be cancelled.
		if (options.length === 0) return cancelled;
		const profile = this.getProfile(task.agent);
		const warning = extractPermissionWarning(profile?.dialect, params);
		const approval: ApprovalRecord = {
			id: newId("apr"),
			taskId: task.id,
			sessionId: params.sessionId || task.sessionId || "",
			title: params.toolCall?.title || "Permission request",
			toolCall: params.toolCall,
			options,
			...(warning ? { warning } : {}),
			createdAt: Date.now(),
			status: "pending",
		};
		this.approvals.set(approval.id, approval);
		this.emit(task, { kind: "approval_requested", approvalId: approval.id, title: approval.title, status: "pending" });
		this.scheduleSave();

		const policy = profile?.permissionPolicy ?? "ask";
		if (policy === "allow" || policy === "deny") {
			const response = autoPermissionResponse(options, policy);
			approval.status = "answered";
			approval.response = response.outcome.outcome === "selected" ? { outcome: "selected", optionId: response.outcome.optionId } : { outcome: "cancelled" };
			this.resolveApproval(approval, response);
			return response;
		}

		return await new Promise<acp.RequestPermissionResponse>((resolvePromise) => {
			const timer = setTimeout(() => {
				if (approval.status !== "pending") return;
				approval.status = "timeout";
				approval.response = { outcome: "cancelled" };
				this.approvalWaiters.delete(approval.id);
				this.emit(task, { kind: "approval_resolved", approvalId: approval.id, title: approval.title, status: "timeout" });
				this.scheduleSave();
				resolvePromise(cancelled);
			}, this.config.limits.permissionTimeoutMs);
			this.approvalWaiters.set(approval.id, { resolve: resolvePromise, timer });
		});
	}

	private resolveApproval(approval: ApprovalRecord, response: acp.RequestPermissionResponse): void {
		const waiter = this.approvalWaiters.get(approval.id);
		if (waiter) {
			clearTimeout(waiter.timer);
			this.approvalWaiters.delete(approval.id);
		}
		const task = this.tasks.get(approval.taskId);
		if (task) {
			this.emit(task, {
				kind: "approval_resolved",
				approvalId: approval.id,
				title: approval.title,
				status: approval.status,
				...(response.outcome.outcome === "selected" ? { optionId: response.outcome.optionId } : {}),
			});
			this.scheduleSave();
		}
		waiter?.resolve(response);
	}

	private cancelPendingApprovals(taskId: string): void {
		for (const approval of this.approvals.values()) {
			if (approval.taskId !== taskId || approval.status !== "pending") continue;
			approval.status = "cancelled";
			approval.response = { outcome: "cancelled" };
			this.resolveApproval(approval, { outcome: { outcome: "cancelled" } });
		}
	}

	respondApproval(approvalId: string, input: { outcome?: string; optionId?: string }): ApprovalRecord {
		if (this.shuttingDown) throw new GatewayError(503, "gateway is shutting down");
		const approval = this.approvals.get(approvalId);
		if (!approval) throw new GatewayError(404, `approval not found: ${approvalId}`);
		if (approval.status !== "pending") throw new GatewayError(409, `approval is already ${approval.status}`);
		let response: acp.RequestPermissionResponse;
		if (input.outcome === "cancelled" || input.outcome === "cancel") {
			response = { outcome: { outcome: "cancelled" } };
		} else {
			const optionId = typeof input.optionId === "string" ? input.optionId : "";
			if (!optionId) throw new GatewayError(400, 'missing required field "optionId" (or use outcome "cancelled")');
			if (!approval.options.some((option) => option.optionId === optionId)) {
				throw new GatewayError(400, `unknown optionId "${optionId}" for approval ${approvalId}`);
			}
			response = { outcome: { outcome: "selected", optionId } };
		}
		approval.status = "answered";
		approval.response = response.outcome.outcome === "selected" ? { outcome: "selected", optionId: response.outcome.optionId } : { outcome: "cancelled" };
		this.resolveApproval(approval, response);
		return approval;
	}

	listApprovals(principal: Principal, filter: { status?: string; taskId?: string } = {}): ApprovalRecord[] {
		const out: ApprovalRecord[] = [];
		for (const approval of this.approvals.values()) {
			if (filter.status && approval.status !== filter.status) continue;
			if (filter.taskId && approval.taskId !== filter.taskId) continue;
			const task = this.tasks.get(approval.taskId);
			if (principal.kind === "delegate") {
				// Workers may inspect approval state only inside their own task tree.
				if (!task || !this.canSee(principal, task)) continue;
				if (approval.taskId !== principal.taskId && !this.isAncestor(principal.taskId, approval.taskId)) continue;
			}
			out.push(approval);
		}
		out.sort((a, b) => b.createdAt - a.createdAt);
		return out;
	}

	// ---------------------------------------------------------------------
	// Authentication principal lookup

	/** Resolves a bearer token to the control-plane principal or a task-bound delegate principal. */
	authenticateToken(token: string): Principal | null {
		if (!token) return null;
		if (safeEqualText(token, this.config.token)) return { kind: "main" };
		for (const task of this.tasks.values()) {
			if (task.status === "running" && task.delegateToken && safeEqualText(token, task.delegateToken)) {
				return { kind: "delegate", taskId: task.id };
			}
		}
		return null;
	}

	// ---------------------------------------------------------------------
	// Visibility / helpers

	private requireVisibleTask(principal: Principal, taskId: string): TaskRecord {
		const task = this.tasks.get(taskId);
		if (!task || !this.canSee(principal, task)) throw new GatewayError(404, `task not found: ${taskId}`);
		return task;
	}

	private canSee(principal: Principal, task: TaskRecord): boolean {
		if (principal.kind === "main") return true;
		let cursor: TaskRecord | undefined = task;
		const seen = new Set<string>();
		while (cursor && !seen.has(cursor.id)) {
			seen.add(cursor.id);
			if (cursor.id === principal.taskId) return true;
			cursor = cursor.parentTaskId ? this.tasks.get(cursor.parentTaskId) : undefined;
		}
		return false;
	}

	private collectDescendants(taskId: string): TaskRecord[] {
		const out: TaskRecord[] = [];
		const queue = [taskId];
		const seen = new Set<string>([taskId]);
		while (queue.length > 0) {
			const current = queue.shift()!;
			for (const task of this.tasks.values()) {
				if (task.parentTaskId === current && !seen.has(task.id)) {
					seen.add(task.id);
					out.push(task);
					queue.push(task.id);
				}
			}
		}
		return out;
	}

	private notifyWaiters(taskId: string): void {
		const set = this.waiters.get(taskId);
		if (!set) return;
		this.waiters.delete(taskId);
		for (const done of [...set]) done();
	}

	// ---------------------------------------------------------------------
	// Persistence / lifecycle

	private scheduleSave(): void {
		if (!this.initialized) return;
		if (this.saveTimer) return;
		this.saveTimer = setTimeout(() => {
			this.saveTimer = null;
			void this.saveNow().catch((error) => console.error(`[acp-gateway] failed to persist ledger: ${errorMessage(error)}`));
		}, 200);
		this.saveTimer.unref?.();
	}

	private pruneLocked(): void {
		const taskLimit = Math.max(1, this.config.limits.retainTasks);
		if (this.tasks.size > taskLimit) {
			const keep = new Set<string>();
			for (const task of this.tasks.values()) {
				if (!isTerminal(task.status)) {
					let cursor: TaskRecord | undefined = task;
					const seen = new Set<string>();
					while (cursor && !seen.has(cursor.id)) {
						seen.add(cursor.id);
						keep.add(cursor.id);
						cursor = cursor.parentTaskId ? this.tasks.get(cursor.parentTaskId) : undefined;
					}
				}
			}
			const candidates = [...this.tasks.values()]
				.filter((task) => isTerminal(task.status) && !keep.has(task.id))
				.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
			while (this.tasks.size > taskLimit && candidates.length > 0) {
				const removed = candidates.shift()!;
				this.tasks.delete(removed.id);
				for (const [id, resolvePromise] of [...this.approvalWaiters.entries()]) {
					const approval = this.approvals.get(id);
					if (approval?.taskId === removed.id) {
						clearTimeout(resolvePromise.timer);
						this.approvalWaiters.delete(id);
					}
				}
			}
		}
		for (const [id, approval] of [...this.approvals.entries()]) {
			if (!this.tasks.has(approval.taskId)) this.approvals.delete(id);
		}
		// Keep approval history bounded as well (pending approvals are never pruned while their task exists).
		const maxApprovals = Math.max(200, taskLimit * 4);
		if (this.approvals.size > maxApprovals) {
			const candidates = [...this.approvals.values()]
				.filter((approval) => approval.status !== "pending")
				.sort((a, b) => a.createdAt - b.createdAt);
			let excess = this.approvals.size - maxApprovals;
			for (const approval of candidates) {
				if (excess <= 0) break;
				this.approvals.delete(approval.id);
				excess--;
			}
		}
	}

	private async saveNow(): Promise<void> {
		if (!this.initialized) return;
		this.pruneLocked();
		const tasks = [...this.tasks.values()].map(publicTask);
		const approvals = [...this.approvals.values()];
		await Promise.all([this.taskStore.write(tasks), this.approvalStore.write(approvals)]);
	}

	async flushSave(): Promise<void> {
		if (this.saveTimer) {
			clearTimeout(this.saveTimer);
			this.saveTimer = null;
		}
		await this.saveNow();
	}

	async shutdown(): Promise<void> {
		if (this.shuttingDown) return;
		this.shuttingDown = true;
		for (const task of this.tasks.values()) {
			if (task.status === "queued" || task.status === "running") this.cancelOne(task, "user");
		}
		const handles = [...this.running.values()];
		if (handles.length > 0) {
			await Promise.race([Promise.allSettled(handles.map((handle) => handle.promise)), new Promise((resolvePromise) => setTimeout(resolvePromise, 700))]);
			for (const handle of handles) handle.forceKill();
			await Promise.race([Promise.allSettled(handles.map((handle) => handle.promise)), new Promise((resolvePromise) => setTimeout(resolvePromise, 300))]);
		}
		for (const task of this.tasks.values()) {
			if (isTerminal(task.status)) continue;
			this.running.delete(task.id);
			const timer = this.timeouts.get(task.id);
			if (timer) clearTimeout(timer);
			this.timeouts.delete(task.id);
			this.cancelReasons.delete(task.id);
			this.cancelPendingApprovals(task.id);
			task.status = "cancelled";
			task.finishedAt = Date.now();
			task.result = task.output;
			task.delegateToken = undefined;
			this.emit(task, { kind: "task_cancelled", status: "cancelled", text: "gateway shut down" });
			this.notifyWaiters(task.id);
		}
		// Clear any leftover approval timers.
		for (const waiter of this.approvalWaiters.values()) clearTimeout(waiter.timer);
		this.approvalWaiters.clear();
		await this.flushSave();
	}
}
