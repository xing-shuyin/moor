import type { ReactNode } from "react";
import type { ComposerRefRange } from "./composer-refs";
import { useI18n } from "../../i18n";

export interface TextRef {
	/** Character offsets in the source text (`[start, end)`), including the leading `@`. */
	start: number;
	end: number;
	raw: string;
	path: string;
	kind: "file" | "dir" | "lines" | "conversation";
	ranges?: ComposerRefRange[];
}

const TRAILING_PUNCTUATION = /[.,;:!?)\]}，。；：！？）】》]+$/;

function parseRanges(suffix: string): ComposerRefRange[] {
	const ranges: ComposerRefRange[] = [];
	for (const part of suffix.split(",")) {
		const m = part.trim().match(/^L(\d+)(?:-L?(\d+))?$/i);
		if (!m) continue;
		const start = Number(m[1]);
		const end = m[2] ? Number(m[2]) : start;
		if (Number.isFinite(start) && Number.isFinite(end) && start >= 1 && end >= start) ranges.push({ start, end });
	}
	return ranges;
}

/**
 * Find `@path`, `@dir/`, `@path#L3-L5,L9` and backtick-wrapped `` @`my file.ts` `` references in plain message text.
 * Used to render references in user bubbles (and pending queue messages) as clickable chips.
 */
export function parseTextRefs(text: string): TextRef[] {
	const refs: TextRef[] = [];
	const re = /@(?:`([^`\n]+)`|([^\s]+))/g;
	let match: RegExpExecArray | null;
	while ((match = re.exec(text))) {
		const index = match.index;
		const prev = index > 0 ? text[index - 1]! : "";
		if (/[A-Za-z0-9_.\-/]/.test(prev)) continue; // e.g. an email address or URL path
		const backtick = match[1] !== undefined;
		let token = backtick ? match[1]! : match[2]!;
		if (!backtick) {
			// Plain references end at whitespace, but prose may follow immediately (e.g. `@a.ts，然后` or
			// `@a.ts#L3-L5,请继续`): cut at CJK punctuation or right after a valid `#L…` suffix.
			const cjkStop = token.search(/[，。；：！？、]/);
			if (cjkStop >= 0) token = token.slice(0, cjkStop);
			const hashIdx = token.indexOf("#");
			const rangeMatch =
				hashIdx > 0 ? token.slice(hashIdx + 1).match(/^L\d+(?:-L?\d+)?(?:,L\d+(?:-L?\d+)?)*/i) : null;
			token = rangeMatch
				? token.slice(0, hashIdx + 1 + rangeMatch[0].length)
				: token.replace(TRAILING_PUNCTUATION, "");
		}
		const convMatch = token.match(/^conv:([A-Za-z0-9_-]+)[.,;:!?，。；：！？]*$/) || (backtick ? token.match(/^conv:([A-Za-z0-9_-]+)$/) : null);
		if (convMatch) {
			const cleanToken = "conv:" + convMatch[1];
			const cleanRaw = backtick ? "@" + "`" + cleanToken + "`" : "@" + cleanToken;
			refs.push({ start: index, end: index + cleanRaw.length, raw: cleanRaw, path: cleanToken, kind: "conversation" });
			re.lastIndex = index + cleanRaw.length;
			continue;
		}
		if (!token || /^https?:\/\//i.test(token) || token.includes("://")) continue;
		let pathPart = token;
		let kind: TextRef["kind"] = "file";
		let ranges: ComposerRefRange[] | undefined;
		const hash = token.match(/^(.*)#(.+)$/);
		if (hash) {
			const parsed = parseRanges(hash[2]!);
			if (parsed.length > 0) {
				kind = "lines";
				ranges = parsed;
				pathPart = hash[1]!;
			}
		}
		if (pathPart.endsWith("/") && kind !== "lines") {
			kind = "dir";
			pathPart = pathPart.replace(/\/+$/, "");
		}
		if (!pathPart) continue;
		const raw = backtick ? `@\`${token}\`` : `@${token}`;
		refs.push({ start: index, end: index + raw.length, raw, path: pathPart, kind, ...(ranges ? { ranges } : {}) });
		re.lastIndex = index + raw.length;
	}
	return refs;
}

export interface MessageTextProps {
	text: string;
	/** Clicking a file / line reference previews it in the right sidebar. */
	onPreviewFile?: (path: string) => void;
	/** Clicking a conversation reference opens that conversation. */
	onOpenConversation?: (conversationId: string) => void;
}

/** Plain message text with `@path` references rendered as clickable chips (preview on click). */
export function MessageText({ text, onPreviewFile, onOpenConversation }: MessageTextProps) {
	const { t } = useI18n();
	const refs = parseTextRefs(text);
	if (refs.length === 0) return <>{text}</>;
	const parts: ReactNode[] = [];
	let cursor = 0;
	refs.forEach((ref, index) => {
		if (ref.start > cursor) parts.push(text.slice(cursor, ref.start));
		if (ref.kind === "conversation") {
			const convId = ref.path.slice(5);
			parts.push(
				<button
					key={`ref-${index}`}
					type="button"
					className="inline-ref kind-conversation"
					title={t("chat.textRefs.openConv", { id: convId })}
					onClick={(e) => {
						e.stopPropagation();
						onOpenConversation?.(convId);
					}}
				>
					{ref.raw}
				</button>,
			);
			cursor = ref.end;
			return;
		}
		const previewable = ref.kind !== "dir" && Boolean(onPreviewFile);
		parts.push(
			previewable ? (
				<button
					key={`ref-${index}`}
					type="button"
					className={`inline-ref kind-${ref.kind}`}
					data-tip={t("chat.textRefs.preview")}
					title={ref.path}
					onClick={(event) => {
						event.stopPropagation();
						onPreviewFile?.(ref.path);
					}}
				>
					{ref.raw}
				</button>
			) : (
				<span key={`ref-${index}`} className={`inline-ref-static kind-${ref.kind}`} title={ref.path}>
					{ref.raw}
				</span>
			),
		);
		cursor = ref.end;
	});
	if (cursor < text.length) parts.push(text.slice(cursor));
	return <>{parts}</>;
}
