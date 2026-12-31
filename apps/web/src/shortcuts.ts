import type { MessageKey } from "./i18n";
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
import { t } from "./i18n";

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

const SHORTCUT_ACTION_META: readonly { id: ShortcutActionId; icon: string; labelKey: string; descKey: string }[] = [
	{
		id: "conversation.previousRunning",
		icon: "arrow-up",
		labelKey: "shortcut.prevRunning.label",
		descKey: "shortcut.prevRunning.desc",
	},
	{
		id: "conversation.nextRunning",
		icon: "arrow-down",
		labelKey: "shortcut.nextRunning.label",
		descKey: "shortcut.nextRunning.desc",
	},
];

function resolveShortcutActions(): ShortcutActionDefinition[] {
	return SHORTCUT_ACTION_META.map((meta) => ({
		id: meta.id,
		group: "conversation",
		label: t((meta.labelKey) as MessageKey),
		description: t((meta.descKey) as MessageKey),
		icon: meta.icon,
	}));
}

export const SHORTCUT_ACTIONS: readonly ShortcutActionDefinition[] = new Proxy([] as ShortcutActionDefinition[], {
	get(_target, prop, receiver) {
		const list = resolveShortcutActions();
		const value = Reflect.get(list, prop, receiver);
		return typeof value === "function" ? value.bind(list) : value;
	},
	ownKeys() {
		return Reflect.ownKeys(resolveShortcutActions());
	},
	getOwnPropertyDescriptor(_target, prop) {
		return Object.getOwnPropertyDescriptor(resolveShortcutActions(), prop) ?? { enumerable: true, configurable: true };
	},
});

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

const RESERVED_SHORTCUT_KEYS: Record<string, string> = {
	"Ctrl+W": "shortcut.reserved.closeTab",
	"Ctrl+Shift+W": "shortcut.reserved.closeWindow",
	"Ctrl+T": "shortcut.reserved.newTab",
	"Ctrl+Shift+T": "shortcut.reserved.reopenTab",
	"Ctrl+N": "shortcut.reserved.newWindow",
	"Ctrl+Shift+N": "shortcut.reserved.newIncognito",
	"Ctrl+Tab": "shortcut.reserved.switchTab",
	"Ctrl+Shift+Tab": "shortcut.reserved.switchTab",
	"Ctrl+L": "shortcut.reserved.focusAddressBar",
	"Ctrl+R": "shortcut.reserved.refreshPage",
	"Ctrl+Shift+R": "shortcut.reserved.hardRefreshPage",
	"F5": "shortcut.reserved.refreshPage",
	"Shift+F5": "shortcut.reserved.hardRefreshPage",
	"F11": "shortcut.reserved.fullscreen",
	"F12": "shortcut.reserved.devtools",
	"Alt+F4": "shortcut.reserved.closeWindow",
	"Alt+Tab": "shortcut.reserved.switchApp",
	"Ctrl+Shift+I": "shortcut.reserved.devtools",
	"Ctrl+Shift+J": "shortcut.reserved.devtoolsConsole",
	"Ctrl+Shift+C": "shortcut.reserved.devtoolsElement",
	"Meta+W": "shortcut.reserved.closeTab",
	"Shift+Meta+W": "shortcut.reserved.closeWindow",
	"Meta+T": "shortcut.reserved.newTab",
	"Meta+N": "shortcut.reserved.newWindow",
	"Meta+L": "shortcut.reserved.focusAddressBar",
	"Meta+R": "shortcut.reserved.refreshPage",
	"Meta+Q": "shortcut.reserved.quitApp",
	"Meta+Tab": "shortcut.reserved.switchApp",
};

/** Reason why a chord cannot be used as a page shortcut (browser/OS reserved), or null when it is usable. */
export function reservedShortcutReason(chord: string): string | null {
	const normalized = normalizeShortcutChord(chord);
	if (!normalized) return null;
	const key = RESERVED_SHORTCUT_KEYS[normalized];
	return key ? t("shortcut.reservedReason", { reason: t((key) as MessageKey) }) : null;
}

/** Reason why a chord is not a valid global shortcut, or null when it is valid. */
export function shortcutChordProblem(chord: string): string | null {
	const normalized = normalizeShortcutChord(chord);
	if (!normalized) return t("shortcut.invalidChord");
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
