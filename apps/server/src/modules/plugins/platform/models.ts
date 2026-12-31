import { randomUUID } from "node:crypto";
import type { CoreMessage, ModelRef } from "@app/engine";
import { MagpieTransport } from "../../chat/magpie-transport.js";
import type { MagpieService } from "../../magpie/service.js";
import type { ModelCompleteOptions, ModelCompleteResult } from "@app/plugin-sdk";

/**
 * 正式模型直接调用 API（权限 `models`）：
 * 直接走 magpie 网关 `MagpieTransport`（插件无需自己的模型 Key，不创建会话或转录），
 * 支持纯文本、`jsonSchema` 结构化抽取与流式 delta 回调。
 */
export class ModelDirectService {
	private readonly transport: MagpieTransport;

	constructor(private readonly magpie: MagpieService) {
		this.transport = new MagpieTransport(async () => magpie.ensureReady());
	}

	async list(): Promise<Array<{ id: string; provider?: string; name?: string; contextWindow?: number; reasoning?: boolean }>> {
		const info = await this.magpie.ensureReady();
		return info.models.map((m) => ({
			id: m.id,
			...(m.provider ? { provider: m.provider } : {}),
			...(m.name ? { name: m.name } : {}),
			...(m.contextWindow ? { contextWindow: m.contextWindow } : {}),
			...(m.reasoning !== undefined ? { reasoning: m.reasoning } : {}),
		}));
	}

	async complete(opts: ModelCompleteOptions): Promise<ModelCompleteResult> {
		return this.run(opts, undefined);
	}

	async completeJson<T = unknown>(opts: ModelCompleteOptions & { schema?: { [k: string]: unknown } }): Promise<T> {
		const res = await this.run({ ...opts, ...(opts.schema ? { jsonSchema: opts.schema } : {}) }, undefined);
		if (res.json !== undefined) return res.json as T;
		const parsed = extractJson(res.text);
		if (parsed === undefined) throw new Error(`Model did not return valid JSON: ${res.text.slice(0, 300)}`);
		return parsed as T;
	}

	async stream(opts: ModelCompleteOptions, onDelta: (delta: string) => void): Promise<ModelCompleteResult> {
		return this.run(opts, onDelta);
	}

	private async run(opts: ModelCompleteOptions, onDelta?: (delta: string) => void): Promise<ModelCompleteResult> {
		const info = await this.magpie.ensureReady();
		const modelId = opts.model || opts.model === "" ? opts.model! : this.resolveDefaultModel(opts, info.models.map((m) => m.id));
		const schemaPrompt = opts.jsonSchema
			? `\n\nYou MUST respond with ONLY a valid JSON value conforming to this JSON Schema (no markdown fences, no commentary):\n${JSON.stringify(opts.jsonSchema)}`
			: opts.jsonSchema === undefined ? "" : "";
		const systemPrompt = `${opts.system ?? "You are a helpful assistant."}${schemaPrompt}`;
		const messages: CoreMessage[] = [];
		for (const m of opts.messages ?? []) {
			if (m.role === "system") continue;
			messages.push({ role: m.role === "assistant" ? "assistant" : "user", content: m.content, timestamp: Date.now() } as CoreMessage);
		}
		if (opts.prompt !== undefined) messages.push({ role: "user", content: opts.prompt, timestamp: Date.now() });
		if (messages.length === 0) messages.push({ role: "user", content: "", timestamp: Date.now() });

		const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 120_000;
		const controller = new AbortController();
		const onAbort = () => controller.abort(opts.signal?.reason);
		if (opts.signal) {
			if (opts.signal.aborted) controller.abort(opts.signal.reason);
			else opts.signal.addEventListener("abort", onAbort, { once: true });
		}
		const timer = setTimeout(() => controller.abort(new Error(`Model complete timed out after ${timeoutMs}ms`)), timeoutMs);
		timer.unref?.();

		let text = "";
		let finalUsage: { input?: number; output?: number; total?: number } | undefined;
		let stopReason = "stop";
		let errorMsg: string | undefined;
		let responseModel: string | undefined;
		try {
			const req = {
				model: { provider: "magpie", id: modelId } as ModelRef,
				systemPrompt,
				messages,
				tools: [],
				...(opts.thinkingLevel ? { thinkingLevel: opts.thinkingLevel } : {}),
				signal: controller.signal,
				sessionId: `plugin-model-${randomUUID().slice(0, 8)}`,
			};
			for await (const chunk of this.transport.stream(req)) {
				if (chunk.type === "text_delta") {
					text += chunk.delta;
					onDelta?.(chunk.delta);
				} else if (chunk.type === "done") {
					const m = chunk.message;
					stopReason = m.stopReason;
					if (m.errorMessage) errorMsg = m.errorMessage;
					if (!text) {
						for (const b of m.content ?? []) if (b.type === "text") text += b.text;
					}
					if (m.usage) {
						const u = m.usage as unknown as { input?: number; output?: number; totalTokens?: number; inputTokens?: number; outputTokens?: number };
						const input = u.input ?? u.inputTokens;
						const output = u.output ?? u.outputTokens;
						const total = u.totalTokens ?? ((input ?? 0) + (output ?? 0));
						finalUsage = { ...(input !== undefined ? { input } : {}), ...(output !== undefined ? { output } : {}), total };
					}
				}
			}
		} finally {
			clearTimeout(timer);
			opts.signal?.removeEventListener("abort", onAbort);
		}
		void responseModel;
		if (errorMsg && !text) throw new Error(errorMsg);
		const out: ModelCompleteResult = { text, model: modelId, stopReason, ...(finalUsage ? { usage: finalUsage } : {}) };
		if (opts.jsonSchema) {
			const parsed = extractJson(text);
			if (parsed === undefined) throw new Error(`Model output is not valid JSON: ${text.slice(0, 300)}`);
			return { ...out, json: parsed };
		}
		return out;
	}

	private resolveDefaultModel(_opts: ModelCompleteOptions, ids: string[]): string {
		if (ids.length === 0) throw new Error("No models available from magpie gateway");
		return ids[0]!;
	}
}

export function extractJson(text: string): unknown {
	const trimmed = text.trim();
	const candidates = [trimmed];
	const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fence?.[1]) candidates.unshift(fence[1].trim());
	const firstObj = trimmed.indexOf("{");
	const lastObj = trimmed.lastIndexOf("}");
	if (firstObj >= 0 && lastObj > firstObj) candidates.push(trimmed.slice(firstObj, lastObj + 1));
	const firstArr = trimmed.indexOf("[");
	const lastArr = trimmed.lastIndexOf("]");
	if (firstArr >= 0 && lastArr > firstArr) candidates.push(trimmed.slice(firstArr, lastArr + 1));
	for (const c of candidates) {
		try { return JSON.parse(c); } catch { /* try next */ }
	}
	return undefined;
}
