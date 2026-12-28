import type { AcpComponent } from "@app/acp";
import type { ConversationPermission } from "@app/protocol";
import {
	isReadOnlyTool,
	textResult,
	type ExecutionBackend,
	type PluginDef,
} from "@app/engine";
import type { McpService } from "../mcp/index.js";
import {
	prepareSessionPrompt,
	type PromptSection,
	type WorkspacePromptContext,
} from "../prompts/index.js";
import type { StoredSettings } from "../settings/index.js";
import { describeError } from "../../infra/errors.js";
import type { WorkspaceRecord } from "../workspaces/index.js";

export interface LoadedWorkspacePrompt {
	readonly sections: PromptSection[];
	readonly context: WorkspacePromptContext;
}

/** Discover context files + skills for a workspace and assemble its structured prompt sections (no memory sections). */
export async function loadWorkspacePrompt(
	settings: StoredSettings,
	workspace: WorkspaceRecord,
	backend: ExecutionBackend,
	permission: ConversationPermission = "workspace",
): Promise<LoadedWorkspacePrompt> {
	const prepared = await prepareSessionPrompt({ settings, workspace, backend, permission });
	return { sections: [...prepared.promptSections], context: prepared.promptContext };
}

export function createBackendPlugin(backend: ExecutionBackend): PluginDef {
	return {
		id: "host-exec-backend",
		provides: ["execBackend"],
		apply(ctx) {
			ctx.provide("execBackend", backend);
		},
	};
}

export function createPromptSlotsPlugin(sections: readonly PromptSection[]): PluginDef {
	return {
		id: "host-prompt-slots",
		requires: ["promptComposer"],
		apply(ctx) {
			const composer = ctx.get("promptComposer");
			for (const section of sections) {
				ctx.effect(
					composer.addSlot({
						id: section.id,
						priority: section.priority,
						render: () => section.content,
					}),
				);
			}
		},
	};
}

/** MCP tools from enabled servers are registered into the same ToolRegistry as built-in tools. */
export function createMcpToolsPlugin(mcp: McpService): PluginDef {
	return {
		id: "host-mcp-tools",
		requires: ["tools"],
		async apply(ctx) {
			let runtimeTools: Awaited<ReturnType<McpService["getRuntimeTools"]>> = [];
			try {
				runtimeTools = await mcp.getRuntimeTools();
			} catch {
				runtimeTools = [];
			}
			const registry = ctx.get("tools");
			for (const tool of runtimeTools) {
				ctx.effect(
					registry.register({
						name: tool.registeredName,
						namespace: "mcp",
						description: tool.description,
						parameters: tool.parameters,
						async execute(args) {
							try {
								const res = await mcp.callTool(tool.serverId, tool.name, args);
								return textResult(res.text, res.isError);
							} catch (error) {
								return textResult(
									`MCP tool "${tool.serverName}/${tool.name}" failed: ${describeError(error)}`,
									true,
								);
							}
						},
					}),
				);
			}
		},
	};
}

/** Built-in ACP component tools (Claude Code / Codex / Agy) registered directly — no MCP transport. */
export function createAcpToolsPlugin(acp: AcpComponent, defaultCwd: string, conversationId?: string): PluginDef {
	return {
		id: "host-acp-tools",
		requires: ["tools"],
		apply(ctx) {
			const registry = ctx.get("tools");
			for (const tool of acp.toolDefinitions) {
				ctx.effect(
					registry.register({
						name: tool.name,
						namespace: "acp",
						description: tool.description,
						parameters: tool.parameters,
						readOnly: tool.readOnly,
						async execute(args) {
							try {
								const res = await acp.execute(tool.name, args, { defaultCwd, ...(conversationId ? { conversationId } : {}) });
								return textResult(res.text, Boolean(res.isError));
							} catch (error) {
								return textResult(
									`ACP tool "${tool.name}" failed: ${describeError(error)}`,
									true,
								);
							}
						},
					}),
				);
			}
		},
	};
}

/** Tools disabled in Settings → 工具管理 are hidden by the policy AND rejected here if called by name. */
/** Read-only permission mode: reject any non-read-only tool even if the model calls it by name. */
export function createReadOnlyGuard(): PluginDef {
	return {
		id: "host-readonly-guard",
		requires: ["tools"],
		apply(ctx) {
			const registry = ctx.get("tools");
			ctx.effect(
				registry.use(async (call, next) => {
					if (!isReadOnlyTool(call.tool)) {
						return textResult(
							`Tool "${call.tool.name}" is disabled in read-only permission mode. Only read-only tools (read/ls/grep/find, etc.) are available; explain what you would change instead.`,
							true,
						);
					}
					return next();
				}),
			);
		},
	};
}

export function createDisabledToolsGuard(disabledTools: readonly string[]): PluginDef {
	return {
		id: "host-disabled-tools",
		requires: ["tools"],
		apply(ctx) {
			if (disabledTools.length === 0) return;
			const registry = ctx.get("tools");
			const disabled = new Set(disabledTools);
			ctx.effect(
				registry.use(async (call, next) => {
					if (disabled.has(call.tool.name)) {
						return textResult(`Tool "${call.tool.name}" is disabled in Settings → Tools. Continue without calling it.`, true);
					}
					return next();
				}),
			);
		},
	};
}
