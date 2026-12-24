import { useState } from "react";
import type { CompactionMark } from "@app/protocol";
import { Icon } from "../../components/Icon";

/**
 * Subdued divider rendered in the transcript for a persisted compaction node.
 * Collapsed by default; expanding shows the structured summary (State / Pinned / Digest) read-only.
 */
export function CompactionDivider({ mark }: { mark: CompactionMark }) {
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
				<span className="compaction-divider-title">上下文已压缩</span>
				<span className="compaction-divider-meta">{open ? "收起摘要" : "查看摘要"}</span>
				<Icon name={open ? "chevron-down" : "chevron-right"} size={11} />
			</button>
			{open && (
				<pre className="compaction-divider-summary">{mark.summary.trim() || "（无摘要）"}</pre>
			)}
		</div>
	);
}
