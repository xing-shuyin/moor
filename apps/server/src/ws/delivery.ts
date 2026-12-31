import type { ServerEvent } from "@app/protocol";

export type EventScope = "conversation" | "parentConversation" | "broadcast";

/**
 * Delivery scope for every `ServerEvent` channel.
 * Typed as an exhaustive record so adding a channel to `ServerEvent` without
 * classifying how it is routed fails typecheck here.
 */
export const SERVER_EVENT_SCOPE: Record<ServerEvent["channel"], EventScope> = {
	chat: "conversation",
	// Pending questions/approvals block a live turn, so every client must hear about them (global popup mode,
	// "answered on another device" notices). Clients filter per conversation themselves.
	interaction: "broadcast",
	links: "conversation",
	subagent: "parentConversation",
	magpie: "broadcast",
	conversations: "broadcast",
	schedules: "broadcast",
	update: "broadcast",
	auto: "broadcast",
	plugin: "broadcast",
};

/** Per-client event filter: conversation-scoped channels only reach clients subscribed to that conversation. */
export function shouldDeliver(event: ServerEvent, subscriptions: ReadonlySet<string>): boolean {
	switch (SERVER_EVENT_SCOPE[event.channel]) {
		case "conversation":
			return subscriptions.has((event as Extract<ServerEvent, { conversationId: string }>).conversationId);
		case "parentConversation":
			return subscriptions.has((event as Extract<ServerEvent, { parentConversationId: string }>).parentConversationId);
		case "broadcast":
			return true;
	}
}
