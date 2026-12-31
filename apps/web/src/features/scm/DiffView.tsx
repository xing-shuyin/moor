import { useMemo, useState } from "react";
import { useI18n } from "../../i18n";
import { buildSplitRows } from "./diff-utils";

export interface HunkDiffActions {
	staged: boolean;
	onAction: (hunkIndex: number, action: "stage" | "unstage" | "discard") => void;
	/** Disable the buttons while a request is in flight. */
	disabled?: boolean;
}

export interface DiffViewProps {
	text: string;
	emptyText?: string;
	/** When provided, hunk headers get inline stage/unstage/discard buttons (unified view only). */
	hunkActions?: HunkDiffActions;
}

function SplitDiff({ text }: { text: string }) {
	const rows = useMemo(() => buildSplitRows(text), [text]);
	return (
		<div className="diff-split">
			{rows.map((row, i) => {
				if (row.kind === "full") {
					return (
						<div key={i} className={`diff-line ${row.cls}`}>
							{row.text || " "}
						</div>
					);
				}
				return (
					<div key={i} className="diff-split-row">
						<div className={`diff-split-cell ${row.left ? row.left.cls : "diff-split-empty"}`}>{row.left ? row.left.text : ""}</div>
						<div className={`diff-split-cell ${row.right ? row.right.cls : "diff-split-empty"}`}>{row.right ? row.right.text : ""}</div>
					</div>
				);
			})}
		</div>
	);
}

/** Unified / split diff renderer shared by the SCM modal, the right git panel and the PR files tab. */
export function DiffView({ text, emptyText, hunkActions }: DiffViewProps) {
	const { t } = useI18n();
	const [mode, setMode] = useState<"unified" | "split">("unified");
	const canSplit = !hunkActions && text.trim().length > 0;
	if (!text.trim()) {
		return <div className="files-placeholder">{emptyText ?? t("scm.changes.selectFileToView")}</div>;
	}
	const toggle = canSplit ? (
		<div className="diff-mode-toggle">
			<button type="button" className={`btn sm ${mode === "unified" ? "primary" : "ghost"}`} onClick={() => setMode("unified")}>
				{t("scm.diff.unifiedView")}
			</button>
			<button type="button" className={`btn sm ${mode === "split" ? "primary" : "ghost"}`} onClick={() => setMode("split")}>
				{t("scm.diff.splitView")}
			</button>
		</div>
	) : null;
	if (mode === "split" && canSplit) {
		return (
			<div className="diff-wrap">
				{toggle}
				<SplitDiff text={text} />
			</div>
		);
	}
	let hunkIndex = 0;
	return (
		<div className="diff-wrap">
			{toggle}
			<div className="diff-view">
				{text.split("\n").map((line, i) => {
					if (line.startsWith("@@") && hunkActions) {
						const idx = hunkIndex++;
						const { staged, onAction, disabled } = hunkActions;
						return (
							<div key={i} className="diff-line diff-hunk diff-hunk-interactive">
								<span className="mono">{line}</span>
								<span className="diff-hunk-btns">
									{staged ? (
										<button type="button" className="btn sm ghost" disabled={disabled} onClick={() => onAction(idx, "unstage")}>
											{t("scm.diff.unstageThisHunk")}
										</button>
									) : (
										<button type="button" className="btn sm ghost" disabled={disabled} onClick={() => onAction(idx, "stage")}>
											{t("scm.diff.stageThisHunk")}
										</button>
									)}
									{!staged && (
										<button type="button" className="btn sm ghost danger-text" disabled={disabled} onClick={() => onAction(idx, "discard")}>
											{t("scm.diff.discardThisHunk")}
										</button>
									)}
								</span>
							</div>
						);
					}
					let cls = "";
					if (line.startsWith("+++") || line.startsWith("---")) cls = "diff-meta";
					else if (line.startsWith("@@")) cls = "diff-hunk";
					else if (line.startsWith("+")) cls = "diff-add";
					else if (line.startsWith("-")) cls = "diff-del";
					else if (line.startsWith("diff ") || line.startsWith("index ")) cls = "diff-meta";
					return (
						<div key={i} className={`diff-line ${cls}`}>
							{line || " "}
						</div>
					);
				})}
			</div>
		</div>
	);
}
