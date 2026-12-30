import { useEffect, useMemo, useRef } from "react";
import { type LiveTextBuffer, useLiveText } from "./live-stream";

/** Bound the DOM text kept in a single-line header preview (the full text stays in the expanded body). */
const PREVIEW_CHARS = 480;

/**
 * Flatten prose / tool arguments into one readable header line: newlines and indentation collapse to a
 * single space, and (for markdown-ish thinking text) emphasis markers and fence backticks are dropped so
 * the preview reads as a sentence instead of raw syntax.
 */
export function previewLine(text: string, options?: { readonly markdown?: boolean }): string {
	let line = text.replace(/\s+/g, " ").trim();
	if (options?.markdown) {
		line = line
			.replace(/```[A-Za-z0-9+#.-]*/g, " ")
			.replace(/[*`~]+/g, "")
			.replace(/#{1,6}\s+/g, "")
			.replace(/\s+/g, " ")
			.trim();
	}
	return line;
}

/**
 * Single-line content preview inside a collapsed card header — the collapsed card still says WHAT it
 * contains instead of only its char/line counts.
 *
 * - `rolling` (live streaming): the newest characters stay in view and the line rolls forward as the
 *   model emits more text (scrollLeft pinned to the tail).
 * - static (finished card): the head of the text is shown clipped; nothing animates on hover — expand
 *   the card to read the rest.
 */
export function BlockPreview({
	text,
	mono = false,
	rolling = false,
	markdown = false,
}: {
	text: string;
	/** Monospace (tool arguments: commands / paths / patterns). */
	mono?: boolean;
	/** Live streaming: follow the tail instead of the head. */
	rolling?: boolean;
	/** Strip markdown markers (thinking prose). */
	markdown?: boolean;
}) {
	const boxRef = useRef<HTMLSpanElement>(null);
	// Bound the work per frame: only a short window around the visible end is flattened (the full text
	// lives in the expanded body). Rolling keeps the newest characters, static keeps the head.
	const window = useMemo(() => {
		if (text.length <= PREVIEW_CHARS * 2) return text;
		return rolling ? text.slice(-PREVIEW_CHARS * 2) : text.slice(0, PREVIEW_CHARS * 2);
	}, [text, rolling]);
	const line = useMemo(() => previewLine(window, { markdown }), [window, markdown]);
	const shown = line.length > PREVIEW_CHARS ? (rolling ? line.slice(-PREVIEW_CHARS) : line.slice(0, PREVIEW_CHARS)) : line;

	useEffect(() => {
		if (!rolling) return;
		const box = boxRef.current;
		if (box) box.scrollLeft = box.scrollWidth;
	}, [rolling, shown]);

	if (!shown) return null;
	return (
		<span
			ref={boxRef}
			className={`block-preview${mono ? " mono" : ""}${rolling ? " rolling" : ""}`}
			aria-hidden="true"
		>
			<span className="block-preview-track">
				{shown}
			</span>
		</span>
	);
}

/**
 * Header preview bound to a live text buffer. Subscribes on its own so streamed characters re-render
 * just this line (never the chat view or the card body).
 */
export function LiveBlockPreview({
	buffer,
	mono = false,
	markdown = false,
}: {
	buffer: LiveTextBuffer;
	mono?: boolean;
	markdown?: boolean;
}) {
	const text = useLiveText(buffer);
	return <BlockPreview text={text} mono={mono} markdown={markdown} rolling />;
}
