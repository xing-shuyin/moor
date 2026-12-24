/** Lightweight Markdown parser for thinking text (headings, lists, quotes, fences, inline emphasis). Pure, no DOM. */

export type ThinkingInline =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "code"; readonly text: string }
	| { readonly kind: "bold"; readonly text: string }
	| { readonly kind: "italic"; readonly text: string }
	| { readonly kind: "strike"; readonly text: string };

export interface ThinkingListItem {
	readonly text: string;
	readonly depth: number;
}

export type ThinkingBlock =
	| { readonly kind: "paragraph"; readonly text: string }
	| { readonly kind: "heading"; readonly level: number; readonly text: string }
	| { readonly kind: "list"; readonly ordered: boolean; readonly items: ThinkingListItem[] }
	| { readonly kind: "code"; readonly lang: string; readonly text: string }
	| { readonly kind: "quote"; readonly text: string }
	| { readonly kind: "hr" };

const INLINE_RE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|__([^_\n]+)__|~~([^~\n]+)~~|\*([^*\n]+)\*/g;

/** Tokenize inline formatting: `code`, **bold**, __bold__, ~~strike~~, *italic*. Unmatched text is kept verbatim. */
export function parseThinkingInline(text: string): ThinkingInline[] {
	const out: ThinkingInline[] = [];
	let last = 0;
	for (const match of text.matchAll(INLINE_RE)) {
		const index = match.index ?? 0;
		if (index > last) out.push({ kind: "text", text: text.slice(last, index) });
		if (match[1] !== undefined) out.push({ kind: "code", text: match[1] });
		else if (match[2] !== undefined) out.push({ kind: "bold", text: match[2] });
		else if (match[3] !== undefined) out.push({ kind: "bold", text: match[3] });
		else if (match[4] !== undefined) out.push({ kind: "strike", text: match[4] });
		else if (match[5] !== undefined) out.push({ kind: "italic", text: match[5] });
		last = index + match[0].length;
	}
	if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
	return out.length > 0 ? out : [{ kind: "text", text }];
}

function listMatch(line: string): { ordered: boolean; indent: string; text: string } | null {
	const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
	if (bullet) return { ordered: false, indent: bullet[1] ?? "", text: bullet[2] ?? "" };
	const numbered = /^(\s*)\d+[.)]\s+(.*)$/.exec(line);
	if (numbered) return { ordered: true, indent: numbered[1] ?? "", text: numbered[2] ?? "" };
	return null;
}

/** Parse thinking text into lightweight blocks. Unclosed code fences (streaming) stay as code blocks. */
export function parseThinkingBlocks(source: string): ThinkingBlock[] {
	const lines = source.replace(/\r\n?/g, "\n").split("\n");
	const blocks: ThinkingBlock[] = [];
	let paragraph: string[] = [];
	const flushParagraph = () => {
		if (paragraph.length === 0) return;
		blocks.push({ kind: "paragraph", text: paragraph.join("\n") });
		paragraph = [];
	};
	let i = 0;
	while (i < lines.length) {
		const line = lines[i]!;
		const trimmed = line.trim();
		if (!trimmed) {
			flushParagraph();
			i++;
			continue;
		}
		const fence = /^\s*```+\s*([\w#+.-]*)\s*$/.exec(line);
		if (fence) {
			flushParagraph();
			const lang = fence[1] ?? "";
			const code: string[] = [];
			i++;
			while (i < lines.length && !/^\s*```+\s*$/.test(lines[i]!)) {
				code.push(lines[i]!);
				i++;
			}
			if (i < lines.length) i++;
			blocks.push({ kind: "code", lang, text: code.join("\n") });
			continue;
		}
		const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
		if (heading) {
			flushParagraph();
			blocks.push({ kind: "heading", level: Math.min(heading[1]!.length, 4), text: heading[2]!.trim() });
			i++;
			continue;
		}
		if (/^([-*_]\s*){3,}$/.test(trimmed)) {
			flushParagraph();
			blocks.push({ kind: "hr" });
			i++;
			continue;
		}
		if (/^>\s?/.test(trimmed)) {
			flushParagraph();
			const quote: string[] = [];
			while (i < lines.length && /^\s*>\s?/.test(lines[i]!)) {
				quote.push(lines[i]!.replace(/^\s*>\s?/, ""));
				i++;
			}
			blocks.push({ kind: "quote", text: quote.join("\n") });
			continue;
		}
		const firstItem = listMatch(line);
		if (firstItem) {
			flushParagraph();
			const ordered = firstItem.ordered;
			const items: ThinkingListItem[] = [];
			while (i < lines.length) {
				const item = listMatch(lines[i]!);
				if (!item || item.ordered !== ordered) break;
				items.push({ text: item.text, depth: Math.min(3, Math.floor(item.indent.replace(/\t/g, "  ").length / 2)) });
				i++;
			}
			blocks.push({ kind: "list", ordered, items });
			continue;
		}
		paragraph.push(line);
		i++;
	}
	flushParagraph();
	return blocks;
}
