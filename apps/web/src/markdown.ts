import { marked, Renderer, type Tokens } from "marked";
import DOMPurify from "dompurify";
import hljs from "highlight.js/lib/common";
import { splitMarkdownBlocks, type RichBlockKind } from "./markdown-blocks";
import { getActiveLocale, t } from "./i18n";

marked.setOptions({ gfm: true, breaks: true });

export type MarkdownSegment =
	| { type: "html"; html: string }
	| { type: "files"; files: string[] }
	| { type: "rich"; kind: RichBlockKind; source: string };

/** Extra fence-language aliases so highlight.js recognizes the common shorthand models use. */
const FENCE_LANG_ALIASES: Record<string, string> = {
	ts: "typescript",
	tsx: "typescript",
	js: "javascript",
	jsx: "javascript",
	sh: "bash",
	shell: "bash",
	zsh: "bash",
	console: "bash",
	ps: "powershell",
	ps1: "powershell",
	yml: "yaml",
	htm: "xml",
	html: "xml",
	vue: "xml",
	svelte: "xml",
	md: "markdown",
	text: "",
	txt: "",
	plaintext: "",
	plain: "",
};

/**
 * Highlight a snippet with a specific highlight.js language (returns escaped HTML when the language
 * is unknown, empty or the source is too large). Reused by markdown code blocks and tool detail cards.
 */
export function highlightSource(
	source: string,
	language: string | null | undefined,
): { html: string; language: string | null; highlighted: boolean } {
	const raw = (language ?? "").trim().toLowerCase();
	const normalized = raw ? (FENCE_LANG_ALIASES[raw] ?? raw) : "";
	if (normalized && source.length <= 200_000 && hljs.getLanguage(normalized)) {
		try {
			return { html: hljs.highlight(source, { language: normalized, ignoreIllegals: true }).value, language: normalized, highlighted: true };
		} catch {}
	}
	return { html: escapeHtml(source), language: normalized || null, highlighted: false };
}

const FENCE_CACHE_LIMIT = 200;
const fenceHtmlCache = new Map<string, string>();

function highlightFenceCode(source: string, lang: string): string {
	const key = `${lang}\u0000${source}`;
	const cached = fenceHtmlCache.get(key);
	if (cached !== undefined) return cached;
	const html = highlightSource(source, lang).html;
	if (fenceHtmlCache.size >= FENCE_CACHE_LIMIT) {
		const oldest = fenceHtmlCache.keys().next().value;
		if (oldest !== undefined) fenceHtmlCache.delete(oldest);
	}
	fenceHtmlCache.set(key, html);
	return html;
}

/** Render a fenced code block as a styled card: language label + copy button + highlighted code. */
function renderCodeBlock(token: Tokens.Code): string {
	const lang = (token.lang ?? "").trim().split(/\s+/)[0]?.toLowerCase() ?? "";
	const source = token.text.replace(/\n$/, "");
	const label = lang || "text";
	const highlighted = highlightFenceCode(source, lang);
	const cls = `hljs${lang ? ` language-${escapeHtml(lang)}` : ""}`;
	const copyLabel = t("chat.md.copy");
	const copyTip = t("chat.md.copyCode");
	return `<div class="md-code" data-lang="${escapeHtml(label)}"><div class="md-code-head"><span class="md-code-lang">${escapeHtml(label)}</span><button type="button" class="md-code-copy" data-md-copy="code" title="${escapeHtml(copyTip)}" aria-label="${escapeHtml(copyTip)}">${escapeHtml(copyLabel)}</button></div><pre><code class="${cls}">${highlighted}</code></pre></div>\n`;
}

/** Explicit renderer instance: `marked.parser` does not pick up `marked.use` renderer overrides for pre-lexed tokens. */
const markdownRenderer = new Renderer();
markdownRenderer.code = (token: Tokens.Code) => renderCodeBlock(token);

/** Wrap every rendered `<table>` in a rounded horizontal-scroll container. */
function wrapTables(html: string): string {
	return html.replace(/<table(?=[\s>])/gi, '<div class="md-table-wrap"><table').replace(/<\/table>/gi, "</table></div>");
}

// External links open in a new tab; local file links keep their default behavior (intercepted by MarkdownBody).
DOMPurify.addHook("afterSanitizeAttributes", (node) => {
	if (node.tagName === "A") {
		const href = node.getAttribute("href") ?? "";
		if (/^https?:\/\//i.test(href)) {
			node.setAttribute("target", "_blank");
			node.setAttribute("rel", "noopener noreferrer nofollow");
		}
	}
});

function sanitizeHtml(raw: string): string {
	return DOMPurify.sanitize(raw, { ADD_ATTR: ["target"] });
}

const SEGMENT_CACHE_MAX_ENTRIES = 120;
const SEGMENT_CACHE_MAX_CHARS = 8_000_000;
const segmentCache = new Map<string, MarkdownSegment[]>();
let segmentCacheChars = 0;

function renderMarkdownSegments(source: string, streaming = false): MarkdownSegment[] {
	return splitMarkdownBlocks(source, { closedBlocksOnly: streaming }).map((block): MarkdownSegment => {
		if (block.type !== "markdown") return block;
		const rendered = marked.parser(block.tokens, { async: false, renderer: markdownRenderer }) as string;
		return { type: "html", html: sanitizeHtml(wrapTables(rendered)) };
	});
}

/**
 * Render markdown into sanitized HTML segments interleaved with structured `file` blocks and rich blocks.
 * Results are cached in a bounded LRU so switching conversations / mode changes don't re-parse and
 * re-sanitize (or re-highlight) unchanged long messages. Streaming text bypasses the cache and keeps
 * unclosed fences as plain code until the closing fence arrives.
 */
export function parseMarkdownSegments(source: string, options?: { streaming?: boolean }): MarkdownSegment[] {
	if (options?.streaming) return renderMarkdownSegments(source, true);
	const cacheKey = `${getActiveLocale()}\u0000${source}`;
	const cached = segmentCache.get(cacheKey);
	if (cached) {
		segmentCache.delete(cacheKey);
		segmentCache.set(cacheKey, cached);
		return cached;
	}
	const segments = renderMarkdownSegments(source);
	if (source.length <= SEGMENT_CACHE_MAX_CHARS / 2) {
		segmentCache.set(cacheKey, segments);
		segmentCacheChars += source.length;
		while (segmentCache.size > SEGMENT_CACHE_MAX_ENTRIES || segmentCacheChars > SEGMENT_CACHE_MAX_CHARS) {
			const oldest = segmentCache.keys().next().value as string | undefined;
			if (oldest === undefined || oldest === source) break;
			segmentCache.delete(oldest);
			segmentCacheChars -= oldest.length;
		}
	}
	return segments;
}

/** Clear the markdown segment cache (tests / memory pressure). */
export function clearMarkdownSegmentCache(): void {
	segmentCache.clear();
	segmentCacheChars = 0;
}

export function escapeHtml(text: string): string {
	return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** Strip markdown syntax to plain text (for "copy plain text" / TTS-like uses). */
export function markdownToPlainText(source: string): string {
	let text = source;
	text = text.replace(/```[^\n]*\n([\s\S]*?)```/g, "$1");
	text = text.replace(/`([^`]+)`/g, "$1");
	text = text.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
	text = text.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
	text = text.replace(/^#{1,6}\s+/gm, "");
	text = text.replace(/^\s*>\s?/gm, "");
	text = text.replace(/^\s*[-*+]\s+/gm, "");
	text = text.replace(/^\s*\d+\.\s+/gm, "");
	text = text.replace(/(\*\*|__)(.*?)\1/g, "$2");
	text = text.replace(/(\*|_)(.*?)\1/g, "$2");
	text = text.replace(/~~(.*?)~~/g, "$1");
	text = text.replace(/^\s*([-*_]\s*){3,}$/gm, "");
	return text.trim();
}

const EXT_LANGUAGE: Record<string, string> = {
	ts: "typescript",
	tsx: "typescript",
	mts: "typescript",
	cts: "typescript",
	js: "javascript",
	jsx: "javascript",
	mjs: "javascript",
	cjs: "javascript",
	json: "json",
	jsonc: "json",
	css: "css",
	scss: "scss",
	less: "less",
	html: "xml",
	htm: "xml",
	xml: "xml",
	svg: "xml",
	vue: "xml",
	svelte: "xml",
	md: "markdown",
	markdown: "markdown",
	py: "python",
	go: "go",
	rs: "rust",
	java: "java",
	kt: "kotlin",
	c: "c",
	h: "c",
	cpp: "cpp",
	cc: "cpp",
	cxx: "cpp",
	hpp: "cpp",
	cs: "csharp",
	rb: "ruby",
	php: "php",
	sh: "bash",
	bash: "bash",
	zsh: "bash",
	ps1: "powershell",
	yml: "yaml",
	yaml: "yaml",
	toml: "ini",
	ini: "ini",
	sql: "sql",
	diff: "diff",
	patch: "diff",
	dockerfile: "dockerfile",
	makefile: "makefile",
};

export function languageForPath(path: string): string | null {
	const name = path.split("/").pop() ?? path;
	const lower = name.toLowerCase();
	if (lower === "dockerfile") return "dockerfile";
	if (lower === "makefile") return "makefile";
	const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".") + 1) : "";
	return EXT_LANGUAGE[ext] ?? null;
}

export function isMarkdownPath(path: string): boolean {
	return /\.(md|markdown|mdx)$/i.test(path);
}

export function isHtmlPath(path: string): boolean {
	return /\.(html?|htm)$/i.test(path);
}

export interface HighlightResult {
	html: string;
	language: string | null;
	highlighted: boolean;
}

/** Highlight source code with highlight.js when the language is recognized (returns escaped HTML otherwise). */
export function highlightCode(source: string, path: string): HighlightResult {
	const language = languageForPath(path);
	if (language && source.length <= 300_000 && hljs.getLanguage(language)) {
		try {
			return { html: hljs.highlight(source, { language, ignoreIllegals: true }).value, language, highlighted: true };
		} catch {}
	}
	return { html: escapeHtml(source), language, highlighted: false };
}

/** Basic binary sniffing for the preview (NUL byte in the first 8KB). */
export function looksBinary(text: string): boolean {
	const sample = text.slice(0, 8000);
	return sample.includes("\u0000");
}
