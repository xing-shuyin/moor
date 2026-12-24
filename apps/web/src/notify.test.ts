import { describe, expect, it, vi } from "vitest";
import { DEFAULT_NOTIFICATION_SETTINGS, normalizeNotificationSettings } from "@app/protocol";
import {
	applyNotificationSettings,
	idleSinceLastActivityMs,
	isCollapsedWindow,
	isNotificationEventEnabled,
	isWindowsPlatform,
	markActivity,
	NOTIFY_IDLE_GRACE_MS,
	NOTIFY_MESSAGES,
	NOTIFY_TEST_BODY,
	NOTIFY_TEST_TITLE,
	notificationBlockReason,
	notificationsSupported,
	notifyEvent,
	sendTestNotification,
	shouldSuppressNotify,
	type NotificationPresence,
} from "./notify";

const presence = (patch: Partial<NotificationPresence> = {}): NotificationPresence => ({
	hasFocus: true,
	visibility: "visible",
	minimized: false,
	idleMs: 0,
	windows: false,
	...patch,
});

function stubBrowser(options: { permission?: NotificationPermission; focused?: boolean; visibility?: string; userAgent?: string } = {}) {
	const delivered: Array<{ title: string; options: NotificationOptions; instance: MockNotification }> = [];
	const closed = vi.fn();
	const focused = vi.fn();
	class MockNotification {
		static permission: NotificationPermission = options.permission ?? "granted";
		static requestPermission = vi.fn(async () => {
			MockNotification.permission = "granted";
			return "granted" as NotificationPermission;
		});
		onclick: (() => void) | null = null;
		readonly title: string;
		readonly options: NotificationOptions;
		constructor(title: string, notificationOptions: NotificationOptions = {}) {
			this.title = title;
			this.options = notificationOptions;
			delivered.push({ title, options: notificationOptions, instance: this });
		}
		close = closed;
	}
	const win = {
		Notification: MockNotification,
		addEventListener: vi.fn(),
		focus: focused,
		screenX: 10,
		screenY: 10,
		outerWidth: 1280,
		outerHeight: 800,
		isSecureContext: true,
	};
	vi.stubGlobal("window", win);
	vi.stubGlobal("document", {
		hasFocus: () => options.focused ?? false,
		visibilityState: options.visibility ?? "visible",
		addEventListener: vi.fn(),
	});
	vi.stubGlobal("navigator", { userAgent: options.userAgent ?? "Mozilla/5.0 (X11; Linux x86_64)" });
	vi.stubGlobal("Notification", MockNotification);
	return { delivered, closed, focused, MockNotification };
}

describe("normalizeNotificationSettings", () => {
	it("fills defaults for legacy/missing values and keeps valid switches", () => {
		expect(normalizeNotificationSettings(undefined)).toEqual(DEFAULT_NOTIFICATION_SETTINGS);
		expect(
			normalizeNotificationSettings({ enabled: true, events: { turnEnd: false, approval: "off", extra: true } }),
		).toEqual({
			enabled: true,
			events: { turnEnd: false, question: true, approval: true, error: true, aborted: true },
		});
	});
});

describe("notification event preferences", () => {
	it("requires both the master switch and the per-event toggle", () => {
		expect(isNotificationEventEnabled({ enabled: false, events: { ...DEFAULT_NOTIFICATION_SETTINGS.events } }, "turnEnd")).toBe(false);
		expect(isNotificationEventEnabled({ enabled: true, events: { ...DEFAULT_NOTIFICATION_SETTINGS.events, turnEnd: false } }, "turnEnd")).toBe(false);
		expect(isNotificationEventEnabled({ enabled: true, events: { ...DEFAULT_NOTIFICATION_SETTINGS.events } }, "turnEnd")).toBe(true);
	});
});

describe("isCollapsedWindow", () => {
	it("detects Windows minimized bounds", () => {
		expect(isCollapsedWindow({ screenX: -21334, screenY: -21333, outerWidth: 108, outerHeight: 20 })).toBe(true);
		expect(isCollapsedWindow({ screenX: -32000, screenY: -32000, outerWidth: 160, outerHeight: 28 })).toBe(true);
	});

	it("keeps normal windows (including multi-monitor negative coordinates) expanded", () => {
		expect(isCollapsedWindow({ screenX: 10, screenY: 10, outerWidth: 1296, outerHeight: 808 })).toBe(false);
		expect(isCollapsedWindow({ screenX: -5760, screenY: 0, outerWidth: 1296, outerHeight: 808 })).toBe(false);
		expect(isCollapsedWindow({ screenX: 0, screenY: -2160, outerWidth: 1296, outerHeight: 808 })).toBe(false);
	});

	it("treats missing/zero bounds as not minimized", () => {
		expect(isCollapsedWindow({ screenX: NaN, screenY: NaN, outerWidth: 600, outerHeight: 400 })).toBe(false);
		expect(isCollapsedWindow({ screenX: 0, screenY: 0, outerWidth: 0, outerHeight: 0 })).toBe(false);
	});
});

describe("shouldSuppressNotify", () => {
	it("notifies when minimized, hidden or unfocused", () => {
		expect(shouldSuppressNotify(presence({ minimized: true, windows: true }))).toBe(false);
		expect(shouldSuppressNotify(presence({ visibility: "hidden" }))).toBe(false);
		expect(shouldSuppressNotify(presence({ hasFocus: false }))).toBe(false);
	});

	it("suppresses when the user is actively looking at the page", () => {
		expect(shouldSuppressNotify(presence({ windows: true, idleMs: 3000 }))).toBe(true);
		expect(shouldSuppressNotify(presence({ windows: false, idleMs: 60 * 60 * 1000 }))).toBe(true);
	});

	it("on Windows treats long page inactivity as not-looking even if focus is still reported", () => {
		expect(shouldSuppressNotify(presence({ windows: true, idleMs: NOTIFY_IDLE_GRACE_MS + 1 }))).toBe(false);
	});

	it("treats unknown visibility states as not visible (prefer notifying over silence)", () => {
		expect(shouldSuppressNotify(presence({ visibility: "prerender" }))).toBe(false);
		expect(shouldSuppressNotify(presence({ visibility: "" }))).toBe(false);
	});
});

describe("activity tracking", () => {
	it("markActivity resets the idle timer", () => {
		markActivity();
		expect(idleSinceLastActivityMs()).toBeLessThan(200);
	});
});

describe("environment helpers", () => {
	it("reports unsupported in a non-browser environment", () => {
		expect(notificationsSupported()).toBe(false);
		expect(notificationBlockReason()).toBe("unsupported");
	});

	it("does not report Windows in node", () => {
		expect(isWindowsPlatform()).toBe(false);
	});
});

describe("notifyEvent delivery", () => {
	it("checks master/event switches, suppression and per-event message contents", async () => {
		const { delivered } = stubBrowser({ permission: "granted", focused: false });
		try {
			applyNotificationSettings({ enabled: false, events: { ...DEFAULT_NOTIFICATION_SETTINGS.events, turnEnd: true } });
			expect(await notifyEvent("turnEnd")).toBe(false);
			applyNotificationSettings({ enabled: true, events: { ...DEFAULT_NOTIFICATION_SETTINGS.events, turnEnd: false } });
			expect(await notifyEvent("turnEnd")).toBe(false);
			expect(delivered).toHaveLength(0);

			applyNotificationSettings({ enabled: true, events: { ...DEFAULT_NOTIFICATION_SETTINGS.events } });
			expect(await notifyEvent("turnEnd")).toBe(true);
			expect(delivered).toHaveLength(1);
			expect(delivered[0]!.title).toBe(NOTIFY_MESSAGES.turnEnd.title);
			expect(delivered[0]!.options).toEqual(
				expect.objectContaining({ body: NOTIFY_MESSAGES.turnEnd.body, requireInteraction: false }),
			);
			// No fixed tag (Windows silently replaces same-tag toasts).
			expect(delivered[0]!.options.tag).toBeUndefined();
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("suppresses event notifications while the page is focused and visible", async () => {
		const { delivered } = stubBrowser({ permission: "granted", focused: true, visibility: "visible" });
		try {
			applyNotificationSettings({ enabled: true, events: { ...DEFAULT_NOTIFICATION_SETTINGS.events } });
			expect(await notifyEvent("approval")).toBe(false);
			expect(delivered).toHaveLength(0);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("does not notify when permission is not granted", async () => {
		const { delivered } = stubBrowser({ permission: "default", focused: false });
		try {
			applyNotificationSettings({ enabled: true, events: { ...DEFAULT_NOTIFICATION_SETTINGS.events } });
			expect(await notifyEvent("error")).toBe(false);
			expect(delivered).toHaveLength(0);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});

describe("sendTestNotification", () => {
	it("requests permission when undecided, bypasses master/suppression, and focuses on click", async () => {
		const { delivered, focused, closed, MockNotification } = stubBrowser({
			permission: "default",
			focused: true,
			visibility: "visible",
		});
		try {
			applyNotificationSettings({ enabled: false, events: { ...DEFAULT_NOTIFICATION_SETTINGS.events, turnEnd: false } });
			const result = await sendTestNotification();
			expect(MockNotification.requestPermission).toHaveBeenCalledTimes(1);
			expect(result).toEqual(expect.objectContaining({ ok: true, path: "page", permission: "granted", suppressed: true }));
			expect(delivered).toHaveLength(1);
			expect(delivered[0]!.title).toBe(NOTIFY_TEST_TITLE);
			expect(delivered[0]!.options).toEqual(
				expect.objectContaining({ body: NOTIFY_TEST_BODY, requireInteraction: true }),
			);
			delivered[0]!.instance.onclick?.();
			expect(closed).toHaveBeenCalledTimes(1);
			expect(focused).toHaveBeenCalledTimes(1);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("reports a clear error when permission is denied", async () => {
		const { delivered, MockNotification } = stubBrowser({ permission: "denied", focused: false });
		try {
			const result = await sendTestNotification();
			expect(MockNotification.requestPermission).not.toHaveBeenCalled();
			expect(result.ok).toBe(false);
			expect(result.permission).toBe("denied");
			expect(result.error).toContain("拒绝");
			expect(delivered).toHaveLength(0);
		} finally {
			vi.unstubAllGlobals();
		}
	});
});
