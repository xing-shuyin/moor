import { describe, expect, it } from "vitest";
import { normalizeShortcutSettings } from "@app/protocol";
import {
	eventMatchesShortcutChord,
	matchShortcutAction,
	reservedShortcutReason,
	shortcutChordFromEvent,
	shortcutChordProblem,
	shortcutChordTokens,
	shortcutsAllowedInContext,
	type ShortcutKeyEvent,
} from "./shortcuts";

function keyEvent(key: string, mods: Partial<Omit<ShortcutKeyEvent, "key">> = {}): ShortcutKeyEvent {
	return { key, ctrlKey: false, altKey: false, shiftKey: false, metaKey: false, ...mods };
}

describe("shortcutChordFromEvent", () => {
	it("builds canonical chords for arrows, letters, function keys and punctuation", () => {
		expect(shortcutChordFromEvent(keyEvent("ArrowUp", { ctrlKey: true }))).toBe("Ctrl+ArrowUp");
		expect(shortcutChordFromEvent(keyEvent("ArrowDown", { ctrlKey: true }))).toBe("Ctrl+ArrowDown");
		expect(shortcutChordFromEvent(keyEvent("k", { ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+K");
		expect(shortcutChordFromEvent(keyEvent("+", { ctrlKey: true, shiftKey: true }))).toBe("Ctrl+Shift+Plus");
		expect(shortcutChordFromEvent(keyEvent(" ", { altKey: true }))).toBe("Alt+Space");
		expect(shortcutChordFromEvent(keyEvent("F5"))).toBe("F5");
	});

	it("rejects modifier-only, non-function keys without Ctrl/Alt/Meta, and unknown multi-char keys", () => {
		expect(shortcutChordFromEvent(keyEvent("Control", { ctrlKey: true }))).toBeNull();
		expect(shortcutChordFromEvent(keyEvent("ArrowUp"))).toBeNull();
		expect(shortcutChordFromEvent(keyEvent("K", { shiftKey: true }))).toBeNull();
		expect(shortcutChordFromEvent(keyEvent("Process", { ctrlKey: true }))).toBeNull();
		expect(shortcutChordFromEvent(keyEvent("Dead", { ctrlKey: true }))).toBeNull();
	});
});

describe("eventMatchesShortcutChord / matchShortcutAction", () => {
	it("requires an exact modifier match", () => {
		expect(eventMatchesShortcutChord(keyEvent("ArrowUp", { ctrlKey: true }), "Ctrl+ArrowUp")).toBe(true);
		expect(eventMatchesShortcutChord(keyEvent("ArrowUp", { ctrlKey: true, shiftKey: true }), "Ctrl+ArrowUp")).toBe(false);
		expect(eventMatchesShortcutChord(keyEvent("ArrowUp", { ctrlKey: true }), "ctrl+arrowup")).toBe(true);
		expect(eventMatchesShortcutChord(keyEvent("ArrowUp", { ctrlKey: true }), null)).toBe(false);
	});

	it("returns the bound action and skips unbound/null bindings", () => {
		const settings = normalizeShortcutSettings(undefined);
		expect(matchShortcutAction(settings, keyEvent("ArrowUp", { ctrlKey: true }))).toBe("conversation.previousRunning");
		expect(matchShortcutAction(settings, keyEvent("ArrowDown", { ctrlKey: true }))).toBe("conversation.nextRunning");
		expect(matchShortcutAction(settings, keyEvent("ArrowDown"))).toBeNull();

		const unbound = normalizeShortcutSettings({
			bindings: { "conversation.previousRunning": null, "conversation.nextRunning": "Alt+J" },
		});
		expect(matchShortcutAction(unbound, keyEvent("ArrowUp", { ctrlKey: true }))).toBeNull();
		expect(matchShortcutAction(unbound, keyEvent("j", { altKey: true }))).toBe("conversation.nextRunning");
	});
});

describe("shortcut display and validation", () => {
	it("renders keycap tokens", () => {
		expect(shortcutChordTokens("Ctrl+ArrowUp")).toEqual(["Ctrl", "↑"]);
		expect(shortcutChordTokens("Ctrl+Shift+ArrowDown")).toEqual(["Ctrl", "Shift", "↓"]);
		expect(shortcutChordTokens("Alt+Shift+K")).toEqual(["Alt", "Shift", "K"]);
		expect(shortcutChordTokens("Ctrl+Plus")).toEqual(["Ctrl", "+"]);
		expect(shortcutChordTokens(null)).toEqual([]);
	});

	it("rejects bare keys and browser-reserved combos", () => {
		expect(shortcutChordProblem("K")).not.toBeNull();
		expect(shortcutChordProblem("Ctrl+W")).not.toBeNull();
		expect(reservedShortcutReason("Ctrl+W")).toContain("浏览器保留");
		expect(reservedShortcutReason("Ctrl+ArrowUp")).toBeNull();
		expect(shortcutChordProblem("Ctrl+ArrowUp")).toBeNull();
		expect(shortcutChordProblem("F6")).toBeNull();
	});
});

describe("normalizeShortcutSettings", () => {
	it("fills defaults for missing values and preserves null for unbound actions", () => {
		expect(normalizeShortcutSettings(undefined)).toEqual({
			bindings: {
				"conversation.previousRunning": "Ctrl+ArrowUp",
				"conversation.nextRunning": "Ctrl+ArrowDown",
			},
		});
		expect(
			normalizeShortcutSettings({
				bindings: {
					"conversation.previousRunning": " shift + option + j ",
					"conversation.nextRunning": null,
				},
			}),
		).toEqual({
			bindings: {
				"conversation.previousRunning": "Alt+Shift+J",
				"conversation.nextRunning": null,
			},
		});
		expect(
			normalizeShortcutSettings({
				bindings: { "conversation.previousRunning": "not a chord", "conversation.nextRunning": "" },
			}),
		).toEqual({
			bindings: {
				"conversation.previousRunning": "Ctrl+ArrowUp",
				"conversation.nextRunning": null,
			},
		});
	});
});

describe("shortcutsAllowedInContext", () => {
	const base = {
		composing: false,
		modalOpen: false,
		menuOpen: false,
		inTerminal: false,
		editable: false,
		inConversationComposer: false,
	};

	it("allows shortcuts on the page and inside conversation composers", () => {
		expect(shortcutsAllowedInContext(base)).toBe(true);
		expect(shortcutsAllowedInContext({ ...base, editable: true, inConversationComposer: true })).toBe(true);
	});

	it("does not steal keys in modals, menus, terminal, other inputs or during IME composition", () => {
		expect(shortcutsAllowedInContext({ ...base, modalOpen: true })).toBe(false);
		expect(shortcutsAllowedInContext({ ...base, menuOpen: true })).toBe(false);
		expect(shortcutsAllowedInContext({ ...base, inTerminal: true })).toBe(false);
		expect(shortcutsAllowedInContext({ ...base, editable: true })).toBe(false);
		expect(shortcutsAllowedInContext({ ...base, composing: true })).toBe(false);
		expect(shortcutsAllowedInContext({ ...base, composing: true, editable: true, inConversationComposer: true })).toBe(false);
	});
});
