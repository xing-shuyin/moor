import {
	DEFAULT_SHORTCUT_SETTINGS,
	type ApprovalRule,
	type AutoSettings,
	type ExtraPrompt,
	type MagpieModel,
	type MagpieStatus,
	type McpServerRecord,
	type PromptProfile,
	type ShortcutSettings,
	type SkillInfo,
	type ToolInfo,
} from "@app/protocol";
import { SHORTCUT_ACTIONS, shortcutChordTokens } from "./shortcuts";
import type { SettingsSection } from "./components/SettingsModal";
import type { PromptSubTab } from "./components/settings/PromptsPanel";

export type ToolsSubTab = "all" | "builtin" | "mcp" | "deferred";
export type MagpieSubTab = "models" | "acp-models" | "providers" | "available" | "status";

export interface SearchTarget {
	section: SettingsSection;
	/** CSS selector used to find the target row/card inside `.settings-main`. */
	selector: string;
	promptSubTab?: PromptSubTab;
	toolsSubTab?: ToolsSubTab;
	magpieSubTab?: MagpieSubTab;
	/** Optional label shown in breadcrumb, e.g. sub-tab name or group. */
	groupLabel?: string;
	/** Scroll to nearest containing group when row is inside collapsed/tabbed list. */
	scrollBlock?: ScrollLogicalPosition;
}

export interface SettingSearchEntry {
	id: string;
	title: string;
	section: SettingsSection;
	sectionLabel: string;
	subLabel?: string;
	keywords: string[];
	target: SearchTarget;
}

export interface RankedSearchEntry {
	entry: SettingSearchEntry;
	score: number;
	matchedKeywords: string[];
}

export interface SearchIndexInput {
	promptProfiles: PromptProfile[];
	extraPrompts: ExtraPrompt[];
	tools?: ToolInfo[];
	skills: SkillInfo[];
	mcpServers: McpServerRecord[];
	approvalRules: ApprovalRule[];
	shortcuts?: ShortcutSettings;
	auto?: AutoSettings;
	magpie?: MagpieStatus | null;
}

export function escapeSelector(value: string): string {
	if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(value);
	return value.replace(/(["\\])/g, "\\$1");
}


function tokenize(query: string): string[] {
	return query
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.filter(Boolean);
}

/**
 * Score an entry against space-separated query terms. Every term must match at least one field.
 * Ranks title prefix > title substring > alias/keyword prefix > keyword substring > subLabel.
 */
export function scoreSearchEntry(entry: SettingSearchEntry, rawQuery: string): number | null {
	const terms = tokenize(rawQuery);
	if (terms.length === 0) return null;
	const title = entry.title.toLowerCase();
	const sub = (entry.subLabel ?? "").toLowerCase();
	const kw = entry.keywords.map((k) => k.toLowerCase());
	let score = 0;
	for (const term of terms) {
		let best = -1;
		if (title === term) best = 1100;
		else if (title.startsWith(term)) best = 900;
		else if (title.includes(term)) best = 700;
		kw.forEach((k, ki) => {
			const posBonus = Math.max(0, 60 - ki * 12);
			if (k === term) best = Math.max(best, 860 + posBonus);
			else if (k.startsWith(term)) best = Math.max(best, 640 + posBonus);
			else if (k.includes(term)) best = Math.max(best, 420 + posBonus);
		});
		if (sub && sub.includes(term)) best = Math.max(best, 300);
		if (best < 0) return null;
		score += best;
	}
	return score;
}

export function rankSearchEntries(entries: SettingSearchEntry[], query: string, limit = 40): RankedSearchEntry[] {
	const ranked: RankedSearchEntry[] = [];
	for (const entry of entries) {
		const score = scoreSearchEntry(entry, query);
		if (score !== null) ranked.push({ entry, score, matchedKeywords: matchHighlights(entry, query) });
	}
	ranked.sort((a, b) => b.score - a.score || a.entry.title.length - b.entry.title.length || a.entry.title.localeCompare(b.entry.title, "zh-Hans-CN"));
	return ranked.slice(0, limit);
}

function matchHighlights(entry: SettingSearchEntry, query: string): string[] {
	const q = query.trim().toLowerCase();
	if (!q) return [];
	const out: string[] = [];
	for (const term of q.split(/\s+/)) {
		const hit = entry.keywords.find((k) => k.toLowerCase().includes(term) && k.length <= 28);
		if (hit && !entry.title.toLowerCase().includes(hit.toLowerCase())) out.push(hit);
		if (out.length >= 2) break;
	}
	return out;
}

interface StaticSeed {
	title: string;
	section: SettingsSection;
	selector: string;
	keywords: string[];
	subLabel?: string;
	promptSubTab?: PromptSubTab;
	toolsSubTab?: ToolsSubTab;
	magpieSubTab?: MagpieSubTab;
	scrollBlock?: ScrollLogicalPosition;
}

const SECTION_NAMES: Record<SettingsSection, string> = {
	prompts: "提示词",
	tools: "工具",
	skills: "技能",
	approval: "工具审批",
	mcp: "MCP 服务器",
	plugins: "插件",
	collab: "协作",
	auto: "自动任务",
	security: "安全与密码",
	shortcuts: "快捷键",
	sound: "声音与通知",
	magpie: "模型供应商",
};

function attr(name: string, value: string): string {
	return `[data-${name}="${escapeSelector(value)}"]`;
}

function staticEntries(): SettingSearchEntry[] {
	const seeds: StaticSeed[] = [
		// Prompts - main
		{ title: "系统提示词", section: "prompts", subLabel: "主提示词", promptSubTab: "main", selector: `${attr("prompt-row", "system")}`, keywords: ["system prompt", "人设", "角色", "指令", "身份", "自定义提示词", "系统指令"] },
		{ title: "上下文策略（提示词分区）", section: "prompts", subLabel: "主提示词", promptSubTab: "main", selector: `${attr("prompt-row", "context-strategy")}`, keywords: ["上下文", "context", "压缩开关", "策略"] },
		{ title: "工作目录行", section: "prompts", subLabel: "主提示词", promptSubTab: "main", selector: `${attr("prompt-row", "workspace")}`, keywords: ["工作目录", "workspace", "cwd", "路径"] },
		{ title: "文件展示块（file）", section: "prompts", subLabel: "主提示词", promptSubTab: "main", selector: `${attr("prompt-row", "file-cards")}`, keywords: ["文件卡片", "file card", "预览", "展示块"] },
		{ title: "富媒体展示块", section: "prompts", subLabel: "主提示词", promptSubTab: "main", selector: `${attr("prompt-row", "rich-blocks")}`, keywords: ["mermaid", "echarts", "图表", "svg", "html", "流程图"] },
		{ title: "项目上下文（AGENTS.md / CLAUDE.md）", section: "prompts", subLabel: "主提示词", promptSubTab: "main", selector: `${attr("prompt-row", "project-context")}`, keywords: ["agents.md", "claude.md", "项目规则", "仓库约定"] },
		{ title: "工具准则", section: "prompts", subLabel: "主提示词", promptSubTab: "main", selector: `${attr("prompt-row", "guidelines")}`, keywords: ["工具使用", "编码规范", "命令行", "tool rules"] },
		{ title: "技能段（提示词分区）", section: "prompts", subLabel: "主提示词", promptSubTab: "main", selector: `${attr("prompt-row", "skills")}`, keywords: ["skills", "技能注入"] },
		{ title: "追加段与完整提示词预览", section: "prompts", subLabel: "主提示词", promptSubTab: "main", selector: `${attr("prompt-row", "extra")}`, keywords: ["追加提示词", "完整提示词", "预览", "完整预览"] },
		{ title: "提示词配置（Profile 切换与新建）", section: "prompts", subLabel: "配置管理", promptSubTab: "main", selector: `.prompts-panel .prompt-profile-chips`, keywords: ["profile", "提示词模板", "切换提示词", "内置配置", "克隆", "配置名称"] },
		// Prompts - context
		{ title: "自动压缩上下文（Auto Compact）", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-autoCompact"]`, keywords: ["自动压缩", "autoCompact", "auto compact", "上下文压缩", "触发压缩"] },
		{ title: "模型自主压缩", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-modelCompaction"]`, keywords: ["模型自主压缩", "modelCompaction", "compact 工具", "主动压缩"] },
		{ title: "压缩提醒阈值", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-compactNudgeThreshold"]`, keywords: ["nudge", "提醒阈值", "compactNudgeThreshold", "百分比", "阈值"] },
		{ title: "强制压缩阈值", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-compactThreshold"]`, keywords: ["压缩阈值", "compactThreshold", "兜底阈值", "百分比", "上下文占比"] },
		{ title: "压缩后保留最近消息条数", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-keepRecentMessages"]`, keywords: ["保留消息", "keepRecentMessages", "最近消息", "保留轮数"] },
		{ title: "微压缩（Microcompact）", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-microcompact"]`, keywords: ["microcompact", "微压缩", "旧工具输出清理"] },
		{ title: "保留最近工具结果条数", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-keepRecentToolResults"]`, keywords: ["工具结果保留", "keepRecentToolResults", "tool result"] },
		{ title: "单条工具结果注入上限", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-toolResultMaxChars"]`, keywords: ["工具结果上限", "toolResultMaxChars", "截断", "字符上限"] },
		{ title: "注入项目上下文文件", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-includeContextFiles"]`, keywords: ["上下文文件", "AGENTS.md", "CLAUDE.md", "includeContextFiles", "注入项目"] },
		{ title: "上下文文件总字符上限", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-contextFilesMaxChars"]`, keywords: ["contextFilesMaxChars", "项目上下文大小", "字符上限"] },
		{ title: "注入记忆（Memory）", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-includeMemory"]`, keywords: ["记忆", "memory", "长期记忆", "includeMemory"] },
		{ title: "注入技能清单", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-includeSkills"]`, keywords: ["技能注入", "includeSkills", "skills"] },
		{ title: "压缩摘要指令", section: "prompts", subLabel: "上下文策略", promptSubTab: "context", selector: `[data-anchor="ctx-compactInstructions"]`, keywords: ["compaction instructions", "摘要指令", "compactInstructions", "总结要求"] },
		{ title: "额外提示词（自定义追加内容）", section: "prompts", subLabel: "额外提示词", promptSubTab: "extra", selector: `.extra-prompt-row`, keywords: ["额外提示词", "额外提示", "追加规则", "代码规范提示词", "回答风格"] },
		{ title: "完整提示词预览", section: "prompts", subLabel: "完整预览", promptSubTab: "full", selector: `.settings-full-head`, keywords: ["完整提示词", "最终提示词", "system prompt preview", "预览提示词", "拼装结果"] },

		// Tools
		{ title: "内置工具", section: "tools", subLabel: "内置工具", toolsSubTab: "builtin", selector: `.settings-group`, keywords: ["内置工具", "builtin", "bash", "read", "write", "文件工具", "终端工具"] },
		{ title: "MCP 工具", section: "tools", subLabel: "MCP 工具", toolsSubTab: "mcp", selector: `.settings-group`, keywords: ["mcp 工具", "mcp tools", "外部工具"] },
		{ title: "按需加载工具（Tool Search / 工具延后）", section: "tools", subLabel: "按需加载", toolsSubTab: "deferred", selector: `.settings-group`, keywords: ["按需加载", "deferred", "工具搜索", "tool search", "延后加载", "token 节省", "减少工具 token"] },

		{ title: "添加 MCP 服务器（stdio / HTTP）", section: "mcp", selector: ".mcp-panel .settings-row, .mcp-panel label.field", keywords: ["mcp", "添加服务器", "新增服务器", "mcp 服务器", "stdio", "http", "sse", "command", "命令", "url"] },
		{ title: "已配置的 MCP 服务器列表", section: "mcp", selector: "[data-mcp-id]", keywords: ["mcp", "服务器列表", "启用服务器", "禁用服务器"] },

		// Approval
		{ title: "启用工具审批", section: "approval", selector: `${attr("approval-row", "enabled")}`, keywords: ["批准", "审批开关", "命令审批", "工具审批", "危险命令", "approval", "自动批准", "确认执行"] },

		// Collaboration
		{ title: "子代理自动续跑", section: "collab", selector: `${attr("collab-row", "subagent-auto")}`, keywords: ["子代理续跑", "subagent", "自动继续", "autoContinue", "多代理"] },
		{ title: "跨工作区协作", section: "collab", selector: `${attr("collab-row", "link-cross")}`, keywords: ["跨工作区", "跨项目", "cross workspace", "对话协作", "linkCrossWorkspace"] },
		{ title: "跨工作区收到消息后自动执行", section: "collab", selector: `${attr("collab-row", "link-auto")}`, keywords: ["自动执行", "自动回复", "linkAutoContinue", "跨会话消息"] },
		{ title: "允许对话来信打断正在运行的回合", section: "collab", selector: `${attr("collab-row", "link-interrupt")}`, keywords: ["打断", "插队", "steer", "linkInterrupt", "回合中"] },
		{ title: "把对方正在做的步骤回传给我", section: "collab", selector: `${attr("collab-row", "link-progress")}`, keywords: ["进展", "进度", "progress", "linkProgress", "播报"] },
		{ title: "子代理最大委派深度", section: "collab", selector: `${attr("collab-row", "subagent-depth")}`, keywords: ["委派深度", "最大深度", "子代理嵌套", "subagentMaxDepth", "深度"] },
		{ title: "子代理最大步数", section: "collab", selector: `${attr("collab-row", "subagent-max-steps")}`, keywords: ["步数", "步数上限", "最大步数", "maxSteps", "subagentMaxSteps"] },

		// Auto
		{ title: "起草完章程后自动确认并开始运行", section: "auto", subLabel: "自动确认", selector: `${attr("auto-row", "autoConfirmCharter")}`, keywords: ["自动确认章程", "autoConfirmCharter", "跳过确认", "章程确认"] },
		{ title: "执行结束后自动应用到主工作区", section: "auto", subLabel: "自动应用", selector: `${attr("auto-row", "autoApply")}`, keywords: ["自动应用", "autoApply", "合并回主工作区", "应用变更"] },
		{ title: "自动开始下一条任务", section: "auto", subLabel: "自动推进", selector: `${attr("auto-row", "autoNextTask")}`, keywords: ["自动推进", "下一条任务", "自动继续", "autoNextTask"] },
		{ title: "完成后自动推送 / 提交", section: "auto", subLabel: "自动推送", selector: `${attr("auto-row", "autoPush")}`, keywords: ["自动推送", "自动提交", "autoPush", "push", "git push"] },
		{ title: "应用完成后清理影子工作区", section: "auto", subLabel: "清理工作区", selector: `${attr("auto-row", "cleanupAfterApply")}`, keywords: ["清理工作区", "影子工作区", "cleanup", "worktree 清理", "cleanupAfterApply"] },
		{ title: "规划模型（起草章程）", section: "auto", subLabel: "角色模型", selector: `${attr("auto-row", "model-draft")}`, keywords: ["规划模型", "章程模型", "draft model", "起草模型"] },
		{ title: "执行模型（阶段迭代）", section: "auto", subLabel: "角色模型", selector: `${attr("auto-row", "model-executor")}`, keywords: ["执行模型", "执行器模型", "executor model"] },
		{ title: "审计模型（阶段审计）", section: "auto", subLabel: "角色模型", selector: `${attr("auto-row", "model-auditor")}`, keywords: ["审计模型", "auditor model", "审核模型"] },

		// Sound & notifications
		{ title: "问卷弹窗（待回答问卷的显示方式）", section: "sound", subLabel: "问卷弹窗", selector: `${attr("question-popup-row", "mode")}`, keywords: ["问卷", "提问", "弹窗", "全局弹窗", "审批", "question", "popup", "modal", "inline"] },
		{ title: "启用提示音", section: "sound", subLabel: "提示音", selector: `${attr("sound-row", "master")}`, keywords: ["提示音", "声音开关", "声音", "音效", "sound"] },
		{ title: "提示音音量", section: "sound", subLabel: "提示音", selector: `${attr("sound-row", "volume")}`, keywords: ["音量", "volume", "声音大小", "响度"] },
		{ title: "系统通知权限与测试", section: "sound", subLabel: "系统通知", selector: `[data-notify-event]`, keywords: ["系统通知", "桌面通知", "浏览器通知", "通知权限", "测试通知", "notification"] },

		// Magpie basics
		{ title: "管理全部模型（暴露 / 隐藏模型）", section: "magpie", subLabel: "管理全部模型", magpieSubTab: "models", selector: `.model-row`, keywords: ["管理模型", "模型开关", "隐藏模型", "暴露模型", "enabled models"] },
		{ title: "添加模型 ID（自定义模型）", section: "magpie", subLabel: "管理全部模型", magpieSubTab: "models", selector: `[data-anchor="magpie-add-model"]`, keywords: ["添加模型", "模型 ID", "自定义模型", "model id"] },
		{ title: "ACP 对话模型（按 Agent 配置 Magpie 模型）", section: "magpie", subLabel: "ACP 对话模型", magpieSubTab: "acp-models", selector: `.panel-card`, keywords: ["ACP 模型", "ACP 对话模型", "Magpie 模型下拉", "选择性添加"] },
		{ title: "供应商预设与添加供应商", section: "magpie", subLabel: "供应商", magpieSubTab: "providers", selector: `[data-anchor="magpie-preset"]`, keywords: ["添加供应商", "供应商预设", "provider preset", "openai", "anthropic", "deepseek", "通义", "智谱", "kimi", "siliconflow"] },
		{ title: "供应商 API Key", section: "magpie", subLabel: "供应商", magpieSubTab: "providers", selector: `[data-anchor="magpie-apikey"]`, keywords: ["api key", "密钥", "apikey", "token 密钥", "供应商密钥"] },
		{ title: "自定义供应商（Base URL）", section: "magpie", subLabel: "供应商", magpieSubTab: "providers", selector: `.magpie-form-title`, keywords: ["自定义供应商", "base url", "baseurl", "接口地址", "自定义接口", "ollama", "本地模型"] },
		{ title: "可用模型（当前对话可选模型）", section: "magpie", subLabel: "可用模型", magpieSubTab: "available", selector: `.model-row`, keywords: ["可用模型", "模型列表", "可用模型列表"] },
		{ title: "magpie 网关状态与安装", section: "magpie", subLabel: "状态", magpieSubTab: "status", selector: `.panel-card`, keywords: ["magpie 状态", "网关", "gateway", "安装 magpie", "启动网关", "刷新模型", "同步模型目录"] },
	];

	// Auto numeric budget & timeout fields
	const numericAuto: Array<[string, string, string[]]> = [
		["maxIterationsPerMilestone", "每阶段迭代次数上限", ["阶段迭代", "单阶段轮数", "iteration"]],
		["maxTotalIterations", "总迭代次数上限", ["总迭代", "最大轮数", "总轮数"]],
		["maxTokens", "Token 预算上限", ["token 预算", "token上限", "预算上限", "budget"]],
		["maxWallClockMin", "自动任务总运行时长上限", ["总时长", "运行时长", "时长上限", "wallclock"]],
		["maxAuditsPerMilestone", "每阶段审计未通过上限", ["审计次数", "审计未通过", "not_met", "重试上限"]],
		["iterationTimeoutMin", "单轮执行超时", ["执行超时", "单轮超时", "超时时间"]],
		["draftTimeoutMin", "章程起草超时", ["起草超时", "规划超时"]],
		["auditTimeoutMin", "阶段审计超时", ["审计超时"]],
		["checkTimeoutSec", "单条验收检查超时", ["检查超时", "验收超时"]],
	];
	for (const [key, title, kws] of numericAuto) {
		seeds.push({ title, section: "auto", subLabel: "预算与超时", selector: `${attr("auto-row", key)}`, keywords: [...kws, key] });
	}

	return seeds.map((s) => ({
		id: `${s.section}:${s.selector}:${s.title}`,
		title: s.title,
		section: s.section,
		sectionLabel: SECTION_NAMES[s.section],
		subLabel: s.subLabel,
		keywords: s.keywords,
		target: {
			section: s.section,
			selector: s.selector,
			promptSubTab: s.promptSubTab,
			toolsSubTab: s.toolsSubTab,
			magpieSubTab: s.magpieSubTab,
			groupLabel: s.subLabel,
			scrollBlock: s.scrollBlock,
		},
	}));
}

export function buildSettingsSearchIndex(input: SearchIndexInput): SettingSearchEntry[] {
	const entries = staticEntries();

	// Extra prompts (dynamic user-created entries)
	for (const p of input.extraPrompts) {
		entries.push({
			id: `prompts:extra:${p.id}`,
			title: p.name.trim() || "未命名额外提示词",
			section: "prompts",
			sectionLabel: SECTION_NAMES.prompts,
			subLabel: "额外提示词",
			keywords: ["额外提示词", "追加提示词", p.content.slice(0, 120)],
			target: {
				section: "prompts",
				selector: `[data-extra-prompt-id="${escapeSelector(p.id)}"]`,
				promptSubTab: "extra",
				groupLabel: "额外提示词",
			},
		});
	}

	// Tools (built-in + MCP) — point to specific tool by name
	if (input.tools && input.tools.length > 0) {
		for (const tool of input.tools) {
			const isMcp = tool.source === "mcp";
			entries.push({
				id: `tools:tool:${tool.name}`,
				title: tool.name,
				section: "tools",
				sectionLabel: SECTION_NAMES.tools,
				subLabel: isMcp ? `MCP 工具` : "内置工具",
				keywords: [
					tool.description?.slice(0, 120) ?? "",
					isMcp ? "mcp" : "内置工具",
					tool.name.replace(/^mcp__/, "").replace(/__/g, " "),
					"工具",
				].filter(Boolean),
				target: {
					section: "tools",
					selector: `${attr("tool-name", tool.name)}`,
					toolsSubTab: isMcp ? "mcp" : "builtin",
					groupLabel: isMcp ? "MCP 工具" : "内置工具",
				},
			});
		}
	}

	// Skills
	for (const skill of input.skills) {
		entries.push({
			id: `skills:${skill.name}`,
			title: skill.name,
			section: "skills",
			sectionLabel: SECTION_NAMES.skills,
			subLabel: "技能列表",
			keywords: [skill.description ?? "", "skill", "技能"],
			target: {
				section: "skills",
				selector: `${attr("skill-name", skill.name)}`,
				groupLabel: "技能列表",
			},
		});
	}

	// MCP servers
	for (const server of input.mcpServers) {
		entries.push({
			id: `mcp:${server.id}`,
			title: server.name || server.id,
			section: "mcp",
			sectionLabel: SECTION_NAMES.mcp,
			subLabel: "服务器配置",
			keywords: [server.command ?? "", server.url ?? "", ...(server.args ?? []), "mcp", "服务器"],
			target: {
				section: "mcp",
				selector: `${attr("mcp-id", server.id)}`,
				groupLabel: "服务器配置",
			},
		});
	}

	// Approval rules (current user rules; section filter is cleared on jump so all are rendered)
	for (const rule of input.approvalRules) {
		entries.push({
			id: `approval:${rule.id}`,
			title: rule.label || rule.id,
			section: "approval",
			sectionLabel: SECTION_NAMES.approval,
			subLabel: "审批规则",
			keywords: [rule.pattern, rule.reason ?? "", rule.id, "规则", "正则", "rule"],
			target: {
				section: "approval",
				selector: `${attr("approval-rule-id", rule.id)}`,
				groupLabel: "审批规则",
			},
		});
	}

	// Shortcuts
	for (const action of SHORTCUT_ACTIONS) {
		const id = action.id as "conversation.nextRunning" | "conversation.previousRunning";
		const chord = input.shortcuts?.bindings?.[id] ?? DEFAULT_SHORTCUT_SETTINGS.bindings[id];
		const chordLabel = chord ? shortcutChordTokens(chord).join(" ") : "";
		entries.push({
			id: `shortcuts:${action.id}`,
			title: action.label,
			section: "shortcuts",
			sectionLabel: SECTION_NAMES.shortcuts,
			subLabel: "快捷键绑定",
			keywords: [action.id, action.description, chord ?? "", chordLabel, "热键", "组合键", "绑定"],
			target: {
				section: "shortcuts",
				selector: `${attr("shortcut", action.id)}`,
				groupLabel: "快捷键绑定",
			},
		});
	}

	// Sound / notification per-event settings (rows render in SOUND_EVENT_IDS order: turnEnd, question, approval, error, aborted)
	const soundEventIds = ["turnEnd", "question", "approval", "error", "aborted"];
	const eventDefs: Array<[number, string, string]> = [
		[0, "对话/任务完成", "完成 结束 任务完成 done"],
		[1, "提问与待处理提醒", "提问 问题 等待回答 question"],
		[2, "工具审批提醒", "审批 批准 approval"],
		[3, "错误提醒", "报错 失败 error"],
		[4, "中止提醒", "中止 停止 取消 abort"],
	];
	for (const [idx, label, kws] of eventDefs) {
		const kw = kws.split(" ");
		entries.push({
			id: `sound:s:${soundEventIds[idx]}`,
			title: `${label}提示音`,
			section: "sound",
			sectionLabel: SECTION_NAMES.sound,
			subLabel: "提示音预设",
			keywords: [...kw, "提示音", "音效", "sound"],
			target: { section: "sound", selector: `${attr("sound-event", soundEventIds[idx])}`, groupLabel: "提示音预设" },
		});
		entries.push({
			id: `sound:n:${soundEventIds[idx]}`,
			title: `${label}系统通知`,
			section: "sound",
			sectionLabel: SECTION_NAMES.sound,
			subLabel: "系统通知开关",
			keywords: [...kw, "系统通知", "推送通知", "通知开关"],
			target: { section: "sound", selector: `${attr("notify-event", soundEventIds[idx])}`, groupLabel: "系统通知开关" },
		});
	}

	// Magpie models from magpie status
	if (input.magpie?.models?.length) {
		for (const m of input.magpie.models as MagpieModel[]) {
			entries.push({
				id: `magpie:model:${m.id}`,
				title: m.name || m.id,
				section: "magpie",
				sectionLabel: SECTION_NAMES.magpie,
				subLabel: "可用模型",
				keywords: [m.id, "模型", "model", "上下文长度"],
				target: {
					section: "magpie",
					selector: `${attr("magpie-model", m.id)}`,
					magpieSubTab: "available",
					groupLabel: "可用模型",
				},
			});
		}
	}

	return entries;
}
