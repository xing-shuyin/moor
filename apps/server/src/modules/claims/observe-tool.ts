import type { PluginDef, ToolResult } from "@app/engine";

/** Built-in tools that produce/edit workspace files; only these are observed. */
const FILE_PRODUCTION_TOOLS = new Set(["write", "edit"]);

export interface BeforeWriteDecision {
	/** When false, block the write and return `message` as an isError tool result. */
	readonly allow: boolean;
	/** Reason shown to the model when blocked, or the force-bypass notice appended after the write. */
	readonly message?: string;
}

export interface FileProductionOptions {
	/**
	 * Called after a successful `write` / `edit` with the raw `args.path`. Returns a warning line to
	 * append to the tool result (or null when nothing needs to be said).
	 */
	readonly onProduced: (path: string, toolName: string) => Promise<string | null> | string | null;
	/**
	 * Optional pre-write guard (active file claims). Returning `allow: false` prevents the write
	 * from running and returns `message` as an error tool result.
	 */
	readonly beforeWrite?: (
		path: string,
		toolName: string,
		force: boolean,
		forceReason: string | undefined,
	) => Promise<BeforeWriteDecision> | BeforeWriteDecision;
}

/**
 * Host middleware that guards and observes file-producing tool calls (`write` / `edit`, including
 * nested calls from codemode) and lets the file-claim service enforce active claims / auto-claim.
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
					if (!FILE_PRODUCTION_TOOLS.has(call.tool.name)) return next();
					const path = typeof call.args.path === "string" ? call.args.path.trim() : "";
					if (!path) return next();
					const force = call.args.force === true;
					const forceReason = typeof call.args.forceReason === "string" ? call.args.forceReason.trim() : "";
					if (force && !forceReason) {
						return errorResult(
							"force=true requires a non-empty forceReason explaining why bypassing an active claim is safe. Write was not executed.",
						);
					}
					let forceNotice: string | null = null;
					if (options.beforeWrite) {
						const decision = await options.beforeWrite(path, call.tool.name, force, forceReason);
						if (!decision.allow) return errorResult(decision.message || "File write blocked by an active claim.");
						if (force && decision.message) forceNotice = decision.message;
					}
					const result = await next();
					if (result.isError) return result;
					let out = forceNotice ? appendWarning(result, forceNotice) : result;
					const warning = await options.onProduced(path, call.tool.name);
					if (warning) out = appendWarning(out, warning);
					return out;
				}),
			);
		},
	};
}

function errorResult(message: string): ToolResult {
	return { content: [{ type: "text", text: message }], isError: true };
}

function appendWarning(result: ToolResult, warning: string): ToolResult {
	return {
		...result,
		content: [...result.content, { type: "text", text: warning.startsWith("⚠") ? warning : `⚠ ${warning}` }],
	};
}
