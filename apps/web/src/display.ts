import type { MessageKey } from "./i18n";
import { storageKey } from "./app-identity";
import type { QuietSettings, QuietStyle } from "./quiet";
import { t } from "./i18n";

/**
 * Chat display mode (three ways to render a turn):
 *  - normal : full thinking / tool-call / tool-result cards inline in the conversation flow
 *  - capsule: compact auto-width pills (极简模式) that expand on click
 *  - quiet  : only the final reply stays visible; thinking & tool activity is folded away
 *             (安静模式-折叠行 / 安静)
 */
export type ChatMode = "normal" | "capsule" | "quiet";

export interface DisplaySettings {
	mode: ChatMode;
	quietStyle: QuietStyle;
}

export const DEFAULT_DISPLAY_SETTINGS: DisplaySettings = { mode: "capsule", quietStyle: "fold" };

const STORAGE_KEY = storageKey("displayMode");

function isChatMode(value: unknown): value is ChatMode {
	return value === "normal" || value === "capsule" || value === "quiet";
}

export function normalizeDisplaySettings(raw: unknown): DisplaySettings {
	if (!raw || typeof raw !== "object") return { ...DEFAULT_DISPLAY_SETTINGS };
	const rec = raw as Record<string, unknown>;
	return {
		mode: isChatMode(rec.mode) ? rec.mode : DEFAULT_DISPLAY_SETTINGS.mode,
		quietStyle: rec.quietStyle === "zero" ? "zero" : "fold",
	};
}

export function loadDisplaySettings(): DisplaySettings {
	try {
		const raw = localStorage.getItem(STORAGE_KEY);
		// Backward compatibility with the earlier quiet-only preference.
		if (!raw) {
			const legacy = localStorage.getItem(storageKey("quiet"));
			if (legacy) {
				const parsed = JSON.parse(legacy) as Partial<QuietSettings>;
				if (parsed.enabled) return { mode: "quiet", quietStyle: parsed.style === "zero" ? "zero" : "fold" };
			}
			return { ...DEFAULT_DISPLAY_SETTINGS };
		}
		return normalizeDisplaySettings(JSON.parse(raw));
	} catch {
		return { ...DEFAULT_DISPLAY_SETTINGS };
	}
}

export function saveDisplaySettings(settings: DisplaySettings): void {
	try {
		localStorage.setItem(STORAGE_KEY, JSON.stringify(normalizeDisplaySettings(settings)));
		localStorage.removeItem(storageKey("quiet"));
	} catch {}
}

export function toQuietSettings(display: DisplaySettings): QuietSettings {
	return { enabled: display.mode === "quiet", style: display.quietStyle };
}

interface DisplayOptionDef { id: string; mode: ChatMode; quietStyle?: QuietStyle; labelKey: string; hintKey: string }
const DISPLAY_OPTION_DEFS: DisplayOptionDef[] = [
	{ id: "normal", mode: "normal", labelKey: "display.normal.label", hintKey: "display.normal.hint" },
	{ id: "capsule", mode: "capsule", labelKey: "display.capsule.label", hintKey: "display.capsule.hint" },
	{ id: "quiet-fold", mode: "quiet", quietStyle: "fold", labelKey: "display.quietFold.label", hintKey: "display.quietFold.hint" },
	{ id: "quiet-zero", mode: "quiet", quietStyle: "zero", labelKey: "display.quietZero.label", hintKey: "display.quietZero.hint" },
];

export function displayOptions(): { id: string; mode: ChatMode; quietStyle?: QuietStyle; label: string; hint: string }[] {
	return DISPLAY_OPTION_DEFS.map(({ labelKey, hintKey, ...rest }) => ({ ...rest, label: t((labelKey) as MessageKey), hint: t((hintKey) as MessageKey) }));
}

export const DISPLAY_OPTIONS: { id: string; mode: ChatMode; quietStyle?: QuietStyle; label: string; hint: string }[] = new Proxy(
	[] as { id: string; mode: ChatMode; quietStyle?: QuietStyle; label: string; hint: string }[],
	{
		get(_target, prop, receiver) {
			const list = displayOptions();
			const value = Reflect.get(list, prop, receiver);
			return typeof value === "function" ? value.bind(list) : value;
		},
		ownKeys() {
			return Reflect.ownKeys(displayOptions());
		},
		getOwnPropertyDescriptor(_target, prop) {
			return Object.getOwnPropertyDescriptor(displayOptions(), prop) ?? { enumerable: true, configurable: true };
		},
	},
);

export function displayLabel(settings: DisplaySettings): string {
	if (settings.mode === "normal") return t("display.normal.label");
	if (settings.mode === "capsule") return t("display.capsule.label");
	return settings.quietStyle === "zero" ? t("display.quietZero.label") : t("display.quietFold.label");
}
