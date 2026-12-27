import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import { textResult, type ToolExecContext, type ToolResult } from "../runtime/tool-registry.js";

export interface SubagentSpawnInput {
	readonly title?: string;
	readonly task: string;
	readonly readOnly?: boolean;
	readonly background?: boolean;
	readonly model?: string;
	readonly maxSteps?: number;
}

export interface SubagentToolsOptions {
	/** Spawn a subagent. The host owns session lifetime, persistence, depth checks and concurrency limits. */
	readonly spawn: (input: SubagentSpawnInput, ctx: ToolExecContext) => Promise<ToolResult>;
	readonly cancel: (sessionId: string, ctx: ToolExecContext) => Promise<ToolResult>;
	readonly list: (filter: { status?: "running" | "done" | "all" }, ctx: ToolExecContext) => Promise<ToolResult>;
	readonly wait: (sessionId: string, timeoutMs: number, ctx: ToolExecContext) => Promise<ToolResult>;
}

const roundTrip = (value: unknown): Record<string, unknown> =>
	JSON.parse(JSON.stringify(value)) as Record<string, unknown>;

/**
 * 子代理工具插件（`spawn_subagent` / `cancel_subagent` / `list_subagents` / `wait_subagent`）：
 * 引擎只提供工具契约与参数归一化；子会话的宿主管理、持久化、模型解析、深度限制全部由宿主回调实现
 * （这样后台子代理不会被回合级 PluginHost 销毁，也不会破坏端口闭合）。
 */
export function createSubagentToolsPlugin(options: SubagentToolsOptions): PluginDef {
	return {
		id: "plugin-subagent-tools",
		description: "Subagent orchestration tools backed by a host-managed SubagentManager",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");

			ctx.effect(
				tools.register({
					name: "spawn_subagent",
					capabilities: ["spawn"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.spawn_subagent,
					promptGuideline:
						"Use `spawn_subagent` for context-isolated subtasks, parallel exploration, or when a cheaper/different model fits. Subagents do NOT see this conversation's history — put every needed detail in `task` and make the expected output explicit. Use `readOnly:true` for research/review. For parallel work, send multiple `spawn_subagent` calls with `background:true` in the same step; foreground spawns run one at a time. Pass `model` to override the model (use `tool_search` to activate `list_models` first if you need available ids); omit it to inherit the current model. To check on or cancel background subagents, activate `list_subagents` / `wait_subagent` / `cancel_subagent` via `tool_search`.",
					parameters: {
						type: "object",
						properties: {
							title: { type: "string", description: "Short display title for the subagent card." },
							task: { type: "string", description: "Complete, self-contained task description and expected output." },
							readOnly: { type: "boolean", description: "Only read-only tools (research mode)." },
							background: {
								type: "boolean",
								description: "Return immediately and report completion later (enables parallel fan-out).",
							},
							model: { type: "string", description: "Optional model id override (from list_models)." },
							maxSteps: { type: "number", minimum: 1, maximum: 10000, description: "Optional hard step limit, 1-10000 (default: unlimited unless configured in settings)." },
						},
						required: ["task"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const task = String(args.task ?? "").trim();
						if (!task) return textResult("spawn_subagent requires a non-empty task.", true);
						return options.spawn(
							{
								...(typeof args.title === "string" && args.title.trim() ? { title: args.title.trim() } : {}),
								task,
								readOnly: args.readOnly === true,
								background: args.background === true,
								...(typeof args.model === "string" && args.model.trim() ? { model: args.model.trim() } : {}),
								...(typeof args.maxSteps === "number" && Number.isFinite(args.maxSteps)
									? { maxSteps: Math.max(1, Math.min(10000, Math.floor(args.maxSteps))) }
									: {}),
							},
							execCtx,
						);
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "cancel_subagent",
					capabilities: ["spawn"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.cancel_subagent,
					defaultExposure: "deferred",
					parameters: {
						type: "object",
						properties: { sessionId: { type: "string" } },
						required: ["sessionId"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const sessionId = String(args.sessionId ?? "").trim();
						if (!sessionId) return textResult("cancel_subagent requires a sessionId.", true);
						return options.cancel(sessionId, execCtx);
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "list_subagents",
					capabilities: [],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.list_subagents,
					defaultExposure: "deferred",
					parameters: {
						type: "object",
						properties: { status: { type: "string", enum: ["running", "done", "all"] } },
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const status = args.status === "running" || args.status === "done" || args.status === "all" ? args.status : "all";
						return options.list({ status }, execCtx);
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "wait_subagent",
					capabilities: [],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.wait_subagent,
					defaultExposure: "deferred",
					parameters: {
						type: "object",
						properties: {
							sessionId: { type: "string" },
							timeoutMs: { type: "number", description: "Max wait in ms (default 120000, max 600000)." },
						},
						required: ["sessionId"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const sessionId = String(args.sessionId ?? "").trim();
						if (!sessionId) return textResult("wait_subagent requires a sessionId.", true);
						const raw = typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs) ? args.timeoutMs : 120_000;
						const timeoutMs = Math.max(100, Math.min(600_000, Math.floor(raw)));
						return options.wait(sessionId, timeoutMs, execCtx);
					},
				}),
			);
		},
	};
}

export { roundTrip };
