import { DISPLAY_OPTIONS, displayLabel, type DisplaySettings } from "../../display";
import type { SessionStats } from "../../features/chat/session-stats";
import type { SlotEntry } from "../../slots";
import { Dropdown } from "../Dropdown";
import { Icon } from "../Icon";
import { StatusStats } from "../StatusStats";
import { t } from "../../i18n";

export interface BottomBarSlotParams {
	readonly wsConnected: boolean;
	readonly streaming: boolean;
	readonly display: DisplaySettings;
	readonly onApplyDisplay: (next: DisplaySettings) => void;
	/** Stats to show on the right (viewers pass EMPTY_SESSION_STATS while a subagent/ACP view is active). */
	readonly stats: SessionStats;
}

/** Contributions for the `bottombar` slot: merged connection/generating indicator, display mode menu and live stats.
 *  Conversation analysis and plugin entries live in the top-bar "more" menu (`topbar.menu`), not here. */
export function bottomBarSlotEntries(params: BottomBarSlotParams): SlotEntry[] {
	const tr = t;
	const { wsConnected, streaming, display, onApplyDisplay, stats } = params;
	// One indicator for connection + generating: disconnected wins, then busy, else idle-connected.
	const state = !wsConnected
		? { dot: "err", label: tr("shell.bottom.disconnected"), tip: tr("shell.bottom.disconnectedTip") }
		: streaming
			? { dot: "busy", label: tr("shell.bottom.generating"), tip: tr("shell.bottom.connectedBusyTip") }
			: { dot: "ok", label: tr("shell.bottom.connected"), tip: tr("shell.bottom.connectedTip") };
	return [
		{
			id: "bottom.status",
			slot: "bottombar",
			align: "start",
			order: 1,
			render: () => (
				<span className="item" title={state.tip}>
					<span className={`status-dot ${state.dot}`} />
					{state.label}
				</span>
			),
		},
		{
			id: "bottom.display",
			slot: "bottombar",
			align: "start",
			order: 18,
			render: () => (
				<Dropdown
					className="display-mode-dropdown"
					align="left"
					title={tr("shell.bottom.mode")}
					trigger={<span className="display-mode-text">{displayLabel(display)}</span>}
				>
					{(close) => (
						<>
							<div className="dropdown-label">{tr("shell.bottom.chatMode")}</div>
							{DISPLAY_OPTIONS.map((opt) => {
								const active = display.mode === opt.mode && (opt.mode !== "quiet" || display.quietStyle === opt.quietStyle);
								return (
									<button
										key={opt.id}
										type="button"
										className={`dropdown-item${active ? " selected" : ""}`}
										title={opt.hint}
										onClick={() => {
											onApplyDisplay({ mode: opt.mode, quietStyle: opt.quietStyle ?? display.quietStyle });
											close();
										}}
									>
										<span className="di-main" style={{ display: "flex", flexDirection: "column", gap: 1, whiteSpace: "normal" }}>
											<span>{opt.label}</span>
											<span className="faint" style={{ fontSize: 10.5 }}>
												{opt.hint}
											</span>
										</span>
										{active && (
											<span className="di-check">
												<Icon name="check" size={12} />
											</span>
										)}
									</button>
								);
							})}
						</>
					)}
				</Dropdown>
			),
		},
		{
			id: "bottom.stats",
			slot: "bottombar",
			align: "end",
			order: 20,
			render: () => <StatusStats stats={stats} />,
		},
	];
}
