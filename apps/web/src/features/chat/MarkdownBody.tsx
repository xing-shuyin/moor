import { memo, useMemo, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { copyText } from "../../clipboard";
import { repairStreamingTail, streamingSplitState, type StreamingSplitState } from "../../markdown-stream";
import { parseMarkdownSegments, type MarkdownSegment } from "../../markdown";
import { LightboxOverlay } from "../attachments/ImageLightbox";
import { EChartsBlock } from "./EChartsBlock";
import { FileBlockCard } from "./FileBlockCard";
import { HtmlPreviewBlock, MermaidBlock } from "./RichBlocks";
import { localFilePathFromHref } from "./file-links";
import { currentWorkspaceId, rewriteLocalMediaImages } from "./media";
import { useI18n } from "../../i18n";

export interface MarkdownBodyProps {
	text: string;
	className?: string;
	/** Clicking a file card or a local markdown anchor previews the file in the right sidebar. */
	onPreviewFile?: (path: string) => void;
	/** Live-streamed text: keep unclosed rich fences as code blocks until closed. */
	streaming?: boolean;
	/** Workspace used to inline local media paths; defaults to the active workspace. */
	workspaceId?: string | null;
}

function renderSegment(
	segment: MarkdownSegment,
	key: string,
	onPreviewFile?: (path: string) => void,
	workspaceId?: string | null,
): ReactNode {
	if (segment.type === "files") {
		return <FileBlockCard key={key} paths={segment.files} onPreviewFile={onPreviewFile} />;
	}
	if (segment.type === "rich") {
		if (segment.kind === "mermaid") return <MermaidBlock key={key} source={segment.source} />;
		if (segment.kind === "echarts") return <EChartsBlock key={key} source={segment.source} />;
		return <HtmlPreviewBlock key={key} kind={segment.kind} source={segment.source} />;
	}
	// Local `![](path)` images are pointed at the range-capable media endpoint so they render inline.
	const html = workspaceId ? rewriteLocalMediaImages(segment.html, workspaceId) : segment.html;
	return <div key={key} className="md-html-segment" dangerouslySetInnerHTML={{ __html: html }} />;
}

/**
 * Markdown body renderer shared by chat messages and file previews. Ordinary markdown is sanitized
 * HTML; explicit `file` fences render as `FileBlockCard` components and `mermaid` / `html` / `svg` /
 * `echarts` fences render as rich preview blocks.
 */
/**
 * One unified block component for both frozen and tail chunks. Memoized on `source` (string equality):
 * once a prefix block's text stops changing, it never re-parses or re-renders again — and when a tail
 * block is promoted to frozen it keeps the same component type & key so its DOM is updated in place.
 */
const MarkdownBlock = memo(function MarkdownBlock({
	source,
	onPreviewFile,
	streaming,
	workspaceId,
}: {
	source: string;
	onPreviewFile?: (path: string) => void;
	streaming: boolean;
	workspaceId?: string | null;
}) {
	const segments = useMemo(() => parseMarkdownSegments(source, { streaming }), [source, streaming]);
	return (
		<>
			{segments.map((segment, index) => renderSegment(segment, `md-${index}`, onPreviewFile, workspaceId))}
		</>
	);
});

export const MarkdownBody = memo(function MarkdownBody({
	text,
	className = "md-body",
	onPreviewFile,
	streaming = false,
	workspaceId: workspaceIdProp,
}: MarkdownBodyProps) {
	const [fallbackWorkspaceId] = useState<string | null>(() => (workspaceIdProp === undefined ? currentWorkspaceId() : null));
	const workspaceId = workspaceIdProp ?? fallbackWorkspaceId;
	const { t } = useI18n();
	const [zoom, setZoom] = useState<{ src: string; alt: string } | null>(null);
	// Incremental block split: streaming text only grows at the end, so the frozen prefix is reused and
	// only the open tail block is rescanned per frame (see streamingSplitState).
	const splitStateRef = useRef<StreamingSplitState | null>(null);
	const { blocks, openCode } = useMemo(() => {
		if (!streaming) {
			splitStateRef.current = null;
			return { blocks: [{ source: text, tail: false }], openCode: null as { lang: string; code: string } | null };
		}
		const splitState = streamingSplitState(text, splitStateRef.current);
		splitStateRef.current = splitState;
		const tailSource0 = text.slice(splitState.tailStart);
		const fixed = repairStreamingTail(tailSource0);
		const codeMatch = fixed.openFence ? /(?:^|\n) {0,3}(`{3,}|~{3,})([^\n]*)\n([\s\S]*)$/.exec(tailSource0) : null;
		// Defer expensive highlighting while a code fence is still streaming: render a plain <pre> with caret.
		const openCode = codeMatch
			? { lang: (codeMatch[2] ?? "").trim(), code: (codeMatch[3] ?? "").replace(/\n$/, "") }
			: null;
		const tailSource = openCode ? tailSource0.slice(0, codeMatch!.index + 1) : fixed.text;
		const blocks: { source: string; tail: boolean }[] = splitState.frozen.map((source) => ({ source, tail: false }));
		if (tailSource) blocks.push({ source: tailSource, tail: true });
		return { blocks, openCode };
	}, [text, streaming]);

	const handleClick = (event: MouseEvent<HTMLDivElement>) => {
		const target = event.target as HTMLElement | null;
		const copyButton = target?.closest?.("[data-md-copy]") as HTMLButtonElement | null;
		if (copyButton) {
			const code = copyButton.closest(".md-code")?.querySelector("pre code")?.textContent ?? "";
			if (!code) return;
			void copyText(code).then((ok) => {
				if (!ok) return;
				copyButton.textContent = t("chat.md.copied");
				copyButton.classList.add("copied");
				window.setTimeout(() => {
					if (!copyButton.isConnected) return;
					copyButton.textContent = t("chat.md.copy");
					copyButton.classList.remove("copied");
				}, 1500);
			});
			return;
		}
		const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
		if (anchor) {
			const href = anchor.getAttribute("href") ?? "";
			const local = onPreviewFile ? localFilePathFromHref(href) : null;
			if (local && onPreviewFile) {
				event.preventDefault();
				event.stopPropagation();
				onPreviewFile(local);
				return;
			}
			if (href) return; // ordinary links keep their own behavior (open in a new tab, download, …)
		}
		// Markdown images render inline; clicking one zooms it (the content is already visible without this).
		const image = target?.closest?.(".md-html-segment img, img") as HTMLImageElement | null;
		if (!image) return;
		const src = image.getAttribute("src") ?? "";
		if (!src) return;
		event.stopPropagation();
		setZoom({ src, alt: image.getAttribute("alt") ?? t("chat.md.image") });
	};

	return (
		<div className={className} onClick={handleClick}>
			{blocks.map((block, i) => (
				<MarkdownBlock
					key={i}
					source={block.source}
					streaming={block.tail}
					onPreviewFile={onPreviewFile}
					workspaceId={workspaceId}
				/>
			))}
			{openCode && (
				<pre className="md-code md-code-streaming">
					<span className="md-code-head">
						<span className="md-code-lang">{openCode.lang || "code"}</span>
					</span>
					<code>
						{openCode.code}
						<span className="md-stream-caret" aria-hidden="true" />
					</code>
				</pre>
			)}
			{zoom && <LightboxOverlay src={zoom.src} alt={zoom.alt} onClose={() => setZoom(null)} />}
		</div>
	);
});
