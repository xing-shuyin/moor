import type { PluginDef, ToolResult } from "@app/engine";

/** Built-in tools that produce/edit workspace files; only these are observed. */
const FILE_PRODUCTION_TOOLS = new Set(["write", "edit"]);

export interface FileProductionOptions {
	/**
	 * Called after a successful `write` / `edit` with the raw `args.path`. Returns a warning line to
	 * append to the tool result (or null when nothing needs to be said). Never blocks the write.
	 */
	readonly onProduced: (path: string, toolName: string) => Promise<string | null> | string | null;
}

/**
 * Host middleware that observes successful file-producing tool calls (`write` / `edit`, including
 * nested calls from codemode) and lets the file-claim service auto-claim / auto-wait on the path.
 * `bash` writes cannot be attributed to paths and are intentionally not observed.
 */
export function createFileProductionPlugin(options: FileProductionOptions): PluginDef {
	return {
		id: "host-file-production",
		requires: ["tools"],
		apply(ctx) {
			const registry = ctx.get("tools");
			ctx.effect(
				registry.use(async (call, next) => {
					const result = await next();
					if (result.isError || !FILE_PRODUCTION_TOOLS.has(call.tool.name)) return result;
					const path = typeof call.args.path === "string" ? call.args.path.trim() : "";
					if (!path) return result;
					const warning = await options.onProduced(path, call.tool.name);
					if (!warning) return result;
					return appendWarning(result, warning);
				}),
			);
		},
	};
}

function appendWarning(result: ToolResult, warning: string): ToolResult {
	return {
		...result,
		content: [...result.content, { type: "text", text: warning.startsWith("⚠") ? warning : `⚠ ${warning}` }],
	};
}
