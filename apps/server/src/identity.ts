import { DEFAULT_APP_NAME, LEGACY_APP_NAMES, normalizeAppName } from "@app/protocol";

let currentAppName = DEFAULT_APP_NAME;

/** Set once at startup from AppConfig.appName. */
export function configureAppName(value: string | null | undefined): string {
	currentAppName = normalizeAppName(value);
	return currentAppName;
}

export function appName(): string {
	return currentAppName;
}

/** Workspace-relative hidden directory for app state (`.app` by default). */
export function appDirName(): string {
	return `.${currentAppName}`;
}

/** Earlier names, excluding the current one, for read/migrate fallbacks. */
export function legacyAppNames(): readonly string[] {
	return LEGACY_APP_NAMES.filter((name) => name !== currentAppName);
}

/** Hidden directory names of earlier releases (one dot-directory per legacy name). */
export function legacyAppDirNames(): string[] {
	return legacyAppNames().map((name) => `.${name}`);
}
