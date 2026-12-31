import { systemClock, systemIds, type Clock, type IdFactory } from "./clock.js";
import type { PluginContext } from "../kernel/types.js";
import type { PluginHost } from "../kernel/host.js";
import type { CoreContentBlock, CoreMessage, CoreToolResultMessage, ModelRef, ThinkingLevel } from "../transport/types.js";
import type { ToolPolicy } from "./tool-registry.js";
import type { TranscriptMessageEntry, TranscriptStore } from "./transcript.js";
import { SessionMeter } from "./meter.js";
import { deliveryMode, type DeliveryKind, type SessionPhase } from "./delivery-gate.js";
import { normalizeMaxRetries } from "./model-retry.js";
import { runTurnLoop, type TurnEvent, type TurnLoopResult } from "./turn-loop.js";
import {
	estimateTokens,
	findSafeKeepStart,
	type CompactionDirectives,
	type CompactionOutput,
	type CompactionTrigger,
} from "./compactor.js";
import { COMPACTION_SUMMARY_PREFIX } from "./replay.js";

export type { SessionPhase };

/** 投递类型（与投递门的 `DeliveryKind` 同一份）。 */
export type SubmitMode = DeliveryKind;

export class SessionRetiredError extends Error {
	readonly code = "session_retired";
	readonly sessionId: string;

	constructor(sessionId: string) {
		super(`Session "${sessionId}" is retiring or retired and no longer accepts turns`);
		this.sessionId = sessionId;
		this.name = "SessionRetiredError";
	}
}

export interface SessionContextSettings {
	/** Hard (fallback) compaction threshold in tokens: `contextWindow × compactThreshold`. */
	readonly softCapTokens?: number;
	/** Soft nudge threshold in tokens: `contextWindow × compactNudgeThreshold`. */
	readonly nudgeTokens?: number;
	/** Whether model-initiated compaction (`compact_context` tool + budget reminders) is enabled. */
	readonly modelCompactionEnabled?: boolean;
	/** Default number of recent messages kept verbatim after compaction. */
	readonly keepRecent?: number;
	readonly autoCompactionInstructions?: string;
}

export interface SessionRetrySettings {
	/** 模型请求瞬时失败（429 / 超时 / 5xx…）的每步重试次数；0 = 不重试。 */
	readonly maxRetries?: number;
	/** 退避时长注入（仅测试用，缺省走 `modelRetryDelayMs`）。 */
	readonly delayMs?: (retryIndex: number) => number;
}

/** Input accepted by `AgentSession.requestCompaction` (model-authored directives + optional keep_recent). */
export interface CompactionRequestInput extends CompactionDirectives {
	readonly keepRecent?: number;
}

export type CompactionRequestResult = { readonly ok: true } | { readonly ok: false; readonly reason: string };

export interface SessionOptions {
	/** 时间 / id 注入（重放可复现）；不传就是系统时钟与随机 id。 */
	readonly clock?: Clock;
	readonly ids?: IdFactory;
	readonly id?: string;
	readonly cwd?: string;
	readonly host: PluginHost;
	/** 可选父作用域（如子代理会话从父会话 ctx 派生，随父级自动级联释放）。 */
	readonly parentCtx?: PluginContext;
	readonly model: ModelRef;
	readonly thinkingLevel?: ThinkingLevel;
	readonly policy?: ToolPolicy;
	readonly transcript?: TranscriptStore;
	readonly initialMessages?: readonly CoreMessage[];
	readonly maxSteps?: number;
	/** 上下文溢出时是否自动调用 compactor 压缩并重试一次（默认 true）。 */
	readonly autoCompactOnOverflow?: boolean;
	/** 动态读取硬/软阈值、模型自主压缩开关与自定义压缩指令（如宿主设置页实时修改）。 */
	readonly getContextSettings?: () => SessionContextSettings;
	/** 动态读取重试设置（同上；未给即不重试）。 */
	readonly getRetrySettings?: () => SessionRetrySettings | undefined;
	/**
	 * Host-provided request-only messages appended after the built-in notices (e.g. a live task-plan
	 * reminder). Never persisted to the history/transcript; called once per model step with the 1-based step.
	 */
	readonly getEphemeralMessages?: (step: number) => readonly CoreMessage[] | undefined;
}

interface PendingIntent {
	readonly message: CoreMessage;
	readonly resolve: (result: TurnLoopResult) => void;
	readonly reject: (error: unknown) => void;
}

const COMPACT_CONTEXT_TOOL = "compact_context";
/** Re-nudge only after usage grew by this fraction of the window (avoids nagging every step). */
const NUDGE_REPEAT_RATIO = 0.05;
/** Cooldown after a successful compaction: require this many new messages before the model may compact again. */
const MIN_NEW_MESSAGES_SINCE_COMPACTION = 6;

function formatTokens(tokens: number): string {
	return tokens >= 1000 ? `${Math.round(tokens / 1000)}k` : String(Math.round(tokens));
}

/**
 * 原生多会话状态机：
 * - 唯一入站出口 `submit()`：按相位决定立即执行、steer、followUp、压缩期排队或 fail-closed 拒收；
 * - 可选挂载 `Transcript`：自动持久化消息与压缩节点，关闭时自动释放写入租约；
 * - 上下文压缩：模型可通过 `compact_context` 登记请求（`requestCompaction`），在工具批次结束的安全边界执行；
 *   软阈值（`nudgeTokens`）只注入一次性的预算提醒，硬阈值（`softCapTokens`）仍自动兜底；
 * - 溢出自动压缩：检测到 `overflow` 且存在 `compactor` 服务时进入 `compacting` 压缩并有界重试一次；
 * - 模型瞬时失败：按 `getRetrySettings()` 的重试次数交给 TurnLoop 退避重试（不进上下文）；
 * - 动态热切 `setModel()` / `setPolicy()`：下一轮即刻生效，不重建会话；
 * - 退役门禁 `dispose()`：幂等、先置位再中断，杜绝晚到喂轮。
 */
export class AgentSession {
	readonly id: string;
	readonly cwd?: string;
	readonly transcript?: TranscriptStore;
	readonly ctx: PluginContext;
	readonly meter = new SessionMeter();
	private readonly host: PluginHost;
	private readonly clock: Clock;
	private readonly messages: CoreMessage[];
	private readonly listeners = new Set<(event: TurnEvent) => void>();
	private readonly steerQueue: CoreMessage[] = [];
	private readonly followUpQueue: PendingIntent[] = [];
	private readonly maxSteps?: number;
	private readonly autoCompactOnOverflow: boolean;
	private readonly getContextSettings?: () => SessionContextSettings;
	private readonly getRetrySettings?: () => SessionRetrySettings | undefined;
	private readonly getHostEphemeralMessages?: (step: number) => readonly CoreMessage[] | undefined;

	private model: ModelRef;
	private thinkingLevel?: ThinkingLevel;
	private policy: ToolPolicy;
	private phase: SessionPhase = "idle";
	private activeAbort: AbortController | null = null;
	/** Pending model-initiated compaction, applied at the next safe step boundary. */
	private pendingCompaction: { readonly directives: CompactionRequestInput; readonly callId: string } | null = null;
	/** Actual context size reported by the last model step in the current turn (null = use estimate only). */
	private reportedContextTokens: number | null = null;
	/** Tokens at the last injected budget nudge (null = not nudged since compaction / turn start). */
	private lastNudgeTokens: number | null = null;
	/** Message count right after the last successful compaction (cooldown guard). */
	private messagesAtLastCompaction: number | null = null;
	/** One-shot notice injected into the next model request after a failed model-requested compaction. */
	private compactionFailureNotice: string | null = null;
	/** 转录端口（子代理 / 重放要在外部读同一份日志；宿主也可据此做导出）。 */
	get transcriptStore(): TranscriptStore | undefined {
		return this.transcript;
	}

	private activeRun: Promise<void> | null = null;

	constructor(options: SessionOptions) {
		this.clock = options.clock ?? systemClock;
		this.id = options.id ?? options.transcript?.sessionId ?? (options.ids ?? systemIds).next();
		this.cwd = options.cwd;
		this.transcript = options.transcript;
		this.host = options.host;
		this.model = options.model;
		this.thinkingLevel = options.thinkingLevel;
		this.policy = options.policy ?? {};
		this.messages = [...(options.initialMessages ?? options.transcript?.getActiveMessages() ?? [])];
		this.maxSteps = options.maxSteps;
		this.autoCompactOnOverflow = options.autoCompactOnOverflow ?? true;
		this.getContextSettings = options.getContextSettings;
		this.getRetrySettings = options.getRetrySettings;
		this.getHostEphemeralMessages = options.getEphemeralMessages;
		this.ctx = (options.parentCtx ?? this.host).fork(`session:${this.id}`, "agent-session");
		const unsubMeter = this.meter.subscribe((snap) => {
			this.ctx.emit("session:usage_updated", {
				sessionId: this.id,
				contextTokens: snap.contextTokens,
				...(snap.contextWindow !== undefined ? { contextWindow: snap.contextWindow } : {}),
			});
		});
		this.ctx.effect(unsubMeter);
		this.ctx.effect(() => {
			this.transcript?.release?.();
		});
		this.ctx.effect(() => {
			this.meter.clearListeners();
			this.listeners.clear();
		});
		const modelInfo = this.host.tryGet("transport")?.getModelInfo(this.model);
		this.meter.restoreFromMessages(this.messages, modelInfo?.contextWindow);
		if (this.messages.length > 0) {
			this.ctx.emit("session:restored", { sessionId: this.id, messageCount: this.messages.length });
		}
	}

	get currentPhase(): SessionPhase {
		return this.phase;
	}

	getMessages(): readonly CoreMessage[] {
		return this.messages;
	}

	setModel(model: ModelRef): void {
		this.model = model;
	}

	setThinkingLevel(level: ThinkingLevel | undefined): void {
		this.thinkingLevel = level;
	}

	setPolicy(policy: ToolPolicy): void {
		this.policy = policy;
	}

	/** 当前工具策略快照（供 codemode 等需要按同一策略解析可调用工具集的插件读取）。 */
	getPolicy(): ToolPolicy {
		return this.policy;
	}

	/** 动态将 deferred 工具提升进当前会话的活跃集（供 tool_search 等插件调用）。 */
	promoteTools(names: readonly string[]): void {
		const merged = new Set([...(this.policy.promoted ?? []), ...names]);
		this.policy = { ...this.policy, promoted: [...merged] };
	}

	subscribe(listener: (event: TurnEvent) => void): () => void {
		this.listeners.add(listener);
		return () => {
			this.listeners.delete(listener);
		};
	}

	/**
	 * 唯一喂轮出口：先问投递门（`deliveryMode`）要结论，再按结论执行。
	 * 判据只有一份，新增一条入站路径不需要、也不允许自己再判一次“现在能不能投”。
	 */
	submit(input: string | readonly CoreContentBlock[], mode: SubmitMode = "prompt"): Promise<TurnLoopResult> {
		const verdict = deliveryMode(this.phase, mode);
		if (verdict === "reject") return Promise.reject(new SessionRetiredError(this.id));
		this.ctx.emit("session:submit", { sessionId: this.id, mode, content: input });

		const userMsg: CoreMessage = { role: "user", content: input, timestamp: this.clock.now() };

		if (verdict === "steer") {
			const steered = this.enqueueSteer(input) ?? userMsg;
			return Promise.resolve({
				addedMessages: [steered],
				steps: 0,
				aborted: false,
				overflow: false,
				maxStepsReached: false,
			});
		}

		if (verdict === "queue") {
			return new Promise<TurnLoopResult>((resolve, reject) => {
				this.followUpQueue.push({ message: userMsg, resolve, reject });
			});
		}

		return this.startTurn(userMsg, mode);
	}

	/**
	 * 投递一条 steer 到当前正在运行的轮次：仅当投递门判定为 `steer`（phase === "running"）时入队并返回该消息对象；
	 * 若相位已变化（如当前轮刚好结束进入 idle/compacting/retiring），返回 `null` 由宿主改走排队，避免误开并发轮或丢消息。
	 */
	enqueueSteer(input: string | readonly CoreContentBlock[]): CoreMessage | null {
		if (deliveryMode(this.phase, "steer") !== "steer") return null;
		const userMsg: CoreMessage = { role: "user", content: input, timestamp: this.clock.now() };
		this.steerQueue.push(userMsg);
		return userMsg;
	}

	/** 撤回一条尚未被回合循环排空的 steer（按消息对象引用精确匹配）。已排空则返回 false。 */
	removeSteer(message: CoreMessage): boolean {
		const index = this.steerQueue.indexOf(message);
		if (index < 0) return false;
		this.steerQueue.splice(index, 1);
		return true;
	}

	/** 压缩门禁：进入 compacting 相位期间新入站意图自动排队，压缩结束后单一排空点放行。 */
	async compact(compactor: (messages: readonly CoreMessage[]) => Promise<readonly CoreMessage[]>): Promise<void> {
		if (this.phase === "retiring" || this.phase === "retired") {
			throw new SessionRetiredError(this.id);
		}
		if (this.phase !== "idle") {
			throw new Error(`Cannot compact session "${this.id}" while phase is "${this.phase}"`);
		}
		this.phase = "compacting";
		try {
			const next = await compactor([...this.messages]);
			this.messages.length = 0;
			this.messages.push(...next);
		} finally {
			if (this.phase === "compacting") {
				this.phase = "idle";
				this.drainFollowUp();
			}
		}
	}

	/** 使用微内核注册的 `compactor` 服务执行一次标准压缩并落盘压缩节点。 */
	async compactNow(): Promise<string> {
		if (this.phase === "retiring" || this.phase === "retired") {
			throw new SessionRetiredError(this.id);
		}
		if (this.phase !== "idle") {
			throw new Error(`Cannot compact session "${this.id}" while phase is "${this.phase}"`);
		}
		this.phase = "compacting";
		const abort = new AbortController();
		this.activeAbort = abort;
		try {
			const result = await this.performCompaction({
				trigger: "manual",
				signal: abort.signal,
				swallowErrors: false,
				notifyFailure: false,
			});
			return result?.summary ?? "";
		} finally {
			if (this.activeAbort === abort) this.activeAbort = null;
			if (this.phase === "compacting") {
				this.phase = "idle";
				this.drainFollowUp();
			}
		}
	}

	/**
	 * 模型工具 `compact_context` 的入口：只在 running 阶段登记请求，下一步执行边界（onStepBoundary）才真正压缩。
	 * 这样工具调用与结果已经成对落账，压缩不会拆散 `assistant(tool_call)` 与 `tool_result`。
	 */
	requestCompaction(input: CompactionRequestInput, meta: { readonly callId: string }): CompactionRequestResult {
		if (this.phase !== "running") {
			return { ok: false, reason: `Compaction can only be requested during an active turn (phase: ${this.phase}).` };
		}
		const settings = this.getContextSettings?.();
		if (!this.autoCompactOnOverflow || settings?.modelCompactionEnabled !== true) {
			return { ok: false, reason: "Model-initiated compaction is disabled for this conversation." };
		}
		if (!this.isToolActive(COMPACT_CONTEXT_TOOL)) {
			return { ok: false, reason: "The compact_context tool is not active in this conversation." };
		}
		if (!this.host.tryGet("compactor")) {
			return { ok: false, reason: "No compactor service is available." };
		}
		if (this.pendingCompaction) {
			return { ok: false, reason: "A compaction request is already scheduled for this step." };
		}
		if (
			this.messagesAtLastCompaction !== null &&
			this.messages.length - this.messagesAtLastCompaction < MIN_NEW_MESSAGES_SINCE_COMPACTION
		) {
			return { ok: false, reason: "Compaction happened too recently; continue the task before compacting again." };
		}
		const anchorIndex = this.findAnchorIndex(meta.callId);
		if (anchorIndex <= 0) {
			return { ok: false, reason: "Nothing earlier to compact; continue the task." };
		}
		const requestedKeep = Math.min(50, Math.max(0, Math.round(input.keepRecent ?? settings.keepRecent ?? 0)));
		const keepCount = Math.max(requestedKeep, this.messages.length - anchorIndex);
		if (findSafeKeepStart(this.messages, keepCount) <= 0) {
			return { ok: false, reason: "Nothing earlier to compact; use a smaller keep_recent or continue the task." };
		}
		this.pendingCompaction = { directives: input, callId: meta.callId };
		return { ok: true };
	}

	abort(): void {
		this.activeAbort?.abort();
	}

	async dispose(): Promise<void> {
		if (this.phase === "retired") return;
		this.phase = "retiring";
		this.activeAbort?.abort();
		this.steerQueue.length = 0;

		while (this.followUpQueue.length > 0) {
			const pending = this.followUpQueue.shift()!;
			pending.reject(new SessionRetiredError(this.id));
		}

		try {
			await this.activeRun;
		} catch {
			// Ignore errors from aborted active run during teardown.
		}

		await this.ctx.dispose();
		this.phase = "retired";
	}

	private async recordCompaction(summary: string, keptCount: number): Promise<void> {
		if (!this.transcript) return;
		const msgEntries = this.transcript.getBranchPath().filter((e): e is TranscriptMessageEntry => e.type === "message");
		const keepFromId =
			keptCount > 0 && msgEntries.length >= keptCount ? msgEntries[msgEntries.length - keptCount]!.id : null;
		await this.transcript.appendCompaction(summary, keepFromId);
	}

	/** Best current estimate of context usage: max(estimate of current messages, last actual usage in this turn). */
	private usedTokens(): number {
		return Math.max(estimateTokens(this.messages), this.reportedContextTokens ?? 0);
	}

	private contextWindow(): number | undefined {
		const info = this.host.tryGet("transport")?.getModelInfo(this.model);
		const window = info?.contextWindow;
		return typeof window === "number" && window > 0 ? window : undefined;
	}

	private isToolActive(name: string): boolean {
		const tools = this.host.tryGet("tools");
		if (!tools || !tools.get(name)) return false;
		try {
			return tools.resolveActive(this.policy).tools.some((tool) => tool.name === name);
		} catch {
			return false;
		}
	}

	/** Index of the assistant message that issued `callId` (the anchor that must survive model-requested compaction). */
	private findAnchorIndex(callId: string): number {
		for (let i = this.messages.length - 1; i >= 0; i--) {
			const message = this.messages[i]!;
			if (
				message.role === "assistant" &&
				message.content.some((block) => block.type === "tool_call" && block.callId === callId)
			) {
				return i;
			}
		}
		return -1;
	}

	/** Step boundary: apply a pending model-requested compaction, else fall back to hard-threshold auto compaction. */
	private async handleStepBoundary(signal: AbortSignal): Promise<void> {
		const pending = this.pendingCompaction;
		this.pendingCompaction = null;
		if (pending) {
			const settings = this.getContextSettings?.();
			const enabled =
				this.autoCompactOnOverflow &&
				settings?.modelCompactionEnabled === true &&
				this.isToolActive(COMPACT_CONTEXT_TOOL);
			if (!enabled) {
				this.compactionFailureNotice =
					"Compaction was not applied because model-initiated compaction is no longer enabled. Conversation history is unchanged.";
				return;
			}
			const anchorIndex = this.findAnchorIndex(pending.callId);
			const requestedKeep = pending.directives.keepRecent ?? settings?.keepRecent;
			const keepOverride =
				anchorIndex >= 0
					? Math.max(requestedKeep ?? 0, this.messages.length - anchorIndex)
					: requestedKeep;
			await this.performCompaction({
				trigger: "model",
				signal,
				directives: pending.directives,
				...(keepOverride !== undefined ? { keepOverride } : {}),
				swallowErrors: true,
				notifyFailure: true,
			});
			return;
		}
		if (!this.autoCompactOnOverflow) return;
		const settings = this.getContextSettings?.();
		const hardCap = settings?.softCapTokens;
		if (!hardCap || hardCap <= 0) return;
		const compactor = this.host.tryGet("compactor");
		if (!compactor) return;
		const modelInfo = this.host.tryGet("transport")?.getModelInfo(this.model);
		if (this.usedTokens() >= hardCap || compactor.shouldCompact(this.messages, modelInfo, hardCap)) {
			await this.performCompaction({
				trigger: "auto",
				signal,
				swallowErrors: true,
				notifyFailure: false,
			});
		}
	}

	/** Request-only messages: compaction failure notice + budget nudge + host notices (never persisted). */
	private buildEphemeralMessages(step: number): readonly CoreMessage[] | undefined {
		const notices: CoreMessage[] = [];
		if (this.compactionFailureNotice) {
			const notice = this.compactionFailureNotice;
			this.compactionFailureNotice = null;
			notices.push({
				role: "user",
				content: `[Context budget] ${notice} Continue the task, or call compact_context again if compaction is still useful.`,
				timestamp: this.clock.now(),
			});
		}
		const settings = this.getContextSettings?.();
		const nudgeTokens = settings?.nudgeTokens;
		const window = this.contextWindow();
		if (
			this.autoCompactOnOverflow &&
			settings?.modelCompactionEnabled === true &&
			typeof nudgeTokens === "number" &&
			nudgeTokens > 0 &&
			window !== undefined &&
			this.isToolActive(COMPACT_CONTEXT_TOOL)
		) {
			const used = this.usedTokens();
			if (used >= nudgeTokens) {
				const repeatStep = Math.max(1, Math.floor(window * NUDGE_REPEAT_RATIO));
				const due = this.lastNudgeTokens === null || used - this.lastNudgeTokens >= repeatStep;
				if (due) {
					this.lastNudgeTokens = used;
					const pct = Math.min(99, Math.round((used / window) * 100));
					notices.push({
						role: "user",
						content: `[Context budget] Context usage is about ${pct}% (${formatTokens(used)} / ${formatTokens(window)} tokens). If earlier history is no longer needed — especially before starting a new task or a new phase — call compact_context to summarize it now. Put the current goal, decisions and next steps in handoff and facts that must survive in preserve.`,
						timestamp: this.clock.now(),
					});
				}
			}
		}
		const hostNotices = this.getHostEphemeralMessages?.(step);
		if (hostNotices && hostNotices.length > 0) notices.push(...hostNotices);
		return notices.length > 0 ? notices : undefined;
	}

	/**
	 * Single compaction implementation used by all triggers (model / auto / overflow / manual):
	 * summarize older history, append the transcript compaction node first, then replace in-memory messages.
	 * On failure the messages stay untouched; boundary triggers swallow the error and optionally notify the model.
	 */
	private async performCompaction(options: {
		readonly trigger: CompactionTrigger;
		readonly signal: AbortSignal;
		readonly directives?: CompactionRequestInput;
		readonly keepOverride?: number;
		readonly swallowErrors: boolean;
		readonly notifyFailure: boolean;
	}): Promise<{ readonly summary: string; readonly keptCount: number; readonly tokensBefore: number; readonly tokensAfter: number } | null> {
		const compactor = this.host.tryGet("compactor");
		if (!compactor) return null;
		const cancelGate = await this.ctx.bail("compaction:before_exec", { sessionId: this.id, trigger: options.trigger });
		if (cancelGate?.cancel) return null;
		const snapshot = [...this.messages];
		const settings = this.getContextSettings?.();
		const modelInfo = this.host.tryGet("transport")?.getModelInfo(this.model);
		const tokensBefore = this.usedTokens();
		let out: CompactionOutput;
		try {
			out = await compactor.compact({
				messages: snapshot,
				model: this.model,
				transport: this.host.get("transport"),
				signal: options.signal,
				sessionId: this.id,
				customInstructions: settings?.autoCompactionInstructions,
				...(options.keepOverride !== undefined ? { keepRecent: options.keepOverride } : {}),
				...(options.directives
					? {
							directives: {
								...(options.directives.reason ? { reason: options.directives.reason } : {}),
								...(options.directives.focus ? { focus: options.directives.focus } : {}),
								...(options.directives.preserve ? { preserve: options.directives.preserve } : {}),
								...(options.directives.handoff ? { handoff: options.directives.handoff } : {}),
							},
							// `compact_context` arguments ARE the summary — do not spend another LLM call rewriting them.
							...(options.trigger === "model" ? { directSummary: true } : {}),
						}
					: {}),
			});
			const tuned = await this.ctx.waterfall("compaction:before", {
				sessionId: this.id,
				trigger: options.trigger,
				summary: out.summary,
				keptMessages: out.keptMessages,
			});
			out = { ...out, summary: tuned.summary, keptMessages: tuned.keptMessages, keptCount: tuned.keptMessages.length };
			await this.recordCompaction(out.summary, out.keptCount);
		} catch (error) {
			if (options.notifyFailure) {
				const detail = error instanceof Error ? error.message : String(error);
				this.compactionFailureNotice = `Compaction failed: ${detail}. Conversation history is unchanged.`;
			}
			if (options.swallowErrors) return null;
			throw error;
		}
		const next: CoreMessage[] = [
			{
				role: "user",
				content: `${COMPACTION_SUMMARY_PREFIX}${out.summary}`,
				timestamp: this.clock.now(),
			},
			...out.keptMessages,
		];
		this.messages.length = 0;
		this.messages.push(...next);
		this.reportedContextTokens = null;
		this.meter.recordCompaction(this.messages, modelInfo?.contextWindow);
		this.lastNudgeTokens = null;
		this.messagesAtLastCompaction = this.messages.length;
		this.compactionFailureNotice = null;
		const tokensAfter = this.usedTokens();
		this.ctx.emit("session:compacted", {
			sessionId: this.id,
			keptCount: out.keptCount,
			trigger: options.trigger,
			tokensBefore,
			tokensAfter,
		});
		return { summary: out.summary, keptCount: out.keptCount, tokensBefore, tokensAfter };
	}

	private startTurn(initialUserMsg?: CoreMessage, submitMode: string = "prompt"): Promise<TurnLoopResult> {
		this.phase = "running";
		const abort = new AbortController();
		this.activeAbort = abort;
		this.pendingCompaction = null;
		this.compactionFailureNotice = null;
		this.reportedContextTokens = null;
		this.lastNudgeTokens = null;

		let endedEmitted = false;
		const execute = async (): Promise<TurnLoopResult> => {
			this.ctx.emit("turn:started", { sessionId: this.id });
			try {
			let userMsg = initialUserMsg;
			if (!userMsg) {
				await this.prepareContinuationHistory();
			} else {
				// 全流程插件钩子：投递拦截与输入改写（在落盘与历史追加之前）
				const veto = await this.ctx.bail("submit:before", { sessionId: this.id, content: userMsg.content, mode: submitMode });
				if (veto?.reject) {
					throw new Error(veto.reason);
				}
				if (typeof userMsg.content === "string") {
					const tuned = await this.ctx.waterfall("turn:input", { sessionId: this.id, text: userMsg.content });
					if (tuned.text !== userMsg.content) userMsg = { role: "user", content: tuned.text, timestamp: userMsg.timestamp };
				}
				const promptText =
				typeof userMsg.content === "string"
					? userMsg.content
					: userMsg.content
							.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
							.map((b) => b.text)
							.join("\n");
				this.messages.push(userMsg);
				await this.transcript?.appendMessage(userMsg);
				const blocked = await this.ctx.bail("turn:before_prompt", { sessionId: this.id, text: promptText });
				if (blocked) {
					const blockedMsg: CoreMessage = {
						role: "assistant",
						content: [],
						stopReason: "error",
						errorMessage: blocked.reason,
						timestamp: this.clock.now(),
					};
					this.messages.push(blockedMsg);
					await this.transcript?.appendMessage(blockedMsg);
					return {
						addedMessages: [userMsg, blockedMsg],
						finalMessage: blockedMsg,
						steps: 0,
						aborted: false,
						overflow: false,
						maxStepsReached: false,
					};
				}
			}

			// Turn start: only the hard threshold auto-compacts here; between nudge and hard the model gets
			// the budget reminder during the turn and decides itself.
			const compactor = this.autoCompactOnOverflow ? this.host.tryGet("compactor") : undefined;
			const ctxSettings = this.getContextSettings?.();
			const modelInfo = this.host.get("transport").getModelInfo(this.model);
			if (
				compactor &&
				ctxSettings?.softCapTokens &&
				ctxSettings.softCapTokens > 0 &&
				(this.usedTokens() >= ctxSettings.softCapTokens ||
					compactor.shouldCompact(this.messages, modelInfo, ctxSettings.softCapTokens))
			) {
				this.phase = "compacting";
				await this.performCompaction({
					trigger: "auto",
					signal: abort.signal,
					swallowErrors: false,
					notifyFailure: false,
				});
				if (this.phase === "compacting") {
					this.phase = "running";
				}
			}

			this.meter.beginTurn();

			const retry = this.getRetrySettings?.();
			const runOnce = () =>
				runTurnLoop({
					sessionId: this.id,
					cwd: this.cwd,
					ctx: this.ctx,
					transport: this.host.get("transport"),
					tools: this.host.get("tools"),
					promptComposer: this.host.get("promptComposer"),
					getModel: () => this.model,
					getThinkingLevel: () => this.thinkingLevel,
					getPolicy: () => this.policy,
					messages: this.messages,
					drainSteer: () => {
					const drained = this.steerQueue.splice(0, this.steerQueue.length);
					if (drained.length > 0) {
						this.ctx.emit("session:steer_drained", { sessionId: this.id, messages: drained });
					}
					return drained;
				},
					onStepBoundary: () => this.handleStepBoundary(abort.signal),
					getEphemeralMessages: (step) => this.buildEphemeralMessages(step),
					onEvent: (ev) => {
						if (ev.type === "assistant_message" && ev.message.usage) {
							const info = this.host.get("transport").getModelInfo(this.model);
							this.meter.recordStep(ev.message.usage, info?.contextWindow);
							const usage = ev.message.usage;
							this.reportedContextTokens = usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
						}
						for (const fn of [...this.listeners]) fn(ev);
					},
					onMessageCommitted: async (msg) => {
						if (!this.transcript) return;
						const tuned = await this.ctx.waterfall("transcript:append", { sessionId: this.id, message: msg });
						if (tuned?.message) await this.transcript.appendMessage(tuned.message);
					},
					signal: abort.signal,
					maxSteps: this.maxSteps,
					maxRetries: normalizeMaxRetries(retry?.maxRetries),
					...(retry?.delayMs ? { retryDelayMs: retry.delayMs } : {}),
				});

			let result = await runOnce();

			if (result.overflow && !abort.signal.aborted && compactor) {
				// 移除溢出的失败回复，进入 compacting 相位压缩历史，然后有界重试一次。
				if (result.finalMessage && this.messages[this.messages.length - 1] === result.finalMessage) {
					this.messages.pop();
				}
				this.phase = "compacting";
				await this.performCompaction({
					trigger: "overflow",
					signal: abort.signal,
					swallowErrors: false,
					notifyFailure: false,
				});
				if (this.phase === "compacting") {
					this.phase = "running";
				}
				result = await runOnce();
			}

			endedEmitted = true;
			this.ctx.emit("turn:ended", { sessionId: this.id, steps: result.steps, aborted: result.aborted });
			return result;
			} finally {
				if (!endedEmitted) {
					this.ctx.emit("turn:ended", { sessionId: this.id, steps: 0, aborted: abort.signal.aborted });
				}
			}
		};

		const runPromise = execute();
		this.activeRun = runPromise.then(
			() => undefined,
			() => undefined,
		);

		return runPromise.finally(() => {
			this.pendingCompaction = null;
			this.compactionFailureNotice = null;
			if (this.activeAbort === abort) {
				this.activeAbort = null;
			}
			this.activeRun = null;
			if (this.phase === "running" || this.phase === "compacting") {
				this.phase = "idle";
				this.drainFollowUp();
			}
		});
	}

	/**
	 * Resume from existing transcript history without appending or sending a new user prompt.
	 * Unanswered tool calls from an abort/crash are closed with error tool_results so the
	 * provider sees a paired tool exchange.
	 */
	continueTurn(): Promise<TurnLoopResult> {
		if (this.phase === "retiring" || this.phase === "retired") {
			return Promise.reject(new SessionRetiredError(this.id));
		}
		if (this.phase !== "idle") {
			return Promise.reject(new Error(`Cannot continue session "${this.id}" while phase is "${this.phase}"`));
		}
		if (this.messages.length === 0) return Promise.reject(new Error("Nothing to continue"));
		return this.startTurn(undefined);
	}

	private async prepareContinuationHistory(): Promise<void> {
		// Find the trailing assistant tool batch (allowing already-committed tool_results after it).
		let idx = this.messages.length - 1;
		const answered = new Set<string>();
		while (idx >= 0 && this.messages[idx]!.role === "tool_result") {
			answered.add((this.messages[idx] as Extract<CoreMessage, { role: "tool_result" }>).callId);
			idx--;
		}
		if (idx < 0) return;
		const tail = this.messages[idx]!;
		if (tail.role !== "assistant") return;
		const calls = tail.content
			.filter((b): b is Extract<CoreContentBlock, { type: "tool_call" }> => b.type === "tool_call");
		if (calls.length === 0) return;
		for (const call of calls) {
			if (answered.has(call.callId)) continue;
			const result: CoreToolResultMessage = {
				role: "tool_result",
				callId: call.callId,
				toolName: call.name,
				content: [{ type: "text", text: "[Tool execution was interrupted before it completed.]" }],
				isError: true,
				timestamp: this.clock.now(),
			};
			this.messages.push(result);
			await this.transcript?.appendMessage(result);
		}
	}

	private drainFollowUp(): void {
		if (this.phase !== "idle") return;
		const next = this.followUpQueue.shift();
		if (!next) return;
		this.startTurn(next.message).then(next.resolve, next.reject);
	}
}
