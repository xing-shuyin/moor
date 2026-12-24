import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import { textResult, type ToolDef } from "../runtime/tool-registry.js";

export interface ToolSearchPluginOptions {
	/** 当模型通过 `tool_search` 找到并请求激活 `deferred` 工具时回调宿主/会话，将工具名加入活跃集。 */
	readonly onPromote?: (sessionId: string, names: readonly string[]) => void;
	/** 判断哪些工具属于「按需加载」；默认看工具自身声明的 `defaultExposure === "deferred"`。宿主可按用户设置覆盖。 */
	readonly isDeferred?: (tool: ToolDef) => boolean;
	/** 覆盖工具准则文案（宿主按当前实际按需工具列表动态生成）。 */
	readonly guideline?: string;
}

const defaultIsDeferred = (tool: ToolDef): boolean => (tool.defaultExposure ?? "direct") === "deferred";

/**
 * 按需工具发现插件（`tool_search`）：
 * - 检索 `ToolRegistry` 中 `defaultExposure === "deferred"` 的工具；
 * - 命中后通过 `onPromote` 动态提升到当前会话的活跃工具集，下一轮模型即可直接调用。
 */
export function createToolSearchPlugin(options: ToolSearchPluginOptions = {}): PluginDef {
	return {
		id: "plugin-tool-search",
		description: "Discover and dynamically activate deferred tools",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");

			ctx.effect(
				tools.register({
					name: "tool_search",
					capabilities: [],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.tool_search,
					promptGuideline:
						options.guideline ??
						"Some secondary tools are not loaded by default to save context (for example: list_models, cancel_subagent, list_subagents, wait_subagent, read_conversation, start_conversation, schedule_task, memory). When a task needs one of them, call `tool_search` with a keyword (e.g. \"schedule\", \"memory\", \"subagent wait\", \"model\") or an empty query to activate all of them, then call the activated tool on the next step. Always check this before telling the user a capability is unavailable.",
					parameters: {
						type: "object",
						properties: {
							query: { type: "string" },
							activate: { type: "boolean" },
						},
						required: ["query"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const query = String(args.query ?? "")
							.trim()
							.toLowerCase();
						const activate = args.activate !== false;

						const isDeferred = options.isDeferred ?? defaultIsDeferred;
						const deferred = tools.listAll().filter(isDeferred);
						const matches = query
							? deferred.filter(
									(t) =>
										t.name.toLowerCase().includes(query) ||
										t.description.toLowerCase().includes(query) ||
										(t.namespace?.toLowerCase().includes(query) ?? false),
								)
							: deferred;

						if (matches.length === 0) {
							return textResult(`No deferred tools matched "${query}".`);
						}

						const names = matches.map((t) => t.name);
						if (activate && options.onPromote) {
							options.onPromote(execCtx.sessionId, names);
						}

						const lines = matches.map((t) => `- ${t.name}${t.namespace ? ` [${t.namespace}]` : ""}: ${t.description}`);
						const header = activate
							? `Activated ${names.length} tool(s) for next step:`
							: `Found ${names.length} deferred tool(s):`;
						return textResult(`${header}\n${lines.join("\n")}`, false, { names, activated: activate });
					},
				}),
			);
		},
	};
}
