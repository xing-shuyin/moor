import type { StoredSettings } from "../settings/service.js";

/**
 * Default on-demand tools: built-ins whose engine plugins declare `defaultExposure: "deferred"`.
 * Users can override the whole list in Settings → 工具 (built-in and MCP tool names are both allowed).
 */
export const DEFAULT_DEFERRED_TOOLS: readonly string[] = [
	"list_models",
	"cancel_subagent",
	"list_subagents",
	"wait_subagent",
	"read_conversation",
	"start_conversation",
	"memory",
	"schedule_task",
];

/** Effective on-demand tool names for a settings snapshot. */
export function resolveDeferredTools(settings: Pick<StoredSettings, "deferredTools">): string[] {
	const list = settings.deferredTools ?? DEFAULT_DEFERRED_TOOLS;
	return [...new Set(list.map((name) => name.trim()).filter(Boolean))];
}

/**
 * Built-in tools whose engine default is deferred but which the user removed from the on-demand list:
 * they must be force-revealed (`ToolPolicy.reveal`) so they are sent inline again.
 */
export function revealToolsFor(deferredTools: readonly string[]): string[] {
	const deferred = new Set(deferredTools);
	return DEFAULT_DEFERRED_TOOLS.filter((name) => !deferred.has(name));
}

/** Dynamic guideline for the `tool_search` plugin, listing the currently on-demand tools. */
export function buildToolSearchGuideline(deferredTools: readonly string[]): string {
	if (deferredTools.length === 0) {
		return "All tools are currently loaded directly, so `tool_search` is not needed.";
	}
	return `These tools are loaded on demand to save context (they are NOT in your tool list until activated): ${deferredTools.join(", ")}. When a task needs one of them, call \`tool_search\` with a keyword (e.g. "schedule", "memory", "model", "mcp") or an empty query to activate all of them, then call the activated tool on the next step. Always check this before telling the user a capability is unavailable.`;
}
