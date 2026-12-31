import { useState } from "react";
import type { CompactionMark } from "@app/protocol";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";

/**
 * Subdued divider rendered in the transcript for a persisted compaction node.
 * Collapsed by default; expanding shows the structured summary (State / Pinned / Digest) read-only.
 */
export function CompactionDivider({ mark }: { mark: CompactionMark }) {
	const { t } = useI18n();
	const [open, setOpen] = useState(false);
	return (
		<div className={`compaction-divider${open ? " open" : ""}`}>
			<button
				type="button"
				className="compaction-divider-btn"
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}
			>
				<Icon name="archive" size={11} />
				<span className="compaction-divider-title">{t("chat.compaction.title")}</span>
				<span className="compaction-divider-meta">{open ? t("chat.compaction.collapseSummary") : t("chat.compaction.viewSummary")}</span>
				<Icon name={open ? "chevron-down" : "chevron-right"} size={11} />
			</button>
			{open && (
				<pre className="compaction-divider-summary">{mark.summary.trim() || t("chat.compaction.noSummary")}</pre>
			)}
		</div>
	);
}
