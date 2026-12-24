import {
	AgentSession,
	type CoreMessage,
	type ModelRef,
	type PluginHost,
	type SessionContextSettings,
	type SessionRetrySettings,
	type ThinkingLevel,
	type ToolPolicy,
	type TranscriptStore,
} from "@app/engine";
import type { PromptContextStrategy, PromptProfile } from "@app/protocol";
import { resolveActivePromptProfile } from "../prompts/index.js";
import type { StoredSettings } from "../settings/index.js";
import { MODEL_STEP_MAX_RETRIES } from "./magpie-transport.js";

/** Host runtime settings derived from the active prompt profile, shared by every AgentSession. */
export interface SessionRuntimeSettings {
	readonly profile: PromptProfile;
	readonly contextStrategy: PromptContextStrategy;
	readonly modelCompactionEnabled: boolean;
}

export function resolveSessionRuntime(settings: StoredSettings): SessionRuntimeSettings {
	const profile = resolveActivePromptProfile(settings);
	const contextStrategy = profile.context;
	return {
		profile,
		contextStrategy,
		modelCompactionEnabled: contextStrategy.autoCompact && contextStrategy.modelCompaction,
	};
}

/** Minimal model-catalog lookup needed for context-window thresholds (satisfied by `ModelTransport`). */
export type ModelInfoLookup = (model: ModelRef) => { readonly contextWindow?: number } | undefined;

export interface SessionContextHookOptions {
	readonly model: ModelRef;
	readonly getModelInfo: ModelInfoLookup;
	readonly strategy: PromptContextStrategy;
	readonly modelCompactionEnabled: boolean;
}

/**
 * Context-compaction thresholds and model retry settings for one session.
 * Single source for the main conversation, subagents and auto-mode sessions.
 */
export function buildSessionContextHooks(options: SessionContextHookOptions): {
	readonly getContextSettings: () => SessionContextSettings;
	readonly getRetrySettings: () => SessionRetrySettings;
} {
	const { model, getModelInfo, strategy, modelCompactionEnabled } = options;
	return {
		getContextSettings: () => {
			const info = getModelInfo(model);
			const rawWindow = info?.contextWindow;
			const window = typeof rawWindow === "number" && rawWindow > 0 ? rawWindow : undefined;
			const softCapTokens =
				strategy.autoCompact && window ? Math.floor(window * strategy.compactThreshold) : undefined;
			const nudgeTokens =
				modelCompactionEnabled && window ? Math.floor(window * strategy.compactNudgeThreshold) : undefined;
			return {
				...(softCapTokens ? { softCapTokens } : {}),
				...(nudgeTokens ? { nudgeTokens } : {}),
				modelCompactionEnabled,
				keepRecent: strategy.keepRecentMessages,
				...(strategy.compactInstructions.trim()
					? { autoCompactionInstructions: strategy.compactInstructions.trim() }
					: {}),
			};
		},
		getRetrySettings: () => ({ maxRetries: MODEL_STEP_MAX_RETRIES }),
	};
}

export interface HostAgentSessionOptions {
	readonly id: string;
	readonly host: PluginHost;
	readonly cwd: string;
	readonly model: ModelRef;
	readonly thinkingLevel?: ThinkingLevel;
	readonly policy?: ToolPolicy;
	readonly transcript?: TranscriptStore;
	readonly maxSteps?: number;
	/** Profile/context runtime; any `PreparedSessionPrompt` satisfies this shape. */
	readonly runtime: SessionRuntimeSettings;
	readonly getModelInfo: ModelInfoLookup;
	/** Optional host request-only messages per model step (never persisted). */
	readonly getEphemeralMessages?: (step: number) => readonly CoreMessage[] | undefined;
}

/**
 * Build a host `AgentSession` with the canonical context-compaction hooks, retry settings
 * and overflow-compaction flag. Hosts still own the host/transcript/session lifecycle.
 */
export function createHostAgentSession(options: HostAgentSessionOptions): AgentSession {
	const { contextStrategy, modelCompactionEnabled } = options.runtime;
	return new AgentSession({
		id: options.id,
		host: options.host,
		cwd: options.cwd,
		model: options.model,
		...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
		...(options.policy !== undefined ? { policy: options.policy } : {}),
		...(options.transcript !== undefined ? { transcript: options.transcript } : {}),
		...(options.maxSteps !== undefined ? { maxSteps: options.maxSteps } : {}),
		autoCompactOnOverflow: contextStrategy.autoCompact,
		...(options.getEphemeralMessages ? { getEphemeralMessages: options.getEphemeralMessages } : {}),
		...buildSessionContextHooks({
			model: options.model,
			getModelInfo: options.getModelInfo,
			strategy: contextStrategy,
			modelCompactionEnabled,
		}),
	});
}
