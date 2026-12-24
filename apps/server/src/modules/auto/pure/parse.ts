/** Small pure parsers used by charter drafting, audit verdicts and tool output. */

function tryParseObject(text: string): Record<string, unknown> | null {
	try {
		const parsed = JSON.parse(text) as unknown;
		return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
			? (parsed as Record<string, unknown>)
			: null;
	} catch {
		return null;
	}
}

/** Extract the balanced `{...}` starting at `start` (string/escape aware); returns null when unbalanced. */
function balancedObjectAt(text: string, start: number): string | null {
	let depth = 0;
	let inString = false;
	let escaped = false;
	for (let i = start; i < text.length; i++) {
		const ch = text[i]!;
		if (inString) {
			if (escaped) escaped = false;
			else if (ch === "\\") escaped = true;
			else if (ch === '"') inString = false;
			continue;
		}
		if (ch === '"') inString = true;
		else if (ch === "{") depth++;
		else if (ch === "}") {
			depth--;
			if (depth === 0) return text.slice(start, i + 1);
		}
	}
	return null;
}

/**
 * Pull a JSON object out of a model reply: fenced ```json blocks first, then any balanced {...} span.
 * Returns null when nothing parses.
 */
export function extractJsonObject(text: string): Record<string, unknown> | null {
	if (!text) return null;
	const fence = /```(?:json)?\s*\r?\n?([\s\S]*?)```/gi;
	for (let match = fence.exec(text); match; match = fence.exec(text)) {
		const body = (match[1] ?? "").trim();
		const parsed = tryParseObject(body);
		if (parsed) return parsed;
	}
	// Prefer a top-level-looking object first (starts at line beginning), then any brace start.
	const lineStart = /^\s*\{/gm;
	for (let match = lineStart.exec(text); match; match = lineStart.exec(text)) {
		const start = text.indexOf("{", match.index);
		if (start < 0) break;
		const candidate = balancedObjectAt(text, start);
		if (!candidate) continue;
		const parsed = tryParseObject(candidate);
		if (parsed) return parsed;
	}
	for (let start = text.indexOf("{"); start >= 0; start = text.indexOf("{", start + 1)) {
		const candidate = balancedObjectAt(text, start);
		if (!candidate) continue;
		const parsed = tryParseObject(candidate);
		if (parsed) return parsed;
	}
	return null;
}
