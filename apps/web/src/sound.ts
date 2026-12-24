import { normalizeSoundSettings, type SoundEventId, type SoundPresetId, type SoundSettings } from "@app/protocol";
import { api } from "./api";

/**
 * Notification sounds (Settings → 声音与通知).
 *
 * Preferences live in server-side settings.json and are mirrored in this module-level store so any feature can
 * call `playSoundEvent(...)` without prop drilling. Tones are synthesized locally with Web Audio — no audio
 * assets, no network requests. Playback is best-effort: unsupported / blocked audio contexts fail silently.
 */

interface Tone {
	freq: number;
	/** Offset from the sequence start, in seconds. */
	at: number;
	duration: number;
	type: OscillatorType;
	gain: number;
}

const PRESET_TONES: Record<SoundPresetId, readonly Tone[]> = {
	// 清脆铃音: light descending "ding-dong" with a soft octave shimmer.
	chime: [
		{ freq: 1318.51, at: 0, duration: 0.2, type: "sine", gain: 0.16 },
		{ freq: 2637.02, at: 0, duration: 0.14, type: "sine", gain: 0.035 },
		{ freq: 987.77, at: 0.13, duration: 0.4, type: "sine", gain: 0.15 },
		{ freq: 1975.53, at: 0.13, duration: 0.26, type: "sine", gain: 0.03 },
	],
	// 清亮单音: one bright tone.
	ding: [
		{ freq: 1174.66, at: 0, duration: 0.44, type: "sine", gain: 0.16 },
		{ freq: 2349.32, at: 0, duration: 0.22, type: "sine", gain: 0.035 },
	],
	// 上扬提示: two ascending notes.
	rise: [
		{ freq: 587.33, at: 0, duration: 0.15, type: "triangle", gain: 0.13 },
		{ freq: 880, at: 0.12, duration: 0.3, type: "triangle", gain: 0.14 },
	],
	// 双音提醒: two quick pulses of the same note.
	pulse: [
		{ freq: 880, at: 0, duration: 0.11, type: "sine", gain: 0.16 },
		{ freq: 880, at: 0.18, duration: 0.26, type: "sine", gain: 0.15 },
	],
	// 警示音: three short alternating notes.
	alert: [
		{ freq: 783.99, at: 0, duration: 0.11, type: "triangle", gain: 0.15 },
		{ freq: 587.33, at: 0.13, duration: 0.11, type: "triangle", gain: 0.15 },
		{ freq: 783.99, at: 0.26, duration: 0.2, type: "triangle", gain: 0.15 },
	],
	// 低沉收尾: gentle descending low notes.
	drop: [
		{ freq: 523.25, at: 0, duration: 0.16, type: "sine", gain: 0.13 },
		{ freq: 392, at: 0.12, duration: 0.18, type: "sine", gain: 0.12 },
		{ freq: 329.63, at: 0.25, duration: 0.36, type: "sine", gain: 0.12 },
	],
};

let currentSettings: SoundSettings = normalizeSoundSettings(undefined);
let audioCtx: AudioContext | null = null;
let gestureHookInstalled = false;
let loadPromise: Promise<SoundSettings> | null = null;

type AudioContextCtor = new () => AudioContext;

function audioContextCtor(): AudioContextCtor | null {
	if (typeof window === "undefined") return null;
	const w = window as unknown as { AudioContext?: AudioContextCtor; webkitAudioContext?: AudioContextCtor };
	return w.AudioContext ?? w.webkitAudioContext ?? null;
}

function ensureAudioContext(): AudioContext | null {
	if (audioCtx) return audioCtx;
	const Ctor = audioContextCtor();
	if (!Ctor) return null;
	try {
		audioCtx = new Ctor();
	} catch {
		audioCtx = null;
	}
	return audioCtx;
}

/**
 * Browsers only allow audio after a user gesture. Create/resume the shared AudioContext on the first
 * pointer/key interaction so later event sounds (which fire from WebSocket events or polling) can play.
 */
export function installSoundUnlock(): void {
	if (typeof window === "undefined" || gestureHookInstalled) return;
	gestureHookInstalled = true;
	const unlock = () => {
		const ctx = ensureAudioContext();
		if (ctx?.state === "suspended") void ctx.resume().catch(() => {});
	};
	window.addEventListener("pointerdown", unlock, { capture: true, passive: true });
	window.addEventListener("keydown", unlock, { capture: true, passive: true });
}

/** Replace the in-memory sound preferences (called when settings load or change in the settings dialog). */
export function applySoundSettings(value: unknown): SoundSettings {
	currentSettings = normalizeSoundSettings(value);
	return currentSettings;
}

export function getSoundSettings(): SoundSettings {
	return currentSettings;
}

/** Load sound preferences from the server on app startup. Keeps defaults if the request fails. */
export function loadSoundSettings(): Promise<SoundSettings> {
	if (loadPromise) return loadPromise;
	loadPromise = (async () => {
		try {
			const view = await api.get<{ sounds?: unknown }>("/api/settings");
			currentSettings = normalizeSoundSettings(view?.sounds);
		} catch {
			// Keep the defaults / last known settings if the server is unreachable at startup.
		}
		loadPromise = null;
		return currentSettings;
	})();
	return loadPromise;
}

/** Play a preset immediately (used by event sounds and by the settings preview button). */
export function playSoundPreset(preset: SoundPresetId, volume = currentSettings.volume): void {
	const level = typeof volume === "number" && Number.isFinite(volume) ? Math.min(1, Math.max(0, volume)) : currentSettings.volume;
	if (level <= 0) return;
	const tones = PRESET_TONES[preset];
	if (!tones || tones.length === 0) return;
	const ctx = ensureAudioContext();
	if (!ctx) return;
	if (ctx.state === "suspended") void ctx.resume().catch(() => {});
	const base = ctx.currentTime + 0.03;
	for (const tone of tones) {
		try {
			const osc = ctx.createOscillator();
			const gain = ctx.createGain();
			osc.type = tone.type;
			const startAt = base + tone.at;
			const peak = Math.max(0.0002, tone.gain * level);
			osc.frequency.setValueAtTime(tone.freq, startAt);
			gain.gain.setValueAtTime(0.0001, startAt);
			gain.gain.exponentialRampToValueAtTime(peak, startAt + Math.min(0.02, tone.duration * 0.25));
			gain.gain.exponentialRampToValueAtTime(0.0001, startAt + tone.duration);
			osc.connect(gain);
			gain.connect(ctx.destination);
			osc.start(startAt);
			osc.stop(startAt + tone.duration + 0.03);
			osc.onended = () => {
				try {
					osc.disconnect();
					gain.disconnect();
				} catch {}
			};
		} catch {
			// Ignore audio failures: notification sounds are best-effort.
		}
	}
}

/** Play the configured sound for an event (honours the master switch and the per-event toggle). */
export function playSoundEvent(eventId: SoundEventId): void {
	if (!currentSettings.enabled) return;
	const event = currentSettings.events[eventId];
	if (!event?.enabled) return;
	playSoundPreset(event.preset, currentSettings.volume);
}

/** Which sound an ended turn maps to: explicitly stopped → 停止, otherwise error → 出现错误, else 对话结束. */
export function soundEventForTurnEnd(payload: { aborted?: boolean; error?: string }): SoundEventId {
	if (payload.aborted) return "aborted";
	if (payload.error) return "error";
	return "turnEnd";
}
