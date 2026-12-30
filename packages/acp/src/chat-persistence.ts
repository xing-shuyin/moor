import type { AcpChatRecord } from "./types.js";

/**
 * Optional host-injected persistence backend for ChatManager (e.g. server SQLite store).
 * When omitted, ChatManager falls back to its standalone `chats.json` JsonStore.
 * `@app/acp` never imports node:sqlite or server modules.
 */
export interface ChatPersistence {
	load(): Promise<AcpChatRecord[]>;
	saveChats(chats: readonly AcpChatRecord[]): Promise<void>;
	deleteChats(chatIds: readonly string[]): Promise<void>;
}
