import { createContext, Fragment, useContext, type ReactNode } from "react";

/**
 * UI slot registry (topbar.primary / bottombar / composer.actions / rightpanel.tabs / ...).
 * Entries are contributed by the app or future plugins; slots render them sorted by `order` per aligned zone.
 */
import type { PluginSlotName } from "@app/protocol";

export type SlotName =
	| "topbar.primary"
	| "topbar.menu"
	| "bottombar"
	| "composer.actions"
	| "message.actions"
	| "file.preview.toolbar"
	| "rightpanel.tabs"
	| "leftpanel.sections"
	| "contextmenu.file"
	| "contextmenu.message"
	| Extract<PluginSlotName, "chat.empty" | "sidebar.header" | "sidebar.footer" | "modal.overlay" | "global.overlay" | "settings.panel">;

export type SlotAlign = "start" | "center" | "end";

export interface SlotEntry {
	readonly id: string;
	readonly slot: SlotName;
	readonly align?: SlotAlign;
	readonly order?: number;
	readonly hidden?: boolean;
	readonly render: () => ReactNode;
}

const SlotContext = createContext<readonly SlotEntry[]>([]);

export function SlotProvider({ entries, children }: { entries: readonly SlotEntry[]; children: ReactNode }) {
	return <SlotContext.Provider value={entries}>{children}</SlotContext.Provider>;
}

export function useSlotEntries(slot: SlotName, align?: SlotAlign): SlotEntry[] {
	const all = useContext(SlotContext);
	return all
		.filter((entry) => entry.slot === slot && !entry.hidden && (align === undefined || (entry.align ?? "start") === align))
		.sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
}

export function Slot({ slot, align }: { slot: SlotName; align?: SlotAlign }) {
	const entries = useSlotEntries(slot, align);
	return (
		<>
			{entries.map((entry) => (
				<Fragment key={entry.id}>{entry.render()}</Fragment>
			))}
		</>
	);
}
