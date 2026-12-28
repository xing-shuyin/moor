import { stat as nodeStat } from "node:fs/promises";
import { join, resolve as nodePathResolve } from "node:path";
import { BUILTIN_TOOL_DESCRIPTIONS } from "../contracts/tool-descriptions.js";
import type { DirEntry, ExecutionBackend } from "../backends/types.js";
import type { PluginDef } from "../kernel/types.js";
import { textResult } from "../runtime/tool-registry.js";
import { findEditMatch } from "./edit-matcher.js";
import { suggestSimilarLines, suggestSimilarPaths } from "./actionable-error.js";

function relToWorkspace(cwd: string, absPath: string): string {
	const rel = absPath.startsWith(cwd) ? absPath.slice(cwd.length).replace(/^[/\\]+/, "") : absPath;
	return rel.replace(/\\/g, "/");
}

function formatDirEntries(entries: readonly DirEntry[]): string {
	if (entries.length === 0) return "(empty directory)";
	return entries.map((e) => `${e.name}${e.kind === "dir" ? "/" : ""}`).join("\n");
}

const SKIP_DIRS = new Set([".git", "node_modules", "dist", "build", ".next", ".turbo", "coverage"]);

async function walkFiles(backend: ExecutionBackend, root: string): Promise<string[]> {
	const files: string[] = [];
	const queue: string[] = [root];

	while (queue.length > 0) {
		const dir = queue.shift()!;
		let entries;
		try {
			entries = await backend.listDir(dir);
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.kind === "dir") {
				if (SKIP_DIRS.has(entry.name)) continue;
				queue.push(dir === "." ? entry.name : join(dir, entry.name));
			} else if (entry.kind === "file") {
				files.push(dir === "." ? entry.name : join(dir, entry.name));
			}
		}
	}
	return files;
}

export function globToRegExp(pattern: string): RegExp {
	const escaped = pattern
		.replace(/[.+^${}()|[\]\\]/g, "\\$&")
		.replace(/\*\*\//g, "__DOUBLE_STAR_SLASH__")
		.replace(/\*\*/g, "__DOUBLE_STAR__")
		.replace(/\*/g, "[^/]*")
		.replace(/\?/g, "[^/]")
		.replace(/__DOUBLE_STAR_SLASH__/g, "(?:.*/)?")
		.replace(/__DOUBLE_STAR__/g, ".*");
	return new RegExp(`^${escaped}$`, "i");
}

/**
 * 文件系统工具插件（read / write / edit / ls / grep / find）：
 * 纯粹依赖 `ctx.get("execBackend")`，与底层运行位置（本地/SSH/沙盒）完全解耦。
 */
const FORCE_SCHEMA = {
	type: "boolean",
	description:
		"Override an active file claim on write. Never auto-retry with force=true after a claim rejection without explaining forceReason.",
};
const FORCE_REASON_SCHEMA = {
	type: "string",
	description: "Required when force=true. Brief reason why bypassing the active claim is safe.",
};

const STALE_READ_MESSAGE =
	"File changed on disk since your last read. Re-read it with read before editing so you do not overwrite concurrent changes.";

export interface FsToolsPluginOptions {
	/** Optional mtime reader (ms) enabling read-trace protection against overwriting concurrent external edits. */
	readonly mtimeOf?: (absPath: string) => Promise<number | null>;
	/** Override shared cross-turn read trace (mainly for isolated tests). */
	readonly readTrace?: Map<string, Map<string, number>>;
}

/** Default local filesystem mtime reader (null when missing or not a regular file). */
export function localMtimeOf(absPath: string): Promise<number | null> {
	return nodeStat(absPath).then(
		(info) => (info.isFile() ? info.mtimeMs : null),
		() => null,
	);
}

function errMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Resolve input path against cwd and refuse workspace escapes. */
function resolveWorkspacePath(cwd: string, input: string): string {
	const root = cwd.replace(/\\/g, "/").replace(/\/+$/, "") || ".";
	const raw = (input.trim() || ".").replace(/\\/g, "/");
	const isAbs = raw.startsWith("/") || /^[A-Za-z]:/.test(raw);
	const combined = isAbs ? raw : root === "." ? raw : `${root}/${raw}`;
	const parts: string[] = [];
	for (const seg of combined.split("/")) {
		if (!seg || seg === ".") continue;
		if (seg === "..") {
			parts.pop();
			continue;
		}
		parts.push(seg);
	}
	const drive = /^[A-Za-z]:$/.test(parts[0] ?? "") ? `${parts.shift()}/` : "";
	const full = `${drive}${parts.join("/")}` || ".";
	if (root !== ".") {
		const normRoot = root.toLowerCase();
		const normFull = full.toLowerCase();
		if (normFull !== normRoot && !normFull.startsWith(`${normRoot}/`)) {
			throw new Error(`Path escapes workspace root (${cwd}): ${input}`);
		}
	} else if (!isAbs && /(^|\/)\.\.(\/|$)/.test(raw)) {
		throw new Error(`Path escapes workspace root (${cwd}): ${input}`);
	}
	return full;
}

function absPathForStat(absPath: string): string {
	return nodePathResolve(absPath);
}

function relativeDisplayPath(cwd: string, absFile: string): string {
	const root = cwd.replace(/\\/g, "/").replace(/\/+$/, "");
	const norm = absFile.replace(/\\/g, "/");
	return root && norm.toLowerCase().startsWith(`${root.toLowerCase()}/`)
		? norm.slice(root.length + 1)
		: norm;
}

/** Process-wide read trace keyed by sessionId so cross-turn read -> external edit -> edit is caught. */
const sharedReadTrace = new Map<string, Map<string, number>>();

export function createFsToolsPlugin(options: FsToolsPluginOptions = {}): PluginDef {
	const mtimeOf = options.mtimeOf;
	const readTrace = options.readTrace ?? sharedReadTrace;
	const traceKey = (abs: string): string => (process.platform === "win32" ? abs.toLowerCase() : abs);
	const rememberMtime = (sessionId: string, abs: string, mtime: number | null): void => {
		if (mtime === null || !mtimeOf) return;
		let map = readTrace.get(sessionId);
		if (!map) {
			if (readTrace.size > 256) readTrace.delete(readTrace.keys().next().value!);
			map = new Map();
			readTrace.set(sessionId, map);
		}
		if (map.size > 512) map.clear();
		map.set(traceKey(abs), mtime);
	};
	const isStaleRead = async (sessionId: string, abs: string): Promise<boolean> => {
		if (!mtimeOf) return false;
		const seen = readTrace.get(sessionId)?.get(traceKey(abs));
		if (seen === undefined) return false;
		const current = await mtimeOf(absPathForStat(abs));
		return current !== null && Math.abs(current - seen) > 0.5;
	};
	return {
		id: "plugin-fs-tools",
		description: "Filesystem tools (read, write, edit, ls, grep, find) over ExecutionBackend",
		requires: ["tools", "execBackend"],
		apply(ctx) {
			const tools = ctx.get("tools");
			const backend = ctx.get("execBackend");

			ctx.effect(
				tools.register({
					name: "read",
					capabilities: ["fs:read"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.read,
					parameters: {
						type: "object",
						properties: {
							path: { type: "string" },
							offset: { type: "number" },
							limit: { type: "number" },
						},
						required: ["path"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const path = String(args.path);
						let absPath: string;
						try {
							absPath = resolveWorkspacePath(backend.cwd, path);
						} catch (err) {
							return textResult(errMessage(err), true);
						}
						const mtimePath = absPathForStat(absPath);
						let raw: string;
						try {
							raw = await backend.readFile(absPath);
						} catch (readErr) {
							// 目录兜底：readFile 读不了目录时尝试 listDir；本地/SSH/沙盒后端都适用。
							try {
								const entries = await backend.listDir(absPath);
								return textResult(formatDirEntries(entries));
							} catch {
								const hint = await suggestSimilarPaths(backend, relToWorkspace(backend.cwd, absPath));
								return textResult(`Cannot read "${path}": ${errMessage(readErr)}${hint ? `\n${hint}` : ""}`, true);
							}
						}
						if (mtimeOf) rememberMtime(execCtx.sessionId, absPath, await mtimeOf(mtimePath));
						if (raw.length === 0) return textResult(`[Empty file] ${path}`);
						const lines = raw.split(/\r?\n/);
						const start = typeof args.offset === "number" && args.offset > 0 ? Math.floor(args.offset) - 1 : 0;
						if (start >= lines.length) {
							return textResult(`Offset ${start + 1} is out of range (file has ${lines.length} lines).`, true);
						}
						const end =
							typeof args.limit === "number" && args.limit > 0
								? Math.min(start + Math.floor(args.limit), lines.length)
								: lines.length;
						return textResult(`${lines.slice(start, end).join("\n")}\n\n[Lines ${start + 1}-${end} of ${lines.length}]`);
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "write",
					capabilities: ["fs:write"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.write,
					parameters: {
						type: "object",
						properties: {
							path: { type: "string" },
							content: { type: "string" },
							force: FORCE_SCHEMA,
							forceReason: FORCE_REASON_SCHEMA,
						},
						required: ["path", "content"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const content = String(args.content);
						let absPath: string;
						try {
							absPath = resolveWorkspacePath(backend.cwd, String(args.path));
						} catch (err) {
							return textResult(errMessage(err), true);
						}
						if (args.force !== true && (await isStaleRead(execCtx.sessionId, absPath))) {
							return textResult(STALE_READ_MESSAGE, true);
						}
						await backend.writeFile(absPath, content);
						if (mtimeOf) rememberMtime(execCtx.sessionId, absPath, await mtimeOf(absPathForStat(absPath)));
						return textResult(`Wrote ${content.length} chars to ${args.path}`);
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "edit",
					capabilities: ["fs:write"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.edit,
					parameters: {
						type: "object",
						properties: {
							path: { type: "string" },
							oldText: { type: "string" },
							newText: { type: "string" },
							force: FORCE_SCHEMA,
							forceReason: FORCE_REASON_SCHEMA,
						},
						required: ["path", "oldText", "newText"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const path = String(args.path);
						const oldText = String(args.oldText);
						const newText = String(args.newText);
						if (oldText === "") return textResult("oldText must not be empty", true);
						let absPath: string;
						try {
							absPath = resolveWorkspacePath(backend.cwd, path);
						} catch (err) {
							return textResult(errMessage(err), true);
						}
						// Stale-read guard intentionally cannot be bypassed by force: re-reading is mandatory.
						if (await isStaleRead(execCtx.sessionId, absPath)) {
							return textResult(STALE_READ_MESSAGE, true);
						}
						const raw = await backend.readFile(absPath);
						let match: ReturnType<typeof findEditMatch>;
						try {
							match = findEditMatch(raw, oldText, newText);
						} catch (err) {
							return textResult(errMessage(err), true);
						}
						if (!match) {
							const similar = suggestSimilarLines(raw, oldText);
							return textResult(
								`oldText not found in ${path}.${similar ? `\n${similar}` : "\nRe-read the file with `read` to verify exact text and indentation."}`,
								true,
							);
						}
						const updated =
							raw.slice(0, match.index) + match.replacement + raw.slice(match.index + match.length);
						await backend.writeFile(absPath, updated);
						if (mtimeOf) rememberMtime(execCtx.sessionId, absPath, await mtimeOf(absPathForStat(absPath)));
						const suffix =
							match.mode === "indent"
								? " (matched by indentation offset; newText aligned to file indent)"
								: match.mode === "trailing-whitespace"
									? " (matched ignoring trailing whitespace)"
									: match.mode === "eol"
										? " (matched by line-ending normalization)"
										: "";
						return textResult(`Updated ${path}${suffix}`);
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "ls",
					capabilities: ["fs:read"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.ls,
					parameters: {
						type: "object",
						properties: {
							path: { type: "string" },
						},
						additionalProperties: false,
					},
					async execute(args) {
						const dir = typeof args.path === "string" && args.path.trim() ? args.path : ".";
						let absDir: string;
						try {
							absDir = resolveWorkspacePath(backend.cwd, dir);
							const entries = await backend.listDir(absDir);
							const text = entries.map((e) => (e.kind === "dir" ? `${e.name}/` : e.name)).join("\n");
							return textResult(text);
						} catch (err) {
							return textResult(`Cannot list "${dir}": ${errMessage(err)}`, true);
						}
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "grep",
					capabilities: ["fs:read"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.grep,
					parameters: {
						type: "object",
						properties: {
							pattern: { type: "string" },
							path: { type: "string" },
							ignoreCase: { type: "boolean" },
							limit: { type: "number" },
						},
						required: ["pattern"],
						additionalProperties: false,
					},
					async execute(args) {
						const pattern = String(args.pattern);
						const root = typeof args.path === "string" && args.path.trim() ? args.path : ".";
						const limit = typeof args.limit === "number" && args.limit > 0 ? Math.floor(args.limit) : 100;
						const maxLineLength = 500;
						const maxBytes = 50 * 1024;
						let regex: RegExp;
						try {
							regex = new RegExp(pattern, args.ignoreCase ? "i" : "");
						} catch (err) {
							return textResult(`Invalid regex "${pattern}": ${(err as Error).message}`, true);
						}

						let absRoot: string;
						try {
							absRoot = resolveWorkspacePath(backend.cwd, root);
						} catch (err) {
							return textResult(errMessage(err), true);
						}
						let files: string[];
						try {
							await backend.listDir(absRoot);
							files = (await walkFiles(backend, absRoot)).map((f) => relativeDisplayPath(backend.cwd, f));
						} catch {
							try {
								await backend.readFile(absRoot);
								files = [absRoot];
							} catch {
								return textResult(`Path not found or unreadable: ${root}`, true);
							}
						}
						const hits: string[] = [];
						let totalBytes = 0;
						let matchLimitReached = false;
						let byteLimitReached = false;
						let linesTruncated = false;

						for (const file of files) {
							if (matchLimitReached || byteLimitReached) break;
							let content: string;
							try {
								content = await backend.readFile(file);
							} catch {
								continue;
							}
							if (content.includes("\0")) continue;
							const lines = content.split(/\r?\n/);
							for (let i = 0; i < lines.length; i++) {
								if (regex.test(lines[i]!)) {
									if (hits.length >= limit) {
										matchLimitReached = true;
										break;
									}
									let lineText = lines[i]!;
									if (lineText.length > maxLineLength) {
										lineText = `${lineText.slice(0, maxLineLength)}...`;
										linesTruncated = true;
									}
									const entry = `${file}:${i + 1}: ${lineText}`;
									const entryBytes = Buffer.byteLength(entry, "utf8") + 1;
									if (totalBytes + entryBytes > maxBytes && hits.length > 0) {
										byteLimitReached = true;
										break;
									}
									hits.push(entry);
									totalBytes += entryBytes;
								}
							}
						}
						if (hits.length === 0) return textResult(`No matches for "${pattern}".`);
						const notices: string[] = [];
						if (matchLimitReached) notices.push(`${limit} matches limit reached`);
						if (byteLimitReached) notices.push("50KB output limit reached");
						if (linesTruncated) notices.push(`Some lines truncated to ${maxLineLength} chars`);
						const suffix = notices.length > 0 ? `\n\n[${notices.join(". ")}]` : "";
						return textResult(`${hits.join("\n")}${suffix}`);
					},
				}),
			);

			ctx.effect(
				tools.register({
					name: "find",
					capabilities: ["fs:read"],
					namespace: "core",
					description: BUILTIN_TOOL_DESCRIPTIONS.find,
					parameters: {
						type: "object",
						properties: {
							pattern: { type: "string" },
							path: { type: "string" },
							limit: { type: "number" },
						},
						required: ["pattern"],
						additionalProperties: false,
					},
					async execute(args) {
						const pattern = String(args.pattern).trim();
						const root = typeof args.path === "string" && args.path.trim() ? args.path : ".";
						const limit = typeof args.limit === "number" && args.limit > 0 ? Math.floor(args.limit) : 1000;
						const maxBytes = 50 * 1024;
						let absRoot: string;
						try {
							absRoot = resolveWorkspacePath(backend.cwd, root);
						} catch (err) {
							return textResult(errMessage(err), true);
						}
						let files: string[];
						try {
							files = (await walkFiles(backend, absRoot)).map((f) => relativeDisplayPath(backend.cwd, f));
						} catch (err) {
							return textResult(`Cannot search "${root}": ${errMessage(err)}`, true);
						}
						const hasGlob = /[*?]/.test(pattern);
						const matcher = hasGlob ? globToRegExp(pattern) : null;
						const needle = pattern.toLowerCase();
						const matched: string[] = [];
						let totalBytes = 0;
						let limitReached = false;
						let byteLimitReached = false;

						for (const file of files) {
							const normalized = file.replace(/\\/g, "/");
							const ok = matcher
								? matcher.test(normalized) || matcher.test(normalized.split("/").pop() ?? normalized)
								: normalized.toLowerCase().includes(needle);
							if (ok) {
								if (matched.length >= limit) {
									limitReached = true;
									break;
								}
								const entryBytes = Buffer.byteLength(normalized, "utf8") + 1;
								if (totalBytes + entryBytes > maxBytes && matched.length > 0) {
									byteLimitReached = true;
									break;
								}
								matched.push(normalized);
								totalBytes += entryBytes;
							}
						}
						if (matched.length === 0) return textResult(`No files matched "${pattern}".`);
						const notices: string[] = [];
						if (limitReached) notices.push(`${limit} results limit reached`);
						if (byteLimitReached) notices.push("50KB output limit reached");
						const suffix = notices.length > 0 ? `\n\n[${notices.join(". ")}]` : "";
						return textResult(`${matched.join("\n")}${suffix}`);
					},
				}),
			);
		},
	};
}
