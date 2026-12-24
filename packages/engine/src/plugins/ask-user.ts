import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import { textResult } from "../runtime/tool-registry.js";

export interface AskUserQuestionOption {
	readonly label: string;
	readonly description?: string;
}

export interface AskUserQuestionItem {
	readonly id: string;
	readonly question: string;
	readonly header?: string;
	readonly options?: readonly AskUserQuestionOption[];
	readonly multiSelect?: boolean;
	/** When true (default), the UI also offers a free-text "其他" answer. */
	readonly allowCustom?: boolean;
}

export interface AskUserResult {
	readonly answers: Record<string, string | string[]>;
	readonly cancelled?: boolean;
	/** Optional explanation shown to the model when the prompt was cancelled (e.g. no interactive user). */
	readonly reason?: string;
	readonly interactionId?: string;
}

export interface AskUserPluginOptions {
	readonly ask: (
		questions: readonly AskUserQuestionItem[],
		signal: AbortSignal,
		sessionId: string,
		callId: string,
	) => Promise<AskUserResult>;
}

const MAX_QUESTIONS = 4;
const MAX_OPTIONS = 6;

function normalizeQuestions(raw: unknown): AskUserQuestionItem[] {
	const list = Array.isArray(raw) ? raw : [];
	const out: AskUserQuestionItem[] = [];
	const usedIds = new Set<string>();
	for (let idx = 0; idx < list.length && out.length < MAX_QUESTIONS; idx++) {
		const item = (list[idx] ?? {}) as Record<string, unknown>;
		const question = String(item.question ?? "").trim();
		if (!question) continue;
		let id = typeof item.id === "string" && item.id.trim() ? item.id.trim() : `q${idx + 1}`;
		while (usedIds.has(id)) id = `${id}_${idx + 1}`;
		usedIds.add(id);
		const rawOptions = Array.isArray(item.options) ? item.options : [];
		const options: AskUserQuestionOption[] = [];
		const seenLabels = new Set<string>();
		for (const opt of rawOptions) {
			if (options.length >= MAX_OPTIONS) break;
			const o = (opt ?? {}) as Record<string, unknown>;
			const label = String(o.label ?? "").trim();
			if (!label || seenLabels.has(label)) continue;
			seenLabels.add(label);
			options.push({
				label,
				...(typeof o.description === "string" && o.description.trim() ? { description: o.description.trim() } : {}),
			});
		}
		out.push({
			id,
			question,
			...(typeof item.header === "string" && item.header.trim() ? { header: item.header.trim() } : {}),
			...(options.length > 0 ? { options } : {}),
			...(item.multiSelect === true ? { multiSelect: true } : {}),
			...(item.allowCustom === false ? { allowCustom: false } : { allowCustom: true }),
		});
	}
	return out;
}

/**
 * 交互问卷插件（`question`）：
 * 允许模型在不确定需求或存在多个设计分支时向用户发起结构化提问并等待回答。
 * 引擎只负责工具契约；等待、事件推送与 UI 由宿主通过 `ask` 回调注入。
 */
export function createAskUserPlugin(options: AskUserPluginOptions): PluginDef {
	return {
		id: "plugin-ask-user",
		description: "Interactive user question tool (question)",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "question",
					capabilities: [],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.question,
					defaultExposure: "model-only",
					promptGuideline:
						"Use `question` only when you are genuinely blocked by missing requirements or a decision that belongs to the user (with mutually exclusive options). Do not use it for confirmation or for things you can find out yourself. Put the recommended option first.",
					parameters: {
						type: "object",
						properties: {
							questions: {
								type: "array",
								items: {
									type: "object",
									properties: {
										id: { type: "string" },
										header: { type: "string" },
										question: { type: "string" },
										multiSelect: { type: "boolean" },
										allowCustom: { type: "boolean" },
										options: {
											type: "array",
											items: {
												type: "object",
												properties: {
													label: { type: "string" },
													description: { type: "string" },
												},
												required: ["label"],
											},
										},
									},
									required: ["question"],
								},
							},
						},
						required: ["questions"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const questions = normalizeQuestions(args.questions);
						if (questions.length === 0) {
							return textResult("question requires at least one question with non-empty `question` text.", true);
						}
						const res = await options.ask(questions, execCtx.signal, execCtx.sessionId, execCtx.callId);
						if (res.cancelled) {
							return textResult(res.reason ?? "User cancelled the question prompt.", true, {
								interactionId: res.interactionId,
								cancelled: true,
							});
						}
						return textResult(JSON.stringify(res.answers, null, 2), false, {
							interactionId: res.interactionId,
							answers: res.answers,
							cancelled: false,
						});
					},
				}),
			);
		},
	};
}
