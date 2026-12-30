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

/**
 * Incremental split state. Streaming text only ever grows at the end, so the frozen prefix and the scan
 * position are cached and each new frame rescans just the open tail instead of the whole message.
 */
export interface StreamingSplitState {
	/** Full source text this state was computed from. */
	readonly text: string;
	/** Complete blocks, in order (closed before the scan stopped). */
	readonly frozen: readonly string[];
	/** Char offset in `text` where the still-growing tail block starts. */
	readonly tailStart: number;
	/** Fence state at `tailStart`, so an incremental rescan resumes exactly where the last one stopped. */
	readonly fence: { readonly char: string; readonly len: number } | null;
	readonly inMath: boolean;
}

interface ScanResult {
	readonly frozen: string[];
	readonly tailStart: number;
	readonly fence: { char: string; len: number } | null;
	readonly inMath: boolean;
}

/** Blank-line separated markdown blocks (+ fence/math awareness) scanned from `from`, by char offsets. */
function scanStreamingBlocks(
	source: string,
	from: number,
	startFence: { char: string; len: number } | null,
	startInMath: boolean,
): ScanResult {
	const frozen: string[] = [];
	let fence = startFence;
	let inMath = startInMath;
	let pos = from;
	/** Offset of the first line of the open (unfinished) block; -1 while no block is open. */
	let blockStart = -1;
	/** Fence/math state as of `blockStart` — resuming an incremental scan starts from here. */
	let blockFence: { char: string; len: number } | null = fence;
	let blockInMath = inMath;
	const openBlock = (at: number) => {
		if (blockStart >= 0) return;
		blockStart = at;
		blockFence = fence;
		blockInMath = inMath;
	};

	while (pos <= source.length) {
		let lineEnd = source.indexOf("\n", pos);
		if (lineEnd === -1) lineEnd = source.length;
		const line = source.slice(pos, lineEnd);
		const next = lineEnd + 1;
		const fenceMatch = FENCE_RE.exec(line);
		if (fenceMatch && !inMath) {
			openBlock(pos);
			const marker = fenceMatch[1]!;
			if (!fence) {
				fence = { char: marker[0]!, len: marker.length };
			} else if (marker[0] === fence.char && marker.length >= fence.len && fenceMatch[2]!.trim() === "") {
				fence = null;
			}
			pos = next;
			continue;
		}
		if (!fence && MATH_LINE_RE.test(line)) {
			openBlock(pos);
			inMath = !inMath;
			pos = next;
			continue;
		}
		if (!fence && !inMath && line.trim() === "") {
			// Blank line closes the open block. Slicing up to the start of this line keeps the trailing
			// newline of the previous line, exactly like joining the block lines with "\n" plus "".
			if (blockStart >= 0) {
				frozen.push(source.slice(blockStart, lineEnd));
				blockStart = -1;
			}
			pos = next;
			continue;
		}
		openBlock(pos);
		pos = next;
	}

	if (blockStart >= 0) {
		return { frozen, tailStart: blockStart, fence: blockFence, inMath: blockInMath };
	}
	return { frozen, tailStart: Math.min(pos, source.length), fence, inMath };
}

/**
 * Split markdown into block-frozen prefix segments and the active tail segment, reusing `prev` when
 * `source` is the previous text plus more characters (streaming). Falls back to a full scan otherwise
 * (message replaced, replay, shrunk text...).
 */
export function streamingSplitState(source: string, prev?: StreamingSplitState | null): StreamingSplitState {
	const reusable = prev != null && source.length >= prev.text.length && source.startsWith(prev.text);
	const from = reusable ? prev.tailStart : 0;
	const scanned = scanStreamingBlocks(source, from, reusable ? prev.fence : null, reusable ? prev.inMath : false);
	const frozen =
		!reusable ? scanned.frozen : scanned.frozen.length === 0 ? prev.frozen : [...prev.frozen, ...scanned.frozen];
	return { text: source, frozen, tailStart: scanned.tailStart, fence: scanned.fence, inMath: scanned.inMath };
}

/** Split markdown into block-frozen prefix segments and the active tail segment. */
export function splitStreamingBlocks(source: string, prev?: StreamingSplitState | null): StreamingBlocks {
	const state = streamingSplitState(source, prev);
	return { frozen: [...state.frozen], tail: source.slice(state.tailStart) };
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
