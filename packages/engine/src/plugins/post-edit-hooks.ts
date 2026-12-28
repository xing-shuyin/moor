import { existsSync } from "node:fs";
import path from "node:path";
import type { PluginDef } from "../kernel/types.js";
import { textResult, type ToolMiddleware } from "../runtime/tool-registry.js";

const WRITABLE_TOOLS = new Set(["edit", "write"]);
const FORMAT_EXTS = new Set([".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json", ".jsonc", ".css", ".md"]);

export interface PostEditHooksOptions {
	/** Run prettier/biome if locally available (default true). */
	readonly format?: boolean;
	/** Attach LSP diagnostics to edit/write results (default true, requires lsp service). */
	readonly diagnostics?: boolean;
}

function findFormatterBin(rootDir: string): { cmd: string; kind: "biome" | "prettier" } | null {
	const binDir = path.join(rootDir, "node_modules", ".bin");
	const ext = process.platform === "win32" ? ".cmd" : "";
	const biome = path.join(binDir, `biome${ext}`);
	if (existsSync(biome)) return { cmd: biome, kind: "biome" };
	const prettier = path.join(binDir, `prettier${ext}`);
	if (existsSync(prettier)) return { cmd: prettier, kind: "prettier" };
	return null;
}

function quoteArg(s: string): string {
	return /[\s"&|<>^]/.test(s) ? `"${s.replace(/"/g, '\\"')}"` : s;
}

export function createPostEditHooksPlugin(opts: PostEditHooksOptions = {}): PluginDef {
	const enableFormat = opts.format !== false;
	const enableDiag = opts.diagnostics !== false;
	return {
		id: "plugin-post-edit-hooks",
		description: "PostToolUse hooks: auto-format edited files (prettier/biome) and attach LSP diagnostics",
		requires: ["tools"],
		apply(ctx) {
			const tools = ctx.get("tools");
			const backend = ctx.tryGet("execBackend");
			const rootDir = backend?.cwd ?? process.cwd();
			let formatter: { cmd: string; kind: "biome" | "prettier" } | null | undefined;

			const middleware: ToolMiddleware = async (call, next) => {
				const result = await next();
				if (result.isError || !WRITABLE_TOOLS.has(call.tool.name)) return result;
				const rawPath = call.args.path;
				if (typeof rawPath !== "string" || !rawPath) return result;
				const ext = path.extname(rawPath).toLowerCase();
				const abs = path.isAbsolute(rawPath) ? rawPath : path.resolve(rootDir, rawPath);

				let extra = "";

				if (enableFormat && FORMAT_EXTS.has(ext) && backend) {
					if (formatter === undefined) formatter = findFormatterBin(rootDir);
					if (formatter) {
						const rel = path.relative(rootDir, abs).replace(/\\/g, "/") || rawPath;
						try {
							const command =
								formatter.kind === "biome"
									? `${quoteArg(formatter.cmd)} check --write ${quoteArg(rel)}`
									: `${quoteArg(formatter.cmd)} --write ${quoteArg(rel)}`;
							const execRes = await backend.exec(command, { cwd: rootDir, timeoutMs: 20_000 });
							if (execRes.exitCode === 0) {
								extra += `\n\n[PostToolUse] Formatted with ${formatter.kind}.`;
							} else {
								const tail = `${execRes.stdout}\n${execRes.stderr}`.trim().split("\n").slice(-6).join("\n");
								extra += `\n\n[PostToolUse] ${formatter.kind} reported issues:\n${tail}`;
							}
						} catch {
							// Formatting must never break the edit flow.
						}
					}
				}

				if (enableDiag && (ext === ".ts" || ext === ".tsx" || ext === ".js" || ext === ".jsx" || ext === ".mts" || ext === ".cts" || ext === ".mjs" || ext === ".cjs")) {
					const lsp = ctx.tryGet("lsp");
					if (lsp) {
						try {
							const report = await lsp.diagnosticsForFile(abs);
							if (report) {
								extra += report.startsWith("No diagnostics")
									? `\n\n[Diagnostics] ${report}`
									: `\n\n[Diagnostics — fix new errors before finishing]\n${report}`;
							}
						} catch {
							// Diagnostics must never break the edit flow.
						}
					}
				}

				if (!extra) return result;
				return { ...result, content: [...result.content, ...textResult(extra.trimStart()).content] };
			};
			ctx.effect(tools.use(middleware));
		},
	};
}
