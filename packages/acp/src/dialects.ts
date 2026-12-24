import type { AgentDialect, ApprovalRecord } from "./types.js";

const WARNING_MAX_CHARS = 512;

function isRecord(value: unknown): value is Record<string, unknown> {
	return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Antigravity (`agy acp`) spells tool inputs with capitalised keys (`Path`, `Edits`, `CommandLine`, ...)
// while standard ACP integrations use snake_case. Aliasing keeps normalized tool records portable.
const KEY_ALIASES: Readonly<Record<string, string>> = {
	Path: "file_path",
	AbsolutePath: "file_path",
	TargetFile: "file_path",
	Content: "content",
	CodeContent: "content",
	Url: "url",
	Query: "query",
	Pattern: "pattern",
	SearchDirectory: "directory",
	DirectoryPath: "directory",
	Edits: "edits",
	TargetContent: "old_string",
	ReplacementContent: "new_string",
	ReplacementChunks: "edits",
};

const EDIT_ENTRY_ALIASES: Readonly<Record<string, string>> = {
	Target: "old_string",
	Replacement: "new_string",
	TargetContent: "old_string",
	ReplacementContent: "new_string",
};

const EDIT_KEY_ALIASES: Readonly<Record<string, string>> = { ...KEY_ALIASES, ...EDIT_ENTRY_ALIASES };

function hasCanonicalKey(source: Record<string, unknown>, key: string): boolean {
	return Object.hasOwn(source, key) || (key === "file_path" && Object.hasOwn(source, "path"));
}

function aliasEditEntry(entry: unknown): unknown {
	if (!isRecord(entry)) return entry;
	const aliased: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(entry)) {
		const next = Object.hasOwn(EDIT_ENTRY_ALIASES, key) ? EDIT_ENTRY_ALIASES[key]! : undefined;
		if (next === undefined || hasCanonicalKey(entry, next)) aliased[key] = value;
		else aliased[next] = value;
	}
	return aliased;
}

function aliasKeys(source: Record<string, unknown>, aliases: Readonly<Record<string, string>>): Record<string, unknown> {
	let changed = false;
	const aliased: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(source)) {
		const next = Object.hasOwn(aliases, key) ? aliases[key]! : undefined;
		if (next === undefined || hasCanonicalKey(source, next)) {
			aliased[key] = value;
			continue;
		}
		changed = true;
		if (next === "edits") aliased[next] = Array.isArray(value) ? value.map(aliasEditEntry) : value;
		else aliased[next] = value;
	}
	return changed ? aliased : source;
}

function firstString(source: Record<string, unknown>, keys: readonly string[]): string | undefined {
	for (const key of keys) {
		const value = source[key];
		if (typeof value === "string") return value;
	}
	return undefined;
}

function normalizeAntigravityRawInput(input: unknown): unknown {
	if (!isRecord(input)) return input;
	const command = firstString(input, ["CommandLine", "command_line", "commandLine"]);
	if (command !== undefined) {
		const cwd = firstString(input, ["Cwd", "WorkingDirectory", "working_dir", "workingDir", "cwd"]);
		return { command, ...(cwd === undefined ? {} : { cwd }) };
	}
	const aliases = Object.hasOwn(input, "Replacement") ? EDIT_KEY_ALIASES : KEY_ALIASES;
	return aliasKeys(input, aliases);
}

function normalizeAntigravityRawOutput(output: unknown): unknown {
	if (!isRecord(output)) return output;
	const stdout = firstString(output, ["combinedOutput", "combined_output"]);
	const exitCode = output.exitCode ?? output.exit_code;
	if (stdout === undefined && exitCode === undefined) return output;
	return {
		...(stdout === undefined ? {} : { stdout }),
		...(exitCode === undefined ? {} : { exitCode }),
	};
}

/**
 * Normalizes an ACP session/update payload according to the profile dialect.
 * Unrelated/unknown fields are preserved untouched.
 */
export function normalizeDialectUpdate(dialect: AgentDialect | undefined, update: Record<string, unknown>): Record<string, unknown> {
	if (dialect !== "antigravity") return update;
	const kind = update.sessionUpdate;
	if (kind !== "tool_call" && kind !== "tool_call_update") return update;
	let next: Record<string, unknown> | null = null;
	if ("rawInput" in update) {
		const rawInput = normalizeAntigravityRawInput(update.rawInput);
		if (rawInput !== update.rawInput) next = { ...update, rawInput };
	}
	if ("rawOutput" in update) {
		const rawOutput = normalizeAntigravityRawOutput(update.rawOutput);
		if (rawOutput !== update.rawOutput) next = { ...(next ?? update), rawOutput };
	}
	return next ?? update;
}

/** Extracts the security warning that `agy acp` attaches to risky permission options. */
export function extractPermissionWarning(dialect: AgentDialect | undefined, params: unknown): string | undefined {
	if (dialect !== "antigravity") return undefined;
	const request = isRecord(params) ? params : undefined;
	const options = Array.isArray(request?.options) ? request.options : [];
	for (const option of options) {
		if (!isRecord(option)) continue;
		const meta = isRecord(option._meta) ? option._meta["agy.security.warning"] : undefined;
		if (!isRecord(meta)) continue;
		const message = typeof meta.message === "string" ? meta.message.trim() : "";
		const title = typeof meta.title === "string" ? meta.title.trim() : "";
		const warning = message || title;
		if (warning) return warning.length > WARNING_MAX_CHARS ? warning.slice(0, WARNING_MAX_CHARS) : warning;
	}
	return undefined;
}

export function approvalWarning(approval: ApprovalRecord): string | undefined {
	return approval.warning;
}
