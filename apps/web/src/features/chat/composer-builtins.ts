import type { FsListing, FsSearchResult, ThinkingLevel } from "@app/protocol";
import { api, errorText } from "../../api";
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

const BUILTIN_COMMANDS: SlashCommandDefinition[] = [
	{
		name: "help",
		description: "查看所有可用斜杠命令",
		source: "builtin",
		order: 10,
		run: (ctx) => {
			ctx.actions.showHelp?.();
			return true;
		},
	},
	{
		name: "new",
		description: "新建空白对话",
		source: "builtin",
		order: 20,
		run: (ctx) => {
			if (!ctx.actions.newConversation) {
				ctx.notify("当前环境不支持新建对话", "error");
				return false;
			}
			ctx.actions.newConversation();
			return true;
		},
	},
	{
		name: "rename",
		description: "重命名当前对话",
		argumentHint: "<标题>",
		source: "builtin",
		order: 30,
		run: async (ctx) => {
			if (!ctx.conversationId) {
				ctx.notify("当前没有打开的对话", "error");
				return false;
			}
			if (!ctx.args) {
				ctx.notify("用法：/rename <新标题>", "info");
				return false;
			}
			if (!ctx.actions.renameConversation) {
				ctx.notify("当前环境不支持重命名对话", "error");
				return false;
			}
			try {
				await ctx.actions.renameConversation(ctx.args);
				ctx.notify(`已重命名为「${ctx.args}」`, "ok");
				return true;
			} catch (error) {
				ctx.notify(`重命名失败：${errorText(error)}`, "error");
				return false;
			}
		},
	},
	{
		name: "model",
		description: "切换当前对话模型",
		argumentHint: "<模型名或 ID>",
		source: "builtin",
		order: 40,
		run: (ctx) => {
			if (!ctx.args) {
				const current = ctx.model ? (ctx.models.find((m) => m.id === ctx.model)?.name ?? ctx.model) : "默认模型";
				ctx.notify(`当前模型：${current}。用法：/model <模型名或 ID>`, "info");
				return true;
			}
			if (!ctx.actions.setModel) {
				ctx.notify("当前环境不支持切换模型", "error");
				return false;
			}
			const query = ctx.args.toLowerCase();
			const exact = ctx.models.find((m) => m.id.toLowerCase() === query || m.name.toLowerCase() === query);
			if (exact) {
				ctx.actions.setModel(exact.id);
				ctx.notify(`已切换模型：${exact.name}`, "ok");
				return true;
			}
			const matches = ctx.models.filter(
				(m) => m.id.toLowerCase().includes(query) || m.name.toLowerCase().includes(query),
			);
			if (matches.length === 1) {
				ctx.actions.setModel(matches[0]!.id);
				ctx.notify(`已切换模型：${matches[0]!.name}`, "ok");
				return true;
			}
			if (matches.length === 0) {
				ctx.notify(`未找到匹配的模型：${ctx.args}`, "error");
				return false;
			}
			const preview = matches.slice(0, 5).map((m) => m.id).join("、");
			ctx.notify(`匹配到多个模型：${preview}${matches.length > 5 ? " …" : ""}，请输入更完整的名称`, "info");
			return false;
		},
	},
	{
		name: "thinking",
		description: "设置思考强度",
		argumentHint: "<off|minimal|low|medium|high|xhigh>",
		source: "builtin",
		order: 50,
		run: (ctx) => {
			if (!ctx.args) {
				ctx.notify(`当前思考强度：${ctx.thinking}。用法：/thinking <off|minimal|low|medium|high|xhigh>`, "info");
				return true;
			}
			const level = THINKING_ALIASES[ctx.args.toLowerCase()];
			if (!level) {
				ctx.notify(`未知思考强度：${ctx.args}（可用：off/minimal/low/medium/high/xhigh）`, "error");
				return false;
			}
			if (!ctx.actions.setThinking) {
				ctx.notify("当前环境不支持设置思考强度", "error");
				return false;
			}
			ctx.actions.setThinking(level);
			ctx.notify(`已设置思考强度：${level}`, "ok");
			return true;
		},
	},
	{
		name: "permission",
		description: "切换对话权限模式",
		argumentHint: "<full|workspace|readonly>",
		source: "builtin",
		order: 60,
		run: async (ctx) => {
			if (!ctx.args) {
				ctx.notify(`当前权限：${ctx.permission}。用法：/permission <full|workspace|readonly>`, "info");
				return true;
			}
			const next = PERMISSION_ALIASES[ctx.args.toLowerCase()];
			if (!next) {
				ctx.notify(`未知权限模式：${ctx.args}（可用：full/workspace/readonly）`, "error");
				return false;
			}
			if (!ctx.actions.setPermission) {
				ctx.notify("当前环境不支持切换权限", "error");
				return false;
			}
			try {
				await ctx.actions.setPermission(next);
				ctx.notify(`已切换权限：${next}`, "ok");
				return true;
			} catch (error) {
				ctx.notify(`切换权限失败：${errorText(error)}`, "error");
				return false;
			}
		},
	},
	{
		name: "copy",
		description: "复制上一条助手回复",
		source: "builtin",
		order: 70,
		run: async (ctx) => {
			if (!ctx.actions.copyLastAssistant) {
				ctx.notify("当前环境不支持复制回复", "error");
				return false;
			}
			const ok = await ctx.actions.copyLastAssistant();
			return ok !== false;
		},
	},
];

function mapMentionEntry(entry: FsSearchResult["entries"][number]): MentionSuggestion | null {
	if (entry.kind !== "file" && entry.kind !== "dir") return null;
	const rel = entry.rel;
	if (!rel) return null;
	const kind = entry.kind === "dir" ? "dir" : "file";
	return {
		id: `${kind}:${rel}`,
		providerId: "app.files",
		providerLabel: "文件",
		title: entry.name,
		subtitle: rel,
		icon: kind === "dir" ? "folder" : "file-text",
		ref: makeComposerRef(rel, kind),
	};
}

let registered = false;

/** Register app's built-in slash commands and @ mention providers (idempotent). */
export function ensureBuiltinComposerExtensions(): void {
	if (registered) return;
	registered = true;
	for (const command of BUILTIN_COMMANDS) registerSlashCommand(command);
	registerMentionProvider({
		id: "app.files",
		label: "文件",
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
