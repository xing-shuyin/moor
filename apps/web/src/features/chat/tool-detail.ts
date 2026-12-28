/** Pure helpers for the tool/thinking detail cards (no React/DOM dependencies). */

export interface ToolLikeCall {
	readonly name: string;
	readonly args?: Record<string, unknown> | undefined;
}

export type DiffLineKind = "same" | "add" | "del" | "hunk" | "meta";

export interface DiffLine {
	readonly kind: DiffLineKind;
	readonly text: string;
}

const COMMAND_TOOLS = new Set(["bash", "shell", "exec", "terminal"]);
const PREVIEWABLE_TOOLS = new Set(["read", "write", "edit", "patch", "apply_patch", "view_image"]);
const MAX_DIFF_LINES = 500;
const MAX_DIFF_CELLS = 160_000;

/** Extract a shell command from command-style tool calls (`bash`, `bg_task` start, ...). */
export function commandOfToolCall(call: ToolLikeCall): string | null {
	const args = call.args;
	if (!args) return null;
	const command = typeof args.command === "string" ? args.command.trim() : "";
	if (!command) return null;
	if (COMMAND_TOOLS.has(call.name)) return command;
	if (call.name === "bg_task" && args.action === "start") return command;
	return null;
}

/** Workspace file path a tool call refers to that can be opened in the right preview panel. */
export function previewableToolPath(call: ToolLikeCall): string | null {
	if (!PREVIEWABLE_TOOLS.has(call.name)) return null;
	const path = typeof call.args?.path === "string" ? call.args.path.trim() : "";
	return path || null;
}

/**
 * ACP task id for `acp_start` / `acp_wait` calls, so their detail card can jump to the ACP conversation.
 * `acp_wait` carries it in args; `acp_start` only returns it in the tool result (`{ task: { id } }`).
 */
export function acpTaskIdOfToolCall(call: ToolLikeCall, resultText?: string): string | null {
	const base = call.name.includes("__") ? call.name.slice(call.name.lastIndexOf("__") + 2) : call.name;
	if (base !== "acp_start" && base !== "acp_wait" && base !== "acp_chat") return null;
	if (base === "acp_chat" && call.args?.action !== "start") return null;
	const argId = call.args?.taskId;
	if (typeof argId === "string" && argId.trim()) return argId.trim();
	if (!resultText) return null;
	try {
		const parsed = JSON.parse(resultText) as { task?: { id?: unknown } } | null;
		const id = parsed?.task?.id;
		if (typeof id === "string" && id.trim()) return id.trim();
	} catch {
		// Fall through to the loose match below for truncated/non-JSON output.
	}
	const match = resultText.match(/"id"\s*:\s*"(task_[^"]+)/);
	return match?.[1] ?? null;
}

/** Non-empty file content for `write` calls, or null for other tools. */
export function writeContentOfToolCall(call: ToolLikeCall): string | null {
	if (call.name !== "write") return null;
	return typeof call.args?.content === "string" ? call.args.content : null;
}

/** JavaScript source of a `codemode` call, or null for other tools. */
export function codemodeCodeOfToolCall(call: ToolLikeCall): string | null {
	if (call.name !== "codemode") return null;
	return typeof call.args?.code === "string" ? call.args.code : null;
}

/** Old/new source snippets of an `edit` call, when both are present. */
export function editTextsOfToolCall(call: ToolLikeCall): { oldText: string; newText: string } | null {
	if (call.name !== "edit") return null;
	const oldText = call.args?.oldText;
	const newText = call.args?.newText;
	if (typeof oldText !== "string" || typeof newText !== "string") return null;
	return { oldText, newText };
}

/** Compact extra context labels (cwd / timeout / background task name...) shown under a command block. */
export function toolArgChips(call: ToolLikeCall): string[] {
	const args = call.args;
	if (!args) return [];
	const chips: string[] = [];
	if (call.name === "bg_task" && typeof args.action === "string" && args.action.trim()) chips.push(`action: ${args.action.trim()}`);
	if (typeof args.name === "string" && args.name.trim()) chips.push(`name: ${args.name.trim()}`);
	if (typeof args.cwd === "string" && args.cwd.trim()) chips.push(`cwd: ${args.cwd.trim()}`);
	if (typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)) chips.push(`timeout: ${args.timeoutMs}ms`);
	if (typeof args.offset === "number" && Number.isFinite(args.offset)) chips.push(`offset: ${args.offset}`);
	if (typeof args.limit === "number" && Number.isFinite(args.limit)) chips.push(`limit: ${args.limit}`);
	return chips;
}

function splitLines(text: string): string[] {
	if (text === "") return [];
	const normalized = text.replace(/\r\n/g, "\n");
	const lines = normalized.split("\n");
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

/**
 * Line-level diff (LCS) between two snippets. Very large snippets fall back to a plain
 * "all removed, then all added" block so the UI never blocks on a huge DP table.
 */
export function diffLines(oldText: string, newText: string): DiffLine[] {
	const a = splitLines(oldText);
	const b = splitLines(newText);
	if (a.length === 0 && b.length === 0) return [];
	if (a.length > MAX_DIFF_LINES || b.length > MAX_DIFF_LINES || a.length * b.length > MAX_DIFF_CELLS) {
		return [...a.map((text): DiffLine => ({ kind: "del", text })), ...b.map((text): DiffLine => ({ kind: "add", text }))];
	}
	const rows = a.length;
	const cols = b.length;
	// dp[i][j] = LCS length of a[i..] and b[j..]
	const dp: Uint32Array[] = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1));
	for (let i = rows - 1; i >= 0; i--) {
		for (let j = cols - 1; j >= 0; j--) {
			dp[i]![j] = a[i] === b[j] ? dp[i + 1]![j + 1]! + 1 : Math.max(dp[i + 1]![j]!, dp[i]![j + 1]!);
		}
	}
	const out: DiffLine[] = [];
	let i = 0;
	let j = 0;
	while (i < rows && j < cols) {
		if (a[i] === b[j]) {
			out.push({ kind: "same", text: a[i]! });
			i++;
			j++;
		} else if (dp[i + 1]![j]! >= dp[i]![j + 1]!) {
			out.push({ kind: "del", text: a[i]! });
			i++;
		} else {
			out.push({ kind: "add", text: b[j]! });
			j++;
		}
	}
	while (i < rows) out.push({ kind: "del", text: a[i++]! });
	while (j < cols) out.push({ kind: "add", text: b[j++]! });
	return out;
}
