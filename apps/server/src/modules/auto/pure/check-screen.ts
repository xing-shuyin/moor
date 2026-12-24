/**
 * Host guard rails for check commands written by the planner / amended by the verifier.
 * Kept in `pure/` so charter validation (draft, human edit, confirm) can reject commands that the
 * check runner would always deny — preventing wasted iterations and bogus "no improvement" pauses.
 * Not a security sandbox.
 */

export interface CheckDenyRule {
	pattern: RegExp;
	reason: string;
}

export const CHECK_DENY_RULES: readonly CheckDenyRule[] = [
	{ pattern: /\b(npm|pnpm|yarn)\s+(install|i|add|ci|uninstall|remove|update|upgrade|link)\b/i, reason: "检查命令不允许安装/更新依赖" },
	{ pattern: /\b(pip|pip3|python\s+-m\s+pip|uv\s+pip)\s+install\b/i, reason: "检查命令不允许安装依赖" },
	{ pattern: /\b(curl|wget|Invoke-WebRequest|Invoke-RestMethod|iwr)\b/i, reason: "检查命令不允许联网下载" },
	{ pattern: /\bgit\s+push\b/i, reason: "检查命令不允许 push" },
	{ pattern: /\bgit\s+(reset\s+--hard|clean\s+-[a-z]*f|filter-branch)\b/i, reason: "检查命令不允许破坏性的 git 操作" },
	{ pattern: /\brm\s+-[a-zA-Z]*[rf]/i, reason: "检查命令不允许递归/强制删除" },
	{ pattern: /\b(rmdir\s+\/s|del\s+\/[a-z]*[sqf]|-Recurse\b)/i, reason: "检查命令不允许递归删除" },
	{ pattern: /\b(mkfs(\.[a-z0-9]+)?|diskpart|fdisk|shutdown|reboot|halt|poweroff)\b/i, reason: "检查命令包含危险的系统操作" },
	// Only the OS disk-format command at a command boundary; `npm run format:check` / prettier scripts are safe.
	{
		pattern:
			/(?:^|[;&|(]+\s*|\n\s*)\s*["']?(?:(?:cmd(?:\.exe)?|powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+(?:\/c|-command|-c)\s+["']?)?format(?:\.com)?\s+(?:[a-z]:|\/|volume\b|\d+\b)/i,
		reason: "检查命令包含危险的系统操作",
	},
	{ pattern: /\b(sudo|doas)\b/i, reason: "检查命令不允许提权" },
	{ pattern: /\bchmod\s+(-R\s+)?777\b/i, reason: "检查命令不允许 chmod 777" },
	{ pattern: /\bdd\s+if=/i, reason: "检查命令不允许 dd 原始写入" },
	{ pattern: />\s*\/dev\/(sd|nvme|hd|mmcblk)/i, reason: "检查命令不允许写磁盘设备" },
];

export function screenCheckCommand(command: string): { allowed: true } | { allowed: false; reason: string } {
	// Bare `--changed` (vitest/jest) only looks at the dirty working tree; the host commits the shadow
	// workspace BEFORE running checks, so such a check is structurally 0 tests on a clean tree.
	if (/\b(?:vitest|jest)\b[^\n;&|]*\s--changed(?![=\w-])/i.test(command)) {
		return {
			allowed: false,
			reason: "检查在已提交的干净树上运行，裸 --changed 必然 0 用例；请改用全量/指定测试文件，或 --changed=<基线提交>",
		};
	}
	for (const rule of CHECK_DENY_RULES) {
		if (rule.pattern.test(command)) return { allowed: false, reason: rule.reason };
	}
	return { allowed: true };
}
