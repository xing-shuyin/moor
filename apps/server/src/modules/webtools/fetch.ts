import { textResult, type FetchToolInput, type ToolResult } from "@app/engine";
import { describeError } from "../../infra/errors.js";

const MAX_BYTES = 2_000_000;
const TIMEOUT_MS = 20_000;
const DEFAULT_MAX_CHARS = 20_000;

function decodeEntities(text: string): string {
	return text
		.replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)))
		.replace(/&#(\d+);/g, (_m, dec: string) => String.fromCodePoint(Number.parseInt(dec, 10)))
		.replace(/&nbsp;/gi, " ")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&quot;/gi, '"')
		.replace(/&#39;|&apos;/gi, "'")
		.replace(/&mdash;/gi, "—")
		.replace(/&ndash;/gi, "–")
		.replace(/&hellip;/gi, "…")
		.replace(/&amp;/gi, "&");
}

/** Very small HTML → readable text / markdown converter (no DOM, no dependencies). */
export function htmlToReadable(html: string, markdown: boolean, baseUrl?: string): { title: string; text: string } {
	const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
	const title = titleMatch ? decodeEntities(titleMatch[1]!.replace(/\s+/g, " ").trim()) : "";
	let body = html
		.replace(/<!--[\s\S]*?-->/g, " ")
		.replace(/<(script|style|noscript|svg|head|template|iframe|canvas)\b[\s\S]*?<\/\1>/gi, " ");
	if (markdown) {
		body = body
			.replace(/<a\b[^>]*href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
				const text = label.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
				let target = href.trim();
				try {
					if (baseUrl && !/^[a-z][a-z0-9+.-]*:/i.test(target) && !target.startsWith("#")) target = new URL(target, baseUrl).toString();
				} catch {
					// Keep the raw href.
				}
				return text ? `[${text}](${target})` : "";
			})
			.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, level: string, inner: string) => {
				const text = inner.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
				return text ? `\n\n${"#".repeat(Number(level))} ${text}\n\n` : "\n\n";
			})
			.replace(/<li\b[^>]*>/gi, "\n- ")
			.replace(/<br\s*\/?>/gi, "\n")
			.replace(/<\/(p|div|section|article|header|footer|main|ul|ol|table|tr|blockquote|pre)>/gi, "\n\n")
			.replace(/<t[dh]\b[^>]*>/gi, " | ")
			.replace(/<\/?(strong|b)\b[^>]*>/gi, "**")
			.replace(/<[^>]+>/g, "");
	} else {
		body = body
			.replace(/<li\b[^>]*>/gi, "\n- ")
			.replace(/<br\s*\/?>/gi, "\n")
			.replace(/<\/(p|div|section|article|header|footer|main|ul|ol|table|tr|blockquote|pre|h[1-6])>/gi, "\n")
			.replace(/<[^>]+>/g, "");
	}
	let text = decodeEntities(body)
		.replace(/\r\n?/g, "\n")
		.split("\n")
		.map((line) => (markdown ? line.replace(/[ \t]+/g, " ").replace(/\s+$/, "") : line.replace(/[ \t]+/g, " ").trim()))
		.join("\n");
	text = text.replace(/\n{3,}/g, "\n\n").trim();
	return { title, text };
}

function truncateChars(text: string, maxChars: number): { text: string; truncated: boolean } {
	if (text.length <= maxChars) return { text, truncated: false };
	return { text: `${text.slice(0, maxChars)}\n\n…（内容已截断，共 ${text.length} 字符）`, truncated: true };
}

export async function fetchAsText(input: FetchToolInput, signal: AbortSignal): Promise<ToolResult> {
	let url: URL;
	try {
		url = new URL(input.url);
	} catch {
		return textResult(`Invalid URL: "${input.url}". Provide a full http:// or https:// URL.`, true);
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") {
		return textResult(`Unsupported URL scheme "${url.protocol}". Only http:// and https:// are allowed.`, true);
	}
	const timeout = AbortSignal.timeout(TIMEOUT_MS);
	const combined = AbortSignal.any([signal, timeout]);
	let res: Response;
	try {
		res = await fetch(url.toString(), {
			redirect: "follow",
			signal: combined,
			headers: {
				"User-Agent": "app-agent/0.1 (fetch tool)",
				Accept: "text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5",
			},
		});
	} catch (error) {
		const message = describeError(error);
		const reason = timeout.aborted ? `timed out after ${TIMEOUT_MS / 1000}s` : signal.aborted ? "aborted" : message;
		return textResult(`Failed to fetch ${url.toString()}: ${reason}`, true);
	}

	const contentType = (res.headers.get("content-type") ?? "").toLowerCase();
	let raw = "";
	let bodyTruncated = false;
	try {
		if (res.body) {
			const reader = res.body.getReader();
			const chunks: Uint8Array[] = [];
			let total = 0;
			for (;;) {
				const { done, value } = await reader.read();
				if (done) break;
				if (!value) continue;
				const room = MAX_BYTES - total;
				if (value.byteLength > room) {
					const take = Math.max(0, room);
					if (take > 0) {
						const head = value.slice(0, take);
						chunks.push(head);
						total += head.byteLength;
					}
					bodyTruncated = true;
					await reader.cancel().catch(() => {});
					break;
				}
				chunks.push(value);
				total += value.byteLength;
			}
			const merged = new Uint8Array(total);
			let offset = 0;
			for (const chunk of chunks) {
				merged.set(chunk, offset);
				offset += chunk.byteLength;
			}
			raw = new TextDecoder("utf-8").decode(merged.subarray(0, offset));
		} else {
			raw = await res.text();
		}
	} catch (error) {
		return textResult(`Failed to read response body: ${describeError(error)}`, true);
	}

	const maxChars = Math.max(500, Math.min(50_000, input.maxChars ?? DEFAULT_MAX_CHARS));
	if (!res.ok) {
		const snippet = truncateChars(raw.replace(/\s+/g, " ").trim().slice(0, 1500), 1500).text;
		return textResult(`HTTP ${res.status} ${res.statusText} for ${url.toString()}${contentType ? ` (${contentType})` : ""}${snippet ? `\n${snippet}` : ""}`, true, {
			url: url.toString(),
			finalUrl: res.url,
			status: res.status,
			contentType,
		});
	}

	const isHtml = contentType.includes("html") || (!contentType && /^\s*(<!doctype html|<html)/i.test(raw));
	let output = "";
	if (isHtml) {
		const readable = htmlToReadable(raw, input.format !== "text", res.url || url.toString());
		output = readable.title ? `# ${readable.title}\n\n${readable.text}` : readable.text;
	} else if (contentType.includes("json")) {
		try {
			const pretty = JSON.stringify(JSON.parse(raw), null, 2);
			output = input.format === "markdown" ? `\`\`\`json\n${pretty}\n\`\`\`` : pretty;
		} catch {
			output = raw;
		}
	} else if (contentType && !/text\/|xml|javascript|ecmascript|x-yaml|x-sh|toml/.test(contentType)) {
		return textResult(`Unsupported content type "${contentType}" (${raw.length} bytes read). Only text, HTML and JSON are supported.`, true, {
			url: url.toString(),
			finalUrl: res.url,
			status: res.status,
			contentType,
		});
	} else {
		output = raw;
	}

	const limited = truncateChars(output.trim(), maxChars);
	if (bodyTruncated) {
		return {
			...textResult(`${limited.text}\n\n（响应超过 ${MAX_BYTES / 1_000_000} MB，已截断后解析）`, false, {
				url: url.toString(),
				finalUrl: res.url,
				status: res.status,
				contentType,
				truncated: true,
				chars: output.length,
			}),
		};
	}
	return textResult(limited.text || "(empty response)", false, {
		url: url.toString(),
		finalUrl: res.url,
		status: res.status,
		contentType,
		truncated: limited.truncated || bodyTruncated,
		chars: output.length,
	});
}
