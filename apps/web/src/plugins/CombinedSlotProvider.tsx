import { useEffect, useMemo, useSyncExternalStore, type ReactNode } from "react";
import { SlotProvider, type SlotEntry } from "../slots";
import { startPluginHost } from "./singleton";
import { bootstrapPluginContext, updatePluginContext } from "./context";
import { getPluginSlotEntries, subscribePluginSlots } from "./client-registry";

export function CombinedSlotProvider({
	entries,
	notify,
	activeConversationId = null,
	activeWorkspaceId = null,
	children,
}: {
	entries: readonly SlotEntry[];
	notify?: (text: string, kind?: "ok" | "error" | "info") => void;
	activeConversationId?: string | null;
	activeWorkspaceId?: string | null;
	children: ReactNode;
}) {
	const pluginEntries = useSyncExternalStore(subscribePluginSlots, getPluginSlotEntries, getPluginSlotEntries);
	const merged = useMemo(() => [...entries, ...pluginEntries], [entries, pluginEntries]);

	useEffect(() => {
		bootstrapPluginContext();
		return startPluginHost(notify);
	}, [notify]);

	useEffect(() => {
		updatePluginContext({
			activeConversationId: activeConversationId || null,
			activeWorkspaceId: activeWorkspaceId || null,
		});
	}, [activeConversationId, activeWorkspaceId]);

	return <SlotProvider entries={merged}>{children}</SlotProvider>;
}
