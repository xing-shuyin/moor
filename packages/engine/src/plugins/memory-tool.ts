import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import { textResult, type ToolExecContext, type ToolResult } from "../runtime/tool-registry.js";

export type MemoryScope = "global" | "workspace";
export type MemoryAction = "read" | "write" | "append" | "list";

export interface MemoryToolInput {
	readonly action: MemoryAction;
	readonly scope: MemoryScope;
	readonly content?: string;
}

export interface MemoryToolOptions {
	readonly run: (input: MemoryToolInput, ctx: ToolExecContext) => Promise<ToolResult>;
}

/** `memory` 工具：读写跨对话保留的长期记忆（global / workspace）。 */
export function createMemoryToolPlugin(options: MemoryToolOptions): PluginDef {
	return {
		id: "plugin-memory-tool",
		description: "Read/update persistent memory notes across conversations (memory)",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "memory",
					capabilities: ["fs:write"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.memory,
					defaultExposure: "deferred",
					promptGuideline:
						"Use `memory` to persist durable facts the user will expect you to remember later (preferences, conventions, environment details). Keep notes short and factual; read before overwriting. Do not store secrets.",
					parameters: {
						type: "object",
						properties: {
							action: { type: "string", enum: ["read", "write", "append", "list"] },
							scope: { type: "string", enum: ["global", "workspace"], description: "Default workspace (this project)." },
							content: { type: "string", description: "Required for write (replace) and append (add a line)." },
						},
						required: ["action"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const action = String(args.action ?? "");
						if (action !== "read" && action !== "write" && action !== "append" && action !== "list") {
							return textResult(`Unknown memory action "${action}". Use read, write, append or list.`, true);
						}
						const scope: MemoryScope = args.scope === "global" ? "global" : "workspace";
						const content = typeof args.content === "string" ? args.content : undefined;
						if ((action === "write" || action === "append") && (content === undefined || !content.trim())) {
							return textResult(`memory action:${action} requires non-empty content.`, true);
						}
						return options.run({ action, scope, ...(content !== undefined ? { content } : {}) }, execCtx);
					},
				}),
			);
		},
	};
}
