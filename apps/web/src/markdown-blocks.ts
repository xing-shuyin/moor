import { marked, type Token, type Tokens } from "marked";
import { parseFileBlockPaths } from "./features/chat/file-links";

/** Rich fenced blocks rendered by dedicated React components instead of plain code blocks. */
export type RichBlockKind = "mermaid" | "html" | "svg" | "echarts";

export type MarkdownBlock =
	| { type: "markdown"; tokens: Token[] }
	| { type: "files"; files: string[] }
	| { type: "rich"; kind: RichBlockKind; source: string };

/** Fenced block language used by the assistant to request a previewable file card block. */
export const FILE_BLOCK_LANG = "file";

/** Fence language aliases mapped to a rich block kind. */
const RICH_BLOCK_LANGS: Record<string, RichBlockKind> = {
	mermaid: "mermaid",
	html: "html",
	htm: "html",
	svg: "svg",
	echarts: "echarts",
	echart: "echarts",
};

function isCodeToken(token: Token): token is Tokens.Code {
	return token.type === "code";
}

/** First word of a fenced code token's info string, lowercased. */
function fenceLanguage(token: Tokens.Code): string {
	return (token.lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
}

/** Normalized rich block kind for a fence language, or null when it is an ordinary code fence. */
export function richBlockKindForLang(lang: string): RichBlockKind | null {
	return RICH_BLOCK_LANGS[lang.trim().split(/\s+/)[0]?.toLowerCase() ?? ""] ?? null;
}

export interface SplitMarkdownOptions {
	/** While streaming, leave fenced blocks whose closing fence has not arrived yet in ordinary markdown/code. */
	closedBlocksOnly?: boolean;
}

/** Whether a fenced code token already has its closing fence (always true for indented code). */
export function isFenceClosed(raw: string): boolean {
	const lines = raw.split(/\r?\n/);
	const open = /^ {0,3}(`{3,}|~{3,})/.exec(lines[0] ?? "");
	if (!open) return true;
	const fence = open[1]!;
	const char = fence[0]!;
	const minLen = fence.length;
	for (let i = 1; i < lines.length; i++) {
		const line = lines[i]!.trim();
		if (line.length < minLen) continue;
		let allFence = true;
		for (let j = 0; j < line.length; j++) {
			if (line[j] !== char) {
				allFence = false;
				break;
			}
		}
		if (allFence) return true;
	}
	return false;
}

/**
 * Split markdown source into ordinary markdown token runs, explicit `file` file blocks and rich blocks
 * (`mermaid` / `html` / `svg` / `echarts`). Invalid/empty fences stay in the markdown run so they render as normal code blocks.
 */
export function splitMarkdownBlocks(source: string, options?: SplitMarkdownOptions): MarkdownBlock[] {
	const tokens = marked.lexer(source);
	const blocks: MarkdownBlock[] = [];
	let pending: Token[] = [];
	const flush = () => {
		if (pending.length === 0) return;
		blocks.push({ type: "markdown", tokens: pending });
		pending = [];
	};
	for (const token of tokens) {
		if (isCodeToken(token)) {
			const lang = fenceLanguage(token);
			if (options?.closedBlocksOnly && !isFenceClosed(token.raw)) {
				pending.push(token);
				continue;
			}
			if (lang === FILE_BLOCK_LANG) {
				const files = parseFileBlockPaths(token.text);
				if (files) {
					flush();
					blocks.push({ type: "files", files });
					continue;
				}
			}
			const kind = RICH_BLOCK_LANGS[lang];
			if (kind) {
				const source = token.text.replace(/\r\n/g, "\n").trim();
				if (source) {
					flush();
					blocks.push({ type: "rich", kind, source });
					continue;
				}
			}
		}
		pending.push(token);
	}
	flush();
	return blocks;
}
