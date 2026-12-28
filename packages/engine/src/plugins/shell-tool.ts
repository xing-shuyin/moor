import type { PluginDef } from "../kernel/types.js";
import { textResult } from "../runtime/tool-registry.js";

export interface ShellToolOptions {
	readonly defaultTimeoutMs?: number;
	readonly maxTimeoutMs?: number;
	/** Default silence timeout (ms) to catch interactive prompts hanging forever (default 30000; 0 disables). */
	readonly defaultIdleTimeoutMs?: number;
}

const IMPORTANT_LINE = /\b(ERROR|FAIL(?:ED)?|FATAL|Exception|Traceback|error TS\d+)\b/i;

/**
 * Head + tail preservation with middle folding and ERROR/FAIL/Exception extraction,
 * instead of blunt tail-only truncation that loses command headers and middle errors.
 */
export function summarizeTerminalOutput(stdout: string, stderr: string, maxChars = 30_000): string {
	const out = stdout ?? "";
	const err = (stderr ?? "").trim();
	const combined = err ? (out ? `${out}\n[stderr]\n${err}` : err) : out;
	if (!combined) return "(no output)";
	if (combined.length <= maxChars) return combined;

	const lines = combined.split("\n");
	const headCount = 30;
	const tailCount = 40;
	const head = lines.slice(0, headCount);
	const tail = lines.slice(-tailCount);
	const middle = lines.slice(headCount, lines.length - tailCount);
	const important = middle.filter((l) => IMPORTANT_LINE.test(l)).slice(-50);

	let result =
		head.join("\n") +
		`\n\n[... ${middle.length} middle lines collapsed (${combined.length} chars total) ...]\n` +
		(important.length > 0 ? `[Key ERROR/FAIL/Exception lines from middle]\n${important.join("\n")}\n\n` : "") +
		tail.join("\n");

	if (result.length > maxChars) {
		const half = Math.floor(maxChars / 2) - 40;
		result = result.slice(0, half) + "\n[... middle head/tail trimmed to fit limit ...]\n" + result.slice(-half);
	}
	return result;
}

export function looksLikeInteractivePrompt(output: string): boolean {
	const tail = output.trimEnd().split("\n").slice(-5).join("\n");
	return /(\(y\/n\)|\[y\/n\]|yes\/no|continue\?|press (any key|enter)|password:|passphrase:|\(Y\/n\)|select an? option)/i.test(tail);
}

/**
 * Shell 工具插件（bash）：
 * 通过 `ExecutionBackend.exec` 异步执行，带硬超时、静默超时（防交互式提示卡死）与 AbortSignal 取消。
 * 常驻服务/监听命令应使用 bg_task（action: start）后台托管。
 */
export function createShellToolPlugin(options: ShellToolOptions = {}): PluginDef {
	const defaultIdleTimeoutMs = options.defaultIdleTimeoutMs ?? 30_000;
	return {
		id: "plugin-shell-tool",
		description: "Shell execution tool (bash) over ExecutionBackend with idle-prompt guard",
		requires: ["tools", "execBackend"],
		apply(ctx) {
			const tools = ctx.get("tools");
			const backend = ctx.get("execBackend");

			ctx.effect(
				tools.register({
					name: "bash",
					capabilities: ["exec"],
					namespace: "core",
					description:
						"Run a one-shot shell command and return stdout/stderr (head+tail preserved, ERROR/FAIL lines extracted). Auto-aborts if silent for idleTimeoutMs (default 15000ms) to avoid hanging on interactive prompts. For dev servers / watchers (vite, tsx watch), run in background via bg_task (action: start) instead.",
					parameters: {
						type: "object",
						properties: {
							command: { type: "string" },
							cwd: { type: "string" },
							timeoutMs: { type: "number" },
							idleTimeoutMs: {
								type: "number",
								description: "Abort early if no stdout/stderr output for this many ms (default 15000; 0 disables for silent CPU work).",
							},
						},
						required: ["command"],
						additionalProperties: false,
					},
					async execute(args, execCtx) {
						const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : undefined;
						const idleTimeoutMs =
							typeof args.idleTimeoutMs === "number" && Number.isFinite(args.idleTimeoutMs)
								? Math.max(0, Math.floor(args.idleTimeoutMs))
								: defaultIdleTimeoutMs;
						const res = await backend.exec(String(args.command), {
							cwd: typeof args.cwd === "string" ? args.cwd : undefined,
							...(timeoutMs !== undefined ? { timeoutMs } : {}),
							...(idleTimeoutMs > 0 ? { idleTimeoutMs } : {}),
							signal: execCtx.signal,
							callId: execCtx.callId,
						});
						const body = summarizeTerminalOutput(res.stdout, res.stderr, 30_000).trim();
						const parts: string[] = [];
						if (body && body !== "(no output)") parts.push(body);
						if (res.timedOut) parts.push("[timed out]");
						if (res.idleTimedOut) {
							parts.push(
								`[auto-terminated: no output for ${Math.round(idleTimeoutMs / 1000)}s — command may be waiting on interactive input]`,
							);
							parts.push(
								looksLikeInteractivePrompt(res.stdout + "\n" + res.stderr)
									? "[hint] Stuck at an interactive prompt (y/n, password, selection). Re-run with non-interactive flags (--yes, --no-interactive, CI=true) or pipe input."
									: "[hint] If this is a dev server / watcher (vite, tsx watch), run it in background via bg_task (action: start), read output via bg_task (action: output), and stop via bg_task (action: stop).",
							);
						} else if (res.aborted) {
							parts.push(res.abortNote || "[aborted]");
						}
						if (res.exitCode !== 0 && !res.timedOut && !res.aborted) parts.push(`(exit code ${res.exitCode})`);
						const out = parts.join("\n").trim() || `(exit code ${res.exitCode})`;
						return textResult(out, res.exitCode !== 0 || res.timedOut || res.aborted, res);
					},
				}),
			);
		},
	};
}
