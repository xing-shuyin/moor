import type { SlotEntry } from "../slots";

/**
 * 外部插件 slot 注册表：与宿主 React SlotProvider 解耦，
 * 由 CombinedSlotProvider 用 useSyncExternalStore 合并进内置 entries。
 */
let entries: SlotEntry[] = [];
const listeners = new Set<() => void>();

function emit(): void {
	for (const l of [...listeners]) l();
}

export function getPluginSlotEntries(): SlotEntry[] {
	return entries;
}

export function subscribePluginSlots(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

export function registerPluginSlot(entry: SlotEntry): () => void {
	let active = true;
	// 同名条目差量替换
	entries = [...entries.filter((e) => e.id !== entry.id), entry];
	emit();
	return () => {
		if (!active) return;
		active = false;
		if (!entries.some((e) => e.id === entry.id && e === entry)) return;
		entries = entries.filter((e) => e.id !== entry.id);
		emit();
	};
}

export function clearPluginSlots(): void {
	entries = [];
	emit();
}
