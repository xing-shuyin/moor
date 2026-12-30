import {
	LocalExecutionBackend,
	PluginHost,
	type AgentSession,
	type CoreContentBlock,
	type CoreMessage,
	type ModelRef,
	type ThinkingLevel,
	type TurnLoopResult,
} from "@app/engine";
import type { AcpComponent, ChatTurnRecord } from "@app/acp";
import { describeError } from "../../../infra/errors.js";
import type { AutoIterationTokens, AutoRole, AutoSessionMessage } from "@app/protocol";
import { acpAgentFromModel, acpModelSpec } from "@app/protocol";
import { createHostApprovalPlugin } from "../../chat/host-approval.js";
import { MagpieTransport } from "../../chat/magpie-transport.js";
import { createHostAgentSession, resolveSessionRuntime } from "../../chat/session-config.js";
import type { MagpieService } from "../../magpie/index.js";
import { prepareSessionPrompt, type PromptSection } from "../../prompts/index.js";
import type { SettingsService, StoredSettings } from "../../settings/index.js";
import { buildSessionToolset } from "../../tools/index.js";
import type { WorkspaceRecord } from "../../workspaces/index.js";
import { resolveLocalShell } from "../../workspaces/local-fs.js";
import { createLocalPathGuard } from "../../workspaces/paths.js";
import { AUDITOR_CONTRACT, ACP_EXECUTOR_CONTRACT, DRAFT_CONTRACT, EXECUTOR_CONTRACT } from "../pure/prompts.js";
import { extractAcpExecutorOutput } from "../pure/acp-output.js";
import { assessAcpPermission, pickAcpPermissionOption } from "../pure/acp-policy.js";
import { createAutoToolsPlugin, parseQuestionDraft, type AutoQuestionDraft, type AutoToolHandlers } from "../tools-plugin.js";

/** Session driver abstraction: real implementation below, scripted fakes in loop tests. */

export interface AutoSessionRunInput {
	sessionId: string;
	runId: string;
	role: AutoRole;
	model: ModelRef;
	thinkingLevel?: ThinkingLevel;
	/** Working directory for tools (shadow root for executor/auditor, real workspace for draft). */
	root: string;
	/** Workspace record used for prompt sections (virtual shadow workspace for executor/auditor). */
	workspace: WorkspaceRecord;
	prompt: string;
	handlers: AutoToolHandlers;
	timeoutMs: number;
	/** When set (with timeoutWarning), a reminder is steered into the session this many ms before the hard timeout. */
	timeoutGraceMs?: number;
	timeoutWarning?: string;
	maxSteps?: number;
	signal?: AbortSignal;
	/** Optional system-prompt contract override (e.g. the goal-suggestion helper reuses the read-only draft role). */
	contract?: string;
}

export interface AutoSessionResult {
	ok: boolean;
	aborted: boolean;
	timedOut: boolean;
	error?: string;
	finalText: string;
	messages: CoreMessage[];
	usage: AutoIterationTokens;
	steps: number;
}

export interface AutoLiveSnapshot {
	messages: CoreMessage[];
	usage: AutoIterationTokens;
}

export interface AutoSessionDriver {
	run(input: AutoSessionRunInput): Promise<AutoSessionResult>;
	/** Deliver a human note into a live session; false when no running session could accept it. */
	steer(runId: string, text: string): boolean;
	abort(runId: string): boolean;
	/** Snapshot of a still-running session's messages/usage (so the UI can watch a live session before it finishes). */
	liveSnapshot?(sessionId: string): AutoLiveSnapshot | null;
}

const DEFAULT_MAX_STEPS: Record<AutoRole, number> = { draft: 60, executor: 160, auditor: 60, system: 1 };

function roleContract(role: AutoRole): string {
	if (role === "draft") return DRAFT_CONTRACT;
	if (role === "auditor") return AUDITOR_CONTRACT;
	if (role === "executor") return EXECUTOR_CONTRACT;
	return EXECUTOR_CONTRACT;
}

function acpAgentOfModel(ref: ModelRef): string | null {
	const fromId = acpAgentFromModel(ref.id);
	if (fromId) return fromId;
	if (ref.provider === "acp" && ref.id.trim()) return acpAgentFromModel(acpModelSpec(ref.id));
	return null;
}

function numberField(source: Record<string, unknown>, keys: readonly string[]): number {
	for (const key of keys) {
		const value = source[key];
		if (typeof value === "number" && Number.isFinite(value)) return value;
	}
	return 0;
}

function usageFromAcpTurn(turn: ChatTurnRecord | null | undefined): AutoIterationTokens {
	const raw = turn?.usage;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { input: 0, output: 0 };
	const record = raw as Record<string, unknown>;
	const nested = record.usage && typeof record.usage === "object" && !Array.isArray(record.usage) ? (record.usage as Record<string, unknown>) : null;
	const keysIn = ["inputTokens", "input_tokens", "input"];
	const keysOut = ["outputTokens", "output_tokens", "output"];
	const input = numberField(record, keysIn) || (nested ? numberField(nested, keysIn) : 0);
	const output = numberField(record, keysOut) || (nested ? numberField(nested, keysOut) : 0);
	return { input: Math.max(0, Math.round(input)), output: Math.max(0, Math.round(output)) };
}

function acpMessages(prompt: string, turn: ChatTurnRecord | null | undefined, startedAt: number): CoreMessage[] {
	const messages: CoreMessage[] = [{ role: "user", content: prompt.slice(0, 30_000), timestamp: startedAt }];
	if (!turn) return messages;
	const blocks: CoreContentBlock[] = [];
	if (turn.thinking) blocks.push({ type: "thinking", thinking: turn.thinking.slice(-20_000) });
	for (const tool of turn.tools) {
		const rawArgs = tool.rawInput;
		const args = rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs) ? (rawArgs as Record<string, unknown>) : { input: rawArgs ?? tool.title ?? "" };
		blocks.push({ type: "tool_call", callId: tool.toolCallId, name: tool.name ?? tool.title ?? "tool", args });
	}
	const output = turn.output || turn.result || "";
	if (output) blocks.push({ type: "text", text: output.slice(-40_000) });
	if (blocks.length === 0 && turn.error) blocks.push({ type: "text", text: turn.error });
	messages.push({ role: "assistant", content: blocks, stopReason: turn.status === "done" ? "stop" : turn.status === "cancelled" ? "aborted" : "error", timestamp: turn.finishedAt ?? Date.now() });
	return messages;
}

function clipText(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function errorMessage(error: unknown): string {
	return describeError(error);
}

function messageText(content: readonly { type: string; text?: string }[] | string): string {
	if (typeof content === "string") return content;
	return content
		.filter((b) => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text!)
		.join("\n");
}

/** Project engine messages into a UI-friendly transcript view (bounded sizes). */
export function messagesToView(messages: readonly CoreMessage[]): AutoSessionMessage[] {
	const out: AutoSessionMessage[] = [];
	for (const message of messages) {
		if (message.role === "user") {
			out.push({ role: "user", text: messageText(message.content as never).slice(0, 12_000) });
		} else if (message.role === "assistant") {
			const texts: string[] = [];
			const calls: { name: string; args?: string }[] = [];
			for (const block of message.content) {
				if (block.type === "text") texts.push(block.text);
				else if (block.type === "tool_call") {
					let args = "";
					try {
						args = JSON.stringify(block.args ?? {});
					} catch {}
					calls.push({ name: block.name, args: args.slice(0, 800) });
				}
			}
			out.push({
				role: "assistant",
				text: texts.join("\n").slice(0, 20_000),
				...(calls.length > 0 ? { toolCalls: calls } : {}),
			});
		} else if (message.role === "tool_result") {
			out.push({
				role: "tool",
				toolName: message.toolName,
				text: messageText(message.content as never).slice(0, 4_000),
			});
		}
	}
	return out;
}

function usageOf(session: AgentSession): AutoIterationTokens {
	const snap = session.meter.getSnapshot();
	return {
		input: snap.tokens.input + snap.tokens.cacheRead + snap.tokens.cacheWrite,
		output: snap.tokens.output,
	};
}

/** Real session driver: builds a short-lived PluginHost + AgentSession per role and runs one turn. */
export class AutoSessions implements AutoSessionDriver {
	private readonly transport: MagpieTransport;
	private readonly active = new Map<string, { session: AgentSession; runId: string; role: AutoRole }>();
	private readonly acpActive = new Map<
		string,
		{ chatId: string; runId: string; role: AutoRole; aborted: boolean; snapshot: AutoLiveSnapshot | null }
	>();

	constructor(
		private readonly deps: {
			magpie: MagpieService;
			settings: SettingsService;
			/** Optional ACP component enabling `acp:<agent>` model specs for draft / executor / auditor sessions. */
			acp?: AcpComponent;
		},
	) {
		this.transport =
			(deps as { transport?: MagpieTransport }).transport ??
			new MagpieTransport(async () => {
				const ready = await deps.magpie.ensureReady();
				return { baseUrl: ready.baseUrl, models: ready.models };
			});
	}

	steer(runId: string, text: string): boolean {
		for (const entry of this.active.values()) {
			if (entry.runId !== runId || entry.role !== "executor") continue;
			if (entry.session.currentPhase !== "running") continue;
			void entry.session.submit(text, "steer").catch(() => {});
			return true;
		}
		return false;
	}

	abort(runId: string): boolean {
		let any = false;
		for (const entry of this.active.values()) {
			if (entry.runId === runId) {
				entry.session.abort();
				any = true;
			}
		}
		for (const entry of this.acpActive.values()) {
			if (entry.runId !== runId) continue;
			entry.aborted = true;
			void this.deps.acp?.cancelChat(entry.chatId).catch(() => {});
			any = true;
		}
		return any;
	}

	liveSnapshot(sessionId: string): AutoLiveSnapshot | null {
		const acpEntry = this.acpActive.get(sessionId);
		if (acpEntry) return acpEntry.snapshot;
		const entry = this.active.get(sessionId);
		if (!entry) return null;
		try {
			return { messages: [...entry.session.getMessages()], usage: usageOf(entry.session) };
		} catch {
			return null;
		}
	}

	private async buildHost(input: {
		role: AutoRole;
		settings: StoredSettings;
		root: string;
		workspace: WorkspaceRecord;
		handlers: AutoToolHandlers;
		sessionRef: () => AgentSession | undefined;
		contract?: string;
	}): Promise<PluginHost> {
		const { role, settings, root, workspace, handlers } = input;
		const shell = resolveLocalShell();
		const backend = new LocalExecutionBackend(root, {
			pathGuard: createLocalPathGuard(root),
			...(shell ? { shell } : {}),
		});
		const contractSection: PromptSection = {
			id: "auto-contract",
			title: "自动模式角色契约",
			priority: 5,
			content: input.contract ?? roleContract(role),
		};
		// Auto-mode sessions intentionally do not inject long-term memory sections.
		const prompt = await prepareSessionPrompt({
			settings,
			workspace,
			backend,
			permission: "workspace",
			prefixSections: [contractSection],
		});

		// Risky shell commands are denied (never prompt): an unattended run must not hang on approval.
		const approval = createHostApprovalPlugin({
			settings,
			mode: "unattended",
			denyHint: "自动模式无人值守，危险命令会被拒绝；请换一种安全做法或调用 raise_question。",
			unattendedReason: "自动模式不接受交互式审批",
		});
		const executor = role === "executor";
		const plugins = buildSessionToolset({
			backend,
			promptSections: prompt.promptSections,
			context: prompt.contextStrategy,
			// Bash is the only shell tool auto-mode sessions can register; other settings-disabled tools are not registered here anyway.
			disabledTools: executor ? settings.disabledTools.filter((name) => name === "bash") : [],
			readOnly: !executor,
			approval,
			shell: executor,
			...(prompt.modelCompactionEnabled
				? {
						hooks: {
							requestCompaction: (draft, execCtx) =>
								input.sessionRef()
									? input.sessionRef()!.requestCompaction(draft, { callId: execCtx.callId })
									: { ok: false as const, reason: "会话未就绪" },
						},
					}
				: {}),
			extraPlugins: [createAutoToolsPlugin(role, handlers)],
		});

		const host = new PluginHost(plugins);
		host.preProvide("transport", this.transport);
		await host.start();
		// Prime the model catalog before the session asks getModelInfo() (soft-cap compaction on the first turn).
		await this.transport.listModels().catch(() => {});
		return host;
	}

	async run(input: AutoSessionRunInput): Promise<AutoSessionResult> {
		const acpAgent = acpAgentOfModel(input.model);
		if (acpAgent) return this.runAcp(input, acpAgent);
		const settings = await this.deps.settings.get();
		const runtime = resolveSessionRuntime(settings);

		let host: PluginHost | null = null;
		let session: AgentSession | null = null;
		let timedOut = false;
		let error: string | undefined;
		let result: TurnLoopResult | null = null;
		try {
			host = await this.buildHost({
				role: input.role,
				settings,
				root: input.root,
				workspace: input.workspace,
				handlers: input.handlers,
				sessionRef: () => session ?? undefined,
				...(input.contract ? { contract: input.contract } : {}),
			});
			session = createHostAgentSession({
				id: input.sessionId,
				host,
				cwd: input.root,
				model: input.model,
				...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
				policy: input.role === "executor" ? {} : { readOnlyOnly: true },
				maxSteps: input.maxSteps ?? DEFAULT_MAX_STEPS[input.role],
				runtime,
				getModelInfo: (model) => this.transport.getModelInfo(model),
			});
			this.active.set(input.sessionId, { session, runId: input.runId, role: input.role });

			const effectiveTimeoutMs = Math.max(10_000, input.timeoutMs);
			const timer = setTimeout(() => {
				timedOut = true;
				session?.abort();
			}, effectiveTimeoutMs);
			// Graceful wrap-up: shortly before the hard timeout, steer a reminder into the live session so the
			// model can stop exploring, land a consistent change and write its handover instead of being cut off.
			let warnTimer: ReturnType<typeof setTimeout> | null = null;
			const graceMs = input.timeoutGraceMs ?? Math.min(90_000, Math.floor(effectiveTimeoutMs / 5));
			if (input.timeoutWarning && effectiveTimeoutMs - graceMs > 1000) {
				warnTimer = setTimeout(() => {
					const live = session;
					if (!live || live.currentPhase !== "running") return;
					void live.submit(input.timeoutWarning!, "steer").catch(() => {});
				}, effectiveTimeoutMs - graceMs);
			}
			const onAbort = () => session?.abort();
			input.signal?.addEventListener("abort", onAbort, { once: true });
			try {
				result = await session.submit(input.prompt, "prompt");
			} catch (caught) {
				error = describeError(caught);
			} finally {
				clearTimeout(timer);
				if (warnTimer !== null) clearTimeout(warnTimer);
				input.signal?.removeEventListener("abort", onAbort);
			}
			const final = result?.finalMessage;
			if (final?.stopReason === "error" && final.errorMessage && !error) error = final.errorMessage;
		} catch (caught) {
			error = describeError(caught);
		}

		let messages: CoreMessage[] = [];
		let usage: AutoIterationTokens = { input: 0, output: 0 };
		try {
			if (session) {
				messages = [...session.getMessages()];
				usage = usageOf(session);
			}
		} catch {}
		const steps = result?.steps ?? 0;
		const aborted = Boolean(result?.aborted) || timedOut || Boolean(input.signal?.aborted);
		const finalText = result?.finalMessage ? messageText(result.finalMessage.content as never) : "";

		this.active.delete(input.sessionId);
		try {
			await session?.dispose();
		} catch {}
		try {
			await host?.dispose();
		} catch {}

		return {
			ok: !error && !timedOut && !result?.aborted,
			aborted,
			timedOut,
			...(error ? { error } : {}),
			finalText,
			messages,
			usage,
			steps,
		};
	}

	// ---- ACP agent sessions (`acp:<agent>` model specs) ----

	private acpPrompt(input: AutoSessionRunInput): string {
		const contract = input.contract ?? (input.role === "executor" ? ACP_EXECUTOR_CONTRACT : roleContract(input.role));
		return `${contract}\n\n---\n\n${input.prompt}`;
	}

	private async finishAcpRun(
		input: AutoSessionRunInput,
		turn: ChatTurnRecord,
		prompt: string,
		startedAt: number,
		flags: { timedOut: boolean; aborted: boolean },
	): Promise<AutoSessionResult> {
		const cancelled = turn.status === "cancelled";
		const turnTimedOut = turn.status === "error" && /timed out after/i.test(turn.error ?? "");
		const timedOut = flags.timedOut || turnTimedOut;
		const aborted = flags.aborted || cancelled;
		let error: string | undefined;
		if (timedOut) error = `ACP 会话超时被取消（超过 ${Math.max(1, Math.round(input.timeoutMs / 60_000))} 分钟未完成）`;
		else if (turn.status === "error") error = turn.error?.trim() || "ACP 会话失败（Agent 未返回错误信息）";
		else if (cancelled && !aborted) error = "ACP 会话被取消（非 App 主动取消，可能是用户在 Agent 侧取消）";
		let ok = turn.status === "done" && !error;
		const finalText = (turn.output || turn.result || "").trim();
		const messages = acpMessages(prompt, turn, startedAt);

		// The executor prompt asks for a final JSON handover/question block instead of host MCP tools.
		if (ok && input.role === "executor" && input.handlers.finish) {
			try {
				const parsed = extractAcpExecutorOutput(finalText);
				let question: AutoQuestionDraft | null = null;
				if (parsed.question && input.handlers.ask) {
					const validated = parseQuestionDraft(parsed.question);
					if (validated.ok) {
						question = validated.draft;
						await input.handlers.ask(question);
					}
				}
				if (parsed.handover) {
					await input.handlers.finish(parsed.handover);
				} else if (question) {
					await input.handlers.finish({
						status: question.blocking ? "blocked" : "continue",
						summary: clipText(question.question, 500),
						decisions: [],
						nextSteps: [],
						openQuestions: [question.question],
					});
				}
			} catch (handlerError) {
				error = `ACP 交接单处理失败：${errorMessage(handlerError)}`;
				ok = false;
			}
		}

		return {
			ok,
			aborted,
			timedOut,
			...(error ? { error } : {}),
			finalText,
			messages,
			usage: usageFromAcpTurn(turn),
			steps: turn.tools.length,
		};
	}

	private async runAcp(input: AutoSessionRunInput, agent: string): Promise<AutoSessionResult> {
		const startedAt = Date.now();
		const emptyUsage = { input: 0, output: 0 };
		const acp = this.deps.acp;
		if (!acp) {
			return {
				ok: false,
				aborted: false,
				timedOut: false,
				error: `ACP 组件未初始化，无法运行 ACP Agent "${agent}"`,
				finalText: "",
				messages: [],
				usage: emptyUsage,
				steps: 0,
			};
		}
		if (input.signal?.aborted) {
			return { ok: false, aborted: true, timedOut: false, error: "本轮被中止", finalText: "", messages: [], usage: emptyUsage, steps: 0 };
		}
		const prompt = this.acpPrompt(input);
		const timeoutMs = Math.max(10_000, input.timeoutMs);
		let chatId: string | null = null;
		let timedOut = false;
		let cancelSent = false;
		const entry = { chatId: "", runId: input.runId, role: input.role, aborted: false, snapshot: null as AutoLiveSnapshot | null };
		const requestCancel = () => {
			if (!chatId || cancelSent) return;
			cancelSent = true;
			void acp.cancelChat(chatId).catch(() => {});
		};
		let timer: ReturnType<typeof setTimeout> | null = null;
		const onAbort = () => requestCancel();
		try {
			const chat = await acp.createChat({
				agent,
				prompt,
				cwd: input.root,
				timeoutMs,
				// Always route permissions through the host's deterministic policy (never auto-allow by profile).
				permissionPolicy: "ask",
			});
			chatId = chat.id;
			entry.chatId = chat.id;
			const turnId = chat.turns[chat.turns.length - 1]?.id ?? null;
			this.acpActive.set(input.sessionId, entry);
			entry.snapshot = { messages: acpMessages(prompt, chat.turns[chat.turns.length - 1], startedAt), usage: emptyUsage };
			input.signal?.addEventListener("abort", onAbort, { once: true });
			timer = setTimeout(() => {
				timedOut = true;
				requestCancel();
			}, timeoutMs);
			const answered = new Set<string>();
			// Approvals are answered one at a time, in arrival order (deterministic, mirrors the old loop).
			let approvalChain: Promise<void> = Promise.resolve();
			const answerApproval = (approvalId: string): void => {
				if (answered.has(approvalId) || !chatId) return;
				answered.add(approvalId);
				const targetChatId = chatId;
				approvalChain = approvalChain
					.then(async () => {
						const current = await acp.getChat(targetChatId).catch(() => null);
						const approval = current?.approvals.find((item) => item.id === approvalId);
						if (!approval || approval.status !== "pending") return;
						const decision = assessAcpPermission(input.role, input.root, approval.toolCall, approval.title);
						const optionId = pickAcpPermissionOption(approval.options, decision.allow);
						try {
							if (optionId) await acp.respondChatApproval(targetChatId, approval.id, { optionId });
							else await acp.respondChatApproval(targetChatId, approval.id, { cancel: true });
						} catch {
							// Approval may have been resolved/timed out concurrently.
						}
					})
					.catch((error) => console.warn(`[auto] ACP approval answer failed: ${errorMessage(error)}`));
			};
			// Event-driven: snapshots and approvals follow the chat's own turn events (no sleep polling).
			const unsubscribe = await acp.observeChat(chat.id, (_chat, turn, event) => {
				if (turn.id !== turnId) return;
				entry.snapshot = { messages: acpMessages(prompt, turn, startedAt), usage: usageFromAcpTurn(turn) };
				if (event.kind === "approval_requested" && event.approvalId) answerApproval(event.approvalId);
			});
			if (entry.aborted || input.signal?.aborted) requestCancel();
			try {
				// The hard timeout cancels the turn; the extra grace only guards against a wedged worker.
				const finished = await acp.waitForChatTurn(chat.id, {
					timeoutMs: timeoutMs + 30_000,
					...(input.signal ? { signal: input.signal } : {}),
				});
				const current = finished.chat ?? (await acp.getChat(chat.id));
				if (!current) throw new Error("ACP 会话记录已消失");
				const turn = current.turns.find((item) => item.id === turnId) ?? current.turns[current.turns.length - 1];
				if (!turn) throw new Error("ACP 会话没有轮次记录");
				entry.snapshot = { messages: acpMessages(prompt, turn, startedAt), usage: usageFromAcpTurn(turn) };
				return await this.finishAcpRun(input, turn, prompt, startedAt, {
					timedOut: timedOut || finished.timedOut,
					aborted: entry.aborted || Boolean(input.signal?.aborted),
				});
			} finally {
				unsubscribe();
			}
		} catch (caught) {
			return {
				ok: false,
				aborted: entry.aborted || Boolean(input.signal?.aborted),
				timedOut,
				error: `ACP 会话失败：${errorMessage(caught)}`,
				finalText: "",
				messages: [],
				usage: emptyUsage,
				steps: 0,
			};
		} finally {
			if (timer !== null) clearTimeout(timer);
			input.signal?.removeEventListener("abort", onAbort);
			this.acpActive.delete(input.sessionId);
			if (chatId) await acp.deleteChat(chatId).catch(() => {});
		}
	}
}
