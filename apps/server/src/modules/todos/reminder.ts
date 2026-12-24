import type { TodoItem } from "@app/protocol";

/**
 * Model steps without a `todo_write` call before an unfinished checklist counts as stale.
 * Mirrors mainstream harness cadence (Claude Code reminds after ~10 turns without a todo update).
 */
export const PLAN_REMINDER_STALE_STEPS = 10;
/** Minimum model steps between two checklist reminders (throttle so stale plans do not add tokens every step). */
export const PLAN_REMINDER_COOLDOWN_STEPS = 10;
const MAX_PLAN_LINES = 40;

export interface PlanReminderInput {
	readonly todos: readonly TodoItem[];
	/** Current 1-based model step in this turn. */
	readonly step: number;
	/** Model step on which the checklist was last written (0 = carried over from an earlier turn). */
	readonly lastUpdatedStep: number;
	/** Model step on which the last plan reminder was injected (0 = none yet this turn). */
	readonly lastReminderStep: number;
}

/** Unfinished means at least one pending/in_progress item; completed plans need no reminder. */
export function hasUnfinishedPlan(todos: readonly TodoItem[]): boolean {
	return todos.some((todo) => todo.status !== "completed");
}

function statusMark(status: TodoItem["status"]): string {
	if (status === "completed") return "[x]";
	if (status === "in_progress") return "[~]";
	return "[ ]";
}

/**
 * Builds a request-only `[Task plan]` reminder from the conversation's stored checklist.
 * Returns null most of the time: only when the plan has unfinished items, has not been written for
 * PLAN_REMINDER_STALE_STEPS steps, and no reminder was injected in the last PLAN_REMINDER_COOLDOWN_STEPS
 * steps. This keeps token cost zero while the model is updating normally and throttles stale nudges.
 */
export function buildPlanReminder(input: PlanReminderInput): string | null {
	const { todos, step, lastUpdatedStep, lastReminderStep } = input;
	if (!hasUnfinishedPlan(todos)) return null;
	if (step - lastUpdatedStep < PLAN_REMINDER_STALE_STEPS) return null;
	if (step - lastReminderStep < PLAN_REMINDER_COOLDOWN_STEPS) return null;
	const done = todos.filter((todo) => todo.status === "completed").length;
	const lines = todos.slice(0, MAX_PLAN_LINES).map((todo) => `- ${statusMark(todo.status)} ${todo.content}`);
	if (todos.length > MAX_PLAN_LINES) lines.push(`- … ${todos.length - MAX_PLAN_LINES} more items`);
	return [
		`[Task plan] The checklist has not been updated for ${step - lastUpdatedStep} steps (${done}/${todos.length} completed). Reconcile it with actual progress: call todo_write with the full updated list (mark finished items completed, keep at most one in_progress, rewrite it if the work changed, or clear it with [] when finished).`,
		...lines,
	].join("\n");
}
