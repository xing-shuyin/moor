import DOMPurify from "dompurify";
import { marked } from "marked";

/**
 * Independent Markdown rendering for the ACP viewer: marked + DOMPurify only.
 * No dependency on the chat transcript renderer or its rich-block pipeline.
 */
export function renderAcpMarkdown(text: string): string {
	if (!text.trim()) return "";
	const html = marked.parse(text, { async: false, gfm: true, breaks: true }) as string;
	return DOMPurify.sanitize(html, { USE_PROFILES: { html: true } });
}
