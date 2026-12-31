import { normalizeNotificationSettings, type NotificationSettings, type SoundEventId } from "@app/protocol";
import { api } from "./api";
import { t } from "./i18n";

/**
 * Browser system notifications (Settings → 声音与通知).
 *
 * Mirrors the original pi-web-ui notify.ts behavior:
 * - Uses the Notification API and asks for permission only from user actions.
 * - Event notifications are shown only while the page is not in front (unfocused / hidden / minimized).
 *   On Windows a minimized window can still report focus + visible, so collapsed window bounds and an
 *   idle-activity grace period (2 minutes) are used so minimized windows still notify.
 * - Never sets a fixed `tag` (Windows silently replaces same-tag toasts).
 * - Clicking a notification closes it and focuses the App window.
 *
 * Preferences live in server-side settings.json and are mirrored here so event triggers can call
 * `notifyEvent(id)` without prop drilling (same pattern as sound.ts).
 */

export type NotificationBlockReason = "insecure" | "unsupported";

export interface NotificationPresence {
	hasFocus: boolean;
	visibility: string;
	minimized: boolean;
	idleMs: number;
	windows: boolean;
}

interface WindowRect {
	screenX: number;
	screenY: number;
	outerWidth: number;
	outerHeight: number;
}

export interface NotificationTestResult {
	ok: boolean;
	path?: "page";
	error?: string;
	permission: NotificationPermission;
	supported: boolean;
	blocked: NotificationBlockReason | null;
	suppressed: boolean;
}

function notifyMessage(eventId: SoundEventId): { title: string; body: string } {
	return { title: t(`notify.${eventId}.title`), body: t(`notify.${eventId}.body`) };
}

export const NOTIFY_MESSAGES: Record<SoundEventId, { title: string; body: string }> = new Proxy(
	{} as Record<SoundEventId, { title: string; body: string }>,
	{
		get: (_target, prop: string | symbol) =>
			typeof prop === "string" && ["turnEnd", "question", "approval", "error", "aborted"].includes(prop)
				? notifyMessage(prop as SoundEventId)
				: undefined,
	},
);

export function notifyTestTitle(): string {
	return t("notify.testTitle");
}

export function notifyTestBody(): string {
	return t("notify.testBody");
}

/** Default zh-CN test notification title (sendTestNotification resolves locale dynamically via notifyTestTitle). */
export const NOTIFY_TEST_TITLE = t("notify.testTitle");
/** Default zh-CN test notification body (sendTestNotification resolves locale dynamically via notifyTestBody). */
export const NOTIFY_TEST_BODY = t("notify.testBody");

export const NOTIFY_IDLE_GRACE_MS = 120_000;

type NotificationCtor = typeof Notification;

function notificationCtor(): NotificationCtor | null {
	if (typeof window === "undefined") return null;
	const w = window as unknown as { Notification?: NotificationCtor };
	return typeof w.Notification === "function" ? w.Notification : null;
}

let currentSettings: NotificationSettings = normalizeNotificationSettings(undefined);
let loadPromise: Promise<NotificationSettings> | null = null;

/** Replace the in-memory notification preferences (called when settings load or change in the settings dialog). */
export function applyNotificationSettings(value: unknown): NotificationSettings {
	currentSettings = normalizeNotificationSettings(value);
	return currentSettings;
}

export function getNotificationSettings(): NotificationSettings {
	return currentSettings;
}

/** Load notification preferences from the server on app startup. Keeps defaults if the request fails. */
export function loadNotificationSettings(): Promise<NotificationSettings> {
	if (loadPromise) return loadPromise;
	loadPromise = (async () => {
		try {
			const view = await api.get<{ notifications?: unknown }>("/api/settings");
			currentSettings = normalizeNotificationSettings(view?.notifications);
		} catch {
			// Keep the defaults / last known settings if the server is unreachable at startup.
		}
		loadPromise = null;
		return currentSettings;
	})();
	return loadPromise;
}

export function isNotificationEventEnabled(settings: NotificationSettings, eventId: SoundEventId): boolean {
	return settings.enabled === true && settings.events[eventId] === true;
}

export function notificationsSupported(): boolean {
	return notificationCtor() !== null;
}

/** Why system notifications cannot be used, or null when supported. */
export function notificationBlockReason(): NotificationBlockReason | null {
	if (notificationsSupported()) return null;
	if (typeof window !== "undefined" && window.isSecureContext === false) return "insecure";
	return "unsupported";
}

export function notificationPermission(): NotificationPermission {
	const Ctor = notificationCtor();
	if (!Ctor) return "denied";
	try {
		return Ctor.permission;
	} catch {
		return "denied";
	}
}

export async function requestNotificationPermission(): Promise<NotificationPermission> {
	const Ctor = notificationCtor();
	if (!Ctor) return "denied";
	try {
		if (typeof Ctor.requestPermission !== "function") return notificationPermission();
		return await Ctor.requestPermission();
	} catch {
		return notificationPermission();
	}
}

export function isCollapsedWindow(rect: WindowRect): boolean {
	const { screenX, screenY, outerWidth, outerHeight } = rect;
	if (Number.isFinite(screenX) && screenX <= -10000) return true;
	if (Number.isFinite(screenY) && screenY <= -10000) return true;
	return outerWidth > 0 && outerWidth <= 400 && outerHeight > 0 && outerHeight <= 40;
}

export function shouldSuppressNotify(presence: NotificationPresence): boolean {
	if (presence.visibility !== "visible") return false;
	if (presence.minimized) return false;
	if (!presence.hasFocus) return false;
	if (presence.windows && presence.idleMs > NOTIFY_IDLE_GRACE_MS) return false;
	return true;
}

let lastActivityMs = Date.now();
let activityBound = false;

export function markActivity(): void {
	lastActivityMs = Date.now();
}

export function idleSinceLastActivityMs(): number {
	return Math.max(0, Date.now() - lastActivityMs);
}

function bindActivityTracking(): void {
	if (activityBound || typeof window === "undefined") return;
	activityBound = true;
	const options: AddEventListenerOptions = { passive: true, capture: true };
	for (const event of ["pointerdown", "pointermove", "keydown", "wheel", "touchstart", "focus", "scroll"]) {
		window.addEventListener?.(event, markActivity, options);
	}
	if (typeof document !== "undefined") {
		document.addEventListener?.("visibilitychange", markActivity, options);
	}
}

export function isWindowsPlatform(): boolean {
	if (typeof navigator === "undefined") return false;
	return /windows/i.test(navigator.userAgent ?? "");
}

export function currentPresence(): NotificationPresence {
	bindActivityTracking();
	if (typeof window === "undefined" || typeof document === "undefined") {
		return { hasFocus: true, visibility: "visible", minimized: false, idleMs: 0, windows: false };
	}
	return {
		hasFocus: typeof document.hasFocus === "function" ? document.hasFocus() : true,
		visibility: document.visibilityState ?? "",
		minimized: isCollapsedWindow({
			screenX: window.screenX,
			screenY: window.screenY,
			outerWidth: window.outerWidth,
			outerHeight: window.outerHeight,
		}),
		idleMs: idleSinceLastActivityMs(),
		windows: isWindowsPlatform(),
	};
}

function describeError(error: unknown): string {
	if (error instanceof Error) return `${error.name}: ${error.message}`;
	return String(error);
}

interface ShowResult {
	ok: boolean;
	path?: "page";
	error?: string;
}

async function showSystemNotification(title: string, body: string, requireInteraction = false): Promise<ShowResult> {
	const Ctor = notificationCtor();
	if (!Ctor) return { ok: false, error: "unsupported" };
	if (Ctor.permission !== "granted") return { ok: false, error: `permission: ${Ctor.permission}` };
	try {
		const notification = new Ctor(title, { body, requireInteraction });
		notification.onclick = () => {
			try {
				notification.close();
				window.focus();
			} catch {}
		};
		return { ok: true, path: "page" };
	} catch (error) {
		return { ok: false, error: describeError(error) };
	}
}

/**
 * Show a system notification for a lifecycle event when enabled and granted. Suppressed while the page is
 * in front (the in-app sound/toast handles that case); clicking the notification focuses the App window.
 */
export async function notifyEvent(eventId: SoundEventId, message?: { title: string; body: string }): Promise<boolean> {
	if (!isNotificationEventEnabled(currentSettings, eventId)) return false;
	const Ctor = notificationCtor();
	if (!Ctor || Ctor.permission !== "granted") return false;
	if (shouldSuppressNotify(currentPresence())) return false;
	const content = message && message.title.trim() && message.body.trim() ? message : NOTIFY_MESSAGES[eventId];
	const result = await showSystemNotification(content.title, content.body, false);
	return result.ok;
}

/**
 * Send a test notification from the settings panel. Requests permission when still undecided, bypasses the
 * master/event switches and page-presence suppression, and keeps the toast visible until dismissed.
 */
export async function sendTestNotification(): Promise<NotificationTestResult> {
	const supported = notificationsSupported();
	const blocked = notificationBlockReason();
	const presence = currentPresence();
	let permission = notificationPermission();
	const base = { supported, blocked, suppressed: shouldSuppressNotify(presence) };
	if (blocked) {
		return {
			...base,
			permission,
			ok: false,
			error: blocked === "insecure" ? t("notify.error.insecure") : t("notify.error.unsupported"),
		};
	}
	if (permission === "default") permission = await requestNotificationPermission();
	if (permission !== "granted") {
		return {
			...base,
			permission,
			ok: false,
			error: permission === "denied" ? t("notify.error.permissionDenied") : t("notify.error.permissionNotGranted"),
		};
	}
	const result = await showSystemNotification(notifyTestTitle(), notifyTestBody(), true);
	return {
		...base,
		permission,
		ok: result.ok,
		...(result.path ? { path: result.path } : {}),
		...(result.error ? { error: result.error } : {}),
	};
}
