import { describe, expect, it } from "vitest";
import { resolveComposerCapture, type ComposerCaptureContext } from "./composer-focus-capture";

const base: ComposerCaptureContext = {
	editable: false,
	searchInput: false,
	interactive: false,
	key: "a",
	ctrlKey: false,
	metaKey: false,
	altKey: false,
	shiftKey: false,
	composing: false,
};

describe("composer focus capture", () => {
	it("redirects printable characters from the page, buttons and search inputs", () => {
		expect(resolveComposerCapture(base)).toBe("insert");
		expect(resolveComposerCapture({ ...base, key: "/", interactive: true })).toBe("insert");
		expect(resolveComposerCapture({ ...base, key: "A", shiftKey: true })).toBe("insert");
		expect(resolveComposerCapture({ ...base, editable: true, searchInput: true, key: "@" })).toBe("insert");
	});

	it("never steals typing from the composer or other page inputs", () => {
		expect(resolveComposerCapture({ ...base, editable: true })).toBeNull();
		expect(resolveComposerCapture({ ...base, editable: true, key: "@" })).toBeNull();
		expect(resolveComposerCapture({ ...base, key: " ", interactive: true })).toBeNull();
	});

	it("ignores shortcuts and non-printable keys, but focuses the composer for IME start keys without inserting", () => {
		expect(resolveComposerCapture({ ...base, ctrlKey: true })).toBeNull();
		expect(resolveComposerCapture({ ...base, metaKey: true })).toBeNull();
		expect(resolveComposerCapture({ ...base, altKey: true })).toBeNull();
		expect(resolveComposerCapture({ ...base, key: "Shift" })).toBeNull();
		expect(resolveComposerCapture({ ...base, key: "Enter" })).toBeNull();
		expect(resolveComposerCapture({ ...base, key: "Process", composing: true })).toBe("focus");
		expect(resolveComposerCapture({ ...base, key: "n", composing: true })).toBe("focus");
		expect(resolveComposerCapture({ ...base, editable: true, searchInput: true, composing: true })).toBe("focus");
		expect(resolveComposerCapture({ ...base, editable: true, composing: true })).toBeNull();
	});

	it("handles Up/Down history only when no editable control is focused", () => {
		expect(resolveComposerCapture({ ...base, key: "ArrowUp" })).toBe("history-older");
		expect(resolveComposerCapture({ ...base, key: "ArrowDown" })).toBe("history-newer");
		expect(resolveComposerCapture({ ...base, key: "ArrowUp", interactive: true })).toBe("history-older");
		expect(resolveComposerCapture({ ...base, key: "ArrowUp", editable: true })).toBeNull();
		expect(resolveComposerCapture({ ...base, key: "ArrowDown", editable: true })).toBeNull();
		expect(resolveComposerCapture({ ...base, key: "ArrowUp", shiftKey: true })).toBeNull();
		expect(resolveComposerCapture({ ...base, key: "ArrowUp", ctrlKey: true })).toBeNull();
	});
});
