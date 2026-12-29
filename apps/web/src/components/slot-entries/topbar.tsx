import type { SlotEntry } from "../../slots";
import { UpdateButton } from "../../features/update/UpdateButton";
import { Icon } from "../Icon";

export interface TopBarSlotParams {
	readonly leftCollapsed: boolean;
	readonly rightCollapsed: boolean;
	readonly toggleLeft: () => void;
	readonly toggleRight: () => void;
	readonly bgTaskRunning: number;
	readonly bgTasksOpen: boolean;
	readonly onOpenBgTasks: () => void;
	readonly onNewChat?: () => void;
}

/**
 * Contributions for the `topbar.primary` slot: the two sidebar collapse toggles on the left
 * and the running background-task badge on the right.
 */
export function topBarSlotEntries(params: TopBarSlotParams): SlotEntry[] {
	const { leftCollapsed, rightCollapsed, toggleLeft, toggleRight, bgTaskRunning, bgTasksOpen, onOpenBgTasks, onNewChat } = params;
	return [
		{
			id: "topbar.toggle-left",
			slot: "topbar.primary",
			align: "start",
			order: 1,
			render: () => (
				<button
					type="button"
					className={`icon-btn${!leftCollapsed ? " active" : ""}`}
					data-tip="左侧栏"
					aria-label="左侧栏"
					onClick={toggleLeft}
				>
					<Icon name="panel-left" size={15} />
				</button>
			),
		},
		...(onNewChat
			? [
					{
						id: "topbar.mobile-new-chat",
						slot: "topbar.primary" as const,
						align: "start" as const,
						order: 2,
						render: () => (
							<button
								type="button"
								className="icon-btn mobile-top-new-chat"
								data-tip="新建对话"
								data-tip-align="start"
								aria-label="新建对话"
								onClick={onNewChat}
							>
								<Icon name="plus" size={20} />
							</button>
						),
					},
				]
			: []),
		{
			id: "topbar.update",
			slot: "topbar.primary",
			align: "end",
			order: 4,
			render: () => <UpdateButton />,
		},
		{
			id: "topbar.bg-tasks",
			slot: "topbar.primary",
			align: "end",
			order: 5,
			render: () => (
				<button
					type="button"
					className={`icon-btn bg-tasks-btn${bgTasksOpen ? " active" : ""}`}
					data-tip={bgTaskRunning > 0 ? `后台任务（${bgTaskRunning} 个运行中）` : "后台任务"}
					data-tip-align="end"
					aria-label="后台任务"
					onClick={onOpenBgTasks}
				>
					<Icon name="layers" size={15} />
					{bgTaskRunning > 0 && <span className="bg-tasks-badge">{bgTaskRunning}</span>}
				</button>
			),
		},
		{
			id: "topbar.toggle-right",
			slot: "topbar.primary",
			align: "end",
			order: 9,
			render: () => (
				<button
					type="button"
					className={`icon-btn${!rightCollapsed ? " active" : ""}`}
					data-tip="右侧面板"
					aria-label="右侧面板"
					onClick={toggleRight}
				>
					<Icon name="panel-right" size={15} />
				</button>
			),
		},

	];
}
