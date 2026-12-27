import { storageKey } from "./app-identity";
import { useSyncExternalStore } from "react";

export type ThemeId = "silk-dark" | "silk-light";

export interface ThemeInfo {
	readonly id: ThemeId;
	readonly name: string;
	readonly nameEn: string;
	readonly scheme: "dark" | "light";
}

/** The two built-in themes (Pure Flow · Silk Dark / Silk Light), ported token-for-token from the original app. */
export const THEMES: readonly ThemeInfo[] = [
	{ id: "silk-dark", name: "纯流 · 丝滑暗色", nameEn: "Pure Flow · Silk Dark", scheme: "dark" },
	{ id: "silk-light", name: "纯流 · 丝滑亮色", nameEn: "Pure Flow · Silk Light", scheme: "light" },
];

const STORAGE_KEY = storageKey("theme");

function isThemeId(value: unknown): value is ThemeId {
	return value === "silk-dark" || value === "silk-light";
}

function applyTheme(id: ThemeId): void {
	if (typeof document === "undefined") return;
	const info = THEMES.find((t) => t.id === id) ?? THEMES[0]!;
	const html = document.documentElement;
	html.dataset.theme = info.id;
	html.dataset.themeScheme = info.scheme;
	html.style.colorScheme = info.scheme;
}

function loadTheme(): ThemeId {
	try {
		const saved = localStorage.getItem(STORAGE_KEY);
		if (isThemeId(saved)) return saved;
	} catch {}
	// Original default: Pure Flow · Silk Light on light systems, Silk Dark otherwise.
	try {
		if (window.matchMedia?.("(prefers-color-scheme: light)").matches) return "silk-light";
	} catch {}
	return "silk-dark";
}

let current: ThemeId = "silk-dark";
const listeners = new Set<() => void>();

export function initTheme(): ThemeId {
	current = loadTheme();
	applyTheme(current);
	return current;
}

export function setTheme(id: ThemeId): void {
	if (!isThemeId(id)) return;
	current = id;
	applyTheme(id);
	try {
		localStorage.setItem(STORAGE_KEY, id);
	} catch {}
	for (const listener of [...listeners]) listener();
}

export function toggleTheme(): void {
	setTheme(current === "silk-dark" ? "silk-light" : "silk-dark");
}

export function getTheme(): ThemeId {
	return current;
}

export function subscribeTheme(cb: () => void): () => void {
	listeners.add(cb);
	return () => {
		listeners.delete(cb);
	};
}

export function useTheme(): ThemeId {
	return useSyncExternalStore(
		(listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		() => current,
	);
}

export function themeInfo(id: ThemeId): ThemeInfo {
	return THEMES.find((t) => t.id === id) ?? THEMES[0]!;
}
