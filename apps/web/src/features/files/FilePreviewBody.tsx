import { useMemo, useRef, useState } from "react";
import type { FileContent } from "@app/protocol";
import { highlightCode, isHtmlPath, isMarkdownPath } from "../../markdown";
import { Icon } from "../../components/Icon";
import { formatBytes } from "../../format";
import { MarkdownBody } from "../chat/MarkdownBody";
import { useI18n } from "../../i18n";

export type PreviewMode = "preview" | "code" | "edit";

export function supportsRichPreview(path: string): boolean {
	return isMarkdownPath(path) || isHtmlPath(path);
}

export function defaultPreviewMode(path: string, kind: FileContent["kind"]): PreviewMode {
	if (kind !== "text") return "preview";
	if (supportsRichPreview(path)) return "preview";
	return "code";
}

/** Per-line selection state shared by the inline preview and the fullscreen dialog (1-based line numbers). */
export interface LineSelection {
	selected: ReadonlySet<number>;
	/** Plain click / Shift+click on a line. */
	onToggle: (line: number, extend: boolean) => void;
	/** Mouse drag across lines `start..end` (inclusive): replaces the selection with that contiguous range. */
	onDragSelect: (start: number, end: number) => void;
}

/**
 * Split highlight.js output into per-line HTML fragments, closing open `<span>`s at line ends and reopening
 * them on the next line so syntax colors stay correct across multi-line tokens.
 */
export function splitHighlightedLines(html: string): string[] {
	const lines: string[] = [];
	const open: string[] = [];
	let current = "";
	const token = /<span[^>]*>|<\/span>|[^<]+/g;
	let match: RegExpExecArray | null;
	while ((match = token.exec(html))) {
		const part = match[0];
		if (part.startsWith("<span")) {
			open.push(part);
			current += part;
		} else if (part === "</span>") {
			open.pop();
			current += part;
		} else {
			const pieces = part.split("\n");
			for (let i = 0; i < pieces.length; i++) {
				if (i > 0) {
					current += "</span>".repeat(open.length);
					lines.push(current);
					current = open.join("");
				}
				current += pieces[i] ?? "";
			}
		}
	}
	current += "</span>".repeat(open.length);
	lines.push(current);
	return lines;
}

export interface FilePreviewBodyProps {
	file: FileContent;
	path: string;
	mode: PreviewMode;
	draft: string;
	onDraftChange: (value: string) => void;
	/** When provided, the source (code) view renders clickable, multi-selectable lines. */
	selection?: LineSelection;
}

/** Renders a file according to its kind: markdown, sandboxed HTML, highlighted code, image with zoom, or binary placeholder. */
export function FilePreviewBody({ file, path, mode, draft, onDraftChange, selection }: FilePreviewBodyProps) {
	const { t } = useI18n();
	const [zoom, setZoom] = useState(1);
	const isText = file.kind === "text";
	const content = isText ? (file.content ?? "") : "";
	const highlighted = useMemo(() => highlightCode(content, path), [content, path]);
	const lineCount = useMemo(() => content.split("\n").length, [content]);
	const selectable = Boolean(selection);
	const lineHtml = useMemo(() => (selectable ? splitHighlightedLines(highlighted.html) : []), [selectable, highlighted.html]);

	// Line drag selection: mousedown on a row attaches window listeners directly; moving over another row
	// selects the contiguous range; releasing without moving performs a plain click (toggle), so Shift+click
	// range extension still works. Listeners are attached imperatively so there is no render-timing gap.
	const selectionRef = useRef(selection);
	selectionRef.current = selection;

	const beginLineDrag = (line: number, shiftKey: boolean) => {
		const drag = { start: line, moved: false };
		const lineAt = (target: EventTarget | null, x: number, y: number): number | null => {
			let el: Element | null = target instanceof Element ? target.closest(".code-line") : null;
			if (!el) el = document.elementFromPoint(x, y)?.closest?.(".code-line") ?? null;
			const raw = (el as HTMLElement | null)?.dataset.line;
			const n = raw ? Number(raw) : NaN;
			return Number.isFinite(n) ? n : null;
		};
		const onMove = (event: MouseEvent) => {
			const target = lineAt(event.target, event.clientX, event.clientY);
			if (target === null || target === drag.start) return;
			drag.moved = true;
			selectionRef.current?.onDragSelect(Math.min(drag.start, target), Math.max(drag.start, target));
		};
		const onUp = () => {
			window.removeEventListener("mousemove", onMove);
			window.removeEventListener("mouseup", onUp);
			if (!drag.moved) selectionRef.current?.onToggle(drag.start, shiftKey);
		};
		window.addEventListener("mousemove", onMove);
		window.addEventListener("mouseup", onUp);
	};

	if (file.kind === "image") {
		return (
			<div className="files-image-wrap">
				<img src={file.dataUrl} alt={path} style={{ transform: `scale(${zoom})` }} />
				<div className="image-zoom-bar">
					<button type="button" className="icon-btn sm" title={t("files.preview.zoomOut")} onClick={() => setZoom((z) => Math.max(0.25, Math.round((z - 0.25) * 100) / 100))}>
						<Icon name="zoom-out" size={13} />
					</button>
					<button type="button" className="btn sm ghost" title={t("files.preview.resetZoom")} onClick={() => setZoom(1)}>
						{Math.round(zoom * 100)}%
					</button>
					<button type="button" className="icon-btn sm" title={t("files.preview.zoomIn")} onClick={() => setZoom((z) => Math.min(4, Math.round((z + 0.25) * 100) / 100))}>
						<Icon name="zoom-in" size={13} />
					</button>
				</div>
			</div>
		);
	}

	if (file.kind === "binary") {
		return (
			<div className="files-placeholder">
				<Icon name="file" size={26} />
				<span>{t("files.preview.binaryUnsupported", { size: formatBytes(file.size) })}</span>
			</div>
		);
	}

	if (mode === "edit") {
		return (
			<textarea
				className="files-textarea"
				value={draft}
				readOnly={file.truncated}
				spellCheck={false}
				onChange={(e) => onDraftChange(e.target.value)}
			/>
		);
	}

	if (mode === "preview" && isMarkdownPath(path)) {
		return (
			<div className="preview-surface">
				<MarkdownBody text={content} className="md-body" />
			</div>
		);
	}

	if (mode === "preview" && isHtmlPath(path)) {
		return <iframe className="preview-iframe" sandbox="allow-scripts allow-modals allow-forms allow-popups" srcDoc={content} title={path} />;
	}

	// Selectable line view: every line is a row with a line number gutter; click toggles, Shift+click extends.
	if (selection) {
		return (
			<div className="code-view code-selectable">
				<div className="code-lines" role="listbox" aria-multiselectable="true" aria-label={t("files.preview.sourceListboxAria", { path })}>
					{Array.from({ length: lineCount }, (_, index) => {
						const line = index + 1;
						const selected = selection.selected.has(line);
						return (
							<div
								key={line}
								className={`code-line${selected ? " selected" : ""}`}
								data-line={line}
								role="option"
								aria-selected={selected}
								title={t(selected ? "files.preview.lineTipDeselect" : "files.preview.lineTipSelect", { line: String(line) })}
								onMouseDown={(event) => {
									if (event.button !== 0) return;
									event.preventDefault();
									beginLineDrag(line, event.shiftKey);
								}}
							>
								<span className="code-ln" aria-hidden="true">
									{line}
								</span>
								<code className="hljs code-line-content" dangerouslySetInnerHTML={{ __html: lineHtml[index] || " " }} />
							</div>
						);
					})}
				</div>
			</div>
		);
	}

	// code view: sticky line-number gutter + highlight.js output (single pre keeps multi-line tokens intact)
	const gutter = Array.from({ length: lineCount }, (_, i) => i + 1).join("\n");
	return (
		<div className="code-view">
			<div className="code-gutter" aria-hidden="true">
				{gutter}
			</div>
			<pre className="code-pre">
				<code className="hljs" dangerouslySetInnerHTML={{ __html: highlighted.html }} />
			</pre>
		</div>
	);
}
