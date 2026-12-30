import { Icon } from "../../components/Icon";

export interface AnalysisEntryProps {
	/** Called when the entry is activated; the dialog itself is owned by the caller. */
	readonly onOpen: () => void;
	/** `menu` renders a `.dropdown-item` row (top-bar menu); `bottombar` is the legacy inline status-bar button. */
	readonly variant?: "menu" | "bottombar";
	/** Called right after the dialog opens — the top-bar menu uses it to close itself. */
	readonly onOpened?: () => void;
}

/**
 * Trigger row/button for the conversation analysis dialog. The dialog is deliberately NOT rendered here:
 * the entry lives inside the top-bar `Dropdown`, which unmounts its children as soon as the menu closes
 * (`onOpened` → close), so dialog state has to live above it (see `App.tsx`'s `analysisTarget`).
 */
export function AnalysisEntry({ onOpen, variant = "menu", onOpened }: AnalysisEntryProps) {
	const show = () => {
		onOpen();
		onOpened?.();
	};

	return variant === "menu" ? (
		<button type="button" className="dropdown-item" aria-label="对话分析" onClick={show}>
			<span className="di-main" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
				<Icon name="chart" size={13} />
				对话分析
			</span>
			<span className="di-sub">时间分段 · 工具统计 · 花费</span>
		</button>
	) : (
		<button
			type="button"
			className="item analysis-entry"
			data-tip="对话分析：时间分段 / 工具统计 / 花费·缓存·速度时间线"
			data-tip-align="end"
			aria-label="对话分析"
			onClick={show}
		>
			<Icon name="chart" size={11} className="stat-ico" />
			<span className="stat-v">分析</span>
		</button>
	);
}
