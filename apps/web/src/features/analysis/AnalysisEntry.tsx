import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";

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
	const { t } = useI18n();
	const show = () => {
		onOpen();
		onOpened?.();
	};

	return variant === "menu" ? (
		<button type="button" className="dropdown-item" aria-label={t("analysis.entry.title")} onClick={show}>
			<span className="di-main" style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
				<Icon name="chart" size={13} />
				{t("analysis.entry.title")}
			</span>
			<span className="di-sub">{t("analysis.entry.subtitle")}</span>
		</button>
	) : (
		<button
			type="button"
			className="item analysis-entry"
			data-tip={t("analysis.entry.tip")}
			data-tip-align="end"
			aria-label={t("analysis.entry.title")}
			onClick={show}
		>
			<Icon name="chart" size={11} className="stat-ico" />
			<span className="stat-v">{t("analysis.entry.short")}</span>
		</button>
	);
}
