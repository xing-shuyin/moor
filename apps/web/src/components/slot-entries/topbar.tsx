import type { SlotEntry } from "../../slots";
import { Slot } from "../../slots";
import { UpdateButton } from "../../features/update/UpdateButton";
import { AnalysisEntry } from "../../features/analysis/AnalysisEntry";
import { Dropdown } from "../Dropdown";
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
	/** Active conversation for the analysis entry (null while a subagent / ACP viewer is shown). */
	readonly conversationId?: string | null;
	readonly conversationTitle?: string;
	/** Opens the conversation analysis dialog — rendered by `App.tsx`, outside this Dropdown's lifetime. */
	readonly onOpenAnalysis?: (conversationId: string, conversationTitle?: string) => void;
}

/**
 * Contributions for the `topbar.primary` slot: the two sidebar collapse toggles on the left, the
 * running background-task badge and the "more" menu on the right. The menu keeps the bottom bar
 * uncrowded: conversation analysis and plugin entries (`topbar.menu` slot, e.g. the QQ bot) live in it.
 */
export function topBarSlotEntries(params: TopBarSlotParams): SlotEntry[] {
	const { leftCollapsed, rightCollapsed, toggleLeft, toggleRight, bgTaskRunning, bgTasksOpen, onOpenBgTasks, onNewChat, conversationId, conversationTitle, onOpenAnalysis } = params;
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
			id: "topbar.more",
			slot: "topbar.primary",
			align: "end",
			order: 8,
			render: () => (
				<Dropdown
					className="topbar-more-menu"
					variant="icon"
					align="right"
					direction="down"
					title="更多"
					tipAlign="end"
					trigger={<Icon name="more" size={15} />}
				>
					{(close) => (
						<>
							<div className="dropdown-label">工具</div>
							{conversationId ? (
								<AnalysisEntry
									variant="menu"
									onOpen={() => onOpenAnalysis?.(conversationId, conversationTitle)}
									onOpened={close}
								/>
							) : (
								<div className="dropdown-item disabled" aria-disabled="true">
									<span className="di-main">对话分析</span>
									<span className="di-sub">当前视图不可用</span>
								</div>
							)}
							{/* Plugin-contributed menu rows (e.g. QQ bot): any click inside closes the menu. */}
							<div className="topbar-more-plugins" onClick={close}>
								<Slot slot="topbar.menu" />
							</div>
						</>
					)}
				</Dropdown>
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
