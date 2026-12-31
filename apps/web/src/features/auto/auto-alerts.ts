import { t } from "../../i18n";
import type { SoundEventId } from "@app/protocol";

export interface AutoAlertState {
	status?: string | null;
	pauseReason?: string | null;
	applyStatus?: string | null;
}

export interface AutoAlertInfo extends AutoAlertState {
	goal?: string | null;
	error?: string | null;
}

/**
 * Map an auto-run lifecycle transition to the SAME sound event ids used by chat turns (so the Settings →
 * 声音与通知 toggles/presets/volume apply unchanged):
 * - 需要你确认/回答/处理 → question
 * - 失败 / 自动应用失败 → error
 * - 取消 / 用户暂停 → aborted
 * - 完成 → turnEnd
 */
export function autoSoundEvent(previous: AutoAlertState | null | undefined, next: AutoAlertState): SoundEventId | null {
	if (!previous) return null;
	const statusChanged = previous.status !== next.status;
	const applyStatus = next.applyStatus ?? null;
	const previousApplyStatus = previous.applyStatus ?? null;

	if (!statusChanged) {
		if (next.status === "paused" && previous.pauseReason !== next.pauseReason) {
			return next.pauseReason === "user" ? "aborted" : "question";
		}
		if (applyStatus !== previousApplyStatus && (applyStatus === "failed" || applyStatus === "rolled_back")) return "error";
		return null;
	}

	switch (next.status) {
		case "awaiting_confirm":
		case "needs_input":
			return "question";
		case "paused":
			return next.pauseReason === "user" ? "aborted" : "question";
		case "failed":
			return "error";
		case "cancelled":
			return "aborted";
		case "done":
			return "turnEnd";
		default:
			return null;
	}
}

function pauseReasonLabel(reason: string): string {
	switch (reason) {
		case "user": return t("auto.pause.user");
		case "needs_input": return t("auto.pause.needsInput");
		case "preflight": return t("auto.pause.preflight");
		case "confirm_milestone": return t("auto.pause.confirmMilestone");
		case "stagnant": return t("auto.pause.stagnant");
		case "audit_exhausted": return t("auto.pause.auditExhausted");
		case "audit_needs_human": return t("auto.pause.auditNeedsHuman");
		case "budget": return t("auto.pause.budget");
		case "check_tampered": return t("auto.pause.checkTampered");
		case "mutation_dirty": return t("auto.pause.mutationDirty");
		case "mutation_weak": return t("auto.pause.mutationWeak");
		case "error": return t("auto.pause.error");
		case "final_checks": return t("auto.pause.finalChecks");
		case "executor_lost": return t("auto.pause.executorLost");
		case "delivery_blocked": return t("auto.pause.deliveryBlocked");
		default: return reason;
	}
}

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Contextual system-notification title/body for an auto-run alert (same per-event notification toggle as chat). */
export function autoAlertNotification(eventId: SoundEventId, info: AutoAlertInfo): { title: string; body: string } {
	const goal = info.goal?.trim() ? t("auto.alert.goalQuote", { goal: clip(info.goal, 60) }) : t("auto.alert.goalDefault");
	const applyStatus = info.applyStatus ?? null;
	if ((applyStatus === "failed" || applyStatus === "rolled_back") && info.status !== "failed") {
		return {
			title: t("auto.alert.applyFailedTitle"),
			body: t("auto.alert.applyFailedBody", { goal }),
		};
	}
	if (info.status === "awaiting_confirm") {
		return {
			title: t("auto.alert.confirmTitle"),
			body: t("auto.alert.confirmBody", { goal }),
		};
	}
	if (eventId === "question") {
		const reason = info.pauseReason ? pauseReasonLabel(info.pauseReason) : "";
		return {
			title: t("auto.alert.actionNeededTitle"),
			body: t("auto.alert.actionNeededBody", {
				goal,
				reason: reason ? t("auto.alert.reasonWrap", { reason }) : "",
			}),
		};
	}
	if (eventId === "error") {
		const detail = info.error?.trim() ? clip(info.error, 160) : "";
		return {
			title: t("auto.alert.failedTitle"),
			body: detail
				? t("auto.alert.failedBodyWithDetail", { goal, detail })
				: t("auto.alert.failedBodyGeneric", { goal }),
		};
	}
	if (eventId === "aborted") {
		return {
			title: t("auto.alert.stoppedTitle"),
			body: t("auto.alert.stoppedBody", { goal }),
		};
	}
	if (eventId === "turnEnd") {
		return {
			title: t("auto.alert.doneTitle"),
			body: t("auto.alert.doneBody", { goal }),
		};
	}
	return { title: t("auto.alert.updateTitle"), body: t("auto.alert.updateBody", { goal }) };
}
