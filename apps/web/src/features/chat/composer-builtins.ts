import type { FsListing, FsSearchResult, ThinkingLevel } from "@app/protocol";
import { api, errorText } from "../../api";
import { getActiveLocale, t } from "../../i18n";
import { makeComposerRef } from "./composer-refs";
import {
	registerMentionProvider,
	registerSlashCommand,
	type MentionSuggestion,
	type SlashCommandDefinition,
} from "./composer-registry";

const THINKING_ALIASES: Record<string, ThinkingLevel> = {
	off: "off",
	"0": "off",
	"关闭": "off",
	"关": "off",
	minimal: "minimal",
	"极简": "minimal",
	low: "low",
	"低": "low",
	medium: "medium",
	"中": "medium",
	high: "high",
	"高": "high",
	xhigh: "xhigh",
	max: "xhigh",
	"极高": "xhigh",
};

const PERMISSION_ALIASES: Record<string, "full" | "workspace" | "readonly"> = {
	full: "full",
	"完全": "full",
	"完全权限": "full",
	workspace: "workspace",
	"工作区": "workspace",
	"工作区权限": "workspace",
	readonly: "readonly",
	"read-only": "readonly",
	"只读": "readonly",
	"只读权限": "readonly",
};

function buildBuiltinCommands(): SlashCommandDefinition[] {
	return [
		{
			name: "help",
			description: t("chat.slash.help.description"),
			source: "builtin",
			order: 10,
			run: (ctx) => {
				ctx.actions.showHelp?.();
				return true;
			},
		},
		{
			name: "new",
			description: t("chat.slash.new.description"),
			source: "builtin",
			order: 20,
			run: (ctx) => {
				if (!ctx.actions.newConversation) {
					ctx.notify(t("chat.slash.new.unsupported"), "error");
					return false;
				}
				ctx.actions.newConversation();
				return true;
			},
		},
		{
			name: "rename",
			description: t("chat.slash.rename.description"),
			argumentHint: t("chat.slash.rename.hint"),
			source: "builtin",
			order: 30,
			run: async (ctx) => {
				if (!ctx.conversationId) {
					ctx.notify(t("chat.slash.rename.noConversation"), "error");
					return false;
				}
				if (!ctx.args) {
					ctx.notify(t("chat.slash.rename.usage"), "info");
					return false;
				}
				if (!ctx.actions.renameConversation) {
					ctx.notify(t("chat.slash.rename.unsupported"), "error");
					return false;
				}
				try {
					await ctx.actions.renameConversation(ctx.args);
					ctx.notify(t("chat.slash.rename.renamed", { title: ctx.args }), "ok");
					return true;
				} catch (error) {
					ctx.notify(t("chat.slash.rename.failed", { error: errorText(error) }), "error");
					return false;
				}
			},
		},
		{
			name: "model",
			description: t("chat.slash.model.description"),
			argumentHint: t("chat.slash.model.hint"),
			source: "builtin",
			order: 40,
			run: (ctx) => {
				if (!ctx.args) {
					const current = ctx.model ? (ctx.models.find((m) => m.id === ctx.model)?.name ?? ctx.model) : t("chat.slash.model.default");
					ctx.notify(t("chat.slash.model.currentUsage", { model: current }), "info");
					return true;
				}
				if (!ctx.actions.setModel) {
					ctx.notify(t("chat.slash.model.unsupported"), "error");
					return false;
				}
				const query = ctx.args.toLowerCase();
				const exact = ctx.models.find((m) => m.id.toLowerCase() === query || m.name.toLowerCase() === query);
				if (exact) {
					ctx.actions.setModel(exact.id);
					ctx.notify(t("chat.slash.model.switched", { model: exact.name }), "ok");
					return true;
				}
				const matches = ctx.models.filter(
					(m) => m.id.toLowerCase().includes(query) || m.name.toLowerCase().includes(query),
				);
				if (matches.length === 1) {
					ctx.actions.setModel(matches[0]!.id);
					ctx.notify(t("chat.slash.model.switched", { model: matches[0]!.name }), "ok");
					return true;
				}
				if (matches.length === 0) {
					ctx.notify(t("chat.slash.model.notFound", { query: ctx.args }), "error");
					return false;
				}
				const preview = matches.slice(0, 5).map((m) => m.id).join(getActiveLocale().startsWith("zh") ? "、" : ", ");
				ctx.notify(
					t("chat.slash.model.multipleMatches", {
						preview,
						suffix: matches.length > 5 ? " …" : "",
					}),
					"info",
				);
				return false;
			},
		},
		{
			name: "thinking",
			description: t("chat.slash.thinking.description"),
			argumentHint: t("chat.slash.thinking.hint"),
			source: "builtin",
			order: 50,
			run: (ctx) => {
				if (!ctx.args) {
					ctx.notify(t("chat.slash.thinking.currentUsage", { level: ctx.thinking }), "info");
					return true;
				}
				const level = THINKING_ALIASES[ctx.args.toLowerCase()];
				if (!level) {
					ctx.notify(t("chat.slash.thinking.unknown", { level: ctx.args }), "error");
					return false;
				}
				if (!ctx.actions.setThinking) {
					ctx.notify(t("chat.slash.thinking.unsupported"), "error");
					return false;
				}
				ctx.actions.setThinking(level);
				ctx.notify(t("chat.slash.thinking.set", { level }), "ok");
				return true;
			},
		},
		{
			name: "permission",
			description: t("chat.slash.permission.description"),
			argumentHint: t("chat.slash.permission.hint"),
			source: "builtin",
			order: 60,
			run: async (ctx) => {
				if (!ctx.args) {
					ctx.notify(t("chat.slash.permission.currentUsage", { permission: ctx.permission }), "info");
					return true;
				}
				const next = PERMISSION_ALIASES[ctx.args.toLowerCase()];
				if (!next) {
					ctx.notify(t("chat.slash.permission.unknown", { mode: ctx.args }), "error");
					return false;
				}
				if (!ctx.actions.setPermission) {
					ctx.notify(t("chat.slash.permission.unsupported"), "error");
					return false;
				}
				try {
					await ctx.actions.setPermission(next);
					ctx.notify(t("chat.slash.permission.switched", { mode: next }), "ok");
					return true;
				} catch (error) {
					ctx.notify(t("chat.slash.permission.failed", { error: errorText(error) }), "error");
					return false;
				}
			},
		},
		{
			name: "copy",
			description: t("chat.slash.copy.description"),
			source: "builtin",
			order: 70,
			run: async (ctx) => {
				if (!ctx.actions.copyLastAssistant) {
					ctx.notify(t("chat.slash.copy.unsupported"), "error");
					return false;
				}
				const ok = await ctx.actions.copyLastAssistant();
				return ok !== false;
			},
		},
	];
}

function mapMentionEntry(entry: FsSearchResult["entries"][number]): MentionSuggestion | null {
	if (entry.kind !== "file" && entry.kind !== "dir") return null;
	const rel = entry.rel;
	if (!rel) return null;
	const kind = entry.kind === "dir" ? "dir" : "file";
	return {
		id: `${kind}:${rel}`,
		providerId: "app.files",
		providerLabel: t("chat.composer.filesProvider"),
		title: entry.name,
		subtitle: rel,
		icon: kind === "dir" ? "folder" : "file-text",
		ref: makeComposerRef(rel, kind),
	};
}

let registeredLocale: string | null = null;

/** Register app's built-in slash commands and @ mention providers (idempotent per locale). */
export function ensureBuiltinComposerExtensions(): void {
	const locale = getActiveLocale();
	if (registeredLocale === locale) return;
	registeredLocale = locale;
	for (const command of buildBuiltinCommands()) registerSlashCommand(command);
	registerMentionProvider({
		id: "app.files",
		label: t("chat.composer.filesProvider"),
		order: 10,
		search: async (query, ctx) => {
			const workspace = ctx.workspace;
			if (!workspace) return [];
			const q = query.trim();
			let entries: FsSearchResult["entries"] = [];
			try {
				if (q) {
					const res = await api.get<FsSearchResult>(
						`/api/workspaces/${workspace.id}/fs/search?path=${encodeURIComponent(workspace.path)}&q=${encodeURIComponent(q)}&hidden=1`,
					);
					entries = res.entries ?? [];
				} else {
					const listing = await api.get<FsListing>(
						`/api/workspaces/${workspace.id}/fs/list?path=${encodeURIComponent(workspace.path)}`,
					);
					entries = listing.entries ?? [];
				}
			} catch {
				return [];
			}
			const out: MentionSuggestion[] = [];
			for (const entry of entries) {
				if (out.length >= 20) break;
				const mapped = mapMentionEntry(entry);
				if (mapped) out.push(mapped);
			}
			return out;
		},
	});
}
