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

const PAUSE_REASON_LABEL: Record<string, string> = {
	user: "用户暂停",
	needs_input: "等待回答问题",
	preflight: "运行前预检未通过",
	confirm_milestone: "等待确认阶段完成",
	stagnant: "连续无改善",
	audit_exhausted: "审计未通过次数达上限",
	audit_needs_human: "审计需人工裁决",
	budget: "迭代/预算上限",
	check_tampered: "冻结验收文件被改动",
	mutation_dirty: "反证还原失败",
	mutation_weak: "检查反证未通过",
	error: "连续失败",
	final_checks: "最终验收未通过",
	executor_lost: "执行会话丢失",
	delivery_blocked: "交付被阻断",
};

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/** Contextual system-notification title/body for an auto-run alert (same per-event notification toggle as chat). */
export function autoAlertNotification(eventId: SoundEventId, info: AutoAlertInfo): { title: string; body: string } {
	const goal = info.goal?.trim() ? `「${clip(info.goal, 60)}」` : "自动任务";
	const applyStatus = info.applyStatus ?? null;
	if ((applyStatus === "failed" || applyStatus === "rolled_back") && info.status !== "failed") {
		return {
			title: "自动任务应用失败",
			body: `${goal}应用到工作区失败，请打开自动任务查看交付报告与原因。`,
		};
	}
	if (info.status === "awaiting_confirm") {
		return {
			title: "自动任务待确认章程",
			body: `${goal}已完成章程起草，等待你确认后开始运行。`,
		};
	}
	if (eventId === "question") {
		const reason = info.pauseReason ? (PAUSE_REASON_LABEL[info.pauseReason] ?? info.pauseReason) : "";
		return {
			title: "自动任务需要你处理",
			body: `${goal}已暂停，等待你回答或处理${reason ? `（${reason}）` : ""}。`,
		};
	}
	if (eventId === "error") {
		const detail = info.error?.trim() ? `：${clip(info.error, 160)}` : "，请查看错误原因";
		return {
			title: "自动任务失败",
			body: `${goal}运行失败${detail}。`,
		};
	}
	if (eventId === "aborted") {
		return {
			title: "自动任务已停止",
			body: `${goal}已停止/取消。`,
		};
	}
	if (eventId === "turnEnd") {
		return {
			title: "自动任务已完成",
			body: `${goal}已完成，等待你审阅并应用。`,
		};
	}
	return { title: "自动任务更新", body: `${goal}状态已更新。` };
}
