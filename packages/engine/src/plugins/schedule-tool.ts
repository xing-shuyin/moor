import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import { textResult, type ToolExecContext, type ToolResult } from "../runtime/tool-registry.js";

export type ScheduleAction = "list" | "create" | "update" | "delete" | "run";

export interface ScheduleToolInput {
	readonly action: ScheduleAction;
	readonly id?: string;
	readonly name?: string;
	readonly cron?: string;
	readonly timezone?: string;
	readonly prompt?: string;
	readonly workspaceId?: string;
	readonly model?: string;
	readonly reuseConversation?: boolean;
	readonly enabled?: boolean;
}

export interface ScheduleToolOptions {
	readonly manage: (input: ScheduleToolInput, ctx: ToolExecContext) => Promise<ToolResult>;
}

/** `schedule_task` 工具：让代理查看/创建/修改/删除/立即运行定时任务（宿主 `SchedulesService` 实现）。 */
export function createScheduleToolPlugin(options: ScheduleToolOptions): PluginDef {
	return {
		id: "plugin-schedule-tool",
		description: "Scheduled task management tool (schedule_task)",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "schedule_task",
					capabilities: ["spawn"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.schedule_task,
					defaultExposure: "deferred",
					promptGuideline:
						"Use `schedule_task` only when the user explicitly asks for a recurring/scheduled job (or to inspect or change existing scheduled tasks). `cron` is a standard 5-field cron expression (minute hour day month weekday); `prompt` is what the scheduled conversation will be asked to do. By default every run creates a new conversation titled `[定时] <name>`; set `reuseConversation: true` (create / update) to keep appending runs to the same conversation.",
					parameters: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["list", "create", "update", "delete", "run"] },
							id: { type: "string", description: "Schedule id (update / delete / run)." },
							name: { type: "string" },
							cron: { type: "string", description: "5-field cron expression, e.g. `0 9 * * 1-5`." },
							timezone: { type: "string", description: "Optional IANA timezone, e.g. Asia/Shanghai." },
							prompt: { type: "string", description: "Prompt for each run (create / update)." },
							workspaceId: { type: "string", description: "Workspace id; defaults to this conversation's workspace." },
							model: { type: "string", description: "Optional model id override." },
							reuseConversation: {
								type: "boolean",
								description: "Reuse one persistent conversation across runs instead of starting a new conversation each time (default false).",
							},
							enabled: { type: "boolean" },
						},
						required: ["action"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const action = String(args.action ?? "");
						if (action !== "list" && action !== "create" && action !== "update" && action !== "delete" && action !== "run") {
							return textResult(`Unknown schedule_task action "${action}". Use list, create, update, delete or run.`, true);
						}
						const input: ScheduleToolInput = {
							action,
							...(typeof args.id === "string" && args.id.trim() ? { id: args.id.trim() } : {}),
							...(typeof args.name === "string" && args.name.trim() ? { name: args.name.trim() } : {}),
							...(typeof args.cron === "string" && args.cron.trim() ? { cron: args.cron.trim() } : {}),
							...(typeof args.timezone === "string" && args.timezone.trim() ? { timezone: args.timezone.trim() } : {}),
							...(typeof args.prompt === "string" && args.prompt.trim() ? { prompt: args.prompt.trim() } : {}),
							...(typeof args.workspaceId === "string" && args.workspaceId.trim() ? { workspaceId: args.workspaceId.trim() } : {}),
							...(typeof args.model === "string" && args.model.trim() ? { model: args.model.trim() } : {}),
							...(typeof args.reuseConversation === "boolean" ? { reuseConversation: args.reuseConversation } : {}),
							...(typeof args.enabled === "boolean" ? { enabled: args.enabled } : {}),
						};
						return options.manage(input, execCtx);
					},
				}),
			);
		},
	};
}
