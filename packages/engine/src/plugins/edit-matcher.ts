export type EditMatchMode = "exact" | "eol" | "trailing-whitespace" | "indent";

export interface EditMatch {
	readonly index: number;
	readonly length: number;
	readonly mode: EditMatchMode;
	/** Text to splice in place of [index, index+length). */
	readonly replacement: string;
}

interface LineIndex {
	readonly start: number;
	readonly end: number; // excludes trailing newline
	readonly raw: string;
}

function indexLines(text: string): LineIndex[] {
	const lines: LineIndex[] = [];
	let start = 0;
	for (;;) {
		const nl = text.indexOf("\n", start);
		if (nl === -1) {
			lines.push({ start, end: text.length, raw: text.slice(start) });
			break;
		}
		const lineEnd = text[nl - 1] === "\r" ? nl - 1 : nl;
		lines.push({ start, end: lineEnd, raw: text.slice(start, lineEnd) });
		start = nl + 1;
	}
	return lines;
}

function normalizeEol(s: string): string {
	return s.replace(/\r\n?/g, "\n");
}

function splitBlock(text: string): string[] {
	const lf = normalizeEol(text);
	const body = lf.endsWith("\n") ? lf.slice(0, -1) : lf;
	return body.split("\n");
}

function leadingIndent(s: string): string {
	return s.match(/^[ \t]*/)?.[0] ?? "";
}

function findLineMatches(
	haystack: readonly LineIndex[],
	needle: readonly string[],
	eq: (a: string, b: string) => boolean,
): number[] {
	const hits: number[] = [];
	if (needle.length === 0 || needle.length > haystack.length) return hits;
	for (let i = 0; i <= haystack.length - needle.length; i++) {
		let ok = true;
		for (let j = 0; j < needle.length; j++) {
			if (!eq(haystack[i + j]!.raw, needle[j]!)) {
				ok = false;
				break;
			}
		}
		if (ok) hits.push(i);
	}
	return hits;
}

function reindent(text: string, fromIndent: string, toIndent: string, crlf: boolean): string {
	return text
		.split("\n")
		.map((line) => {
			if (line.trim() === "") return line;
			const cur = leadingIndent(line);
			// Preserve any extra relative indent beyond the block's base indent, plus the line body.
			const delta = cur.length >= fromIndent.length ? cur.slice(fromIndent.length) : "";
			const body = line.slice(cur.length);
			return toIndent + delta + body;
		})
		.join(crlf ? "\r\n" : "\n");
}

/**
 * Tiered edit matching:
 *   1. exact (then EOL-normalized fallback so CRLF files accept LF input)
 *   2. ignoring trailing whitespace
 *   3. ignoring indentation offsets (newText re-indented to the matched block's base indent)
 * Ambiguity (more than one line-block match) is reported as an error, never silently first-matched.
 */
export function findEditMatch(text: string, oldText: string, newText: string): EditMatch | null {
	if (!oldText) return null;

	const exactIdx = text.indexOf(oldText);
	if (exactIdx !== -1 && text.indexOf(oldText, exactIdx + 1) === -1) {
		const matchedRaw = text.slice(exactIdx, exactIdx + oldText.length);
		const replacement =
			oldText.includes("\n") && matchedRaw.includes("\r\n") ? newText.replace(/\r?\n/g, "\r\n") : newText;
		return { index: exactIdx, length: oldText.length, mode: "exact", replacement };
	}
	if (exactIdx !== -1) {
		throw new Error(`oldText is ambiguous (exact match appears more than once)`);
	}

	// Tier 2: EOL-normalized (line endings differ).
	const normHay = normalizeEol(text);
	const normOld = normalizeEol(oldText);
	const eolIdx = normHay.indexOf(normOld);
	if (eolIdx !== -1) {
		if (normHay.indexOf(normOld, eolIdx + 1) !== -1) {
			throw new Error("oldText is ambiguous (multiple matches after EOL normalization)");
		}
		// Map normalized char index back to raw char index.
		const mapRawIndex = (normPos: number): number => {
			let seen = 0;
			for (let i = 0; i < text.length; i++) {
				if (text[i] === "\r" && text[i + 1] === "\n") continue;
				if (seen === normPos) return i;
				seen++;
			}
			return text.length;
		};
		const rawStart = mapRawIndex(eolIdx);
		let rawEnd = mapRawIndex(eolIdx + normOld.length);
		if (!normOld.endsWith("\n") && rawEnd > rawStart && text[rawEnd - 1] === "\r") rawEnd -= 1;
		const crlf = text.slice(rawStart, rawEnd).includes("\r\n");
		return {
			index: rawStart,
			length: rawEnd - rawStart,
			mode: "eol",
			replacement: crlf ? newText.replace(/\r?\n/g, "\r\n") : newText,
		};
	}

	const lines = indexLines(text);
	const needle = splitBlock(oldText);

	const twHits = findLineMatches(lines, needle, (a, b) => a.replace(/[ \t]+$/, "") === b.replace(/[ \t]+$/, ""));
	if (twHits.length === 1) {
		const i = twHits[0]!;
		const start = lines[i]!.start;
		const end = lines[i + needle.length - 1]!.end;
		const crlf = text.slice(start, end + 1).includes("\r\n");
		return {
			index: start,
			length: end - start,
			mode: "trailing-whitespace",
			replacement: newText.replace(/\r?\n/g, crlf ? "\r\n" : "\n"),
		};
	}
	if (twHits.length > 1) {
		throw new Error(`oldText is ambiguous: ${twHits.length} matches when ignoring trailing whitespace`);
	}

	const indentHits = findLineMatches(lines, needle, (a, b) => a.trim() === b.trim());
	if (indentHits.length === 1) {
		const i = indentHits[0]!;
		const start = lines[i]!.start;
		const end = lines[i + needle.length - 1]!.end;
		const targetIndent = leadingIndent(lines[i]!.raw);
		const srcIndent = leadingIndent(needle[0]!);
		const crlf = text.slice(start, Math.min(text.length, end + 2)).includes("\r\n");
		return {
			index: start,
			length: end - start,
			mode: "indent",
			replacement: reindent(newText.replace(/\r?\n/g, "\n"), srcIndent, targetIndent, crlf),
		};
	}
	if (indentHits.length > 1) {
		throw new Error(`oldText is ambiguous: ${indentHits.length} matches when ignoring indentation`);
	}
	return null;
}
