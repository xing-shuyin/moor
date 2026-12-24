import { newId } from "../../../infra/ids.js";
import { describeError } from "../../../infra/errors.js";
import type { ModelRef, ThinkingLevel } from "@app/engine";
import type { AutoIterationTokens, AutoLayerNode, AutoLayerSlotId, AutoModelLayerNode } from "@app/protocol";
import type { AutoRiskProfile } from "../pure/risk.js";
import type { WorkspaceRecord } from "../../workspaces/index.js";
import type { AutoStore, AutoInvocationRow } from "../store.js";
import type { AutoSessionDriver, AutoSessionResult } from "./sessions.js";
import type { AutoToolHandlers } from "../tools-plugin.js";
import {
	LayerAbortError,
	LayerNodeError,
	SKIP,
	runNode,
	type ModelRunResult,
	type NodeRunEnv,
	type TokenUsage,
	type TraceEnd,
	type TraceStart,
} from "../core/operators.js";
import {
	buildLayerPrompt,
	extractLayerOutput,
	maxAttemptsForContract,
	type ContractExtractContext,
} from "../pure/layers.js";

/** Baseline layer runtime for draft / review / finalReview slots: a single model (or skip) per slot. */

export interface LayerSlotRequest {
	runId: string;
	iterationIdx: number;
	slotId: AutoLayerSlotId;
	contract: "plan" | "review";
	node: AutoLayerNode;
	input: unknown;
	/** Shared usage accumulator for every model session started by this slot invocation. */
	usage: AutoIterationTokens;
	signal: AbortSignal;
	root: string;
	workspace: WorkspaceRecord;
	/** Session role: draft → draft; review/finalReview → auditor. */
	role: "draft" | "auditor";
	timeoutMs: number;
	timeoutWarning: string;
	risk: AutoRiskProfile;
	tokenBudget: { limit: number; alreadyUsed: number };
	resolveModel: (explicitSpec: string | undefined) => Promise<ModelRef>;
	extractContext: ContractExtractContext;
	/** Optional host validation of the extracted output (e.g. resolving review evidence anchors); failure retries with feedback. */
	validateExtracted?: (value: unknown) => Promise<{ ok: true } | { ok: false; reason: string }> | { ok: true } | { ok: false; reason: string };
	/** Optional host-side capture (e.g. draft `submit_charter` tool): when present, the slot succeeds without text JSON. */
	getCapturedOutput?: () => unknown;
	handlers: AutoToolHandlers;
	onSessionStart: (info: { sessionId: string; role: "draft" | "auditor"; model: string; startedAt: number }) => void;
	onSessionEnd: (info: { sessionId: string; role: "draft" | "auditor"; model: string; result: AutoSessionResult; startedAt: number }) => void;
	now: () => number;
}

export interface LayerSlotResult {
	skipped: boolean;
	value?: unknown;
	sessionIds: string[];
}

function tokenOf(usage: { input: number; output: number }): TokenUsage {
	return { input: usage.input, output: usage.output };
}

export class AutoLayerRuntime {
	constructor(
		private readonly deps: {
			store: AutoStore;
			sessions: AutoSessionDriver;
		},
	) {}

	async runSlot(req: LayerSlotRequest): Promise<LayerSlotResult> {
		const rows = new Map<string, AutoInvocationRow>();
		const now = req.now;

		const ensureRow = (path: string, parentPath: string | null, depth: number, extra: Partial<AutoInvocationRow>): AutoInvocationRow => {
			let row = rows.get(path);
			if (!row) {
				row = {
					runId: req.runId,
					iterationIdx: req.iterationIdx,
					path,
					parentPath,
					depth,
					slot: req.slotId,
					contract: req.contract,
					kind: "model",
					label: null,
					model: null,
					status: "running",
					output: null,
					error: null,
					tokens: null,
					sessionId: null,
					fallbackReason: null,
					meta: null,
					startedAt: now(),
					finishedAt: null,
					...extra,
				};
				rows.set(path, row);
			}
			return row;
		};

		const observer = {
			start: (rec: TraceStart) => {
				ensureRow(rec.path, rec.parentPath, rec.depth, {
					slot: rec.slot,
					contract: rec.contract,
					kind: rec.kind,
					label: rec.label ?? null,
					model: rec.model ?? null,
					...(rec.meta ? { meta: { ...rec.meta } } : {}),
				});
			},
			end: (path: string, patch: TraceEnd) => {
				const row = rows.get(path);
				if (!row) return;
				row.status = patch.status;
				if (patch.output !== undefined) row.output = patch.output;
				if (patch.error !== undefined) row.error = patch.error;
				if (patch.tokens !== undefined) row.tokens = tokenOf(patch.tokens);
				if (patch.sessionId !== undefined) row.sessionId = patch.sessionId;
				if (patch.fallbackReason !== undefined) row.fallbackReason = patch.fallbackReason;
				if (patch.model !== undefined) row.model = patch.model;
				if (patch.meta) row.meta = { ...(row.meta ?? {}), ...patch.meta };
				row.finishedAt = now();
			},
		};

		const sessionsStarted: string[] = [];

		const runModelAttempt = async (args: { node: AutoModelLayerNode; path: string }): Promise<ModelRunResult> => {
			const maxAttempts = maxAttemptsForContract(req.contract);
			const explicitTimeoutMs = args.node.timeoutMin ? Math.min(240, Math.max(1, args.node.timeoutMin)) * 60_000 : req.timeoutMs;
			const parentRow = rows.get(args.path);
			const depth = (parentRow?.depth ?? 0) + 1;
			let feedback: string | undefined;
			let lastSessionId: string | undefined;
			let lastTokens: TokenUsage | undefined;
			let lastModel: string | undefined;
			let lastError = "模型没有产出有效结论";

			for (let attempt = 1; attempt <= maxAttempts; attempt++) {
				if (req.signal.aborted) return { ok: false, kind: "aborted", error: "已中止" };
				const prompt = buildLayerPrompt({
					contract: req.contract,
					slotId: req.slotId,
					input: req.input,
					...(feedback ? { feedback } : {}),
					...(args.node.focus ? { focus: args.node.focus } : {}),
					...(args.node.promptAppend ? { promptAppend: args.node.promptAppend } : {}),
				});
				let modelRef: ModelRef;
				try {
					modelRef = await req.resolveModel(args.node.model);
				} catch (error) {
					return { ok: false, kind: "failed", error: describeError(error), ...(args.node.model ? { model: args.node.model } : {}) };
				}
				const sessionId = newId("autos");
				const startedAt = now();
				const attemptPath = `${args.path}/try-${attempt}`;
				const rowMeta = (): Record<string, unknown> => ({
					attempt,
					...(args.node.focus ? { focus: args.node.focus } : {}),
					...(args.node.promptAppend ? { promptAppend: args.node.promptAppend } : {}),
				});
				observer.start({
					path: attemptPath,
					parentPath: args.path,
					depth,
					slot: req.slotId,
					contract: req.contract,
					kind: "model",
					label: `模型 · 第 ${attempt} 次尝试`,
					model: modelRef.id,
					meta: rowMeta(),
				});
				req.onSessionStart({ sessionId, role: req.role, model: modelRef.id, startedAt });
				let result: AutoSessionResult;
				try {
					result = await this.deps.sessions.run({
						sessionId,
						runId: req.runId,
						role: req.role,
						model: modelRef,
						...(args.node.thinkingLevel ? { thinkingLevel: args.node.thinkingLevel as ThinkingLevel } : {}),
						root: req.root,
						workspace: req.workspace,
						prompt,
						handlers: req.handlers,
						timeoutMs: explicitTimeoutMs,
						timeoutWarning: req.timeoutWarning,
						signal: req.signal,
					});
				} catch (error) {
					result = {
						ok: false,
						aborted: false,
						timedOut: false,
						error: describeError(error),
						finalText: "",
						messages: [],
						usage: { input: 0, output: 0 },
						steps: 0,
					};
				}
				req.onSessionEnd({ sessionId, role: req.role, model: modelRef.id, result, startedAt });
				const attemptTokens = tokenOf(result.usage);
				req.usage.input += result.usage.input;
				req.usage.output += result.usage.output;
				sessionsStarted.push(sessionId);
				lastSessionId = sessionId;
				lastTokens = attemptTokens;
				lastModel = modelRef.id;

				const finishAttempt = (status: "done" | "failed" | "aborted", error?: string): void => {
					observer.end(attemptPath, { status, error, tokens: attemptTokens, sessionId, model: modelRef.id });
				};

				if (req.signal.aborted) {
					finishAttempt("aborted", result.error ?? "已中止");
					return { ok: false, kind: "aborted", error: result.error ?? "已中止", sessionId, tokens: attemptTokens, model: modelRef.id };
				}
				// Tool-based submission (draft submit_charter): accepted by the host during the session; no text JSON needed.
				const captured = req.getCapturedOutput?.();
				if (captured !== undefined) {
					finishAttempt("done");
					return { ok: true, value: captured, sessionId, tokens: attemptTokens, model: modelRef.id };
				}
				let extracted: ReturnType<typeof extractLayerOutput> | null = result.ok ? extractLayerOutput(req.contract, result.finalText, req.extractContext) : null;
				let salvaged = false;
				if ((!extracted || !extracted.ok) && (!result.ok || !result.finalText.trim())) {
					// The turn may have timed out/failed or been aborted after the model already produced its final JSON in
					// an earlier assistant message (e.g. a wrap-up steer started another turn that then hit the timeout).
					const messages = (result.messages ?? []) as Array<{ role: string; content: unknown }>;
					for (let i = messages.length - 1; i >= 0; i--) {
						const message = messages[i]!;
						if (message.role !== "assistant") continue;
						let text = "";
						if (typeof message.content === "string") text = message.content;
						else if (Array.isArray(message.content)) {
							text = message.content
								.map((block) => (block && typeof block === "object" && (block as { type?: string }).type === "text" ? String((block as { text?: unknown }).text ?? "") : ""))
								.filter(Boolean)
								.join("\n");
						}
						if (!text.trim()) continue;
						const recovered = extractLayerOutput(req.contract, text, req.extractContext);
						if (recovered.ok) {
							extracted = recovered;
							salvaged = true;
							break;
						}
					}
				}
				if (!extracted || !extracted.ok) {
					lastError = !result.ok
						? `模型会话失败：${result.timedOut ? "超时（未在时限内输出合法结果）" : result.error ?? "未知错误"}`
						: (extracted?.reason ?? "模型没有产出结果");
					finishAttempt(result.ok ? "failed" : result.timedOut ? "aborted" : "failed", lastError);
					feedback = lastError;
					continue;
				}
				if (req.validateExtracted) {
					const checked = await req.validateExtracted(extracted.value);
					if (!checked.ok) {
						lastError = checked.reason;
						finishAttempt("failed", checked.reason);
						feedback = checked.reason;
						continue;
					}
				}
				finishAttempt("done");
				void salvaged;
				if (req.tokenBudget.alreadyUsed + req.usage.input + req.usage.output >= req.tokenBudget.limit) {
					return {
						ok: false,
						kind: "budget",
						error: `token 预算已用尽（上限 ${req.tokenBudget.limit}）`,
						sessionId,
						tokens: attemptTokens,
						model: modelRef.id,
					};
				}
				return { ok: true, value: extracted.value, sessionId, tokens: attemptTokens, model: modelRef.id };
			}
			return {
				ok: false,
				kind: "invalid",
				error: lastError,
				...(lastSessionId ? { sessionId: lastSessionId } : {}),
				...(lastTokens ? { tokens: lastTokens } : {}),
				...(lastModel ? { model: lastModel } : {}),
			};
		};

		const env: NodeRunEnv = {
			slot: req.slotId,
			contract: req.contract,
			signal: req.signal,
			observer,
			rootMeta: { risk: { band: req.risk.band, signals: req.risk.signals, reasons: req.risk.reasons } },
			runModel: async (args) => await runModelAttempt({ node: args.node, path: args.path }),
		};

		let thrown: unknown = null;
		try {
			const result = await runNode(req.node, req.input, env, req.slotId, null, 0);
			if (result === SKIP) return { skipped: true, sessionIds: [] };
			return { skipped: false, value: result, sessionIds: [...new Set(sessionsStarted)] };
		} catch (error) {
			thrown = error;
			throw error;
		} finally {
			for (const row of rows.values()) {
				if (row.status === "running") {
					row.status = thrown instanceof LayerAbortError ? "aborted" : "failed";
					if (!row.error) row.error = thrown instanceof Error ? thrown.message : thrown ? String(thrown) : "未完成";
					row.finishedAt = now();
				}
			}
			for (const row of rows.values()) {
				try {
					this.deps.store.upsertInvocation(row);
				} catch {}
			}
		}
	}
}

export { LayerAbortError, LayerNodeError };
