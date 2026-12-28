import { memo, useMemo, type MouseEvent, type ReactNode } from "react";
import { copyText } from "../../clipboard";
import { repairStreamingTail, splitStreamingBlocks } from "../../markdown-stream";
import { parseMarkdownSegments, type MarkdownSegment } from "../../markdown";
import { EChartsBlock } from "./EChartsBlock";
import { FileBlockCard } from "./FileBlockCard";
import { HtmlPreviewBlock, MermaidBlock } from "./RichBlocks";
import { localFilePathFromHref } from "./file-links";

export interface MarkdownBodyProps {
	text: string;
	className?: string;
	/** Clicking a file card or a local markdown anchor previews the file in the right sidebar. */
	onPreviewFile?: (path: string) => void;
	/** Live-streamed text: keep unclosed rich fences as code blocks until closed. */
	streaming?: boolean;
}

function renderSegment(segment: MarkdownSegment, key: string, onPreviewFile?: (path: string) => void): ReactNode {
	if (segment.type === "files") {
		return <FileBlockCard key={key} paths={segment.files} onPreviewFile={onPreviewFile} />;
	}
	if (segment.type === "rich") {
		if (segment.kind === "mermaid") return <MermaidBlock key={key} source={segment.source} />;
		if (segment.kind === "echarts") return <EChartsBlock key={key} source={segment.source} />;
		return <HtmlPreviewBlock key={key} kind={segment.kind} source={segment.source} />;
	}
	return <div key={key} className="md-html-segment" dangerouslySetInnerHTML={{ __html: segment.html }} />;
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
}: {
	source: string;
	onPreviewFile?: (path: string) => void;
	streaming: boolean;
}) {
	const segments = useMemo(() => parseMarkdownSegments(source, { streaming }), [source, streaming]);
	return (
		<>
			{segments.map((segment, index) => renderSegment(segment, `md-${index}`, onPreviewFile))}
		</>
	);
});

export const MarkdownBody = memo(function MarkdownBody({
	text,
	className = "md-body",
	onPreviewFile,
	streaming = false,
}: MarkdownBodyProps) {
	const { blocks, openCode } = useMemo(() => {
		if (!streaming) {
			return { blocks: [{ source: text, tail: false }], openCode: null as { lang: string; code: string } | null };
		}
		const split = splitStreamingBlocks(text);
		const fixed = repairStreamingTail(split.tail);
		const codeMatch = fixed.openFence ? /(?:^|\n) {0,3}(`{3,}|~{3,})([^\n]*)\n([\s\S]*)$/.exec(split.tail) : null;
		// Defer expensive highlighting while a code fence is still streaming: render a plain <pre> with caret.
		const openCode = codeMatch
			? { lang: (codeMatch[2] ?? "").trim(), code: (codeMatch[3] ?? "").replace(/\n$/, "") }
			: null;
		const tailSource = openCode ? split.tail.slice(0, codeMatch!.index + 1) : fixed.text;
		const blocks: { source: string; tail: boolean }[] = split.frozen.map((source) => ({ source, tail: false }));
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
				copyButton.textContent = "已复制";
				copyButton.classList.add("copied");
				window.setTimeout(() => {
					if (!copyButton.isConnected) return;
					copyButton.textContent = "复制";
					copyButton.classList.remove("copied");
				}, 1500);
			});
			return;
		}
		if (!onPreviewFile) return;
		const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
		if (!anchor) return;
		const local = localFilePathFromHref(anchor.getAttribute("href") ?? "");
		if (!local) return;
		event.preventDefault();
		event.stopPropagation();
		onPreviewFile(local);
	};

	return (
		<div className={className} onClick={handleClick}>
			{blocks.map((block, i) => (
				<MarkdownBlock
					key={i}
					source={block.source}
					streaming={block.tail}
					onPreviewFile={onPreviewFile}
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
		</div>
	);
});
