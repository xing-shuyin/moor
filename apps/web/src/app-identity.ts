import { DEFAULT_APP_NAME, normalizeAppName } from "@app/protocol";

declare global {
	interface Window {
		/** Injected by the server's index.html; absent in dev/standalone builds. */
		__APP_NAME__?: string;
	}
}

/**
 * Single source of truth for the web bundle's app name.
 * Priority: runtime injection from the server, then build-time VITE_APP_NAME, then the default.
 */
export const APP_NAME = normalizeAppName(
	(typeof window !== "undefined" ? window.__APP_NAME__ : undefined) ??
		import.meta.env.VITE_APP_NAME ??
		DEFAULT_APP_NAME,
);

/** Prefix for every persisted browser setting. */
export function storageKey(suffix: string): string {
	return `${APP_NAME}.${suffix}`;
}

/** Workspace-relative hidden directory for app state (`.app` by default). */
export const APP_DIR_NAME = `.${APP_NAME}`;

/** Human-facing name for titles and labels. */
export const APP_DISPLAY_NAME = APP_NAME.charAt(0).toUpperCase() + APP_NAME.slice(1);
