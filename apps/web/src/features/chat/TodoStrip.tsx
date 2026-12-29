import { useState } from "react";
import type { TodoItem } from "@app/protocol";
import { Icon } from "../../components/Icon";

/**
 * Conversation task checklist maintained by the `todo_write` tool; shown above the composer.
 * The close button clears the stored checklist (DELETE /api/conversations/:id/todos), not just hides it.
 */
export function TodoStrip({ todos, onClear }: { todos: readonly TodoItem[]; onClear?: () => Promise<void> | void }) {
	const [collapsed, setCollapsed] = useState(true);
	const [clearing, setClearing] = useState(false);
	const [clearError, setClearError] = useState(false);
	if (todos.length === 0) return null;
	const done = todos.filter((t) => t.status === "completed").length;
	const pct = Math.round((done / todos.length) * 100);
	const currentTask =
		todos.find((t) => t.status === "in_progress")?.content ??
		(done < todos.length ? todos.find((t) => t.status === "pending")?.content : undefined) ??
		[...todos].reverse().find((t) => t.status === "completed")?.content ??
		"";
	const clear = async () => {
		if (!onClear || clearing) return;
		setClearing(true);
		setClearError(false);
		try {
			await onClear();
		} catch {
			setClearError(true);
		} finally {
			setClearing(false);
		}
	};

	return (
		<div className="todo-strip" role="status" aria-label="任务清单">
			<div className="todo-strip-head">
				<button
					type="button"
					className="todo-strip-toggle"
					aria-expanded={!collapsed}
					data-tip={collapsed ? "展开任务清单" : "收起任务清单"}
					onClick={() => setCollapsed((c) => !c)}
				>
					<span className="todo-strip-count">{pct}%</span>
					<span className="todo-strip-current">{currentTask}</span>
					<span className="spacer" />
					<Icon name={collapsed ? "chevron-down" : "chevron-up"} size={12} />
				</button>
				{clearError && (
					<span className="todo-strip-error" role="alert">
						清空失败
					</span>
				)}
				<button
					type="button"
					className="todo-strip-close"
					onClick={() => void clear()}
					disabled={clearing || !onClear}
					data-tip={clearing ? "正在清空…" : "清空任务清单并关闭"}
					aria-label="清空任务清单并关闭"
				>
					<Icon name={clearing ? "spinner" : "x"} size={12} className={clearing ? "spin" : undefined} />
				</button>
			</div>
			{!collapsed && (
				<div className="todo-list">
					{todos.map((todo) => (
						<div key={todo.id} className={`todo-item ${todo.status}`}>
							<span className="todo-mark" aria-hidden="true">
								{todo.status === "completed" ? (
									<Icon name="check" size={10} />
								) : todo.status === "in_progress" ? (
									<Icon name="spinner" size={10} className="spin" />
								) : null}
							</span>
							<span className="todo-text">{todo.content}</span>
							{todo.priority === "high" && <span className="badge amber">高</span>}
							{todo.priority === "low" && <span className="badge">低</span>}
						</div>
					))}
				</div>
			)}
		</div>
	);
}
