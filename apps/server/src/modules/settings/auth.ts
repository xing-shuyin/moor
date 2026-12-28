import { timingSafeEqual } from "node:crypto";
import type { StoredSettings, SettingsService } from "./service.js";

export const AUTH_COOKIE = "moor_access";
export const LEGACY_AUTH_COOKIE = "keel_access";

export class AccessAuth {
	private token: string | null = null;
	private subscribers = new Set<(token: string | null) => void>();

	constructor(private readonly settings: SettingsService) {}

	async init(): Promise<void> {
		this.token = (await this.settings.get()).accessToken ?? null;
	}

	get(): string | null {
		return this.token;
	}

	isEnabled(): boolean {
		return this.token !== null;
	}

	verify(candidate: string | null | undefined): boolean {
		const expected = this.token;
		if (!expected) return true;
		if (!candidate) return false;
		const a = Buffer.from(expected);
		const b = Buffer.from(candidate);
		if (a.length !== b.length) return false;
		return timingSafeEqual(a, b);
	}

	syncFromStored(stored: StoredSettings): void {
		const next = stored.accessToken ?? null;
		if (this.token === next) return;
		this.token = next;
		for (const listener of this.subscribers) listener(next);
	}

	onChange(listener: (token: string | null) => void): () => void {
		this.subscribers.add(listener);
		return () => this.subscribers.delete(listener);
	}
}

export function readAccessCookie(cookieHeader: string | undefined): string | null {
	if (!cookieHeader) return null;
	for (const part of cookieHeader.split(";")) {
		const eq = part.indexOf("=");
		if (eq < 0) continue;
		const name = part.slice(0, eq).trim();
		if (name !== AUTH_COOKIE && name !== LEGACY_AUTH_COOKIE) continue;
		try {
			return decodeURIComponent(part.slice(eq + 1).trim());
		} catch {
			return null;
		}
	}
	return null;
}

export function extractRequestToken(
	headers: { authorization?: string | undefined; cookie?: string | undefined },
): string | null {
	const auth = headers.authorization;
	if (auth?.startsWith("Bearer ")) return auth.slice(7);
	return readAccessCookie(headers.cookie);
}
