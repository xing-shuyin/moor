import type { MagpieModel, MagpieModelPricing } from "@app/protocol";
import type {
	CoreAssistantMessage,
	CoreContentBlock,
	CoreMessage,
	ModelInfo,
	ModelRef,
	ModelTransport,
	StopReason,
	StreamChunk,
	StreamTurnRequest,
	TokenUsage,
	ToolSchema,
} from "@app/engine";
import { MAGPIE_CLIENT_KEY } from "../magpie/index.js";
import { describeError } from "../../infra/errors.js";
import { computeStepCost } from "./step-cost.js";

/** Model-step retries for transient failures (429/5xx/stream interrupted/gateway restarting). */
export const MODEL_STEP_MAX_RETRIES = 5;

export interface MagpieGatewayInfo {
	baseUrl: string;
	models: MagpieModel[];
}

export type GatewayProvider = () => Promise<MagpieGatewayInfo>;

interface OpenAiToolCall {
	id: string;
	type: "function";
	function: { name: string; arguments: string };
}

type OpenAiMessage =
	| { role: "system"; content: string }
	| { role: "user"; content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> }
	| { role: "assistant"; content: string | null; tool_calls?: OpenAiToolCall[] }
	| { role: "tool"; tool_call_id: string; content: string };

function blocksToText(blocks: readonly CoreContentBlock[]): string {
	return blocks
		.filter((b): b is Extract<CoreContentBlock, { type: "text" }> => b.type === "text")
		.map((b) => b.text)
		.join("\n");
}

/** Convert engine messages to OpenAI Chat Completions messages. */
export function toOpenAiMessages(systemPrompt: string, messages: readonly CoreMessage[]): OpenAiMessage[] {
	const out: OpenAiMessage[] = [];
	if (systemPrompt.trim()) out.push({ role: "system", content: systemPrompt });
	for (const message of messages) {
		if (message.role === "user") {
			if (typeof message.content === "string") {
				out.push({ role: "user", content: message.content });
			} else {
				const hasImage = message.content.some((b) => b.type === "image");
				if (!hasImage) {
					out.push({ role: "user", content: blocksToText(message.content) });
				} else {
					const parts: Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }> = [];
					for (const block of message.content) {
						if (block.type === "text") parts.push({ type: "text", text: block.text });
						else if (block.type === "image") parts.push({ type: "image_url", image_url: { url: `data:${block.mimeType};base64,${block.data}` } });
					}
					out.push({ role: "user", content: parts });
				}
			}
		} else if (message.role === "assistant") {
			const text = blocksToText(message.content);
			const toolCalls: OpenAiToolCall[] = [];
			for (const block of message.content) {
				if (block.type === "tool_call") {
					toolCalls.push({
						id: block.callId,
						type: "function",
						function: { name: block.name, arguments: JSON.stringify(block.args ?? {}) },
					});
				}
			}
			out.push({
				role: "assistant",
				content: text || (toolCalls.length > 0 ? null : ""),
				...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
			});
		} else if (message.role === "tool_result") {
			out.push({ role: "tool", tool_call_id: message.callId, content: blocksToText(message.content) });
		}
	}
	return out;
}

function toModelInfo(m: MagpieModel): ModelInfo {
	return {
		provider: m.provider,
		id: m.id,
		name: m.name,
		contextWindow: m.contextWindow,
		maxTokens: m.maxTokens,
		reasoning: m.reasoning,
	};
}

function mapFinishReason(reason: unknown): StopReason {
	if (reason === "tool_calls" || reason === "function_call") return "tool_use";
	if (reason === "length") return "length";
	return "stop";
}

function errorMessage(status: number, body: string): string {
	const text = body.trim();
	if (!text) return `magpie gateway returned HTTP ${status}`;
	try {
		const parsed = JSON.parse(text) as { error?: { message?: string } | string; message?: string };
		const msg =
			(typeof parsed.error === "string" ? parsed.error : parsed.error?.message) || parsed.message || text;
		return `magpie gateway ${status}: ${msg}`;
	} catch {
		return `magpie gateway ${status}: ${text.slice(0, 500)}`;
	}
}

const OVERFLOW_PATTERN =
	/context[ _-]?length|context window|maximum context|too many tokens|prompt is too long|exceeds? (?:the )?(?:model'?s? )?context|input is too long/i;

/**
 * ModelTransport backed by the magpie local gateway (OpenAI Chat Completions compatible).
 * This is the only place in the app that speaks to a model provider — no SDK, no pi-ai.
 */
export class MagpieTransport implements ModelTransport {
	private models: MagpieModel[] = [];

	constructor(
		private readonly gateway: GatewayProvider,
		private readonly clientKey: string = MAGPIE_CLIENT_KEY,
	) {}

	async listModels(): Promise<readonly ModelInfo[]> {
		const info = await this.gateway();
		this.models = info.models;
		return info.models.map(toModelInfo);
	}

	getModelInfo(ref: ModelRef): ModelInfo | undefined {
		const found = this.models.find((m) => m.id === ref.id);
		return found ? toModelInfo(found) : undefined;
	}

	/** Published per-token prices for a model id, as last seen in the gateway `/v1/models` catalog. */
	private pricingFor(modelId: string): MagpieModelPricing | undefined {
		if (!modelId) return undefined;
		return this.models.find((m) => m.id === modelId)?.pricing;
	}

	validateToolArgs(_tool: ToolSchema, _callId: string, args: Record<string, unknown>): Record<string, unknown> {
		if (!args || typeof args !== "object" || Array.isArray(args)) {
			throw new Error("Tool arguments must be a JSON object");
		}
		return args;
	}

	isContextOverflow(message: CoreAssistantMessage): boolean {
		if (message.stopReason !== "error" || !message.errorMessage) return false;
		return OVERFLOW_PATTERN.test(message.errorMessage);
	}

	async *stream(req: StreamTurnRequest): AsyncIterable<StreamChunk> {
		let info: MagpieGatewayInfo;
		try {
			info = await this.gateway();
		} catch (error) {
			yield { type: "done", message: this.failed(describeError(error)) };
			return;
		}
		this.models = info.models;

		const body: Record<string, unknown> = {
			model: req.model.id,
			messages: toOpenAiMessages(req.systemPrompt, req.messages),
			stream: true,
			stream_options: { include_usage: true },
		};
		if (req.tools.length > 0) {
			body.tools = req.tools.map((t) => ({
				type: "function",
				function: { name: t.name, description: t.description, parameters: t.parameters },
			}));
			body.tool_choice = "auto";
		}
		const modelInfo = info.models.find((m) => m.id === req.model.id);
		if (req.thinkingLevel && req.thinkingLevel !== "off" && modelInfo?.reasoning) {
			body.reasoning_effort = req.thinkingLevel;
		}

		let res: Response;
		try {
			res = await fetch(`${info.baseUrl}/v1/chat/completions`, {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Authorization: `Bearer ${this.clientKey}`,
					"User-Agent": "App/0.1",
					...(req.sessionId ? { "X-Magpie-Session": req.sessionId } : {}),
				},
				body: JSON.stringify(body),
				signal: req.signal,
			});
		} catch (error) {
			const aborted = req.signal.aborted;
			yield {
				type: "done",
				message: this.failed(aborted ? "Aborted" : `Cannot reach magpie gateway at ${info.baseUrl}: ${describeError(error)}`, aborted ? "aborted" : "error"),
			};
			return;
		}

		if (!res.ok || !res.body) {
			const text = await res.text().catch(() => "");
			yield { type: "done", message: this.failed(errorMessage(res.status, text)) };
			return;
		}

		let text = "";
		let thinking = "";
		let finishReason: unknown = null;
		let usage: TokenUsage | undefined;
		/** Model the gateway actually ran (may differ from the requested alias) — used to look up prices. */
		let responseModel: string | undefined;
		const toolCalls = new Map<number, { id: string; name: string; args: string }>();
		let sawAny = false;

		const decoder = new TextDecoder();
		let buffer = "";
		const stream = res.body as unknown as AsyncIterable<Uint8Array>;
		try {
			for await (const chunk of stream) {
				buffer += decoder.decode(chunk, { stream: true });
				let boundary: number;
				while ((boundary = buffer.indexOf("\n")) >= 0) {
					const line = buffer.slice(0, boundary).replace(/\r$/, "");
					buffer = buffer.slice(boundary + 1);
					if (!line.startsWith("data:")) continue;
					const data = line.slice(5).trim();
					if (!data) continue;
					if (data === "[DONE]") continue;
					let parsed: any;
					try {
						parsed = JSON.parse(data);
					} catch {
						continue;
					}
					if (parsed.error) {
						const msg = typeof parsed.error === "string" ? parsed.error : parsed.error?.message || JSON.stringify(parsed.error);
						yield { type: "done", message: this.failed(`magpie gateway error: ${msg}`, "error", { text, thinking, toolCalls, stopReason: "error" }) };
						return;
					}
					if (typeof parsed.model === "string" && parsed.model) responseModel = parsed.model;
					if (parsed.usage) {
						const promptTokens = Number(parsed.usage.prompt_tokens ?? 0);
						const cachedTokens = Number(parsed.usage.prompt_tokens_details?.cached_tokens ?? 0);
						// OpenAI-compatible prompt_tokens already includes cached tokens; keep input and cacheRead disjoint
						// because consumers sum input + cacheRead + cacheWrite for context usage.
						const input = Math.max(0, promptTokens - cachedTokens);
						const output = Number(parsed.usage.completion_tokens ?? 0);
						// The gateway reports tokens only, never money — cost comes from the model's published prices.
						// `usage.costTotal` is what meter / transcript stats / the analysis dialog read.
						const costTotal = computeStepCost({ input, output, cacheRead: cachedTokens, cacheWrite: 0 }, this.pricingFor(responseModel ?? req.model.id));
						usage = {
							input,
							output,
							cacheRead: cachedTokens,
							cacheWrite: 0,
							totalTokens: Number(parsed.usage.total_tokens ?? 0),
							...(costTotal !== undefined ? { costTotal } : {}),
						};
					}
					const choice = parsed.choices?.[0];
					if (!choice) continue;
					const delta = choice.delta ?? {};
					if (typeof delta.content === "string" && delta.content.length > 0) {
						sawAny = true;
						text += delta.content;
						yield { type: "text_delta", delta: delta.content };
					}
					const reasoningDelta = typeof delta.reasoning_content === "string" ? delta.reasoning_content : typeof delta.reasoning === "string" ? delta.reasoning : "";
					if (reasoningDelta) {
						sawAny = true;
						thinking += reasoningDelta;
						yield { type: "thinking_delta", delta: reasoningDelta };
					}
					if (Array.isArray(delta.tool_calls)) {
						for (const tc of delta.tool_calls) {
							const index = typeof tc.index === "number" ? tc.index : 0;
							let current = toolCalls.get(index);
							if (!current) {
								current = {
									id: typeof tc.id === "string" && tc.id ? tc.id : `call_${index}_${Date.now()}`,
									name: typeof tc.function?.name === "string" ? tc.function.name : "",
									args: "",
								};
								toolCalls.set(index, current);
							}
							if (typeof tc.id === "string" && tc.id) current.id = tc.id;
							if (typeof tc.function?.name === "string" && tc.function.name) current.name = tc.function.name;
							const argDelta = typeof tc.function?.arguments === "string" ? tc.function.arguments : "";
							if (argDelta) {
								sawAny = true;
								current.args += argDelta;
								yield { type: "tool_call_delta", callId: current.id, name: current.name, delta: argDelta };
							}
						}
					}
					if (choice.finish_reason) finishReason = choice.finish_reason;
				}
			}
		} catch (error) {
			if (req.signal.aborted) {
				yield { type: "done", message: this.buildMessage({ text, thinking, toolCalls, stopReason: "aborted", errorMessage: "Aborted", usage, finishReason }) };
				return;
			}
			yield { type: "done", message: this.failed(`Model stream interrupted: ${describeError(error)}`, "error", { text, thinking, toolCalls, stopReason: "error", usage }) };
			return;
		}

		let stopReason = mapFinishReason(finishReason);
		if (stopReason === "stop" && toolCalls.size > 0) stopReason = "tool_use";
		if (req.signal.aborted) stopReason = "aborted";
		if (!sawAny && stopReason === "stop") {
			yield { type: "done", message: this.failed("The model returned an empty response", "error", { text, thinking, toolCalls, stopReason: "error", usage }) };
			return;
		}
		yield { type: "done", message: this.buildMessage({ text, thinking, toolCalls, stopReason, usage, finishReason }) };
	}

	private buildMessage(input: {
		text: string;
		thinking: string;
		toolCalls: Map<number, { id: string; name: string; args: string }>;
		stopReason: StopReason;
		errorMessage?: string;
		usage?: TokenUsage;
		finishReason?: unknown;
	}): CoreAssistantMessage {
		const content: CoreContentBlock[] = [];
		if (input.thinking) content.push({ type: "thinking", thinking: input.thinking });
		if (input.text) content.push({ type: "text", text: input.text });
		for (const [, tc] of [...input.toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
			if (!tc.name) continue;
			let args: Record<string, unknown> = {};
			try {
				const parsed = tc.args.trim() ? JSON.parse(tc.args) : {};
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) args = parsed as Record<string, unknown>;
			} catch {
				args = {};
			}
			content.push({ type: "tool_call", callId: tc.id, name: tc.name, args });
		}
		return {
			role: "assistant",
			content,
			stopReason: input.stopReason,
			...(input.errorMessage ? { errorMessage: input.errorMessage } : {}),
			...(input.usage ? { usage: input.usage } : {}),
			timestamp: Date.now(),
		};
	}

	private failed(
		message: string,
		stopReason: "error" | "aborted" = "error",
		partial?: { text: string; thinking: string; toolCalls: Map<number, { id: string; name: string; args: string }>; stopReason: StopReason; usage?: TokenUsage },
	): CoreAssistantMessage {
		const content: CoreContentBlock[] = [];
		if (partial?.thinking) content.push({ type: "thinking", thinking: partial.thinking });
		if (partial?.text) content.push({ type: "text", text: partial.text });
		return {
			role: "assistant",
			content,
			stopReason,
			errorMessage: message,
			...(partial?.usage ? { usage: partial.usage } : {}),
			timestamp: Date.now(),
		};
	}
}
