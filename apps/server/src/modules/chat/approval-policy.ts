import type { ApprovalRule } from "@app/protocol";

/**
 * Approval policy: which shell commands need explicit user approval before running.
 * Rules are user-configurable in Settings → 工具审批 (regular expressions matched against the shell command
 * of `bash` and `bg_task` start); the built-in list below is the default rule set. Pure functions so the
 * main conversation (interactive approval card) and subagents (risky commands are denied) share one source.
 */
export interface RiskAssessment {
	readonly tool: string;
	readonly command: string;
	readonly reason: string;
	readonly reasonCode?: string;
	/** Id of the matching approval rule (when it comes from a configured rule). */
	readonly ruleId?: string;
}

export const DEFAULT_APPROVAL_RULES: readonly ApprovalRule[] = [
	{
		id: "builtin-rm",
		label: "强制/递归删除文件",
		pattern: String.raw`\brm\s+(-[a-zA-Z]*[rf][a-zA-Z]*)(\s+|$)`,
		reasonCode: "rm",
		reason: "递归/强制删除文件（rm -r / -rf）",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-rmdir",
		label: "递归删除目录",
		pattern: String.raw`\b(rmdir|rd)\s+\/s\b`,
		reasonCode: "rmdir",
		reason: "递归删除目录（rmdir /s）",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-del",
		label: "强制/递归删除文件（Windows）",
		pattern: String.raw`\bdel\s+\/[a-z]*[sqf]`,
		reasonCode: "del",
		reason: "强制/递归删除文件（del /s /q /f）",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-format",
		label: "格式化 / 磁盘分区",
		pattern: String.raw`\b(format|mkfs(\.[a-z0-9]+)?|fdisk|diskpart)\b`,
		reasonCode: "format",
		reason: "格式化或磁盘分区命令",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-dd",
		label: "dd 原始写入",
		pattern: String.raw`\bdd\s+if=`,
		reasonCode: "dd",
		reason: "dd 原始写入",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-shred",
		label: "擦除文件（shred）",
		pattern: String.raw`\bshred\b`,
		reasonCode: "shred",
		reason: "不可恢复地擦除文件（shred）",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-git-push-force",
		label: "强制推送 git push --force",
		pattern: String.raw`\bgit\s+push\b[^\n]*(--force\b|--force-with-lease\b|\s-f(\s|$))`,
		reasonCode: "git_push_force",
		reason: "强制推送 git push --force",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-git-destructive",
		label: "可能丢失改动的 git 操作",
		pattern: String.raw`\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|branch\s+-D\b|checkout\s+--\s|restore\s+)`,
		reasonCode: "git_destructive",
		reason: "可能丢失本地改动的 git 操作（reset --hard / clean -f / branch -D / checkout -- / restore）",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-shutdown",
		label: "关机 / 重启系统",
		pattern: String.raw`\b(shutdown|reboot|halt|poweroff)\b`,
		reasonCode: "shutdown",
		reason: "关机或重启系统",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-sudo",
		label: "提权命令",
		pattern: String.raw`\b(sudo|doas)\b`,
		reasonCode: "sudo",
		reason: "提权命令（sudo / doas）",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-curl-pipe",
		label: "下载脚本直接交给 shell",
		pattern: String.raw`\b(curl|wget)\b[^\n|]*\|\s*(sudo\s+)?(sh|bash|zsh|pwsh|powershell)\b`,
		reasonCode: "curl_pipe",
		reason: "把网络下载的脚本直接交给 shell 执行",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-chmod-recursive",
		label: "递归修改权限 / 属主",
		pattern: String.raw`\b(chmod|chown)\s+-R\b`,
		reasonCode: "chmod_recursive",
		reason: "递归修改文件权限或属主（chmod/chown -R）",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-killall",
		label: "批量结束进程",
		pattern: String.raw`\bkillall\b|\bpkill\b|\bkill\s+(-9\s+|-KILL\s+)?-1\b`,
		reasonCode: "killall",
		reason: "批量结束进程",
		enabled: true,
		builtin: true,
	},
	{
		id: "builtin-raw-disk",
		label: "直接写入磁盘设备",
		pattern: String.raw`>\s*\/dev\/(sd|nvme|hd|mmcblk)`,
		reasonCode: "raw_disk",
		reason: "直接写入磁盘设备",
		enabled: true,
		builtin: true,
	},
];

/** Effective rule list: stored custom list when present, otherwise a fresh copy of the built-ins. */
export function resolveApprovalRules(rules?: readonly ApprovalRule[] | null): ApprovalRule[] {
	if (rules) return rules.map((rule) => ({ ...rule }));
	return DEFAULT_APPROVAL_RULES.map((rule) => ({ ...rule }));
}

export function isValidApprovalPattern(pattern: string): boolean {
	try {
		new RegExp(pattern, "i");
		return true;
	} catch {
		return false;
	}
}

/**
 * Returns the risk assessment when the tool call needs user approval, otherwise null.
 * Rules are evaluated in order with case-insensitive regular expressions; disabled rules are skipped.
 */
export function assessToolCall(
	toolName: string,
	args: Record<string, unknown>,
	rules?: readonly ApprovalRule[] | null,
): RiskAssessment | null {
	let command = "";
	if (toolName === "bash") {
		command = typeof args.command === "string" ? args.command : "";
	} else if (toolName === "bg_task") {
		if (args.action !== "start") return null;
		command = typeof args.command === "string" ? args.command : "";
	} else {
		return null;
	}
	if (!command.trim()) return null;
	for (const rule of resolveApprovalRules(rules)) {
		if (rule.enabled === false) continue;
		const pattern = rule.pattern.trim();
		if (!pattern) continue;
		let re: RegExp;
		try {
			re = new RegExp(pattern, "i");
		} catch {
			continue;
		}
		if (re.test(command)) {
			return {
				tool: toolName,
				command: command.trim(),
				reason: rule.reason?.trim() || rule.label?.trim() || "匹配审批规则",
				...(rule.reasonCode ? { reasonCode: rule.reasonCode } : {}),
				ruleId: rule.id,
			};
		}
	}
	return null;
}
