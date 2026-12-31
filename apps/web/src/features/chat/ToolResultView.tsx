import { useMemo, useState } from "react";
import { Icon } from "../../components/Icon";
import { highlightSource } from "../../markdown";
import { splitHighlightedLines } from "../files/FilePreviewBody";
import {
	detectResultView,
	parseFileList,
	parseGrepOutput,
	splitDisplayLines,
	windowLines,
	type GrepGroup,
	type OutputMode,
} from "./tool-result";
import type { DiffLine, ToolLikeCall } from "./tool-detail";
import { useI18n } from "../../i18n";

const MAX_PREVIEW_LINES = 12;
const MAX_PREVIEW_CHARS = 900;

/** Compact red/green line diff shared by `edit` arguments and diff-like tool results. */
export function ToolDiffBlock({ lines }: { lines: readonly DiffLine[] }) {
	const { t } = useI18n();
	return (
		<div className="tool-diff" role="group" aria-label={t("chat.tool.diffAria")} tabIndex={0}>
			{lines.map((line, index) => (
				<div key={index} className={`tool-diff-line ${line.kind}`}>
					<span className="tool-diff-sign" aria-hidden="true">
						{line.kind === "add" ? "+" : line.kind === "del" ? "−" : line.kind === "hunk" ? "@" : " "}
					</span>
					<span className="tool-diff-text">{line.text || " "}</span>
				</div>
			))}
		</div>
	);
}

function TerminalOutput({ lines }: { lines: readonly string[] }) {
	const { t } = useI18n();
	let inStderr = false;
	return (
		<div className="tool-terminal" role="region" aria-label={t("chat.tool.terminalAria")} tabIndex={0}>
			{lines.map((line, index) => {
				const trimmed = line.trim();
				if (trimmed === "[stderr]") inStderr = true;
				const tone =
					trimmed === "[timed out]" || trimmed === "[aborted]"
						? "warn"
						: trimmed === "[stderr]"
							? "marker"
							: inStderr
								? "stderr"
								: "";
				return (
					<div key={index} className={`tool-terminal-line${tone ? ` ${tone}` : ""}`}>
						{trimmed === "[stderr]" ? <span className="tool-terminal-tag">stderr</span> : line || " "}
					</div>
				);
			})}
		</div>
	);
}

function ResultTableView({ columns, rows }: { columns: readonly string[]; rows: readonly string[][] }) {
	const { t } = useI18n();
	return (
		<div className="tool-result-table-wrap" role="region" aria-label={t("chat.tool.tableAria")} tabIndex={0}>
			<table className="tool-result-table">
				<thead>
					<tr>
						{columns.map((column) => (
							<th key={column}>{column}</th>
						))}
					</tr>
				</thead>
				<tbody>
					{rows.map((row, rowIndex) => (
						<tr key={rowIndex}>
							{row.map((cell, cellIndex) => (
								<td key={cellIndex} className={/^-?\d+(\.\d+)?$/.test(cell) ? "num" : undefined}>
									{cell}
								</td>
							))}
						</tr>
					))}
				</tbody>
			</table>
		</div>
	);
}

function GrepResultView({
	groups,
	notes,
	onPreviewFile,
}: {
	groups: readonly GrepGroup[];
	notes: readonly string[];
	onPreviewFile?: (path: string) => void;
}) {
	const { t } = useI18n();
	return (
		<div className="tool-grep">
			{groups.map((group) => (
				<div key={group.path} className="tool-grep-group">
					<div className="tool-grep-file">
						<button
							type="button"
							className="tool-grep-path"
							disabled={!onPreviewFile}
							title={onPreviewFile ? t("chat.tool.previewPath", { path: group.path }) : group.path}
							onClick={() => onPreviewFile?.(group.path)}
						>
							<Icon name="file-text" size={11} />
							<span>{group.path}</span>
						</button>
						<span className="tool-grep-count">{group.matches.length}</span>
					</div>
					{group.matches.map((match, index) => (
						<button
							type="button"
							key={`${match.line}-${index}`}
							className="tool-grep-match"
							disabled={!onPreviewFile}
							title={onPreviewFile ? t("chat.tool.openLine", { path: group.path, line: match.line }) : undefined}
							onClick={() => onPreviewFile?.(group.path)}
						>
							<span className="tool-grep-ln">{match.line}</span>
							<span className="tool-grep-text">{match.text || " "}</span>
						</button>
					))}
				</div>
			))}
			{notes.map((note) => (
				<div key={note} className="tool-result-note">
					{note}
				</div>
			))}
		</div>
	);
}

function FilesResultView({
	paths,
	notes,
	onPreviewFile,
}: {
	paths: readonly string[];
	notes: readonly string[];
	onPreviewFile?: (path: string) => void;
}) {
	const { t } = useI18n();
	return (
		<div className="tool-result-files">
			{paths.map((path) =>
				onPreviewFile ? (
					<button
						type="button"
						key={path}
						className="tool-result-file"
						title={t("chat.tool.previewPath", { path })}
						onClick={() => onPreviewFile(path)}
					>
						<Icon name="file-text" size={12} />
						<span>{path}</span>
					</button>
				) : (
					<div key={path} className="tool-result-file static">
						<Icon name="file-text" size={12} />
						<span>{path}</span>
					</div>
				),
			)}
			{notes.map((note) => (
				<div key={note} className="tool-result-note">
					{note}
				</div>
			))}
		</div>
	);
}

function ResultFooter({
	mode,
	onMode,
	omittedBefore,
	omittedAfter,
	total,
	long,
}: {
	mode: OutputMode;
	onMode: (mode: OutputMode) => void;
	omittedBefore: number;
	omittedAfter: number;
	total: number;
	long: boolean;
}) {
	const { t } = useI18n();
	if (!long) return null;
	const note =
		omittedBefore > 0
			? t("chat.tool.omittedBefore", { count: omittedBefore, total })
			: omittedAfter > 0
				? t("chat.tool.omittedAfter", { count: omittedAfter, total })
				: t("chat.tool.totalLines", { total });
	return (
		<div className="tool-result-footer">
			<span className="tool-result-footnote">{note}</span>
			<span className="spacer" />
			{mode !== "head" && (
				<button type="button" className="tool-result-more" onClick={() => onMode("head")}>
					{t("chat.tool.showHead")}
				</button>
			)}
			{mode !== "full" && (
				<button type="button" className="tool-result-more" onClick={() => onMode("full")}>
					{t("chat.tool.showAll")}
				</button>
			)}
			{mode !== "tail" && (
				<button type="button" className="tool-result-more" onClick={() => onMode("tail")}>
					{t("chat.tool.showTail")}
				</button>
			)}
		</div>
	);
}

export interface ToolResultViewProps {
	call: ToolLikeCall;
	resultText: string;
	isError: boolean;
	/** highlight.js language hint (used by `read` results). */
	language?: string | null;
	onPreviewFile?: (path: string) => void;
}

/** Typed tool result renderer: terminal output, unified diff, JSON / table, grep groups / file lists, line-numbered code. */
export function ToolResultView({ call, resultText, isError, language = null, onPreviewFile }: ToolResultViewProps) {
	const { t } = useI18n();
	const view = useMemo(() => detectResultView(call, resultText, isError, language), [call, resultText, isError, language]);
	const [mode, setMode] = useState<OutputMode>("head");
	const rawLines = useMemo(() => splitDisplayLines(resultText), [resultText]);
	const totalDisplayLines =
		view.kind === "diff"
			? view.lines.length
			: view.kind === "table"
				? view.rows.length
				: view.kind === "json"
					? view.pretty.split("\n").length
					: view.kind === "code"
						? view.lines.length
						: rawLines.length;
	const long = totalDisplayLines > MAX_PREVIEW_LINES || resultText.length > MAX_PREVIEW_CHARS;
	const activeMode: OutputMode = long ? mode : "full";
	const codeHtml = useMemo(
		() => (view.kind === "code" ? splitHighlightedLines(highlightSource(view.lines.join("\n"), view.language).html) : null),
		[view],
	);
	const footerProps = { mode: activeMode, onMode: setMode, total: totalDisplayLines, long };

	if (view.kind === "terminal") {
		const win = windowLines(rawLines, activeMode, MAX_PREVIEW_LINES);
		return (
			<div className="tool-result-view">
				<TerminalOutput lines={win.lines} />
				<ResultFooter {...footerProps} omittedBefore={win.omittedBefore} omittedAfter={win.omittedAfter} />
			</div>
		);
	}

	if (view.kind === "text") {
		const win = windowLines(rawLines, activeMode, MAX_PREVIEW_LINES);
		return (
			<div className="tool-result-view">
				<pre className="tool-detail-pre">{win.lines.join("\n")}</pre>
				<ResultFooter {...footerProps} omittedBefore={win.omittedBefore} omittedAfter={win.omittedAfter} />
			</div>
		);
	}

	if (view.kind === "diff") {
		const win = windowLines(view.lines, activeMode, MAX_PREVIEW_LINES);
		return (
			<div className="tool-result-view">
				<ToolDiffBlock lines={win.lines} />
				<ResultFooter {...footerProps} omittedBefore={win.omittedBefore} omittedAfter={win.omittedAfter} />
			</div>
		);
	}

	if (view.kind === "json") {
		const prettyLines = view.pretty.split("\n");
		const win = windowLines(prettyLines, activeMode, MAX_PREVIEW_LINES);
		const html = highlightSource(win.lines.join("\n"), "json").html;
		return (
			<div className="tool-result-view">
				<pre className="tool-detail-pre tool-detail-json">
					<code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
				</pre>
				<ResultFooter {...footerProps} omittedBefore={win.omittedBefore} omittedAfter={win.omittedAfter} />
			</div>
		);
	}

	if (view.kind === "table") {
		const win = windowLines(view.rows, activeMode, MAX_PREVIEW_LINES);
		return (
			<div className="tool-result-view">
				<ResultTableView columns={view.columns} rows={win.lines} />
				<ResultFooter {...footerProps} omittedBefore={win.omittedBefore} omittedAfter={win.omittedAfter} />
			</div>
		);
	}

	if (view.kind === "code") {
		const indices = windowLines(
			view.lines.map((_, index) => index),
			activeMode,
			MAX_PREVIEW_LINES,
		);
		return (
			<div className="tool-result-view">
				<div className="tool-result-code" role="region" aria-label={t("chat.tool.codeAria")} tabIndex={0}>
					{indices.lines.map((index) => (
						<div key={index} className="tool-result-code-line">
							<span className="tool-result-ln">{view.startLine + index}</span>
							<code className="hljs" dangerouslySetInnerHTML={{ __html: codeHtml?.[index] ?? " " }} />
						</div>
					))}
				</div>
				<ResultFooter {...footerProps} omittedBefore={indices.omittedBefore} omittedAfter={indices.omittedAfter} />
			</div>
		);
	}

	const win = windowLines(rawLines, activeMode, MAX_PREVIEW_LINES);
	const visibleText = win.lines.join("\n");
	if (view.kind === "grep") {
		const parsed = activeMode === "full" ? { groups: view.groups, notes: view.notes } : parseGrepOutput(visibleText);
		if (parsed) {
			return (
				<div className="tool-result-view">
					<GrepResultView groups={parsed.groups} notes={parsed.notes} onPreviewFile={onPreviewFile} />
					<ResultFooter {...footerProps} omittedBefore={win.omittedBefore} omittedAfter={win.omittedAfter} />
				</div>
			);
		}
	}

	if (view.kind === "files") {
		const parsed = activeMode === "full" ? { paths: view.paths, notes: view.notes } : parseFileList(visibleText);
		if (parsed) {
			return (
				<div className="tool-result-view">
					<FilesResultView paths={parsed.paths} notes={parsed.notes} onPreviewFile={onPreviewFile} />
					<ResultFooter {...footerProps} omittedBefore={win.omittedBefore} omittedAfter={win.omittedAfter} />
				</div>
			);
		}
	}

	return (
		<div className="tool-result-view">
			<pre className="tool-detail-pre">{visibleText}</pre>
			<ResultFooter {...footerProps} omittedBefore={win.omittedBefore} omittedAfter={win.omittedAfter} />
		</div>
	);
}
