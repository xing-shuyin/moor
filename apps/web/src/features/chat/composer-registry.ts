import type { ConversationPermission, MagpieModel, ThinkingLevel, Workspace } from "@app/protocol";
import type { ComposerRef } from "./composer-refs";

export type SlashCommandSource = "builtin" | "prompt" | "skill" | "plugin" | "extension";

/** Host actions exposed to slash commands so the registry stays UI-framework agnostic. */
export interface SlashCommandActions {
	newConversation?: () => void;
	renameConversation?: (title: string) => Promise<void> | void;
	setModel?: (modelId: string) => void;
	setThinking?: (level: ThinkingLevel) => void;
	setPermission?: (permission: ConversationPermission) => Promise<void> | void;
	/** Returns false when there was nothing to copy (input stays editable). */
	copyLastAssistant?: () => Promise<boolean | void> | boolean | void;
	/** Sends `text` as the next turn (used by skill commands); returns false when it cannot be sent. */
	sendPrompt?: (text: string) => Promise<boolean | void> | boolean | void;
	showHelp?: () => void;
}

export interface SlashCommandContext {
	readonly command: string;
	readonly args: string;
	readonly raw: string;
	readonly workspace?: Workspace;
	readonly conversationId: string | null;
	readonly model: string | null;
	readonly thinking: ThinkingLevel;
	readonly permission: ConversationPermission;
	readonly models: readonly MagpieModel[];
	readonly notify: (text: string, kind?: "ok" | "error" | "info") => void;
	readonly actions: SlashCommandActions;
}

/** Return false to keep the composer text (invalid args / nothing done); anything else consumes it. */
export type SlashCommandHandler = (ctx: SlashCommandContext) => boolean | void | Promise<boolean | void>;

export interface SlashCommandDefinition {
	readonly name: string;
	readonly description: string;
	readonly argumentHint?: string;
	readonly source: SlashCommandSource;
	readonly order?: number;
	readonly run: SlashCommandHandler;
}

export interface MentionSuggestion {
	readonly id: string;
	readonly providerId: string;
	readonly providerLabel: string;
	readonly title: string;
	readonly subtitle?: string;
	readonly icon?: string;
	/** Atomic reference inserted as a composer token. */
	readonly ref?: ComposerRef;
	/** Plain-text insertion fallback when `ref` is not provided. */
	readonly text?: string;
}

export interface MentionProviderContext {
	readonly workspace?: Workspace;
}

export interface MentionProvider {
	readonly id: string;
	readonly label: string;
	readonly order?: number;
	search(
		query: string,
		ctx: MentionProviderContext,
	): readonly MentionSuggestion[] | Promise<readonly MentionSuggestion[]>;
}

const slashCommands = new Map<string, SlashCommandDefinition>();
const mentionProviders = new Map<string, MentionProvider>();

export function normalizeSlashCommandName(name: string): string {
	return name.trim().replace(/^\/+/, "").toLowerCase();
}

/** Register (or replace) a slash command. Returns an unregister function scoped to this definition. */
export function registerSlashCommand(definition: SlashCommandDefinition): () => void {
	const name = normalizeSlashCommandName(definition.name);
	if (!name) throw new Error("Slash command name is required");
	const entry: SlashCommandDefinition = { ...definition, name };
	slashCommands.set(name, entry);
	return () => {
		if (slashCommands.get(name) === entry) slashCommands.delete(name);
	};
}

export function getSlashCommand(name: string): SlashCommandDefinition | undefined {
	return slashCommands.get(normalizeSlashCommandName(name));
}

export function listSlashCommands(): SlashCommandDefinition[] {
	return [...slashCommands.values()].sort((a, b) => {
		const order = (a.order ?? 100) - (b.order ?? 100);
		return order !== 0 ? order : a.name.localeCompare(b.name);
	});
}

/** Register (or replace) an @ mention provider. Returns an unregister function scoped to this provider. */
export function registerMentionProvider(provider: MentionProvider): () => void {
	const id = provider.id.trim();
	if (!id) throw new Error("Mention provider id is required");
	const entry: MentionProvider = { ...provider, id };
	mentionProviders.set(id, entry);
	return () => {
		if (mentionProviders.get(id) === entry) mentionProviders.delete(id);
	};
}

export function listMentionProviders(): MentionProvider[] {
	return [...mentionProviders.values()].sort((a, b) => {
		const order = (a.order ?? 100) - (b.order ?? 100);
		return order !== 0 ? order : a.id.localeCompare(b.id);
	});
}

/** Fan out an @ query to every registered provider, keeping provider order and dropping failures. */
export async function searchMentions(
	query: string,
	ctx: MentionProviderContext,
	limit = 40,
): Promise<MentionSuggestion[]> {
	const providers = listMentionProviders();
	const settled = await Promise.allSettled(
		providers.map((provider) => Promise.resolve().then(() => provider.search(query, ctx))),
	);
	const out: MentionSuggestion[] = [];
	const seen = new Set<string>();
	for (const result of settled) {
		if (result.status !== "fulfilled" || !Array.isArray(result.value)) continue;
		for (const item of result.value) {
			if (!item || !item.id) continue;
			const key = `${item.providerId}:${item.id}`;
			if (seen.has(key)) continue;
			seen.add(key);
			out.push(item);
			if (out.length >= limit) return out;
		}
	}
	return out;
}
