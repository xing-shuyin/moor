import type { AutoLayerNode, AutoModelLayerNode } from "@app/protocol";
import { describeError } from "../../../infra/errors.js";

/** Baseline v1 layer node executor: model / skip only (composition operators are deferred to Phase 3). */

export const SKIP: unique symbol = Symbol("auto.layer.skip");
export type Skip = typeof SKIP;

export interface TokenUsage {
	input: number;
	output: number;
}

export interface ModelRunResult {
	ok: boolean;
	value?: unknown;
	kind?: "failed" | "invalid" | "aborted" | "budget";
	error?: string;
	model?: string;
	sessionId?: string;
	tokens?: TokenUsage;
}

export class LayerNodeError extends Error {
	constructor(
		message: string,
		readonly info: { status: "failed" | "invalid" | "aborted" | "budget"; sessionId?: string; tokens?: TokenUsage; model?: string } = { status: "failed" },
	) {
		super(message);
		this.name = "LayerNodeError";
	}
}

export class LayerAbortError extends Error {
	constructor(
		readonly kind: "aborted" | "budget",
		message: string,
	) {
		super(message);
		this.name = "LayerAbortError";
	}
}

export interface TraceStart {
	path: string;
	parentPath: string | null;
	depth: number;
	slot: string;
	contract: string;
	kind: string;
	label?: string;
	model?: string | null;
	meta?: Record<string, unknown>;
}

export interface TraceEnd {
	status: "done" | "failed" | "aborted" | "skipped";
	output?: unknown;
	error?: string;
	tokens?: TokenUsage;
	sessionId?: string;
	model?: string | null;
	fallbackReason?: string;
	meta?: Record<string, unknown>;
}

export interface TraceObserver {
	start(rec: TraceStart): void;
	end(path: string, patch: TraceEnd): void;
}

export interface NodeRunEnv {
	slot: string;
	contract: string;
	signal?: AbortSignal;
	observer?: TraceObserver;
	rootMeta?: Record<string, unknown>;
	runModel(args: {
		node: AutoModelLayerNode;
		contract: string;
		slot: string;
		input: unknown;
		path: string;
	}): Promise<ModelRunResult>;
}

/**
 * Execute one slot's fixed node. A model leaf delegates the session call to `env.runModel`; `skip` returns
 * the SKIP sentinel. Input is passed through unchanged; there are no composite/child nodes in the baseline.
 */
export async function runNode(spec: AutoLayerNode, input: unknown, env: NodeRunEnv, path: string, parentPath: string | null = null, depth = 0): Promise<unknown> {
	const label = spec.kind === "model" ? "模型" : spec.kind === "skip" ? "跳过" : `宿主实现（${spec.impl}）`;
	env.observer?.start({
		path,
		parentPath,
		depth,
		slot: env.slot,
		contract: env.contract,
		kind: spec.kind,
		label,
		...(spec.kind === "model" ? { model: spec.model ?? null } : {}),
		...(depth === 0 && env.rootMeta ? { meta: env.rootMeta } : {}),
	});
	try {
		if (spec.kind === "skip") {
			env.observer?.end(path, { status: "skipped" });
			return SKIP;
		}
		if (spec.kind === "model") {
			const result = await env.runModel({ node: spec, contract: env.contract, slot: env.slot, input, path });
			if (result.ok) {
				env.observer?.end(path, {
					status: "done",
					output: result.value,
					...(result.model ? { model: result.model } : {}),
					...(result.sessionId ? { sessionId: result.sessionId } : {}),
					...(result.tokens ? { tokens: result.tokens } : {}),
				});
				return result.value;
			}
			if (result.kind === "aborted" || result.kind === "budget") throw new LayerAbortError(result.kind, result.error ?? "已中止");
			throw new LayerNodeError(result.error ?? "模型输出不合格", {
				status: result.kind === "invalid" ? "invalid" : "failed",
				...(result.sessionId ? { sessionId: result.sessionId } : {}),
				...(result.tokens ? { tokens: result.tokens } : {}),
				...(result.model ? { model: result.model } : {}),
			});
		}
		throw new LayerNodeError(`首期层运行时只执行 model / skip 节点（收到 ${spec.kind}）`);
	} catch (error) {
		if (error instanceof LayerAbortError) {
			env.observer?.end(path, { status: "aborted", error: error.message, meta: { reason: error.kind } });
		} else {
			env.observer?.end(path, {
				status: "failed",
				error: describeError(error),
				...(error instanceof LayerNodeError && error.info.sessionId ? { sessionId: error.info.sessionId } : {}),
				...(error instanceof LayerNodeError && error.info.tokens ? { tokens: error.info.tokens } : {}),
			});
		}
		throw error;
	}
}
