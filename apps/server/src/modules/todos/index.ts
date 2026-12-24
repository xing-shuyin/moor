import type { Express } from "express";
import type { TodoItem } from "@app/protocol";
import { handle, param } from "../../http/handle.js";
import type { TodoService } from "./service.js";

export { TodoService, type TodoInputItem } from "./service.js";
export {
	buildPlanReminder,
	hasUnfinishedPlan,
	PLAN_REMINDER_COOLDOWN_STEPS,
	PLAN_REMINDER_STALE_STEPS,
	type PlanReminderInput,
} from "./reminder.js";

export interface TodoRouteHooks {
	/** Clears the checklist for a conversation (also resets active-turn reminders and notifies clients). */
	clearTodos?: (conversationId: string) => Promise<TodoItem[]>;
}

export function registerTodoRoutes(app: Express, todos: TodoService, hooks: TodoRouteHooks = {}): void {
	app.get(
		"/api/conversations/:id/todos",
		handle(async (req) => todos.get(param(req, "id"))),
	);

	app.delete(
		"/api/conversations/:id/todos",
		handle(async (req) => {
			const id = param(req, "id");
			return hooks.clearTodos ? await hooks.clearTodos(id) : await todos.set(id, []);
		}),
	);
}
