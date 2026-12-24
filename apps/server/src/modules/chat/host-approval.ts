import { createApprovalPlugin, type PluginDef, type ToolCallContext } from "@app/engine";
import type { StoredSettings } from "../settings/index.js";
import { assessToolCall, type RiskAssessment } from "./approval-policy.js";

/** Host callback used in interactive mode to ask the user about a risky tool call. */
export type HostApprovalRequest = (
	call: ToolCallContext,
	risk: RiskAssessment,
) => Promise<{ readonly approved: boolean; readonly reason?: string }>;

export interface HostApprovalPluginOptions {
	readonly settings: Pick<StoredSettings, "approvalEnabled" | "approvalRules">;
	/**
	 * interactive: risky commands matching the rule set ask the user through `requestApproval` (main chat).
	 * unattended: risky commands are denied immediately with `denyHint` (subagents, auto mode).
	 */
	readonly mode: "interactive" | "unattended";
	/** Required in interactive mode. */
	readonly requestApproval?: HostApprovalRequest;
	/** Unattended mode: explanation appended to the rule's reason when a risky command is denied. */
	readonly denyHint?: string;
	/** Unattended mode: fallback reason if a gated call somehow reaches decide(). */
	readonly unattendedReason?: string;
}

/**
 * Host approval middleware factory: single source for the "approval disabled → allow",
 * "rule hit → ask or deny", and fallback behavior shared by every session host.
 */
export function createHostApprovalPlugin(options: HostApprovalPluginOptions): PluginDef {
	const { settings } = options;
	if (options.mode === "unattended") {
		return createApprovalPlugin({
			predecide: (call) => {
				if (!settings.approvalEnabled) return { action: "allow" };
				const risk = assessToolCall(call.tool.name, call.args, settings.approvalRules);
				if (!risk) return { action: "allow" };
				return {
					action: "deny",
					reason: options.denyHint ? `${risk.reason} —— ${options.denyHint}` : risk.reason,
				};
			},
			decide: async () => ({
				allow: false,
				reason: options.unattendedReason ?? "This session cannot ask the user for approval.",
			}),
		});
	}
	return createApprovalPlugin({
		predecide: (call) =>
			settings.approvalEnabled && assessToolCall(call.tool.name, call.args, settings.approvalRules)
				? null
				: { action: "allow" },
		decide: async (call) => {
			if (!settings.approvalEnabled) return "allow";
			const risk = assessToolCall(call.tool.name, call.args, settings.approvalRules);
			if (!risk) return "allow";
			if (!options.requestApproval) return { allow: false, reason: "Approval handler is not configured." };
			const outcome = await options.requestApproval(call, risk);
			return outcome.approved ? "allow" : { allow: false, reason: outcome.reason ?? "用户拒绝了该操作" };
		},
	});
}
