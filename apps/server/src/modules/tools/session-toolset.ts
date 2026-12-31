import type { AcpComponent } from "@app/acp";
import {
	createAskUserPlugin,
	createBgTaskPlugin,
	createCodemodePlugin,
	createCompactContextToolPlugin,
	createCompactorPlugin,
	createContextPolicyPlugin,
	createConversationLinkPlugin,
	createFetchToolPlugin,
	createFileClaimPlugin,
	createFsToolsPlugin,
	createCheckpointPlugin,
	createLspToolsPlugin,
	createPostEditHooksPlugin,
	createStopGatePlugin,
	localMtimeOf,
	createMemoryToolPlugin,
	createModelListPlugin,
	createPromptComposerPlugin,
	createScheduleToolPlugin,
	createShellToolPlugin,
	createSkillToolPlugin,
	createSubagentToolsPlugin,
	createTodoToolPlugin,
	createToolRegistryPlugin,
	createToolSearchPlugin,
	type AskUserPluginOptions,
	type BgTaskOptions,
	type ClaimFilesOptions,
	type CompactContextInput,
	type CompactContextRequestResult,
	type ConversationLinkToolsOptions,
	type ExecutionBackend,
	type FetchToolOptions,
	type MemoryToolOptions,
	type ModelListOptions,
	type PluginDef,
	type ScheduleToolOptions,
	type SkillToolOptions,
	type SubagentToolsOptions,
	type TodoWriteOptions,
	type ToolPolicy,
} from "@app/engine";
import type { PromptContextStrategy } from "@app/protocol";
import {
	createBackendPlugin,
	createAcpToolsPlugin,
	createDisabledToolsGuard,
	createMcpToolsPlugin,
	createPromptSlotsPlugin,
	createReadOnlyGuard,
} from "../chat/runtime-support.js";
import { createFileProductionPlugin, type FileProductionOptions } from "../claims/index.js";
import { runCodemodeScript } from "../codemode/index.js";
import type { McpService } from "../mcp/index.js";
import type { PromptSection } from "../prompts/index.js";
import type { StoredSettings } from "../settings/index.js";
import { buildToolSearchGuideline, resolveDeferredTools, revealToolsFor } from "./deferred.js";

/**
 * On-demand tool policy resolved from settings for one session scope.
 * - `onDemand` / `reveal` feed `ToolPolicy` on the AgentSession;
 * - `deferred` is the set `tool_search` treats as deferred;
 * - `searchable` is listed in the `tool_search` guideline (excludes tools a scope cannot register at all).
 */
export interface DeferredToolPolicy {
	readonly onDemand: readonly string[];
	readonly reveal: readonly string[];
	readonly deferred: ReadonlySet<string>;
	readonly searchable: readonly string[];
}

/** Resolve the on-demand policy once for a session scope (main conversation or subagent). */
export function resolveDeferredPolicy(
	settings: Pick<StoredSettings, "deferredTools">,
	options: { readonly exclude?: readonly string[] } = {},
): DeferredToolPolicy {
	const onDemand = resolveDeferredTools(settings);
	const excluded = new Set(options.exclude ?? []);
	return {
		onDemand,
		reveal: revealToolsFor(onDemand),
		deferred: new Set(onDemand),
		searchable: onDemand.filter((name) => !excluded.has(name)),
	};
}

/** Tools that only exist in the main conversation — never registered in subagent sessions. */
export const SUBAGENT_UNAVAILABLE_TOOLS: readonly string[] = [
	"question",
	"todo_write",
	"bg_task",
	"memory",
	"schedule_task",
	"list_conversations",
	"read_conversation",
	"send_to_conversation",
	"start_conversation",
];

/** Build the AgentSession `policy` matching a resolved deferred policy (single source with the toolset). */
export function buildSessionToolPolicy(input: {
	readonly disabledTools: readonly string[];
	readonly deferred: DeferredToolPolicy;
	readonly readOnly?: boolean;
}): ToolPolicy {
	return {
		disabled: [...input.disabledTools],
		onDemand: [...input.deferred.onDemand],
		...(input.deferred.reveal.length > 0 ? { reveal: [...input.deferred.reveal] } : {}),
		...(input.readOnly ? { readOnlyOnly: true } : {}),
	};
}

/** Host callbacks for tools that need the live AgentSession created after the host starts. */
export interface SessionToolsetHooks {
	/** Promote tool names into the current session (used by `tool_search`). */
	readonly promoteTools?: (names: readonly string[]) => void;
	/** Current session tool policy (used by `codemode` to expose only callable tools). */
	readonly getPolicy?: () => ToolPolicy;
	/** Register model-driven compaction (`compact_context`); omit to leave the tool unregistered. */
	readonly requestCompaction?: (
		input: CompactContextInput,
		ctx: { readonly callId: string },
	) => CompactContextRequestResult | Promise<CompactContextRequestResult>;
}

/**
 * Host tool groups. Each group is only registered when its callbacks are supplied, so the same
 * assembly serves the main conversation, subagents, the settings catalog and auto-mode sessions.
 */
export interface SessionHostToolOptions {
	ask?: AskUserPluginOptions;
	skill?: SkillToolOptions;
	modelList?: ModelListOptions;
	fetch?: FetchToolOptions;
	todo?: TodoWriteOptions;
	bgTask?: BgTaskOptions;
	memory?: MemoryToolOptions;
	schedule?: ScheduleToolOptions;
	subagents?: SubagentToolsOptions;
	links?: ConversationLinkToolsOptions;
	claimFiles?: ClaimFilesOptions;
	/** Observes successful `write` / `edit` calls (main conversations only; auto-claim / auto-wait). */
	fileProduction?: FileProductionOptions;
}

export interface SessionToolsetOptions {
	readonly backend: ExecutionBackend;
	/** Prompt sections in final display order (contract / workspace / memory / persona, ...). */
	readonly promptSections: readonly PromptSection[];
	readonly context: PromptContextStrategy;
	readonly disabledTools: readonly string[];
	readonly readOnly?: boolean;
	/** Approval middleware; required so no session scope can accidentally run without it. */
	readonly approval: PluginDef;
	readonly mcp?: McpService;
	readonly acp?: { readonly component: AcpComponent; readonly defaultCwd: string; readonly conversationId?: string };
	/** Register the shell tool (default true). */
	readonly shell?: boolean;
	/** When set, registers `tool_search` with this on-demand policy and guideline. */
	readonly deferred?: DeferredToolPolicy;
	readonly hooks?: SessionToolsetHooks;
	readonly hostTools?: SessionHostToolOptions;
	/** Appended after all built-in groups (session-specific tools such as auto-mode tools). */
	readonly extraPlugins?: readonly PluginDef[];
	/** Enable the Stop hook typecheck gate (default off in embedded hosts unless opted in). */
	readonly enableStopGate?: boolean;
}

/**
 * Canonical session tool assembly: the single list/order of engine plugins every session host uses.
 * Engine code stays untouched (zero npm deps, eight ports); this is the host-side assembly layer.
 */
export function buildSessionToolset(options: SessionToolsetOptions): PluginDef[] {
	const { context, hooks = {}, hostTools = {} } = options;
	const plugins: PluginDef[] = [
		createBackendPlugin(options.backend),
		createToolRegistryPlugin(),
		createPromptComposerPlugin(),
		createPromptSlotsPlugin(options.promptSections),
		createContextPolicyPlugin({
			microcompact: context.microcompact,
			keepRecentToolResults: context.keepRecentToolResults,
			toolResultMaxChars: context.toolResultMaxChars,
		}),
	];
	if (options.mcp) plugins.push(createMcpToolsPlugin(options.mcp));
	if (options.acp) plugins.push(createAcpToolsPlugin(options.acp.component, options.acp.defaultCwd, options.acp.conversationId));
	plugins.push(createDisabledToolsGuard(options.disabledTools));
	if (options.readOnly) plugins.push(createReadOnlyGuard());
	plugins.push(
		options.approval,
		createCompactorPlugin({
			keepRecent: context.keepRecentMessages,
			softCapRatio: context.compactThreshold,
		}),
		createFsToolsPlugin(options.backend.kind === "local" ? { mtimeOf: localMtimeOf } : {}),
	);
	if (options.shell !== false) plugins.push(createShellToolPlugin());
	if (hostTools.ask) plugins.push(createAskUserPlugin(hostTools.ask));
	if (hostTools.skill) plugins.push(createSkillToolPlugin(hostTools.skill));
	if (hostTools.modelList) plugins.push(createModelListPlugin(hostTools.modelList));
	if (hostTools.fetch) plugins.push(createFetchToolPlugin(hostTools.fetch));
	if (hostTools.todo) plugins.push(createTodoToolPlugin(hostTools.todo));
	if (hooks.requestCompaction) {
		const requestCompaction = hooks.requestCompaction;
		plugins.push(
			createCompactContextToolPlugin({
				request: (input, execCtx) => requestCompaction(input, { callId: execCtx.callId }),
			}),
		);
	}
	if (hostTools.bgTask) plugins.push(createBgTaskPlugin(hostTools.bgTask));
	if (hostTools.memory) plugins.push(createMemoryToolPlugin(hostTools.memory));
	if (options.deferred) {
		const deferred = options.deferred;
		plugins.push(
			createToolSearchPlugin({
				isDeferred: (tool) => deferred.deferred.has(tool.name),
				guideline: buildToolSearchGuideline(deferred.searchable),
				...(hooks.promoteTools ? { onPromote: (_sessionId, names) => hooks.promoteTools!(names) } : {}),
			}),
		);
	}
	if (hooks.getPolicy) {
		plugins.push(
			createCodemodePlugin({
				run: (request) => runCodemodeScript(request),
				getPolicy: hooks.getPolicy,
			}),
		);
	}
	if (hostTools.schedule) plugins.push(createScheduleToolPlugin(hostTools.schedule));
	if (hostTools.subagents) plugins.push(createSubagentToolsPlugin(hostTools.subagents));
	if (hostTools.links) plugins.push(createConversationLinkPlugin(hostTools.links));
	if (hostTools.claimFiles) plugins.push(createFileClaimPlugin(hostTools.claimFiles));
	if (hostTools.fileProduction) plugins.push(createFileProductionPlugin(hostTools.fileProduction));
	plugins.push(createCheckpointPlugin(), createLspToolsPlugin(), createPostEditHooksPlugin());
	if (options.enableStopGate !== false) plugins.push(createStopGatePlugin());
	if (options.extraPlugins?.length) plugins.push(...options.extraPlugins);
	return applySessionProfilePatches(plugins);
}

let sessionProfilePatchHook: ((plugins: PluginDef[]) => PluginDef[]) | null = null;

/** 由插件宿主注入 Profile 热补丁变换器，使主对话/子代理/自动会话共享同一份插拔后的插件栈。 */
export function setSessionProfilePatchHook(hook: ((plugins: PluginDef[]) => PluginDef[]) | null): void {
	sessionProfilePatchHook = hook;
}

export function applySessionProfilePatches(plugins: PluginDef[]): PluginDef[] {
	return sessionProfilePatchHook ? sessionProfilePatchHook(plugins) : plugins;
}
