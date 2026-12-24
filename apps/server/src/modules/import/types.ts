import type { ImportEngineId } from "@app/protocol";

/** Neutral imported block shape shared by the six engine adapters and the export parser. */
export type UiContentBlock =
	| { type: "text"; text: string; truncated?: boolean }
	| { type: "thinking"; thinking: string }
	| { type: "toolCall"; id: string; name: string; argumentsText: string }
	| { type: "image"; data: string; mimeType: string };

/** Neutral imported message (before conversion to app `ChatMessage`). */
export interface UiMessage {
	id: string;
	role: string;
	content: UiContentBlock[];
	timestamp?: number;
	toolCallId?: string;
	isError?: boolean;
	model?: string;
	customType?: string;
}

/** Metadata for one source session found by a source adapter (cheap peek, no full parse). */
export interface ImportSessionMeta {
	engine: ImportEngineId;
	/** The engine's own session id; stored in `Conversation.importedFrom.externalId`. */
	externalId: string;
	title: string;
	cwd: string;
	createdAt: number;
	updatedAt: number;
	messageCount?: number;
	preview: string;
	sourcePath: string;
	model?: string;
}

export interface ImportSource {
	readonly engine: ImportEngineId;
	/** Whether a readable store for this engine exists on this machine. */
	available(): boolean;
	/** List candidates, newest first, at most `limit`. */
	list(limit: number): Promise<ImportSessionMeta[]>;
	/** Fully parse one session into neutral messages; returns [] when nothing readable. */
	read(meta: ImportSessionMeta): Promise<UiMessage[]>;
}
