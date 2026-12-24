import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import type { ToolExecContext, ToolResult } from "../runtime/tool-registry.js";

export interface FetchToolInput {
	readonly url: string;
	readonly format: "markdown" | "text";
	readonly maxChars?: number;
}

export interface FetchToolOptions {
	readonly fetch: (input: FetchToolInput, ctx: ToolExecContext) => Promise<ToolResult>;
}

/** `fetch` 工具：抓取 HTTP(S) 页面/资源并返回可读文本或 Markdown（宿主实现网络与大小限制）。 */
export function createFetchToolPlugin(options: FetchToolOptions): PluginDef {
	return {
		id: "plugin-fetch-tool",
		description: "Fetch web pages or HTTP resources as readable text/markdown (fetch)",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "fetch",
					capabilities: ["net"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.fetch,
					promptGuideline:
						"Use `fetch` to read documentation, issues, or API responses from a known URL. Prefer primary sources; do not fetch the same URL repeatedly if it failed.",
					parameters: {
						type: "object",
						properties: {
							url: { type: "string", description: "http:// or https:// URL to fetch." },
							format: { type: "string", enum: ["markdown", "text"], description: "Output format (default markdown)." },
							maxChars: { type: "number", description: "Maximum characters to return (default 20000, max 50000)." },
						},
						required: ["url"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						return options.fetch(
							{
								url: String(args.url ?? "").trim(),
								format: args.format === "text" ? "text" : "markdown",
								...(typeof args.maxChars === "number" && Number.isFinite(args.maxChars)
									? { maxChars: Math.max(500, Math.min(50_000, Math.floor(args.maxChars))) }
									: {}),
							},
							execCtx,
						);
					},
				}),
			);
		},
	};
}
