export { createDelegateModeGate, type DelegateModeGate, type DelegateModeGateOptions } from "./plugins/delegate-mode.js";
export { createModeGate, type ModeGate, type ModeGateOptions, type ModeGateDenialInput } from "./plugins/mode-gate.js";
export { PluginHost } from "./kernel/host.js";
export { resolveProfile, type ResolvedProfile } from "./kernel/profile.js";
export type {
	BailEventMap,
	CleanupFn,
	CoreEventMap,
	HostDump,
	PluginContext,
	PluginDef,
	ProfilePatch,
	ProfileRowDump,
	ServiceKey,
	ServiceMap,
	WaterfallEventMap,
} from "./kernel/types.js";

export type {
	CoreAssistantMessage,
	CoreContentBlock,
	CoreMessage,
	CoreToolResultMessage,
	CoreUserMessage,
	MessageTiming,
	ModelInfo,
	ModelRef,
	ModelTransport,
	StopReason,
	StreamChunk,
	StreamTurnRequest,
	ThinkingLevel,
	TokenUsage,
	ToolSchema,
} from "./transport/types.js";

export {
	MissingToolError,
	isReadOnlyTool,
	type ToolCapability,
	ToolRegistry,
	createToolRegistryPlugin,
	textResult,
	type ResolvedToolSet,
	type ToolCallContext,
	type ToolDef,
	type ToolExecContext,
	type ToolExposure,
	type ToolMiddleware,
	type ToolPolicy,
	type ToolResult,
} from "./runtime/tool-registry.js";
export {
	PromptComposer,
	createPromptComposerPlugin,
	type PromptComposeInput,
	type PromptSlot,
} from "./runtime/prompt-composer.js";
export {
	formatContextFilesSection,
	formatSkillsSection,
	type ContextFileEntry,
	type DiscoveredPromptContext,
	type PromptContextSource,
	type SkillSummaryEntry,
} from "./runtime/context-files.js";
export { discoverPromptContextFiles, discoverSkillSummaries, fsPromptContextSource } from "./sources/context-fs.js";
export {
	BACKEND_SERVICE_KEYS,
	MissingBackendError,
	MissingServiceError,
	missingServiceError,
	SandboxExecRefusedError,
	type MissingServiceDetail,
} from "./kernel/errors.js";
export {
	APP_PORTS,
	INTERNAL_SERVICES,
	claimedServiceKeys,
	type AppPortId,
	type PortChannel,
	type PortDescriptor,
} from "./ports.js";
export { runTurnLoop, type TurnEvent, type TurnLoopOptions, type TurnLoopResult } from "./runtime/turn-loop.js";
export {
	applyContextPolicy,
	CLEARED_TOOL_RESULT_TEXT,
	createContextPolicyPlugin,
	type ContextPolicyOptions,
} from "./runtime/context-policy.js";
export {
	isRetryableModelError,
	modelRetryDelayMs,
	normalizeMaxRetries,
	shouldRetryModelStep,
	type ModelStepRetryInput,
} from "./runtime/model-retry.js";
export { SessionMeter, type SessionUsageSnapshot, type TurnUsageSummary } from "./runtime/meter.js";
export { COMPACTION_SUMMARY_PREFIX, projectMessages } from "./runtime/replay.js";
export { systemClock, systemIds, sequentialIds, tickingClock, type Clock, type IdFactory } from "./runtime/clock.js";
export {
	AgentSession,
	SessionRetiredError,
	type SessionContextSettings,
	type SessionOptions,
	type SessionPhase,
	type SessionRetrySettings,
	type SubmitMode,
} from "./runtime/session.js";
export {
	DELIVERY_KINDS,
	DELIVERY_PHASES,
	deliveryMode,
	type DeliveryKind,
	type DeliveryVerdict,
} from "./runtime/delivery-gate.js";
export {
	TRANSCRIPT_SCHEMA_VERSION,
	Transcript,
	TranscriptHeldError,
	TranscriptLeaseRegistry,
	TranscriptNotFoundError,
	UnsupportedTranscriptVersionError,
	type TranscriptCompactionEntry,
	type TranscriptCustomEntry,
	type TranscriptEntry,
	type TranscriptStore,
	type TranscriptHeader,
	type TranscriptLease,
	type TranscriptMessageEntry,
} from "./runtime/transcript.js";
export {
	DefaultCompactor,
	createCompactorPlugin,
	findSafeKeepStart,
	type CompactionDirectives,
	type CompactionInput,
	type CompactionOutput,
	type CompactionTrigger,
	type Compactor,
	type DefaultCompactorOptions,
} from "./runtime/compactor.js";
export {
	LocalExecutionBackend,
	PathOutsideRootsError,
	createLocalBackendPlugin,
	decodeExecOutput,
} from "./backends/local.js";
export type {
	DirEntry,
	ExecOptions,
	ExecResult,
	ExecutionBackend,
	PathGuard,
	ShellResolver,
	ShellSpec,
} from "./backends/types.js";

export { BUILTIN_TOOL_DESCRIPTIONS, type BuiltinToolName } from "./contracts/tool-descriptions.js";
export {
	TRANSCRIPT_SCHEMA_VERSION as TRANSCRIPT_SCHEMA_VERSION_CONTRACT,
	isSupportedTranscriptHeader,
	type TranscriptCompactionEntry as TranscriptCompactionEntryShape,
	type TranscriptCustomEntry as TranscriptCustomEntryShape,
	type TranscriptEntry as TranscriptEntryShape,
	type TranscriptHeader as TranscriptHeaderShape,
	type TranscriptMessageEntry as TranscriptMessageEntryShape,
} from "./contracts/transcript-schema.js";

export {
	createFsToolsPlugin,
	localMtimeOf,
	type FsToolsPluginOptions,
} from "./plugins/fs-tools.js";
export { createHostToolSource, type HostToolEntry, type HostToolSource } from "./plugins/host-tools.js";
export { createShellToolPlugin, summarizeTerminalOutput, looksLikeInteractivePrompt } from "./plugins/shell-tool.js";
export { findEditMatch, type EditMatch, type EditMatchMode } from "./plugins/edit-matcher.js";
export { createLspToolsPlugin, TsLspClient, type LspService } from "./plugins/lsp-tools.js";
export { createPostEditHooksPlugin, type PostEditHooksOptions } from "./plugins/post-edit-hooks.js";
export { createStopGatePlugin, type StopGateOptions } from "./plugins/stop-gate.js";
export { createCheckpointPlugin, type CheckpointService, type CheckpointInfo } from "./plugins/checkpoint.js";
export {
	createPlanModeGate,
	type PlanModeDenialInput,
	type PlanModeGate,
	type PlanModeGateOptions,
} from "./plugins/plan-mode.js";
export {
	createApprovalPlugin,
	type ApprovalDecision,
	type ApprovalPluginOptions,
	type ApprovalPreDecision,
} from "./plugins/approval.js";
export { createToolSearchPlugin, type ToolSearchPluginOptions } from "./plugins/tool-search.js";
export {
	createCodemodePlugin,
	DEFAULT_CODEMODE_GUIDELINE,
	DEFAULT_CODEMODE_MAX_TOOL_CALLS,
	DEFAULT_CODEMODE_TIMEOUT_MS,
	type CodemodePluginOptions,
	type CodemodeRunRequest,
	type CodemodeRunResult,
	type CodemodeToolCallResult,
	type CodemodeToolListing,
} from "./plugins/codemode.js";
export {
	createAskUserPlugin,
	type AskUserPluginOptions,
	type AskUserQuestionItem,
	type AskUserQuestionOption,
	type AskUserResult,
} from "./plugins/ask-user.js";
export {
	createMcpBridgePlugin,
	type McpBridgePluginOptions,
	type McpRemoteTool,
	type McpServerDescriptor,
} from "./plugins/mcp-bridge.js";
export {
	createSubagentToolsPlugin,
	type SubagentSpawnInput,
	type SubagentToolsOptions,
} from "./plugins/subagent.js";
export {
	createConversationLinkPlugin,
	type ConversationLinkListInput,
	type ConversationLinkReadInput,
	type ConversationLinkReplyInput,
	type ConversationLinkSendInput,
	type ConversationLinkStartInput,
	type ConversationLinkToolsOptions,
} from "./plugins/conversation-link.js";
export {
	createSkillToolPlugin,
	type SkillContent,
	type SkillSummary,
	type SkillToolOptions,
} from "./plugins/skill-tool.js";
export {
	createModelListPlugin,
	type ModelListEntry,
	type ModelListOptions,
} from "./plugins/model-list.js";
export {
	createTodoToolPlugin,
	type TodoDraftItem,
	type TodoPriority,
	type TodoStatus,
	type TodoWriteOptions,
} from "./plugins/todo.js";
export {
	createBgTaskPlugin,
	type BgTaskOptions,
	type BgTaskStartInput,
} from "./plugins/bg-task.js";
export {
	createFetchToolPlugin,
	type FetchToolInput,
	type FetchToolOptions,
} from "./plugins/fetch-tool.js";
export {
	createMemoryToolPlugin,
	type MemoryAction,
	type MemoryScope,
	type MemoryToolInput,
	type MemoryToolOptions,
} from "./plugins/memory-tool.js";
export {
	createFileClaimPlugin,
	type ClaimFilesAction,
	type ClaimFilesInput,
	type ClaimFilesOptions,
} from "./plugins/file-claims.js";
export {
	createScheduleToolPlugin,
	type ScheduleAction,
	type ScheduleToolInput,
	type ScheduleToolOptions,
} from "./plugins/schedule-tool.js";
export {
	COMPACT_CONTEXT_GUIDELINE,
	createCompactContextToolPlugin,
	type CompactContextInput,
	type CompactContextRequestResult,
	type CompactContextToolOptions,
} from "./plugins/compact-tool.js";

import type { PluginDef } from "./kernel/types.js";
import type { PathGuard, ShellResolver } from "./backends/types.js";
import { createToolRegistryPlugin } from "./runtime/tool-registry.js";
import { createPromptComposerPlugin } from "./runtime/prompt-composer.js";
import { createCompactorPlugin, type DefaultCompactorOptions } from "./runtime/compactor.js";
import { createLocalBackendPlugin } from "./backends/local.js";
import { createFsToolsPlugin } from "./plugins/fs-tools.js";
import { createShellToolPlugin } from "./plugins/shell-tool.js";
import { createCheckpointPlugin } from "./plugins/checkpoint.js";
import { createLspToolsPlugin } from "./plugins/lsp-tools.js";
import { createPostEditHooksPlugin } from "./plugins/post-edit-hooks.js";

export interface DefaultAppProfileOptions {
	readonly cwd: string;
	/** 路径边界策略（必填）：宿主传单源判定；测试 / CLI 传显式策略。 */
	readonly pathGuard: PathGuard;
	/** 整行命令 → 启动目标（宿主注入真 bash；不给则平台默认）。 */
	readonly shell?: ShellResolver;
	readonly baseSoul?: string;
	readonly compactor?: DefaultCompactorOptions;
}

/**
 * 标准默认 Profile（无特权入口）：不含 ModelTransport——模型通道由宿主以端口方式注入
 * （本应用注入的是 magpie 网关的 `MagpieTransport`）。
 */
export function createDefaultAppPlugins(options: DefaultAppProfileOptions): readonly PluginDef[] {
	return [
		createToolRegistryPlugin(),
		createPromptComposerPlugin(options.baseSoul),
		createCompactorPlugin(options.compactor),
		createLocalBackendPlugin(options.cwd, {
			pathGuard: options.pathGuard,
			...(options.shell ? { shell: options.shell } : {}),
		}),
		createFsToolsPlugin(),
		createShellToolPlugin(),
		createCheckpointPlugin(),
		createLspToolsPlugin(),
		createPostEditHooksPlugin(),
	];
}
