import type { ApprovalRule, ExtraPrompt, McpServerRecord, ToolInfo } from "@app/protocol";

/** True when `pattern` compiles as a regular expression (approval rules are matched case-insensitively). */
export function isValidRegex(pattern: string): boolean {
	try {
		new RegExp(pattern, "i");
		return true;
	} catch {
		return false;
	}
}

export function newApprovalRule(): ApprovalRule {
	return {
		id: `rule_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
		label: "自定义规则",
		pattern: "",
		reason: "匹配自定义审批规则",
		enabled: true,
	};
}

/** Rough token estimate: CJK characters ≈ 1 token each, everything else ≈ 4 chars per token. */
export function estimateTokens(text: string): number {
	if (!text) return 0;
	let cjk = 0;
	let other = 0;
	for (const ch of text) {
		const code = ch.codePointAt(0) ?? 0;
		if (code >= 0x2e80) cjk++;
		else other++;
	}
	return cjk + Math.ceil(other / 4);
}

/** Estimated tokens for a tool definition (name + description + JSON schema), whose size is mostly ASCII. */
export function toolTokens(tool: Pick<ToolInfo, "chars">): number {
	return Math.ceil(tool.chars / 4);
}

export function formatNumber(n: number): string {
	return Math.max(0, Math.round(n)).toLocaleString("en-US");
}

export function stripFrontmatter(raw: string): string {
	return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

export function newPrompt(): ExtraPrompt {
	return { id: `prm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`, name: "", content: "", enabled: true };
}

export function newMcpServer(): McpServerRecord {
	return {
		id: `mcp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
		name: "",
		enabled: true,
		transport: "stdio",
		command: "",
		args: "",
		env: "",
		url: "",
	};
}

/** Short label for a tool's capability badges (read-only vs mutating). */
export function toolAccessLabel(tool: Pick<ToolInfo, "capabilities" | "readOnly">): string {
	const caps = tool.capabilities;
	if (caps.includes("exec")) return "执行命令";
	if (caps.includes("spawn")) return "子进程";
	if (caps.includes("fs:write")) return "写入文件";
	if (caps.includes("net")) return "网络";
	if (tool.readOnly) return "只读";
	if (caps.length === 0) return "外部";
	return "有副作用";
}

export type SaveState = "loading" | "saved" | "dirty" | "saving" | "error";

export const SAVE_LABELS: Record<SaveState, string> = {
	loading: "读取中",
	saved: "已保存",
	dirty: "未保存",
	saving: "保存中…",
	error: "保存失败",
};
