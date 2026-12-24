import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import { textResult, type ToolExecContext, type ToolResult } from "../runtime/tool-registry.js";

export type TodoStatus = "pending" | "in_progress" | "completed";
export type TodoPriority = "high" | "medium" | "low";

export interface TodoDraftItem {
	readonly id?: string;
	readonly content: string;
	readonly status?: TodoStatus;
	readonly priority?: TodoPriority;
}

export interface TodoWriteOptions {
	/** Host stores the normalized list and returns the tool result. */
	readonly apply: (todos: readonly TodoDraftItem[], ctx: ToolExecContext) => Promise<ToolResult>;
}

const MAX_TODOS = 60;

/** `todo_write` 工具：用一份清单整体替换当前对话的任务列表（待办 / 进行中 / 已完成）。 */
export function createTodoToolPlugin(options: TodoWriteOptions): PluginDef {
	return {
		id: "plugin-todo-tool",
		description: "Update the conversation's task checklist (todo_write)",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "todo_write",
					capabilities: [],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.todo_write,
					promptGuideline:
						"For multi-step tasks keep the plan in `todo_write`: start with the full checklist, then call todo_write again with the full updated list as soon as an item starts or finishes (at most one item in_progress, mark items completed only when actually done and verified). If the work diverges from the list, rewrite it; clear the list with an empty array when the task is finished or abandoned. Keep items short and concrete, and do not keep working for many steps on a stale checklist.",
					parameters: {
						type: "object",
						properties: {
							todos: {
								type: "array",
								items: {
									type: "object",
									properties: {
										id: { type: "string" },
										content: { type: "string" },
										status: { type: "string", enum: ["pending", "in_progress", "completed"] },
										priority: { type: "string", enum: ["high", "medium", "low"] },
									},
									required: ["content"],
								},
							},
						},
						required: ["todos"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						if (!Array.isArray(args.todos)) return textResult("todo_write requires a `todos` array.", true);
						const todos: TodoDraftItem[] = [];
						for (const raw of args.todos.slice(0, MAX_TODOS)) {
							const item = (raw ?? {}) as Record<string, unknown>;
							const content = String(item.content ?? "").trim();
							if (!content) continue;
							const status =
								item.status === "in_progress" || item.status === "completed" || item.status === "pending"
									? item.status
									: "pending";
							const priority =
								item.priority === "high" || item.priority === "medium" || item.priority === "low" ? item.priority : undefined;
							todos.push({
								...(typeof item.id === "string" && item.id.trim() ? { id: item.id.trim() } : {}),
								content: content.slice(0, 500),
								status,
								...(priority ? { priority } : {}),
							});
						}
						return options.apply(todos, execCtx);
					},
				}),
			);
		},
	};
}
