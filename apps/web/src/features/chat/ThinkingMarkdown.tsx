import { Fragment, memo, useMemo } from "react";
import { parseThinkingBlocks, parseThinkingInline, type ThinkingInline } from "./thinking-markdown";
import { splitStreamingBlocks } from "../../markdown-stream";
import { useStickyScroll } from "./useStickyScroll";
import { useI18n } from "../../i18n";

function renderInline(part: ThinkingInline, key: number) {
	switch (part.kind) {
		case "code":
			return (
				<code key={key} className="thinking-md-inline-code">
					{part.text}
				</code>
			);
		case "bold":
			return <strong key={key}>{part.text}</strong>;
		case "italic":
			return <em key={key}>{part.text}</em>;
		case "strike":
			return <del key={key}>{part.text}</del>;
		default:
			return <Fragment key={key}>{part.text}</Fragment>;
	}
}

/** Frozen prefix segment: memoized so new thinking tokens never re-parse or re-render it. */
const FrozenThinkingChunk = memo(function FrozenThinkingChunk({ source }: { source: string }) {
	return <ThinkingMarkdownBlocks text={source} />;
});

function ThinkingMarkdownBlocks({ text }: { text: string }) {
	const blocks = useMemo(() => parseThinkingBlocks(text), [text]);
	return (
		<div className="thinking-md">
			{blocks.map((block, index) => {
				switch (block.kind) {
					case "heading":
						return (
							<div key={index} className={`thinking-md-h level-${block.level}`}>
								{parseThinkingInline(block.text).map(renderInline)}
							</div>
						);
					case "paragraph":
						return (
							<p key={index} className="thinking-md-p">
								{parseThinkingInline(block.text).map(renderInline)}
							</p>
						);
					case "list": {
						const Tag = block.ordered ? "ol" : "ul";
						return (
							<Tag key={index} className={`thinking-md-list${block.ordered ? " ordered" : ""}`}>
								{block.items.map((item, itemIndex) => (
									<li key={itemIndex} data-depth={item.depth}>
										{parseThinkingInline(item.text).map(renderInline)}
									</li>
								))}
							</Tag>
						);
					}
					case "code":
						return (
							<pre key={index} className="thinking-md-code" tabIndex={0}>
								<code>{block.text}</code>
							</pre>
						);
					case "quote":
						return (
							<blockquote key={index} className="thinking-md-quote">
								{parseThinkingInline(block.text).map(renderInline)}
							</blockquote>
						);
					case "hr":
						return <hr key={index} className="thinking-md-hr" />;
				}
			})}
		</div>
	);
}

/** Lightweight Markdown view for thinking text: paragraphs, lists, quotes, fences and inline emphasis. */
export function ThinkingMarkdown({ text }: { text: string }) {

	return <ThinkingMarkdownBlocks text={text} />;
}

/**
 * Live streaming thinking text: frozen prefix chunks are memoized and only the tail re-parses.
 * Follows the tail while the user is at the bottom, pausing once the user scrolls up.
 */
export function LiveThinkingText({ text }: { text: string }) {
	const { t } = useI18n();
	const { ref, contentRef, onScroll } = useStickyScroll<HTMLDivElement>();
	const { frozen, tail } = useMemo(() => splitStreamingBlocks(text), [text]);
	return (
		<div className="live-thinking-wrap">
			<div
				ref={ref}
				className="thinking-detail-text thinking-md-wrap live-thinking-text"
				onScroll={onScroll}
				tabIndex={0}
				aria-label={t("chat.thinking.liveAria")}
			>
				<div ref={contentRef}>
					{frozen.map((chunk, index) => (
						<FrozenThinkingChunk key={index} source={chunk} />
					))}
					{tail && <ThinkingMarkdownBlocks text={tail} />}
				</div>
			</div>
		</div>
	);
}
