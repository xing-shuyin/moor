import { memo, useMemo, type MouseEvent, type ReactNode } from "react";
import { copyText } from "../../clipboard";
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
export const MarkdownBody = memo(function MarkdownBody({
	text,
	className = "md-body",
	onPreviewFile,
	streaming = false,
}: MarkdownBodyProps) {
	const segments = useMemo(() => parseMarkdownSegments(text, { streaming }), [text, streaming]);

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

	if (segments.length === 1 && segments[0]!.type === "html") {
		return <div className={className} onClick={handleClick} dangerouslySetInnerHTML={{ __html: segments[0]!.html }} />;
	}
	return (
		<div className={className} onClick={handleClick}>
			{segments.map((segment, index) => renderSegment(segment, `md-${index}`, onPreviewFile))}
		</div>
	);
});
