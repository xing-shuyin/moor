import type { TodoItem } from "@app/protocol";
import { describe, expect, it } from "vitest";
import {
	buildPlanReminder,
	hasUnfinishedPlan,
	PLAN_REMINDER_COOLDOWN_STEPS,
	PLAN_REMINDER_STALE_STEPS,
} from "./reminder.js";

const todos: TodoItem[] = [
	{ id: "1", content: "Inspect the code", status: "completed", priority: "high" },
	{ id: "2", content: "Implement the change", status: "in_progress" },
	{ id: "3", content: "Run tests", status: "pending", priority: "low" },
];

describe("buildPlanReminder", () => {
	it("returns null when there is no plan or every item is completed", () => {
		expect(buildPlanReminder({ todos: [], step: 100, lastUpdatedStep: 0, lastReminderStep: 0 })).toBeNull();
		const completed = todos.map((todo) => ({ ...todo, status: "completed" as const }));
		expect(hasUnfinishedPlan(completed)).toBe(false);
		expect(buildPlanReminder({ todos: completed, step: 100, lastUpdatedStep: 0, lastReminderStep: 0 })).toBeNull();
	});

	it("stays silent while the checklist is fresh and only fires once it is stale", () => {
		const fresh = buildPlanReminder({
			todos,
			step: PLAN_REMINDER_STALE_STEPS - 1,
			lastUpdatedStep: 0,
			lastReminderStep: 0,
		});
		expect(fresh).toBeNull();
		const stale = buildPlanReminder({
			todos,
			step: PLAN_REMINDER_STALE_STEPS,
			lastUpdatedStep: 0,
			lastReminderStep: 0,
		});
		expect(stale).toContain(`has not been updated for ${PLAN_REMINDER_STALE_STEPS} steps (1/3 completed)`);
		expect(stale).toContain("- [x] Inspect the code");
		expect(stale).toContain("- [~] Implement the change");
		expect(stale).toContain("- [ ] Run tests");
		expect(stale).toContain("todo_write");
	});

	it("throttles repeats by cooldown and resets after a write", () => {
		const step = PLAN_REMINDER_STALE_STEPS * 2;
		expect(
			buildPlanReminder({
				todos,
				step,
				lastUpdatedStep: 0,
				lastReminderStep: step - (PLAN_REMINDER_COOLDOWN_STEPS - 1),
			}),
		).toBeNull();
		expect(
			buildPlanReminder({
				todos,
				step,
				lastUpdatedStep: 0,
				lastReminderStep: step - PLAN_REMINDER_COOLDOWN_STEPS,
			}),
		).toContain("[Task plan]");
		// A fresh todo_write resets staleness immediately.
		expect(buildPlanReminder({ todos, step, lastUpdatedStep: step, lastReminderStep: 0 })).toBeNull();
	});

	it("caps very long checklists", () => {
		const many: TodoItem[] = Array.from({ length: 45 }, (_, index) => ({
			id: String(index),
			content: `Item ${index}`,
			status: "pending",
		}));
		const text = buildPlanReminder({
			todos: many,
			step: PLAN_REMINDER_STALE_STEPS,
			lastUpdatedStep: 0,
			lastReminderStep: 0,
		});
		expect(text).toContain("- [ ] Item 39");
		expect(text).not.toContain("- [ ] Item 40");
		expect(text).toContain("… 5 more items");
	});
});
