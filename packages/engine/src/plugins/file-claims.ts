import type { PluginDef } from "../kernel/types.js";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import { textResult, type ToolExecContext, type ToolResult } from "../runtime/tool-registry.js";

export type ClaimFilesAction = "claim" | "release" | "list";

export interface ClaimFilesInput {
	readonly action: ClaimFilesAction;
	readonly paths?: readonly string[];
	readonly note?: string;
}

export interface ClaimFilesOptions {
	/** Host implementation (workspace file-claim service); the plugin only validates the shape. */
	readonly claim: (input: ClaimFilesInput, ctx: ToolExecContext) => ToolResult | Promise<ToolResult>;
	/** False for workers without `send_to_conversation` (subagents): never point them at messaging peers. */
	readonly canMessage?: boolean;
}

const MAX_NOTE_LENGTH = 200;

/** `claim_files` 工具：声明 / 释放 / 查看本对话正在占用的工作区路径（宿主 `FileClaimService` 实现）。 */
export function createFileClaimPlugin(options: ClaimFilesOptions): PluginDef {
	return {
		id: "plugin-file-claim",
		description: "Workspace file claim tool (claim_files)",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			ctx.effect(
				tools.register({
					name: "claim_files",
					capabilities: [],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.claim_files,
					defaultExposure: "direct",
					promptGuideline:
						options.canMessage === false
							? "Before editing files, call `claim_files` with the workspace-relative paths (files, directories or globs) you are about to modify and a short intent — always when a `[Parallel work]` reminder says other work is running in the same workspace. Read the result: overlapping claims from other workers are conflicts; pick non-overlapping paths or wait for the release instead of overwriting their work (you cannot message them). Claims accumulate (calling `claim_files` adds paths, it never drops the ones you already hold), so `release` paths you are done with and do not claim paths you will not actually edit (claims release automatically when your run ends). Writing or editing a file claimed by another worker automatically puts you in waiting state; wait for the release notice before editing it again."
							: "Before editing files, call `claim_files` with the workspace-relative paths (files, directories or globs) you are about to modify and a short intent — always when a `[Parallel work]` reminder says another conversation is running in the same workspace. Read the result: overlapping claims from other conversations are conflicts; coordinate via `send_to_conversation` or pick non-overlapping paths instead of overwriting their work. Claims accumulate (calling `claim_files` adds paths, it never drops the ones you already hold), so `release` paths you are done with and do not claim paths you will not actually edit (claims release automatically when your turn ends). Writing or editing a file claimed by another conversation automatically puts you in waiting state; wait for the release notice (or coordinate via `send_to_conversation`) before editing it again.",
					parameters: {
						type: "object",
						properties: {
							action: {
								type: "string",
								enum: ["claim", "release", "list"],
								description: "claim (default): add paths to your claims (upsert; existing claims are kept, conflicting paths become waits); release: drop the given paths (or all); list: show current claims, waits and parallel work.",
							},
							paths: {
								type: "array",
								items: { type: "string" },
								description:
									"Workspace-relative files, directories or globs you will modify (e.g. `src/auth`, `src/api/*.ts`). Required for claim; optional for release.",
							},
							note: { type: "string", description: "Optional one-line intent shown to other conversations." },
						},
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const rawAction = typeof args.action === "string" ? args.action.trim() : "";
						const action: ClaimFilesAction = rawAction === "" ? "claim" : rawAction as ClaimFilesAction;
						if (action !== "claim" && action !== "release" && action !== "list") {
							return textResult(`Unknown claim_files action "${rawAction}". Use claim, release or list.`, true);
						}
						const paths: string[] = [];
						if (args.paths !== undefined) {
							if (!Array.isArray(args.paths) || args.paths.some((entry) => typeof entry !== "string")) {
								return textResult("claim_files `paths` must be an array of strings.", true);
							}
							for (const entry of args.paths as string[]) {
								const trimmed = entry.trim();
								if (trimmed) paths.push(trimmed);
							}
						}
						if (action === "claim" && paths.length === 0) {
							return textResult("claim_files needs at least one path. Pass the files/directories/globs you will modify; use action \"release\" to drop your claims.", true);
						}
						const note = typeof args.note === "string" && args.note.trim() ? args.note.trim().slice(0, MAX_NOTE_LENGTH) : undefined;
						const input: ClaimFilesInput = {
							action,
							...(paths.length > 0 ? { paths } : {}),
							...(note ? { note } : {}),
						};
						return options.claim(input, execCtx);
					},
				}),
			);
		},
	};
}
