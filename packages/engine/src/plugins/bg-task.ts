import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import { textResult, type ToolExecContext, type ToolResult } from "../runtime/tool-registry.js";

export interface BgTaskStartInput {
	readonly command: string;
	readonly name?: string;
	readonly cwd?: string;
}

export interface BgTaskOptions {
	readonly start: (input: BgTaskStartInput, ctx: ToolExecContext) => Promise<ToolResult>;
	readonly list: (ctx: ToolExecContext) => Promise<ToolResult>;
	readonly output: (input: { taskId: string; lines: number }, ctx: ToolExecContext) => Promise<ToolResult>;
	readonly stop: (input: { taskId: string }, ctx: ToolExecContext) => Promise<ToolResult>;
}

/** `bg_task` 工具：跨回合存活的后台进程（本地子进程 / SSH 远端 nohup 进程）。 */
export function createBgTaskPlugin(options: BgTaskOptions): PluginDef {
	return {
		id: "plugin-bg-task",
		description: "Background process manager tool (bg_task)",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "bg_task",
					capabilities: ["exec"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.bg_task,
					promptGuideline:
						"Use `bg_task` (action:start) for long-running commands such as dev servers, watchers or builds that must keep running after the turn ends; `bash` is synchronous and blocking. Read logs with action:output and stop with action:stop when done.",
					parameters: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["start", "list", "output", "stop"] },
							command: { type: "string", description: "Shell command (required for action:start)." },
							name: { type: "string", description: "Optional short label." },
							cwd: { type: "string", description: "Optional working directory relative to the workspace root." },
							taskId: { type: "string", description: "Task id (required for action:output / stop)." },
							lines: { type: "number", description: "Number of trailing output lines for action:output (default 80)." },
						},
						required: ["action"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const action = String(args.action ?? "");
						if (action === "list") return options.list(execCtx);
						const taskId = String(args.taskId ?? "").trim();
						if (action === "output") {
							if (!taskId) return textResult("bg_task action:output requires taskId.", true);
							const raw = typeof args.lines === "number" && Number.isFinite(args.lines) ? args.lines : 80;
							return options.output({ taskId, lines: Math.max(1, Math.min(500, Math.floor(raw))) }, execCtx);
						}
						if (action === "stop") {
							if (!taskId) return textResult("bg_task action:stop requires taskId.", true);
							return options.stop({ taskId }, execCtx);
						}
						if (action === "start") {
							const command = String(args.command ?? "").trim();
							if (!command) return textResult("bg_task action:start requires a non-empty command.", true);
							return options.start(
								{
									command,
									...(typeof args.name === "string" && args.name.trim() ? { name: args.name.trim().slice(0, 80) } : {}),
									...(typeof args.cwd === "string" && args.cwd.trim() ? { cwd: args.cwd.trim() } : {}),
								},
								execCtx,
							);
						}
						return textResult(`Unknown bg_task action "${action}". Use start, list, output or stop.`, true);
					},
				}),
			);
		},
	};
}
