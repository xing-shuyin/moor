import type { InteractionView } from "@app/protocol";
import { t } from "../../i18n";

/**
 * Cross-client bookkeeping for pending interactions (`question` / approval).
 *
 * Every connected window now receives every interaction event (broadcast scope in `ws/delivery.ts`), so a
 * resolved view can mean two different things: our own submission came back, or another device answered the
 * question. The submitting window marks the id **before** posting (the server publishes the resolved view
 * while handling the POST, so the WebSocket event can beat the HTTP response), and the resolved event then
 * tells the two cases apart and drives the「已在其他端…」toast.
 */

const localIds = new Set<string>();

/** Cap so a very long session cannot grow the set without bound (answered ids are never needed again). */
const MAX_TRACKED = 500;

/** This window is about to submit `respond` for `id`. Call before the POST. */
export function markLocalInteractionAnswer(id: string): void {
	if (localIds.size >= MAX_TRACKED) localIds.clear();
	localIds.add(id);
}

/** True when this window submitted the answer for `id` (so a resolved event is our own echo). */
export function isLocalInteractionAnswer(id: string): boolean {
	return localIds.has(id);
}

/** Toast text for a resolved interaction this window did not answer. */
export function resolvedElsewhereNotice(interaction: Pick<InteractionView, "kind" | "status">): string {
	if (interaction.kind === "approval") {
		if (interaction.status === "approved") return t("chat.resolved.approved");
		if (interaction.status === "denied") return t("chat.resolved.denied");
		return t("chat.resolved.approvalCancelled");
	}
	if (interaction.status === "answered") return t("chat.resolved.answered");
	if (interaction.status === "cancelled") return t("chat.resolved.questionCancelled");
	return t("chat.resolved.other");
}
