import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { PluginDef } from "../kernel/types.js";

export interface StopGateOptions {
	readonly command?: string;
	readonly timeoutMs?: number;
	/** Only run the gate when code files (.ts/.tsx/.js/...) were edited during this turn (default true). */
	readonly onlyAfterCodeEdits?: boolean;
}

const CODE_EXTS = new Set([".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte"]);

function resolveDefaultCommand(rootDir: string): string | null {
	const pkgPath = path.join(rootDir, "package.json");
	if (existsSync(pkgPath)) {
		try {
			const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, string> };
			if (pkg.scripts?.typecheck) return "npm run typecheck --silent";
			if (pkg.scripts?.["type-check"]) return "npm run type-check --silent";
		} catch {
			// ignore malformed package.json
		}
	}
	if (existsSync(path.join(rootDir, "tsconfig.json"))) {
		const ext = process.platform === "win32" ? ".cmd" : "";
		const localTsc = path.join(rootDir, "node_modules", ".bin", `tsc${ext}`);
		if (existsSync(localTsc)) return `"${localTsc}" --noEmit -p tsconfig.json`;
	}
	return null;
}

/**
 * Stop hook: before the agent ends its turn (when no tool calls remain), runs a lightweight typecheck
 * after code edits. Non-zero exit injects compiler errors back as a system-tagged user message so the model
 * can fix them. Timeouts and missing commands fail open (never trap the user).
 */
export function createStopGatePlugin(opts: StopGateOptions = {}): PluginDef {
	return {
		id: "plugin-stop-gate",
		description: "Stop hook: run typecheck before ending a turn after code edits; feed errors back on failure",
		requires: ["execBackend"],
		apply(ctx) {
			const backend = ctx.get("execBackend");
			const rootDir = backend.cwd;
			const dirtyCodeFiles = new Set<string>();

			const tools = ctx.tryGet("tools");
			if (tools) {
				ctx.effect(
					tools.use(async (call, next) => {
						const result = await next();
						if (!result.isError && (call.tool.name === "edit" || call.tool.name === "write")) {
							const p = typeof call.args.path === "string" ? call.args.path : "";
							if (CODE_EXTS.has(path.extname(p).toLowerCase())) dirtyCodeFiles.add(p);
						}
						return result;
					}),
				);
			}

			ctx.provide("stopGate", async () => {
				const onlyAfterCodeEdits = opts.onlyAfterCodeEdits !== false;
				if (onlyAfterCodeEdits && dirtyCodeFiles.size === 0) return null;
				const command = opts.command ?? resolveDefaultCommand(rootDir);
				if (!command) return null;
				const touched = [...dirtyCodeFiles].slice(0, 8);
				dirtyCodeFiles.clear();
				try {
					const res = await backend.exec(command, { cwd: rootDir, timeoutMs: opts.timeoutMs ?? 60_000 });
					if (res.exitCode === 0 || res.timedOut || res.aborted) return null;
					const combined = `${res.stdout}\n${res.stderr}`.trim();
					const lines = combined.split("\n").filter((l) => l.trim().length > 0);
					const excerpt = (
						lines.length > 60
							? [...lines.slice(0, 20), `... (${lines.length - 40} lines omitted) ...`, ...lines.slice(-20)]
							: lines
					).join("\n");
					return [
						"[System Stop-hook check — not a user message]",
						`Type check (\`${command}\`) failed with exit code ${res.exitCode} after code edits (${touched.join(", ")}).`,
						"If the errors are in files you touched, fix them with tools and then finish. If they are pre-existing errors unrelated to your changes, briefly state that and finish.",
						"",
						excerpt,
					].join("\n");
				} catch {
					return null; // Never trap the user on a broken verification environment.
				}
			});
		},
	};
}
