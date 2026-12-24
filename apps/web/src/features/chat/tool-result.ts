/** Pure result-detection helpers for tool detail cards (no React/DOM dependencies). */

import type { DiffLine, ToolLikeCall } from "./tool-detail";

export interface GrepGroup {
	readonly path: string;
	readonly matches: readonly { readonly line: number; readonly text: string }[];
}

export interface LineWindow<T> {
	readonly lines: T[];
	readonly omittedBefore: number;
	readonly omittedAfter: number;
}

export type OutputMode = "head" | "full" | "tail";

export type ResultView =
	| { readonly kind: "text"; readonly text: string }
	| { readonly kind: "terminal"; readonly text: string }
	| { readonly kind: "diff"; readonly lines: DiffLine[] }
	| { readonly kind: "json"; readonly pretty: string }
	| { readonly kind: "table"; readonly columns: string[]; readonly rows: string[][] }
	| { readonly kind: "grep"; readonly groups: GrepGroup[]; readonly notes: string[] }
	| { readonly kind: "files"; readonly paths: string[]; readonly notes: string[] }
	| { readonly kind: "code"; readonly lines: string[]; readonly startLine: number; readonly language: string | null };

/** Split text into display lines (CRLF normalized, a single trailing newline ignored). */
export function splitDisplayLines(text: string): string[] {
	if (text === "") return [];
	const normalized = text.replace(/\r\n/g, "\n");
	const lines = normalized.split("\n");
	if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
	return lines;
}

/** Slice a line list to the first / last `max` lines, reporting how many lines were omitted. */
export function windowLines<T>(lines: readonly T[], mode: OutputMode, max: number): LineWindow<T> {
	if (mode === "full" || lines.length <= max) return { lines: [...lines], omittedBefore: 0, omittedAfter: 0 };
	if (mode === "tail") {
		const omittedBefore = lines.length - max;
		return { lines: lines.slice(omittedBefore), omittedBefore, omittedAfter: 0 };
	}
	const omittedAfter = lines.length - max;
	return { lines: lines.slice(0, max), omittedBefore: 0, omittedAfter };
}

/** True for unified diffs (`git diff`, patch output): has hunk headers + +/- lines, or a `diff --git` header. */
export function looksLikeUnifiedDiff(text: string): boolean {
	const lines = text.replace(/\r\n/g, "\n").split("\n");
	if (lines.some((line) => line.startsWith("diff --git "))) return true;
	const hasHunk = lines.some((line) => line.startsWith("@@"));
	const hasChange = lines.some(
		(line) => (line.startsWith("+") && !line.startsWith("+++")) || (line.startsWith("-") && !line.startsWith("---")),
	);
	return hasHunk && hasChange;
}

/** Parse a unified diff into display lines (prefixes stripped; hunk headers and file metadata kept as-is). */
export function parseUnifiedDiff(text: string): DiffLine[] {
	return splitDisplayLines(text).map((line): DiffLine => {
		if (
			line.startsWith("diff --git ") ||
			line.startsWith("index ") ||
			line.startsWith("--- ") ||
			line.startsWith("+++ ") ||
			line.startsWith("new file mode") ||
			line.startsWith("deleted file mode") ||
			line.startsWith("old mode") ||
			line.startsWith("new mode") ||
			line.startsWith("similarity index") ||
			line.startsWith("rename from") ||
			line.startsWith("rename to") ||
			line.startsWith("\\")
		) {
			return { kind: "meta", text: line };
		}
		if (line.startsWith("@@")) return { kind: "hunk", text: line };
		if (line.startsWith("+")) return { kind: "add", text: line.slice(1) };
		if (line.startsWith("-")) return { kind: "del", text: line.slice(1) };
		if (line.startsWith(" ")) return { kind: "same", text: line.slice(1) };
		return { kind: "same", text: line };
	});
}

/** Parse `grep` output (`path:line: snippet` lines + optional `[notice]` footer lines); null when not structured. */
export function parseGrepOutput(text: string): { groups: GrepGroup[]; notes: string[] } | null {
	const grouped = new Map<string, { line: number; text: string }[]>();
	const notes: string[] = [];
	let matched = 0;
	for (const line of splitDisplayLines(text)) {
		if (!line.trim()) continue;
		const match = /^(.+?):(\d+): ?(.*)$/.exec(line);
		if (match) {
			const path = match[1]!;
			const lineNo = Number(match[2]);
			const snippet = match[3] ?? "";
			let list = grouped.get(path);
			if (!list) {
				list = [];
				grouped.set(path, list);
			}
			list.push({ line: lineNo, text: snippet });
			matched++;
			continue;
		}
		const note = /^\[(.*)\]$/.exec(line.trim());
		if (note) notes.push(note[1]!);
	}
	if (matched === 0) return null;
	return { groups: [...grouped.entries()].map(([path, matches]) => ({ path, matches })), notes };
}

/** Parse `find` output (one path per line + optional `[notice]` footer lines); null for "No files matched". */
export function parseFileList(text: string): { paths: string[]; notes: string[] } | null {
	const paths: string[] = [];
	const notes: string[] = [];
	for (const line of splitDisplayLines(text)) {
		if (!line.trim()) continue;
		const note = /^\[(.*)\]$/.exec(line.trim());
		if (note) {
			notes.push(note[1]!);
			continue;
		}
		if (/^No files matched\b/.test(line.trim())) return null;
		paths.push(line);
	}
	if (paths.length === 0) return null;
	return { paths, notes };
}

function formatCell(value: unknown): string {
	if (value === null || value === undefined) return "";
	if (typeof value === "string") return value.replace(/\r?\n/g, " ↵ ");
	if (typeof value === "number" || typeof value === "boolean") return String(value);
	if (typeof value === "bigint") return value.toString();
	try {
		return JSON.stringify(value) ?? "";
	} catch {
		return String(value);
	}
}

/** Render an array of flat-ish JSON objects as a table; null when the value is not suitable. */
export function tableFromJson(value: unknown): { columns: string[]; rows: string[][] } | null {
	if (!Array.isArray(value) || value.length === 0) return null;
	if (!value.every((item) => item !== null && typeof item === "object" && !Array.isArray(item))) return null;
	const columns: string[] = [];
	for (const item of value) {
		for (const key of Object.keys(item as Record<string, unknown>)) {
			if (!columns.includes(key)) columns.push(key);
		}
	}
	if (columns.length === 0 || columns.length > 16) return null;
	const rows = value.map((item) => columns.map((key) => formatCell((item as Record<string, unknown>)[key])));
	return { columns, rows };
}

function parseJsonText(text: string): unknown | undefined {
	const trimmed = text.trim();
	if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return undefined;
	try {
		return JSON.parse(trimmed) as unknown;
	} catch {
		return undefined;
	}
}

/** Choose the most readable presentation for a tool result based on the tool name and the payload. */
export function detectResultView(
	call: ToolLikeCall,
	resultText: string,
	isError: boolean,
	language: string | null = null,
): ResultView {
	if (isError) return { kind: "text", text: resultText };
	const text = resultText.replace(/\r\n/g, "\n");
	if (call.name === "read") {
		const rawOffset = call.args?.offset;
		const startLine = typeof rawOffset === "number" && Number.isFinite(rawOffset) && rawOffset > 0 ? Math.floor(rawOffset) : 1;
		return { kind: "code", lines: splitDisplayLines(text), startLine, language };
	}
	if (call.name === "grep") {
		const parsed = parseGrepOutput(text);
		if (parsed) return { kind: "grep", groups: parsed.groups, notes: parsed.notes };
		return { kind: "text", text: resultText };
	}
	if (call.name === "find") {
		const parsed = parseFileList(text);
		if (parsed) return { kind: "files", paths: parsed.paths, notes: parsed.notes };
		return { kind: "text", text: resultText };
	}
	if (looksLikeUnifiedDiff(text)) return { kind: "diff", lines: parseUnifiedDiff(text) };
	const terminalTool =
		call.name === "bash" ||
		call.name === "shell" ||
		call.name === "exec" ||
		call.name === "terminal" ||
		(call.name === "bg_task" && call.args?.action === "output");
	if (terminalTool) return { kind: "terminal", text: resultText };
	const json = parseJsonText(text);
	if (json !== undefined) {
		const table = tableFromJson(json);
		if (table) return { kind: "table", ...table };
		return { kind: "json", pretty: JSON.stringify(json, null, 2) };
	}
	return { kind: "text", text: resultText };
}

/**
 * A bash command that exited non-zero (e.g. `grep` finding no match -> exit 1) is not
 * necessarily a tool failure. When the shell result ends with `(exit code N)` (and did
 * not time out or abort), return N so the UI can show a softer warning instead of "执行失败".
 */
export function nonZeroExitCodeOfToolResult(
	toolName: string,
	resultOrIsError?: { readonly isError: boolean; readonly content: unknown } | boolean | null,
	outputText?: string,
): number | null {
	const isError = typeof resultOrIsError === "boolean" ? resultOrIsError : resultOrIsError?.isError;
	const text =
		typeof resultOrIsError === "boolean"
			? outputText
			: typeof resultOrIsError?.content === "string"
				? resultOrIsError.content
				: Array.isArray(resultOrIsError?.content)
					? (resultOrIsError.content as Array<{ type?: string; text?: string }>)
							.filter((b) => b && b.type === "text" && typeof b.text === "string")
							.map((b) => b.text)
							.join("\n")
					: "";
	if (!text || !isError || toolName !== "bash") return null;
	const tail = text.slice(-200);
	if (/\[(timed out|aborted)\]/.test(tail)) return null;
	const m = /\(exit code (\d+)\)\s*$/.exec(tail);
	if (!m) return null;
	const code = Number(m[1]);
	return code !== 0 ? code : null;
}
