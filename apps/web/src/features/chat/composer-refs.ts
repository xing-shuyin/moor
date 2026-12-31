import { basenamePosix, formatPathReference } from "../../format";
import { parseTextRefs } from "./text-refs";
import { t } from "../../i18n";

/**
 * Composer references: files, folders or future reference objects inserted into the chat input as one
 * atomic unit. Each ref has a small tag above the editor and an inline non-editable token inside the
 * editor; deleting either one removes the other (the whole reference is deleted as a single unit).
 */
export type ComposerRefKind = "file" | "dir" | "lines" | "conversation" | "other";

export interface ComposerRefRange {
	/** 1-based line numbers, inclusive. */
	start: number;
	end: number;
}

export interface ComposerRef {
	id: string;
	kind: ComposerRefKind;
	/** Workspace-relative path (for files/folders/lines: used for `@path` text and preview). */
	path: string;
	/** Short display label shown in the tag row (defaults to the basename). */
	label: string;
	/** Selected line ranges for `lines` refs (`src/app.ts#L3-L5,L8`). */
	ranges?: ComposerRefRange[];
}

let refSeq = 0;

export function newComposerRefId(): string {
	refSeq += 1;
	return `ref_${Date.now().toString(36)}_${refSeq}`;
}

export function makeComposerRef(path: string, kind: ComposerRefKind = "file", label?: string): ComposerRef {
	// Preserve leading "/" for absolute POSIX paths (non-project files); relative paths have none.
	const clean = path.replace(/\/+$/, "") || path;
	const fallback = basenamePosix(clean.replace(/\/+$/, "")) || clean;
	return { id: newComposerRefId(), kind, path: clean, label: label?.trim() || fallback };
}

/** Normalize arbitrary line numbers into sorted, merged, inclusive 1-based ranges. */
export function normalizeLineRanges(input: Iterable<number> | Iterable<ComposerRefRange>): ComposerRefRange[] {
	const nums: number[] = [];
	for (const item of input) {
		if (typeof item === "number") {
			if (Number.isFinite(item) && item >= 1) nums.push(Math.floor(item));
		} else if (item && Number.isFinite(item.start) && Number.isFinite(item.end)) {
			const a = Math.max(1, Math.floor(Math.min(item.start, item.end)));
			const b = Math.max(1, Math.floor(Math.max(item.start, item.end)));
			for (let i = a; i <= b && i - a < 20_000; i++) nums.push(i);
		}
	}
	nums.sort((a, b) => a - b);
	const ranges: ComposerRefRange[] = [];
	for (const n of nums) {
		const last = ranges[ranges.length - 1];
		if (last && n <= last.end + 1) last.end = Math.max(last.end, n);
		else ranges.push({ start: n, end: n });
	}
	return ranges;
}

/** `L3-L5,L9` suffix (single line → `L3`). */
export function lineRangeSuffix(ranges: readonly ComposerRefRange[]): string {
	return ranges.map((r) => (r.start === r.end ? `L${r.start}` : `L${r.start}-L${r.end}`)).join(",");
}

/** Reference to specific lines of a file: serialized as `@path#L3-L5,L9` (backtick-wrapped when the path has spaces). */
export function makeLineRef(path: string, lines: Iterable<number> | Iterable<ComposerRefRange>): ComposerRef | null {
	const ranges = normalizeLineRanges(lines);
	if (ranges.length === 0) return null;
	const clean = path.replace(/\/+$/, "") || path;
	const fallback = basenamePosix(clean.replace(/\/+$/, "")) || clean;
	return {
		id: newComposerRefId(),
		kind: "lines",
		path: clean,
		label: `${fallback}:${lineRangeSuffix(ranges)}`,
		ranges,
	};
}

export const CONVERSATION_REF_PREFIX = "conv:";

/** Reference to another conversation: serialized as `@conv:<conversationId>`. */
export function makeConversationRef(conversationId: string, title?: string): ComposerRef {
	const clean = conversationId.trim();
	return {
		id: newComposerRefId(),
		kind: "conversation",
		path: CONVERSATION_REF_PREFIX + clean,
		label: title?.trim() || clean,
	};
}

export function conversationIdFromRefPath(path: string): string | null {
	return path.startsWith(CONVERSATION_REF_PREFIX) ? path.slice(CONVERSATION_REF_PREFIX.length) || null : null;
}

/** Identity used for de-duplicating references in the composer. */
export function refKey(ref: ComposerRef): string {
	if (ref.kind === "conversation") return `conversation:${conversationIdFromRefPath(ref.path) ?? ref.path}`;
	if (ref.kind === "lines") return `lines:${ref.path}:#${(ref.ranges ?? []).map((r) => `${r.start}-${r.end}`).join(",")}`;
	return `${ref.kind}:${ref.path}`;
}

/** Serialized text for the outgoing message and the inline token: `@path`, folders `@dir/`, lines `@path#L3-L5`. */
export function refSerializedText(ref: ComposerRef): string {
	if (ref.kind === "conversation") return "@`" + ref.path + "`";
	if (ref.kind === "dir") return formatPathReference(ref.path, "dir");
	if (ref.kind === "file") return formatPathReference(ref.path, "file");
	if (ref.kind === "lines" && ref.ranges && ref.ranges.length > 0) {
		const target = `${ref.path}#${lineRangeSuffix(ref.ranges)}`;
		return /\s/.test(target) ? `@\`${target}\`` : `@${target}`;
	}
	return ref.path.startsWith("@") ? ref.path : `@${ref.path}`;
}

export function createRefTokenElement(ref: ComposerRef): HTMLSpanElement {
	const span = document.createElement("span");
	span.className = `ref-token kind-${ref.kind}`;
	span.contentEditable = "false";
	span.dataset.refId = ref.id;
	span.dataset.refPath = ref.path;
	span.dataset.refKind = ref.kind;
	span.dataset.refText = refSerializedText(ref);
	if (ref.kind === "lines" && ref.ranges) span.dataset.refRanges = ref.ranges.map((r) => `${r.start}-${r.end}`).join(",");
	span.spellcheck = false;
	span.textContent = refSerializedText(ref);
	if (ref.kind === "conversation") span.title = t("chat.composerRefs.convTitle", { label: ref.label });
	return span;
}

function isTokenNode(node: Node | null): boolean {
	return Boolean(node && node.nodeType === Node.ELEMENT_NODE && (node as HTMLElement).classList.contains("ref-token"));
}

function serializeNode(node: Node, out: string[]): void {
	if (node.nodeType === Node.TEXT_NODE) {
		out.push(node.nodeValue ?? "");
		return;
	}
	if (node.nodeType === Node.ELEMENT_NODE) {
		const el = node as HTMLElement;
		if (isTokenNode(el)) {
			out.push(el.dataset.refText ?? el.textContent ?? "");
			return;
		}
		if (el.tagName === "BR") {
			out.push("\n");
			return;
		}
	}
	for (const child of Array.from(node.childNodes)) serializeNode(child, out);
}

/** Plain text for the outgoing message: text nodes verbatim, each reference token as `@path`. */
export function serializeEditor(root: HTMLElement): string {
	const out: string[] = [];
	for (const child of Array.from(root.childNodes)) serializeNode(child, out);
	return out.join("");
}

/** Rebuild ComposerRef objects from `@path` / `@path#L1-3` / `@conv:id` tokens in plain text (e.g. withdrawn queue items). */
export function composerRefsFromText(text: string): ComposerRef[] {
	const out: ComposerRef[] = [];
	const seen = new Set<string>();
	for (const parsed of parseTextRefs(text)) {
		const ref =
			parsed.kind === "conversation"
				? makeConversationRef(parsed.path.slice(CONVERSATION_REF_PREFIX.length))
				: parsed.kind === "lines" && parsed.ranges?.length
					? makeLineRef(parsed.path, parsed.ranges)
					: makeComposerRef(parsed.path, parsed.kind === "dir" ? "dir" : "file");
		if (!ref) continue;
		const key = refKey(ref);
		if (seen.has(key)) continue;
		seen.add(key);
		out.push(ref);
	}
	return out;
}

export function refIdsInEditor(root: HTMLElement): Set<string> {
	const ids = new Set<string>();
	for (const el of Array.from(root.querySelectorAll<HTMLElement>(".ref-token"))) {
		if (el.dataset.refId) ids.add(el.dataset.refId);
	}
	return ids;
}

const lastCarets = new WeakMap<HTMLElement, { node: Node; offset: number }>();

/** Remember the current caret inside `root` so inserts after blur still land there, not at the top. */
export function rememberEditorCaret(root: HTMLElement): void {
	const sel = window.getSelection();
	if (!sel || sel.rangeCount === 0) return;
	const r = sel.getRangeAt(0);
	if (!root.contains(r.commonAncestorContainer)) return;
	lastCarets.set(root, { node: r.startContainer, offset: r.startOffset });
}

function maxOffset(node: Node): number {
	return node.nodeType === Node.TEXT_NODE ? (node.nodeValue ?? "").length : node.childNodes.length;
}

function selectionRangeIn(root: HTMLElement): Range {
	const sel = window.getSelection();
	if (sel && sel.rangeCount > 0) {
		const r = sel.getRangeAt(0);
		if (root.contains(r.commonAncestorContainer)) {
			lastCarets.set(root, { node: r.startContainer, offset: r.startOffset });
			return r.cloneRange();
		}
	}
	const saved = lastCarets.get(root);
	if (saved && root.contains(saved.node) && saved.offset <= maxOffset(saved.node)) {
		const range = document.createRange();
		range.setStart(saved.node, saved.offset);
		range.collapse(true);
		return range;
	}
	const range = document.createRange();
	range.selectNodeContents(root);
	range.collapse(false);
	return range;
}

function placeCaret(range: Range): void {
	const sel = window.getSelection();
	if (!sel) return;
	sel.removeAllRanges();
	sel.addRange(range);
}

/** Move the caret out of a token span (tokens are atomic and cannot contain the caret). */
function collapseOutsideToken(range: Range, root: HTMLElement): Range {
	const startEl =
		range.startContainer.nodeType === Node.ELEMENT_NODE
			? (range.startContainer as HTMLElement)
			: range.startContainer.parentElement;
	const token = startEl?.closest?.(".ref-token") as HTMLElement | null;
	if (token && root.contains(token)) {
		const next = document.createRange();
		next.setStartAfter(token);
		next.collapse(true);
		return next;
	}
	return range;
}

/** Insert a reference token at the caret (or at the end), surrounded by spaces, caret after it. */
export function insertRefToken(root: HTMLElement, ref: ComposerRef): boolean {
	const range = collapseOutsideToken(selectionRangeIn(root), root);
	root.focus();
	range.deleteContents();
	const token = createRefTokenElement(ref);
	range.insertNode(token);
	const prev = token.previousSibling;
	const prevIsText = prev && prev.nodeType === Node.TEXT_NODE;
	const needsLead = prev ? !(prevIsText && /\s$/.test((prev as Text).nodeValue ?? "")) : false;
	if (needsLead) token.before(document.createTextNode(" "));
	const tail = document.createTextNode(" ");
	token.after(tail);
	const caret = document.createRange();
	caret.setStart(tail, 1);
	caret.collapse(true);
	placeCaret(caret);
	rememberEditorCaret(root);
	scrollCaretIntoView(root);
	return true;
}

function scrollCaretIntoView(root: HTMLElement): void {
	const sel = window.getSelection();
	if (!sel || sel.rangeCount === 0) return;
	const range = sel.getRangeAt(0);
	if (!root.contains(range.startContainer)) return;
	const rect = range.getBoundingClientRect();
	const caretRect = rect.height > 0 || rect.width > 0
		? rect
		: ((range.startContainer instanceof Element ? range.startContainer : range.startContainer.parentElement)?.getBoundingClientRect() ?? null);
	if (!caretRect) return;
	const rootRect = root.getBoundingClientRect();
	const padding = 8;
	if (caretRect.bottom > rootRect.bottom - padding) {
		root.scrollTop += caretRect.bottom - (rootRect.bottom - padding);
	} else if (caretRect.top < rootRect.top + padding) {
		root.scrollTop -= (rootRect.top + padding) - caretRect.top;
	}
}

/** Insert plain text (e.g. Shift+Enter newline or pasted text) at the caret. */
export function insertTextAtCaret(root: HTMLElement, text: string): void {
	const range = collapseOutsideToken(selectionRangeIn(root), root);
	root.focus();
	range.deleteContents();
	const node = document.createTextNode(text);
	range.insertNode(node);
	const caret = document.createRange();
	caret.setStart(node, node.nodeValue?.length ?? 0);
	caret.collapse(true);
	placeCaret(caret);
	rememberEditorCaret(root);
	scrollCaretIntoView(root);
}

/** Remove a reference token (with one adjacent space) from the editor DOM. Returns true if found. */
export function removeRefTokenFromEditor(root: HTMLElement, id: string): boolean {
	const el = Array.from(root.querySelectorAll<HTMLElement>(".ref-token")).find((t) => t.dataset.refId === id);
	if (!el) return false;
	const next = el.nextSibling;
	const prev = el.previousSibling;
	if (next && next.nodeType === Node.TEXT_NODE && (next.nodeValue ?? "").startsWith(" ")) {
		next.nodeValue = (next.nodeValue ?? "").slice(1);
		if (!next.nodeValue) next.remove();
	} else if (prev && prev.nodeType === Node.TEXT_NODE && /\s$/.test(prev.nodeValue ?? "")) {
		prev.nodeValue = (prev.nodeValue ?? "").replace(/\s$/, "");
		if (!prev.nodeValue) prev.remove();
	}
	el.remove();
	return true;
}

export function clearEditor(root: HTMLElement): void {
	root.innerHTML = "";
}

/** Rebuild editor content after a failed send: split `text` back into plain text + ref tokens. */
export function restoreEditor(root: HTMLElement, text: string, refs: readonly ComposerRef[]): void {
	root.innerHTML = "";
	let rest = text;
	const placed = new Set<string>();
	const signature = (ref: ComposerRef): string =>
		`${ref.kind}|${ref.path}|${(ref.ranges ?? []).map((r) => `${r.start}-${r.end}`).join(",")}`;
	const seen = new Set<string>();
	const unique = refs.filter((ref) => {
		if (placed.has(ref.id) || seen.has(signature(ref))) return false;
		seen.add(signature(ref));
		return true;
	});
	// Sort by first occurrence so tokens inserted earlier in the text than later ones are restored in order.
	const ordered = unique
		.map((ref, index) => ({ ref, index, at: rest.indexOf(refSerializedText(ref)) }))
		.sort(
			(a, b) =>
				(a.at === -1 ? Number.MAX_SAFE_INTEGER : a.at) - (b.at === -1 ? Number.MAX_SAFE_INTEGER : b.at) ||
				a.index - b.index,
		)
		.map((item) => item.ref);
	for (const ref of ordered) {
		if (placed.has(ref.id)) continue;
		const tokenText = refSerializedText(ref);
		const idx = rest.indexOf(tokenText);
		if (idx < 0) continue;
		if (idx > 0) root.appendChild(document.createTextNode(rest.slice(0, idx)));
		root.appendChild(createRefTokenElement(ref));
		placed.add(ref.id);
		rest = rest.slice(idx + tokenText.length);
	}
	if (rest) root.appendChild(document.createTextNode(rest));
}

/** Serialized composer offset of the current collapsed caret, or null when the selection is not collapsed inside `root`. */
export function caretOffsetInEditor(root: HTMLElement): number | null {
	const sel = window.getSelection();
	if (!sel || sel.rangeCount === 0) return null;
	const range = sel.getRangeAt(0);
	if (!range.collapsed || !root.contains(range.startContainer)) return null;
	const before = range.cloneRange();
	before.selectNodeContents(root);
	before.setEnd(range.startContainer, range.startOffset);
	const fragment = before.cloneContents();
	const temp = document.createElement("div");
	temp.appendChild(fragment);
	return serializeEditor(temp).length;
}

interface SerializedBoundary {
	node: Node;
	offset: number;
}

function childIndex(node: Node): number {
	return node.parentNode ? Array.prototype.indexOf.call(node.parentNode.childNodes, node) : 0;
}

function boundariesAtOffsets(
	root: HTMLElement,
	start: number,
	end: number,
): { start: SerializedBoundary; end: SerializedBoundary } | null {
	let pos = 0;
	let startBoundary: SerializedBoundary | null = null;
	let endBoundary: SerializedBoundary | null = null;

	const walk = (node: Node): void => {
		if (startBoundary && endBoundary) return;
		if (node.nodeType === Node.TEXT_NODE) {
			const len = node.nodeValue?.length ?? 0;
			if (!startBoundary && start <= pos + len) {
				startBoundary = { node, offset: Math.max(0, start - pos) };
			}
			if (!endBoundary && end <= pos + len) {
				endBoundary = { node, offset: Math.max(0, end - pos) };
			}
			pos += len;
			return;
		}
		if (node.nodeType !== Node.ELEMENT_NODE) return;
		const el = node as HTMLElement;
		if (el.classList.contains("ref-token")) {
			const len = (el.dataset.refText ?? el.textContent ?? "").length;
			const parent = el.parentNode!;
			const before = childIndex(el);
			if (!startBoundary && start <= pos + len) {
				startBoundary = { node: parent, offset: start <= pos ? before : before + 1 };
			}
			if (!endBoundary && end <= pos + len) {
				endBoundary = { node: parent, offset: end <= pos ? before : before + 1 };
			}
			pos += len;
			return;
		}
		if (el.tagName === "BR") {
			const parent = el.parentNode!;
			const before = childIndex(el);
			if (!startBoundary && start <= pos + 1) {
				startBoundary = { node: parent, offset: start <= pos ? before : before + 1 };
			}
			if (!endBoundary && end <= pos + 1) {
				endBoundary = { node: parent, offset: end <= pos ? before : before + 1 };
			}
			pos += 1;
			return;
		}
		for (const child of Array.from(el.childNodes)) {
			walk(child);
			if (startBoundary && endBoundary) return;
		}
	};

	walk(root);
	if (!startBoundary && start === pos) startBoundary = { node: root, offset: root.childNodes.length };
	if (!endBoundary && end === pos) endBoundary = { node: root, offset: root.childNodes.length };
	if (!startBoundary || !endBoundary) return null;
	return { start: startBoundary, end: endBoundary };
}

/**
 * Replace a serialized text range `[start, end)` in the composer with an atomic ref token or plain text,
 * then place the caret after the replacement. Used by the `@` mention menu to consume the typed query.
 */
export function replaceEditorRange(
	root: HTMLElement,
	start: number,
	end: number,
	replacement: { ref?: ComposerRef; text?: string },
): boolean {
	const fullText = serializeEditor(root);
	const from = Math.max(0, Math.min(start, fullText.length));
	const to = Math.max(from, Math.min(end, fullText.length));
	const bounds = boundariesAtOffsets(root, from, to);
	if (!bounds) return false;
	const characterBefore = from > 0 ? fullText[from - 1] : undefined;
	const afterText = fullText.slice(to);
	const needsLead = Boolean(replacement.ref) && characterBefore !== undefined && !/\s/.test(characterBefore);
	const needsTail = Boolean(replacement.ref) && !/^\s/.test(afterText);

	const range = document.createRange();
	range.setStart(bounds.start.node, bounds.start.offset);
	range.setEnd(bounds.end.node, bounds.end.offset);
	root.focus();
	range.deleteContents();

	const nodes: Node[] = [];
	if (needsLead) nodes.push(document.createTextNode(" "));
	let tokenNode: Node | null = null;
	if (replacement.ref) {
		tokenNode = createRefTokenElement(replacement.ref);
		nodes.push(tokenNode);
	} else {
		nodes.push(document.createTextNode(replacement.text ?? ""));
	}
	let tailNode: Text | null = null;
	if (needsTail) {
		tailNode = document.createTextNode(" ");
		nodes.push(tailNode);
	}
	const fragment = document.createDocumentFragment();
	for (const node of nodes) fragment.appendChild(node);
	range.insertNode(fragment);

	const caret = document.createRange();
	if (tailNode) {
		caret.setStart(tailNode, tailNode.nodeValue?.length ?? 0);
	} else {
		const last = nodes[nodes.length - 1]!;
		if (last.nodeType === Node.TEXT_NODE) caret.setStart(last, (last.nodeValue ?? "").length);
		else if (tokenNode) caret.setStartAfter(tokenNode);
		else caret.setStart(root, root.childNodes.length);
	}
	caret.collapse(true);
	placeCaret(caret);
	rememberEditorCaret(root);
	scrollCaretIntoView(root);
	return true;
}

/** Clear the leftover `<br>` browsers keep in an otherwise empty contenteditable so `:empty` placeholder works. */
export function normalizeEmptyEditor(root: HTMLElement): void {
	if (root.querySelector(".ref-token")) return;
	if ((root.textContent ?? "").length === 0 && root.querySelectorAll("br").length <= 1) {
		root.innerHTML = "";
	}
}

export function focusEditorEnd(root: HTMLElement): void {
	root.focus();
	const range = document.createRange();
	range.selectNodeContents(root);
	range.collapse(false);
	placeCaret(range);
}
