import { LEGACY_APP_NAMES } from "@app/protocol";
import { APP_NAME } from "./app-identity";

/**
 * Copy settings written under an earlier app name to the current prefix.
 * The legacy entries are kept so an older build can still be opened.
 */
export function migrateLegacyStorage(storage: Storage = window.localStorage): void {
	for (const legacy of LEGACY_APP_NAMES) {
		if (legacy === APP_NAME) continue;
		const prefix = `${legacy}.`;
		const keys: string[] = [];
		for (let i = 0; i < storage.length; i += 1) {
			const key = storage.key(i);
			if (key?.startsWith(prefix)) keys.push(key);
		}
		for (const key of keys) {
			const target = `${APP_NAME}.${key.slice(prefix.length)}`;
			if (storage.getItem(target) !== null) continue;
			const value = storage.getItem(key);
			if (value !== null) storage.setItem(target, value);
		}
	}
}
