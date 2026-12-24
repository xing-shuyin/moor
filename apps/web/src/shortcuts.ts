import {
	SHORTCUT_ACTION_IDS,
	formatShortcutChord,
	normalizeShortcutChord,
	normalizeShortcutKey,
	normalizeShortcutSettings,
	parseShortcutChord,
	type ShortcutActionId,
	type ShortcutSettings,
} from "@app/protocol";
import { api } from "./api";

/**
 * Global keyboard shortcuts (Settings → 快捷键).
 *
 * Preferences live in server-side settings.json and are mirrored in this module-level store so the global
 * keydown listener in App always sees the latest bindings without prop drilling (same pattern as sound.ts).
 * Pure chord parsing/canonicalization lives in @app/protocol so the server can validate persisted values.
 */

export interface ShortcutActionDefinition {
	id: ShortcutActionId;
	group: "conversation";
	label: string;
	description: string;
	icon: string;
}

export const SHORTCUT_ACTIONS: readonly ShortcutActionDefinition[] = [
	{
		id: "conversation.previousRunning",
		group: "conversation",
		label: "切换到上一个运行中对话",
		description: "在正在运行的对话之间向上循环切换（包含主对话与独立 ACP 对话）。",
		icon: "arrow-up",
	},
	{
		id: "conversation.nextRunning",
		group: "conversation",
		label: "切换到下一个运行中对话",
		description: "在正在运行的对话之间向下循环切换（包含主对话与独立 ACP 对话）。",
		icon: "arrow-down",
	},
];

export function shortcutActionLabel(id: ShortcutActionId): string {
	return SHORTCUT_ACTIONS.find((action) => action.id === id)?.label ?? id;
}

export interface ShortcutKeyEvent {
	key: string;
	ctrlKey: boolean;
	altKey: boolean;
	shiftKey: boolean;
	metaKey: boolean;
}

const MODIFIER_KEYS = new Set(["Control", "Shift", "Alt", "Meta", "OS", "AltGraph"]);

/** True for bare modifier keydown events (used by the recorder to ignore them while listening for a chord). */
export function isShortcutModifierKey(key: string): boolean {
	return MODIFIER_KEYS.has(key);
}

/** Build the canonical chord string for a keyboard event; null when it is not a usable shortcut (e.g. no modifier). */
export function shortcutChordFromEvent(event: ShortcutKeyEvent): string | null {
	const key = normalizeShortcutKey(event.key);
	if (!key) return null;
	return normalizeShortcutChord(
		formatShortcutChord({
			ctrl: event.ctrlKey,
			alt: event.altKey,
			shift: event.shiftKey,
			meta: event.metaKey,
			key,
		}),
	);
}

/** True when the event's exact modifier state and key match the chord (extra modifiers do not match). */
export function eventMatchesShortcutChord(event: ShortcutKeyEvent, chord: string | null | undefined): boolean {
	if (!chord) return false;
	const normalized = normalizeShortcutChord(chord);
	if (!normalized) return false;
	return shortcutChordFromEvent(event) === normalized;
}

/** Return the first action bound to this event, or null when nothing should happen. */
export function matchShortcutAction(settings: ShortcutSettings, event: ShortcutKeyEvent): ShortcutActionId | null {
	for (const id of SHORTCUT_ACTION_IDS) {
		const chord = settings.bindings[id];
		if (!chord) continue;
		if (eventMatchesShortcutChord(event, chord)) return id;
	}
	return null;
}

const SHORTCUT_KEY_LABELS: Record<string, string> = {
	ArrowUp: "↑",
	ArrowDown: "↓",
	ArrowLeft: "←",
	ArrowRight: "→",
	Space: "Space",
	Plus: "+",
	Minus: "-",
	Escape: "Esc",
	Enter: "Enter",
	Tab: "Tab",
	Backspace: "Backspace",
	Delete: "Delete",
	Insert: "Ins",
	Home: "Home",
	End: "End",
	PageUp: "PgUp",
	PageDown: "PgDn",
};

/** Human-readable keycap tokens for a stored chord (e.g. "Ctrl+ArrowUp" → ["Ctrl", "↑"]). */
export function shortcutChordTokens(chord: string | null | undefined): string[] {
	const parsed = parseShortcutChord(chord);
	if (!parsed) return [];
	const tokens: string[] = [];
	if (parsed.ctrl) tokens.push("Ctrl");
	if (parsed.alt) tokens.push("Alt");
	if (parsed.shift) tokens.push("Shift");
	if (parsed.meta) tokens.push("Meta");
	tokens.push(SHORTCUT_KEY_LABELS[parsed.key] ?? parsed.key);
	return tokens;
}

const RESERVED_SHORTCUTS: Record<string, string> = {
	"Ctrl+W": "关闭标签页",
	"Ctrl+Shift+W": "关闭窗口",
	"Ctrl+T": "新建标签页",
	"Ctrl+Shift+T": "重新打开标签页",
	"Ctrl+N": "新建窗口",
	"Ctrl+Shift+N": "新建无痕窗口",
	"Ctrl+Tab": "切换标签页",
	"Ctrl+Shift+Tab": "切换标签页",
	"Ctrl+L": "聚焦地址栏",
	"Ctrl+R": "刷新页面",
	"Ctrl+Shift+R": "强制刷新页面",
	"F5": "刷新页面",
	"Shift+F5": "强制刷新页面",
	"F11": "全屏",
	"F12": "开发者工具",
	"Alt+F4": "关闭窗口",
	"Alt+Tab": "切换应用",
	"Ctrl+Shift+I": "开发者工具",
	"Ctrl+Shift+J": "开发者工具控制台",
	"Ctrl+Shift+C": "开发者工具元素选择",
	"Meta+W": "关闭标签页",
	"Shift+Meta+W": "关闭窗口",
	"Meta+T": "新建标签页",
	"Meta+N": "新建窗口",
	"Meta+L": "聚焦地址栏",
	"Meta+R": "刷新页面",
	"Meta+Q": "退出应用",
	"Meta+Tab": "切换应用",
};

/** Reason why a chord cannot be used as a page shortcut (browser/OS reserved), or null when it is usable. */
export function reservedShortcutReason(chord: string): string | null {
	const normalized = normalizeShortcutChord(chord);
	if (!normalized) return null;
	const reason = RESERVED_SHORTCUTS[normalized];
	return reason ? `浏览器保留快捷键（${reason}），无法在页面中使用` : null;
}

/** Reason why a chord is not a valid global shortcut, or null when it is valid. */
export function shortcutChordProblem(chord: string): string | null {
	const normalized = normalizeShortcutChord(chord);
	if (!normalized) return "快捷键需要至少包含 Ctrl、Alt 或 Meta 修饰键（F1–F12 可单独使用）";
	return reservedShortcutReason(normalized);
}

export interface ShortcutContextFlags {
	/** IME composition in progress (isComposing / keyCode 229 / Process / Unidentified). */
	composing: boolean;
	/** Any modal/dialog is open (settings, workspace dialog, image lightbox, ...). */
	modalOpen: boolean;
	/** Any dropdown / context menu is open. */
	menuOpen: boolean;
	/** Focus is inside the embedded terminal. */
	inTerminal: boolean;
	/** Focus is inside a text-editing control. */
	editable: boolean;
	/** The focused editable is a conversation composer (main chat / ACP chat / subagent follow-up). */
	inConversationComposer: boolean;
}

/** Whether global shortcuts should act in the current keyboard context. */
export function shortcutsAllowedInContext(ctx: ShortcutContextFlags): boolean {
	if (ctx.composing || ctx.modalOpen || ctx.menuOpen || ctx.inTerminal) return false;
	if (ctx.editable && !ctx.inConversationComposer) return false;
	return true;
}

const NON_TEXT_INPUT_TYPES = new Set([
	"button",
	"checkbox",
	"color",
	"file",
	"hidden",
	"image",
	"radio",
	"range",
	"reset",
	"submit",
]);

const CONVERSATION_COMPOSER_SELECTOR = ".composer-editor, .acpv-chat-composer-input, .subagent-composer-input";

export interface ShortcutTargetInfo {
	editable: boolean;
	inConversationComposer: boolean;
	inTerminal: boolean;
}

/** Classify the focused element for shortcut gating. */
export function classifyShortcutTarget(element: Element | null): ShortcutTargetInfo {
	if (!element) return { editable: false, inConversationComposer: false, inTerminal: false };
	const composer = element.closest(CONVERSATION_COMPOSER_SELECTOR);
	// A hidden (display:none) ChatView composer must not count when another view (ACP / subagent) is shown.
	const inConversationComposer = Boolean(composer && composer.getClientRects().length > 0);
	const inTerminal = Boolean(element.closest(".xterm, .terminal-dock"));
	const tag = element.tagName;
	const html = element instanceof HTMLElement ? element : null;
	let editable =
		inConversationComposer ||
		Boolean(html?.isContentEditable) ||
		Boolean(element.closest("[contenteditable='true']"));
	if (!editable && tag === "TEXTAREA") editable = true;
	if (!editable && tag === "SELECT") editable = true;
	if (!editable && tag === "INPUT") {
		editable = !NON_TEXT_INPUT_TYPES.has((element as HTMLInputElement).type);
	}
	return { editable, inConversationComposer, inTerminal };
}

let currentSettings: ShortcutSettings = normalizeShortcutSettings(undefined);
let loadPromise: Promise<ShortcutSettings> | null = null;

/** Replace the in-memory shortcut bindings (called when settings load or change in the settings dialog). */
export function applyShortcutSettings(value: unknown): ShortcutSettings {
	currentSettings = normalizeShortcutSettings(value);
	return currentSettings;
}

export function getShortcutSettings(): ShortcutSettings {
	return currentSettings;
}

/** Load shortcut bindings from the server on app startup. Keeps defaults if the request fails. */
export function loadShortcutSettings(): Promise<ShortcutSettings> {
	if (loadPromise) return loadPromise;
	loadPromise = (async () => {
		try {
			const view = await api.get<{ shortcuts?: unknown }>("/api/settings");
			currentSettings = normalizeShortcutSettings(view?.shortcuts);
		} catch {
			// Keep defaults / last known bindings if the server is unreachable at startup.
		}
		loadPromise = null;
		return currentSettings;
	})();
	return loadPromise;
}
