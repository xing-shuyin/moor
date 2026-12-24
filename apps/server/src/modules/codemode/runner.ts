import { getQuickJS } from "quickjs-emscripten";
import { describeError as describeThrownError } from "../../infra/errors.js";
import type { CodemodeRunRequest, CodemodeRunResult } from "@app/engine";

export interface CodemodeRunnerOptions {
	/** Max characters returned to the model (head/tail truncation). Default 60000. */
	readonly maxOutputChars?: number;
	/** Max captured console lines. Default 200. */
	readonly maxLogEntries?: number;
	/** Max total characters captured from console.*. Default 12000. */
	readonly maxLogChars?: number;
	/** QuickJS heap limit per script. Default 64 MiB. */
	readonly memoryLimitBytes?: number;
	/** QuickJS stack limit per script. Default 1 MiB. */
	readonly maxStackSizeBytes?: number;
}

const DEFAULTS = {
	maxOutputChars: 60_000,
	maxLogEntries: 200,
	maxLogChars: 12_000,
	memoryLimitBytes: 64 * 1024 * 1024,
	maxStackSizeBytes: 1024 * 1024,
};

function describeError(error: unknown): string {
	if (typeof error === "string") return error;
	if (error && typeof error === "object") {
		const e = error as { name?: unknown; message?: unknown };
		const name = typeof e.name === "string" ? e.name : "";
		const message = typeof e.message === "string" ? e.message : "";
		if (message || name) {
			if (!name || name === "Error") return message || name;
			return `${name}: ${message || name}`;
		}
		try {
			return JSON.stringify(error);
		} catch {
			return String(error);
		}
	}
	return String(error);
}

function stringifyValue(value: unknown): string {
	if (value === undefined) return "";
	if (typeof value === "string") return value;
	try {
		const json = JSON.stringify(value, null, 2);
		return json === undefined ? String(value) : json;
	} catch {
		return String(value);
	}
}

function formatLogArg(value: unknown): string {
	if (typeof value === "string") return value;
	try {
		const json = JSON.stringify(value);
		return json === undefined ? String(value) : json;
	} catch {
		return String(value);
	}
}

function truncateText(text: string, maxChars: number): string {
	if (maxChars <= 0 || text.length <= maxChars) return text;
	const head = Math.floor(maxChars * 0.6);
	const tail = Math.max(0, maxChars - head);
	const omitted = text.length - head - tail;
	return `${text.slice(0, head)}\n...[output truncated: ${omitted} chars omitted; showing ${text.length} chars]...\n${
		tail > 0 ? text.slice(-tail) : ""
	}`;
}

/**
 * QuickJS WASM sandbox runner for the `codemode` tool:
 * - exposes `tools.<name>(args)` backed by host `callTool` (async promises bridged into QuickJS);
 * - captures `console.*` lines;
 * - enforces wall-clock timeout / abort and memory/stack limits;
 * - serializes the script's return value (string as-is, other values pretty-printed JSON).
 *
 * Scripts run as the body of an async function (`await` and top-level `return` are allowed).
 */
export async function runCodemodeScript(
	request: CodemodeRunRequest,
	options: CodemodeRunnerOptions = {},
): Promise<CodemodeRunResult> {
	const maxOutputChars = Math.max(0, Math.floor(options.maxOutputChars ?? DEFAULTS.maxOutputChars));
	const maxLogEntries = Math.max(0, Math.floor(options.maxLogEntries ?? DEFAULTS.maxLogEntries));
	const maxLogChars = Math.max(0, Math.floor(options.maxLogChars ?? DEFAULTS.maxLogChars));
	const memoryLimitBytes = Math.max(1024 * 1024, Math.floor(options.memoryLimitBytes ?? DEFAULTS.memoryLimitBytes));
	const maxStackSizeBytes = Math.max(64 * 1024, Math.floor(options.maxStackSizeBytes ?? DEFAULTS.maxStackSizeBytes));
	const code = typeof request.code === "string" ? request.code : "";
	const timeoutMs = Math.max(1, Math.floor(request.timeoutMs));
	const deadline = Date.now() + timeoutMs;

	if (!code.trim()) {
		return { output: "codemode requires a non-empty `code` string.", isError: true };
	}

	const QuickJS = await getQuickJS();
	const runtime = QuickJS.newRuntime();
	runtime.setMemoryLimit(memoryLimitBytes);
	runtime.setMaxStackSize(maxStackSizeBytes);
	runtime.setInterruptHandler(() => request.signal.aborted || Date.now() >= deadline);

	const logs: string[] = [];
	let logChars = 0;
	let wakeLoop: (() => void) | null = null;
	const wake = () => {
		const fn = wakeLoop;
		wakeLoop = null;
		fn?.();
	};
	const waitForWake = (ms: number) =>
		new Promise<void>((resolve) => {
			let timer: ReturnType<typeof setTimeout> | undefined;
			const done = () => {
				if (timer) clearTimeout(timer);
				if (wakeLoop === done) wakeLoop = null;
				resolve();
			};
			wakeLoop = done;
			timer = setTimeout(done, Math.max(1, ms));
		});

	let vm: ReturnType<typeof runtime.newContext> | null = null;
	const settledDeferreds = new Set<{ dispose(): void; alive: boolean }>();
	try {
		vm = runtime.newContext();
		const ctx = vm;

		// console.* capture
		const pushLog = (level: string, handles: readonly { value: number }[]) => {
			if (maxLogEntries <= 0 || logs.length >= maxLogEntries || logChars >= maxLogChars) return;
			const parts: string[] = [];
			for (const handle of handles) {
				try {
					parts.push(formatLogArg(ctx.dump(handle as never)));
				} catch {
					parts.push("[unprintable]");
				}
			}
			const raw = parts.join(" ").replace(/\r?\n/g, " ⏎ ");
			const remaining = maxLogChars - logChars;
			if (remaining <= 0) return;
			const line = `[${level}] ${raw}`;
			const clipped = line.length > remaining ? `${line.slice(0, remaining)}…` : line;
			logs.push(clipped);
			logChars += clipped.length;
		};
		const consoleHandle = ctx.newObject();
		for (const level of ["log", "info", "warn", "error", "debug"] as const) {
			const fnHandle = ctx.newFunction(level, (...args) => {
				pushLog(level === "debug" ? "log" : level, args as never);
			});
			ctx.setProp(consoleHandle, level, fnHandle);
			fnHandle.dispose();
		}
		ctx.setProp(ctx.global, "console", consoleHandle);
		consoleHandle.dispose();

		const availableNames = new Set(request.tools.map((tool) => tool.name));
		const callHandle = ctx.newFunction("__codemode_call", (nameHandle, argsHandle) => {
			const name = ctx.getString(nameHandle);
			if (!availableNames.has(name)) {
				throw new Error(
					`Tool "${name}" is not available in codemode. Available tools: ${[...availableNames].join(", ") || "(none)"}`,
				);
			}
			if (request.signal.aborted) throw new Error("codemode aborted");
			let rawArgs: unknown;
			try {
				rawArgs = ctx.dump(argsHandle);
			} catch {
				rawArgs = undefined;
			}
			let toolArgs: Record<string, unknown>;
			if (rawArgs === undefined || rawArgs === null) toolArgs = {};
			else if (typeof rawArgs === "object" && !Array.isArray(rawArgs)) toolArgs = rawArgs as Record<string, unknown>;
			else throw new Error(`Tool "${name}" arguments must be a JSON object.`);

			const native = Promise.resolve()
				.then(() => request.callTool(name, toolArgs))
				.then((result) => ctx.newString(JSON.stringify(result ?? { isError: true, text: "" })));
			const deferred = ctx.newPromise(native);
			settledDeferreds.add(deferred);
			deferred.settled.then(() => {
				settledDeferreds.delete(deferred);
				try {
					deferred.dispose();
				} catch {}
				wake();
			});
			return deferred.handle;
		});
		ctx.setProp(ctx.global, "__codemode_call", callHandle);
		callHandle.dispose();

		const toolNamesJson = JSON.stringify([...availableNames]);
		const setup = ctx.evalCode(
			`(function () {
				const call = globalThis.__codemode_call;
				const tools = Object.create(null);
				for (const name of ${toolNamesJson}) {
					tools[name] = function (args) {
						return call(name, args === undefined || args === null ? {} : args).then(function (json) {
							return JSON.parse(json);
						});
					};
				}
				const frozen = Object.freeze(tools);
				globalThis.tools = new Proxy(frozen, {
					get(target, prop) {
						if (typeof prop === "string" && !(prop in target)) {
							const available = Object.keys(target).join(", ");
							throw new Error(
								'Tool "' + prop + '" is not available in codemode. Available tools: ' + (available || "(none)")
							);
						}
						return target[prop];
					},
				});
				delete globalThis.__codemode_call;
			})()`,
			"codemode-setup.js",
		);
		if (setup.error) {
			const cause = ctx.dump(setup.error);
			setup.error.dispose();
			return { output: describeError(cause), isError: true, logs: [...logs] };
		}
		setup.value.dispose();

		const wrapped = `(async () => {
			const __codemode_value = await (async () => {
				"use strict";
${code}
			})();
			if (__codemode_value === undefined) return "";
			if (typeof __codemode_value === "string") return __codemode_value;
			try {
				const __codemode_json = JSON.stringify(__codemode_value, null, 2);
				return __codemode_json === undefined ? String(__codemode_value) : __codemode_json;
			} catch {
				return String(__codemode_value);
			}
		})()`;

		const evaluated = ctx.evalCode(wrapped, "codemode.js");
		if (evaluated.error) {
			const cause = ctx.dump(evaluated.error);
			evaluated.error.dispose();
			const timedOut = Date.now() >= deadline && !request.signal.aborted;
			return {
				output: timedOut ? `codemode timed out after ${timeoutMs}ms.` : describeError(cause),
				isError: true,
				logs: [...logs],
				...(timedOut ? { timedOut: true } : {}),
				...(request.signal.aborted ? { aborted: true } : {}),
			};
		}

		const promiseHandle = evaluated.value;
		const resolvedNative = ctx.resolvePromise(promiseHandle);
		let resolved: { ok: true; value: unknown } | { ok: false; error: string } | null = null;
		resolvedNative.then(
			(result) => {
				if (result.error) {
					try {
						resolved = { ok: false, error: describeError(ctx.dump(result.error)) };
						result.error.dispose();
					} catch (error) {
						resolved = { ok: false, error: describeThrownError(error) };
					}
				} else {
					try {
						resolved = { ok: true, value: ctx.dump(result.value) };
						result.value.dispose();
					} catch (error) {
						resolved = { ok: false, error: describeThrownError(error) };
					}
				}
				wake();
			},
			(error) => {
				resolved = { ok: false, error: describeThrownError(error) };
				wake();
			},
		);

		let jobError: string | undefined;
		while (!resolved) {
			if (request.signal.aborted || Date.now() >= deadline) break;
			try {
				const jobs = runtime.executePendingJobs();
				if (jobs.error) {
					try {
						jobError = describeError(ctx.dump(jobs.error));
						jobs.error.dispose();
					} catch {}
				}
			} catch (error) {
				jobError = describeThrownError(error);
			}
			// Flush native microtasks (resolvedNative.then / host promise continuations).
			await Promise.resolve();
			if (resolved) break;
			if (request.signal.aborted || Date.now() >= deadline) break;
			const remaining = Math.max(0, deadline - Date.now());
			await waitForWake(Math.min(25, remaining));
		}

		const timedOut = Date.now() >= deadline && !request.signal.aborted;
		const aborted = request.signal.aborted;
		try {
			promiseHandle.dispose();
		} catch {}

		const outcome = resolved as { ok: true; value: unknown } | { ok: false; error: string } | null;
		if (!outcome) {
			if (timedOut) {
				return { output: `codemode timed out after ${timeoutMs}ms.`, isError: true, logs: [...logs], timedOut: true };
			}
			if (aborted) {
				return { output: "codemode aborted.", isError: true, logs: [...logs], aborted: true };
			}
			return {
				output: jobError || "codemode script did not settle.",
				isError: true,
				logs: [...logs],
			};
		}

		if (!outcome.ok) {
			return { output: outcome.error, isError: true, logs: [...logs], ...(timedOut ? { timedOut: true } : {}) };
		}

		return {
			output: truncateText(stringifyValue(outcome.value), maxOutputChars),
			isError: false,
			logs: [...logs],
		};
	} finally {
		for (const deferred of settledDeferreds) {
			try {
				if (deferred.alive) deferred.dispose();
			} catch {}
		}
		try {
			vm?.dispose();
		} catch {}
		try {
			runtime.dispose();
		} catch {}
	}
}
