/**
 * Streaming markdown helpers: split closed prefix blocks from the growing tail
 * block, and temporarily auto-close unfinished inline/fenced syntax in the tail
 * so partial `**bold` or ```ts never flash raw delimiters.
 */

export interface StreamingBlocks {
	/** Complete blocks separated by a blank line outside fences/math (stable identity once emitted). */
	frozen: string[];
	/** The trailing block still receiving tokens ("" when the whole text ends on a block boundary). */
	tail: string;
}

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MATH_LINE_RE = /^ {0,3}\$\$\s*$/;

/** Split markdown into block-frozen prefix segments and the active tail segment. */
export function splitStreamingBlocks(source: string): StreamingBlocks {
	const lines = source.split("\n");
	const frozen: string[] = [];
	let current: string[] = [];
	let fence: { char: string; len: number } | null = null;
	let inMath = false;

	const flush = () => {
		if (current.length === 0) return;
		frozen.push(current.join("\n"));
		current = [];
	};

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		const fenceMatch = FENCE_RE.exec(line);
		if (fenceMatch && !inMath) {
			const marker = fenceMatch[1]!;
			if (!fence) {
				fence = { char: marker[0]!, len: marker.length };
			} else if (marker[0] === fence.char && marker.length >= fence.len && fenceMatch[2]!.trim() === "") {
				fence = null;
			}
			current.push(line);
			continue;
		}
		if (!fence && MATH_LINE_RE.test(line)) {
			inMath = !inMath;
			current.push(line);
			continue;
		}
		if (!fence && !inMath && line.trim() === "") {
			// Keep the blank-line separator attached to the frozen chunk so block boundaries are explicit.
			if (current.length > 0) {
				current.push("");
				flush();
			}
			continue;
		}
		current.push(line);
	}

	return { frozen, tail: current.join("\n") };
}

export interface RepairedTail {
	text: string;
	/** True when an unclosed fenced code block is being auto-closed for display. */
	openFence: boolean;
}

/** Temporarily close open fences and unclosed `**` emphasis for rendering only (never mutates state). */
export function repairStreamingTail(tail: string): RepairedTail {
	if (!tail) return { text: "", openFence: false };
	const lines = tail.split("\n");
	let fence: { char: string; len: number } | null = null;
	for (const line of lines) {
		const m = FENCE_RE.exec(line);
		if (!m) continue;
		const marker = m[1]!;
		if (!fence) fence = { char: marker[0]!, len: marker.length };
		else if (marker[0] === fence.char && marker.length >= fence.len && m[2]!.trim() === "") fence = null;
	}

	if (fence) {
		const closer = fence.char.repeat(fence.len);
		const body = tail.endsWith("\n") ? tail : `${tail}\n`;
		return { text: `${body}${closer}`, openFence: true };
	}

	// Count unescaped `**` outside inline code spans; odd count means bold is still streaming.
	const withoutInlineCode = tail.replace(/`+[^`]*`+/g, "");
	const boldCount = (withoutInlineCode.match(/(?<!\\)\*\*/g) ?? []).length;
	return {
		text: boldCount % 2 === 1 ? `${tail}**` : tail,
		openFence: false,
	};
}
