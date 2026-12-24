import { resolve } from "node:path";
import type { AutoRole } from "@app/protocol";

/** Deterministic permission policy for unattended ACP sessions used by auto mode. */

export interface AcpPermissionDecision {
	allow: boolean;
	reason: string;
}

interface ToolCallShape {
	title?: string;
	kind?: string;
	rawInput?: unknown;
	locations?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function text(value: unknown): string {
	return typeof value === "string" ? value.trim() : "";
}

function comparePath(path: string): string {
	const resolved = resolve(path);
	return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

export function isInsideRoot(root: string, candidate: string): boolean {
	const base = comparePath(root);
	const target = comparePath(resolve(root, candidate));
	if (target === base) return true;
	const sep = process.platform === "win32" ? "\\" : "/";
	return target.startsWith(base.endsWith(sep) ? base : `${base}${sep}`);
}

const PATH_FIELDS = [
	"file_path",
	"filePath",
	"path",
	"target_file",
	"notebook_path",
	"directory",
	"dir",
	"cwd",
	"old_path",
	"new_path",
	"source",
	"destination",
	"target",
	"filename",
	"fileName",
] as const;

function collectPathCandidates(toolCall: ToolCallShape): string[] {
	const out: string[] = [];
	const add = (value: unknown) => {
		const item = text(value);
		if (item && item.length <= 1000) out.push(item);
	};
	if (isRecord(toolCall.rawInput)) {
		for (const field of PATH_FIELDS) add(toolCall.rawInput[field]);
	}
	if (Array.isArray(toolCall.locations)) {
		for (const location of toolCall.locations) {
			if (isRecord(location)) add(location.path);
			else add(location);
		}
	}
	return out;
}

function extractCommand(rawInput: unknown): string | null {
	if (typeof rawInput === "string") return rawInput;
	if (!isRecord(rawInput)) return null;
	const field = rawInput.command ?? rawInput.cmd ?? rawInput.script ?? rawInput.commandLine ?? rawInput.command_line;
	if (typeof field === "string") return field;
	if (Array.isArray(field)) {
		const parts = field.filter((item): item is string => typeof item === "string");
		return parts.length > 0 ? parts.join(" ") : null;
	}
	if (Array.isArray(rawInput.commands)) {
		const parts = rawInput.commands.filter((item): item is string => typeof item === "string");
		return parts.length > 0 ? parts.join("\n") : null;
	}
	return null;
}

const DANGEROUS_COMMANDS: ReadonlyArray<readonly [RegExp, string]> = [
	[/\brm\s+-[a-z]*(?:rf|fr)[a-z]*\s+(?:--no-preserve-root\s+)?(?:\/|~(?:[\\/]|$)|[a-z]:[\\/]?(?:\s|$))/i, "递归删除根目录或用户目录"],
	[/\b(?:del|erase|rd|rmdir)\s+\/s\b/i, "Windows 递归删除"],
	[/\bformat\s+[a-z]:/i, "格式化磁盘"],
	[/\b(?:shutdown|reboot|poweroff|halt)\b/i, "系统电源操作"],
	[/\bmkfs(?:\.[a-z0-9]+)?\b/i, "格式化文件系统"],
	[/\bdiskpart\b/i, "磁盘分区工具"],
	[/\breg(?:\.exe)?\s+delete\b/i, "删除注册表项"],
	[/\bgit\s+push\b/i, "不允许自动任务 git push"],
	[/\bgit\s+remote\s+(?:add|set-url|remove|rename)\b/i, "不允许修改 git remote"],
	[/\bgit\s+config\s+--global\b/i, "不允许修改全局 git 配置"],
	[/\b(?:curl|wget|invoke-webrequest|iwr|invoke-restmethod|irm)\b/i, "不允许网络下载/上传命令"],
	[/\b(?:ssh|scp|sftp|nc|ncat|netcat)\b/i, "不允许远程连接命令"],
	[/\b(?:npm|pnpm|yarn)\s+publish\b/i, "不允许发布包"],
	[/\b(?:npm|pnpm)\s+(?:login|adduser|token)\b/i, "不允许包管理器凭据操作"],
];

const WINDOWS_ABS_PATH = /(?:[A-Za-z]:[\\/][^\s"'`;&|)]*|\\\\(?:\?\\\\)?[^\s"'`;&|)]+)/g;

/** Screen a shell command the executor wants to run inside the disposable shadow root. */
export function assessAcpCommand(root: string, command: string): AcpPermissionDecision {
	const cmd = command.trim();
	if (!cmd) return { allow: false, reason: "命令为空，无法检查" };
	for (const [pattern, reason] of DANGEROUS_COMMANDS) {
		if (pattern.test(cmd)) return { allow: false, reason: `${reason}（${pattern.source.slice(0, 40)}…）` };
	}
	if (/(^|[;&|(]\s*)(?:cd|pushd|set-location|sl)\s+(?:\/|~|[a-z]:|[^\s;&|)]*\.\.(?:[\\/]|$|\s))/i.test(cmd)) {
		return { allow: false, reason: "不允许切换出工作目录" };
	}
	if (/(^|[\s"'=:(])\.\.[\\/]|(^|[\s"'=:(])\.\.(?=$|[\s"'&|;)])/.test(cmd)) {
		return { allow: false, reason: "命令引用了工作目录之外的相对路径（..）" };
	}
	if (/(^|[\s"'=:(])~(?:[\\/]|$)|[$%]\{?(?:HOME|USERPROFILE|APPDATA|LOCALAPPDATA|TEMP|TMP)\b|%(?:USERPROFILE|APPDATA|TEMP|TMP)%/i.test(cmd)) {
		return { allow: false, reason: "命令引用了用户目录/环境路径" };
	}
	for (const match of cmd.matchAll(WINDOWS_ABS_PATH)) {
		const token = match[0].replace(/[),.;]+$/, "");
		if (!isInsideRoot(root, token)) return { allow: false, reason: `命令引用了工作目录之外的路径：${token}` };
	}
	// POSIX-style absolute paths (e.g. /etc, /home) outside the shadow root on any platform.
	for (const match of cmd.matchAll(/(?:^|[\s"'=:(])(\/[A-Za-z0-9._-]+(?:\/[^\s"'`;&|)]*)?)/g)) {
		const token = match[1]!;
		if (token === "/dev/null") continue;
		if (!isInsideRoot(root, token)) return { allow: false, reason: `命令引用了工作目录之外的路径：${token}` };
	}
	return { allow: true, reason: "命令在工作目录内且未命中危险模式" };
}

const READ_KINDS = new Set(["read", "search", "think", "inspect", "list"]);
const WRITE_KINDS = new Set(["edit", "delete", "move", "create", "write"]);
const EXECUTE_KINDS = new Set(["execute", "bash", "shell", "command", "run"]);

function looksReadOnlyTitle(title: string): boolean {
	if (!title) return false;
	if (/(write|edit|delete|remove|move|copy|create|mkdir|bash|shell|exec|command|run|写入|修改|删除|运行|执行)/i.test(title)) return false;
	return /(read|list|search|grep|glob|find|view|cat|inspect|查看|读取|搜索|列出)/i.test(title);
}

/**
 * Assess one ACP permission request:
 * - draft / auditor / system: read-only tools only (write/execute/fetch denied), inside root only.
 * - executor: file tools inside the shadow root + screened shell commands inside the root; everything else denied.
 */
export function assessAcpPermission(role: AutoRole, root: string, rawToolCall: unknown, fallbackTitle?: unknown): AcpPermissionDecision {
	const toolCall: ToolCallShape = isRecord(rawToolCall) ? rawToolCall : {};
	const title = text(toolCall.title) || text(fallbackTitle);
	const kind = text(toolCall.kind).toLowerCase();
	const paths = collectPathCandidates(toolCall);
	for (const path of paths) {
		if (!isInsideRoot(root, path)) return { allow: false, reason: `路径在工作目录之外：${path}` };
	}

	if (role !== "executor") {
		if (kind) {
			if (!READ_KINDS.has(kind)) return { allow: false, reason: `只读角色不允许 ${kind} 工具` };
			return { allow: true, reason: `只读角色允许 ${kind}（位于工作目录内）` };
		}
		if (looksReadOnlyTitle(title)) return { allow: true, reason: "只读角色按标题判定为只读工具" };
		return { allow: false, reason: `只读角色无法确认工具是否只读${title ? `：${title}` : ""}` };
	}

	// executor
	if (READ_KINDS.has(kind) || WRITE_KINDS.has(kind)) {
		if (isRecord(toolCall.rawInput) && ("command" in toolCall.rawInput || "cmd" in toolCall.rawInput || "script" in toolCall.rawInput)) {
			const command = extractCommand(toolCall.rawInput);
			if (command) return assessAcpCommand(root, command);
		}
		return { allow: true, reason: `${kind} 工具位于影子工作目录内` };
	}
	if (EXECUTE_KINDS.has(kind) || (!kind && /(bash|shell|command|terminal|exec|运行|命令)/i.test(title))) {
		const command = extractCommand(toolCall.rawInput);
		if (!command) return { allow: false, reason: "执行类工具缺少可检查的命令内容" };
		return assessAcpCommand(root, command);
	}
	if (kind === "fetch" || kind === "web" || kind === "network") {
		return { allow: false, reason: "不允许自动执行者访问网络工具" };
	}
	if (!kind) return { allow: false, reason: `无法判定工具类型${title ? `：${title}` : ""}` };
	return { allow: false, reason: `执行角色不允许 ${kind} 工具` };
}

export function pickAcpPermissionOption(
	options: readonly { optionId?: unknown; kind?: unknown; name?: unknown }[],
	allow: boolean,
): string | null {
	const prefs = allow ? ["allow_once", "allow_always"] : ["reject_once", "reject_always"];
	const prefix = allow ? "allow" : "reject";
	for (const kind of prefs) {
		const exact = options.find((option) => text(option.kind) === kind && text(option.optionId));
		if (exact) return text(exact.optionId);
	}
	const prefixed = options.find((option) => text(option.kind).startsWith(prefix) && text(option.optionId));
	return prefixed ? text(prefixed.optionId) : null;
}
