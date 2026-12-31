import { storageKey } from "../../app-identity";

const RECENT_KEY = storageKey("recentModels");
const MAX_STORED = 8;
export const MAX_RECENT_SHOWN = 4;

export function readRecentModelIds(): string[] {
	try {
		const raw = localStorage.getItem(RECENT_KEY);
		if (!raw) return [];
		const parsed = JSON.parse(raw);
		if (!Array.isArray(parsed)) return [];
		return parsed.filter((item): item is string => typeof item === "string" && item.trim().length > 0).slice(0, MAX_STORED);
	} catch {
		return [];
	}
}

export function recordRecentModelId(modelId: string, prev: readonly string[] = readRecentModelIds()): string[] {
	const id = modelId.trim();
	if (!id) return [...prev].slice(0, MAX_STORED);
	const next = [id, ...prev.filter((item) => item !== id)].slice(0, MAX_STORED);
	try {
		localStorage.setItem(RECENT_KEY, JSON.stringify(next));
	} catch {
		// Storage unavailable (private mode) — keep in-memory state only.
	}
	return next;
}
