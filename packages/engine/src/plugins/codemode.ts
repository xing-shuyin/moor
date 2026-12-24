import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import { textResult, type ToolDef, type ToolPolicy } from "../runtime/tool-registry.js";

/** Tool metadata exposed to the sandbox (`Object.keys(tools)` lists the callable names). */
export interface CodemodeToolListing {
	readonly name: string;
	readonly description: string;
	readonly parameters: Record<string, unknown>;
}

/** Normalized inner-tool result handed to the script (`await tools.<name>(args)`). */
export interface CodemodeToolCallResult {
	readonly isError: boolean;
	readonly text: string;
	readonly details?: unknown;
}

export interface CodemodeRunRequest {
	readonly code: string;
	readonly tools: readonly CodemodeToolListing[];
	/** Executes one inner tool through the registry middleware chain (approval/guards included). */
	readonly callTool: (name: string, args: Record<string, unknown>) => Promise<CodemodeToolCallResult>;
	/** Aborted on turn cancellation or when the codemode timeout fires. */
	readonly signal: AbortSignal;
	/** Hard wall-clock limit (also enforced inside the sandbox for blocking scripts). */
	readonly timeoutMs: number;
	readonly sessionId: string;
	readonly callId: string;
}

export interface CodemodeRunResult {
	readonly output: string;
	readonly isError?: boolean;
	readonly logs?: readonly string[];
	readonly timedOut?: boolean;
	readonly aborted?: boolean;
}

export interface CodemodePluginOptions {
	/** Host sandbox runner (e.g. QuickJS WASM); engine stays zero-dependency. */
	readonly run: (request: CodemodeRunRequest) => Promise<CodemodeRunResult>;
	/** Reads the current session tool policy so the script only sees active tools. */
	readonly getPolicy?: () => ToolPolicy;
	/** Wall-clock limit for one script (default 120s). */
	readonly timeoutMs?: number;
	/** Maximum inner tool calls per script (default 100). */
	readonly maxToolCalls?: number;
	/** Override prompt guideline. */
	readonly guideline?: string;
}

export const DEFAULT_CODEMODE_TIMEOUT_MS = 120_000;
export const DEFAULT_CODEMODE_MAX_TOOL_CALLS = 100;

export const DEFAULT_CODEMODE_GUIDELINE =
	"Use `codemode` to orchestrate multiple tool calls in one step: write a short async JavaScript body that calls any available tool as `await tools.<name>(args)` (same arguments as the tool schema; `tools` exposes only direct/compatible active tools, not `question` or nested `codemode`; on-demand tools must be activated with `tool_search` before calling `codemode`). Results look like `{ isError, text, details? }`. Use `Promise.all` to run independent calls concurrently, filter/aggregate the results in JS, and `return` the final string (or JSON-serializable value) so only the compact result enters the conversation. `Object.keys(tools)` lists callable tools; `console.log(...)` lines are captured. Prefer `codemode` over many sequential top-level tool calls when batching reads, searches, or subagent/background work.";

function textOfContent(content: readonly { type: string; text?: string }[]): string {
	return content
		.filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
		.map((b) => b.text)
		.join("\n");
}

/**
 * `codemode` 工具插件：让模型用一段 JavaScript 在宿主注入的沙箱里批量编排工具调用。
 * 引擎只负责工具契约、策略解析、内层调用转发与超时/取消；真正的 JS 沙箱由宿主通过 `run` 回调注入。
 */
export function createCodemodePlugin(options: CodemodePluginOptions): PluginDef {
	return {
		id: "plugin-codemode",
		description: "Batch orchestrate tool calls from a sandboxed JavaScript script (codemode)",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			const transport = ctx.tryGet("transport");
			const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULT_CODEMODE_TIMEOUT_MS));
			const maxToolCalls = Math.max(1, Math.floor(options.maxToolCalls ?? DEFAULT_CODEMODE_MAX_TOOL_CALLS));

			const scriptToolsForPolicy = (): readonly ToolDef[] => tools.resolveScriptTools(options.getPolicy?.() ?? {});

			ctx.effect(
				tools.register({
					name: "codemode",
					capabilities: ["exec"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.codemode,
					promptGuideline: options.guideline ?? DEFAULT_CODEMODE_GUIDELINE,
					parameters: {
						type: "object",
						properties: {
							code: {
								type: "string",
								description:
									"Async JavaScript function body. Call tools as `await tools.<name>(args)` and `return` the final result. `Object.keys(tools)` lists available tools.",
							},
						},
						required: ["code"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const code = typeof args.code === "string" ? args.code : "";
						if (!code.trim()) return textResult("codemode requires a non-empty `code` string.", true);

						const listings: CodemodeToolListing[] = scriptToolsForPolicy().map((def) => ({
							name: def.name,
							description: def.description,
							parameters: def.parameters,
						}));

						const controller = new AbortController();
						let timerFired = false;
						const timer = setTimeout(() => {
							timerFired = true;
							controller.abort();
						}, timeoutMs);
						const onAbort = () => controller.abort();
						if (execCtx.signal.aborted) controller.abort();
						else execCtx.signal.addEventListener("abort", onAbort, { once: true });

						let callSeq = 0;
						try {
							const result = await options.run({
								code,
								tools: listings,
								timeoutMs,
								signal: controller.signal,
								sessionId: execCtx.sessionId,
								callId: execCtx.callId,
								callTool: async (name, toolArgs) => {
									if (!toolArgs || typeof toolArgs !== "object" || Array.isArray(toolArgs)) {
										throw new Error(`Tool "${name}" arguments must be a JSON object.`);
									}
									if (controller.signal.aborted) {
										throw new Error(timerFired ? `codemode timed out after ${timeoutMs}ms` : "codemode aborted");
									}
									// Re-resolve against the live policy so disabled / read-only changes reject stale script handles too.
									const def = scriptToolsForPolicy().find((item) => item.name === name);
									if (!def) {
										const available = scriptToolsForPolicy()
											.map((item) => item.name)
											.join(", ");
										throw new Error(
											`Tool "${name}" is not available in codemode. Available tools: ${available || "(none)"}`,
										);
									}
									if (callSeq >= maxToolCalls) {
										throw new Error(`codemode exceeded the limit of ${maxToolCalls} tool calls.`);
									}
									const seq = ++callSeq;
									const callId = `${execCtx.callId}:codemode:${seq}`;
									const veto = await ctx.bail("tool:before_exec", {
										sessionId: execCtx.sessionId,
										toolName: name,
										args: toolArgs,
									});
									if (veto) return { isError: true, text: veto.reason };
									const res = await tools.execute(
										{
											name,
											callId,
											args: toolArgs,
											sessionId: execCtx.sessionId,
											signal: controller.signal,
										},
										transport,
									);
									return {
										isError: Boolean(res.isError),
										text: textOfContent(res.content),
										...(res.details !== undefined ? { details: res.details } : {}),
									};
								},
							});

							const output = result.output ?? "";
							const logs = result.logs ?? [];
							const timedOut = Boolean(result.timedOut || timerFired);
							const aborted = Boolean(result.aborted) && !timedOut;
							const isError = Boolean(result.isError || timedOut || aborted);
							const parts: string[] = [];
							if (output.trim()) parts.push(output);
							if (logs.length > 0) parts.push(`[console]\n${logs.join("\n")}`);
							if (timedOut) {
								const message = `codemode timed out after ${timeoutMs}ms.`;
								if (!output.includes(message)) parts.unshift(message);
							} else if (aborted && parts.length === 0) {
								parts.push("codemode was aborted.");
							}
							if (parts.length === 0) parts.push(isError ? "codemode failed without output." : "Script completed with no output.");
							return textResult(parts.join("\n\n"), isError, {
								toolCalls: callSeq,
								...(logs.length > 0 ? { logs } : {}),
								...(timedOut ? { timedOut: true } : {}),
								...(aborted ? { aborted: true } : {}),
							});
						} catch (error) {
							const message = error instanceof Error ? error.message : String(error);
							const prefix = timerFired ? `codemode timed out after ${timeoutMs}ms: ` : "";
							return textResult(`${prefix}${message}`, true, { toolCalls: callSeq, ...(timerFired ? { timedOut: true } : {}) });
						} finally {
							clearTimeout(timer);
							execCtx.signal.removeEventListener("abort", onAbort);
						}
					},
				}),
			);
		},
	};
}
