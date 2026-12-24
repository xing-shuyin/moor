export type ComposerCaptureAction = "insert" | "focus" | "history-older" | "history-newer" | null;

export interface ComposerCaptureContext {
	/** Focus is currently inside a text-editing control (input/textarea/select/contenteditable). */
	readonly editable: boolean;
	/** The focused editable is a main-page search box (typing is redirected to the chat composer). */
	readonly searchInput: boolean;
	/** Focus is on a clickable/activatable control (space keeps its native activation). */
	readonly interactive: boolean;
	readonly key: string;
	readonly ctrlKey: boolean;
	readonly metaKey: boolean;
	readonly altKey: boolean;
	readonly shiftKey: boolean;
	/** IME composition / IME-pending key (keyCode 229, Process, Unidentified or isComposing). */
	readonly composing: boolean;
}

/**
 * Decide whether a global keydown on the main chat page should be redirected to the chat composer:
 * - IME composition start: focus the composer without preventing default so the IME attaches there.
 * - Printable character: focus the composer and insert it, unless another non-search input/editor is focused.
 * - ArrowUp/ArrowDown: focus the composer and navigate prompt history when no editable control is focused.
 */
export function resolveComposerCapture(ctx: ComposerCaptureContext): ComposerCaptureAction {
	if (ctx.composing) {
		if (ctx.editable && !ctx.searchInput) return null;
		return "focus";
	}
	if (ctx.ctrlKey || ctx.metaKey || ctx.altKey) return null;
	if (ctx.key === "ArrowUp" || ctx.key === "ArrowDown") {
		if (ctx.shiftKey || ctx.editable) return null;
		return ctx.key === "ArrowUp" ? "history-older" : "history-newer";
	}
	if (ctx.key.length !== 1) return null;
	if (ctx.key === " " && ctx.interactive) return null;
	if (ctx.editable && !ctx.searchInput) return null;
	return "insert";
}
