import { DEFAULT_QUESTION_POPUP_MODE, normalizeQuestionPopupMode, type QuestionPopupMode } from "@app/protocol";
import { api } from "./api";

/**
 * Where pending `question` / approval interactions show up (Settings → 声音与通知 → 问卷弹窗).
 *
 * Stored in server-side settings.json (shared across the devices of the same user) and mirrored in this
 * module-level store so the global popup host can react without prop drilling — same shape as `sound.ts`.
 */

let currentMode: QuestionPopupMode = DEFAULT_QUESTION_POPUP_MODE;
const listeners = new Set<(mode: QuestionPopupMode) => void>();
let loadPromise: Promise<QuestionPopupMode> | null = null;

export function getQuestionPopupMode(): QuestionPopupMode {
	return currentMode;
}

/** Replace the in-memory mode (called on settings load/save in the settings dialog). */
export function applyQuestionPopupMode(value: unknown): QuestionPopupMode {
	const next = normalizeQuestionPopupMode(value);
	if (next !== currentMode) {
		currentMode = next;
		for (const listener of [...listeners]) listener(next);
	}
	return currentMode;
}

/** Load the mode from the server on app startup; keeps the last known value when the request fails. */
export function loadQuestionPopupMode(): Promise<QuestionPopupMode> {
	if (loadPromise) return loadPromise;
	loadPromise = (async () => {
		try {
			const view = await api.get<{ questionPopup?: unknown }>("/api/settings");
			applyQuestionPopupMode(view?.questionPopup);
		} catch {
			// Keep the default / last known mode if the server is unreachable at startup.
		}
		loadPromise = null;
		return currentMode;
	})();
	return loadPromise;
}

export function onQuestionPopupModeChange(listener: (mode: QuestionPopupMode) => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}
