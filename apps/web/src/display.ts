import { storageKey } from "./app-identity";
import type { QuietSettings, QuietStyle } from "./quiet";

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

export const DISPLAY_OPTIONS: { id: string; mode: ChatMode; quietStyle?: QuietStyle; label: string; hint: string }[] = [
	{ id: "normal", mode: "normal", label: "普通", hint: "思考、工具调用与结果以完整卡片显示在对话流中" },
	{ id: "capsule", mode: "capsule", label: "极简", hint: "思考与工具调用收成紧凑胶囊，点击展开详情" },
	{ id: "quiet-fold", mode: "quiet", quietStyle: "fold", label: "安静折叠", hint: "每轮只保留最终回复，过程收进一行可点击的折叠行" },
	{ id: "quiet-zero", mode: "quiet", quietStyle: "zero", label: "安静", hint: "每轮只保留最终回复，过程完全隐藏（悬停露出入口）" },
];

export function displayLabel(settings: DisplaySettings): string {
	if (settings.mode === "normal") return "普通";
	if (settings.mode === "capsule") return "极简";
	return settings.quietStyle === "zero" ? "安静" : "安静折叠";
}
