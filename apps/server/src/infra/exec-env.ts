import { delimiter } from "node:path";
import { ensureNodeBinOnPath } from "./node-path.js";

export { ensureNodeBinOnPath };

export interface ExecEnvOptions {
	/** Variables to add/replace after inheriting; `undefined` removes the key. */
	overrides?: Readonly<Record<string, string | undefined>>;
	/** Variable names to remove (e.g. App's own internal control-plane tokens). */
	strip?: readonly string[];
	/** Extra PATH entries to prepend. */
	extraPath?: readonly string[];
	/** Set CI=1 so checks/tooling run non-interactively. */
	ci?: boolean;
}

function sameKey(a: string, b: string): boolean {
	return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function deleteKey(env: NodeJS.ProcessEnv, key: string): void {
	for (const existing of Object.keys(env)) {
		if (sameKey(existing, key)) delete env[existing];
	}
}

function findKey(env: NodeJS.ProcessEnv, key: string): string | undefined {
	return Object.keys(env).find((existing) => sameKey(existing, key));
}

function pathKey(env: NodeJS.ProcessEnv): string {
	return findKey(env, "PATH") ?? "PATH";
}

/**
 * One source of child-process environments for the whole server: inherit the full global/process
 * environment as-is, then apply only explicit local adjustments. Never maintains per-language allowlists.
 */
export function execEnv(options: ExecEnvOptions = {}, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...source };
	for (const key of options.strip ?? []) deleteKey(env, key);

	if (options.overrides) {
		for (const [key, value] of Object.entries(options.overrides)) {
			if (value === undefined) {
				deleteKey(env, key);
				continue;
			}
			deleteKey(env, key);
			env[key] = value;
		}
	}

	const extra = [...new Set((options.extraPath ?? []).map((p) => p.trim()).filter(Boolean))];
	if (extra.length > 0) {
		const key = pathKey(env);
		const current = env[key] ?? "";
		const sep = delimiter;
		const normalize = (value: string): string => (process.platform === "win32" ? value.toLowerCase() : value);
		const existing = new Set(current.split(sep).filter(Boolean).map(normalize));
		const prepend = extra.filter((entry) => !existing.has(normalize(entry)));
		if (prepend.length > 0) env[key] = current ? `${prepend.join(sep)}${sep}${current}` : prepend.join(sep);
	}

	if (options.ci) env.CI = "1";
	return env;
}

/**
 * Startup hook on the App process itself: makes the running Node installation reachable from PATH
 * (fnm/desktop shortcuts often omit it). Every child inherits this because child processes use execEnv
 * or Node's default process.env inheritance.
 */
export function applyGlobalExecEnv(env: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath): NodeJS.ProcessEnv {
	ensureNodeBinOnPath(env, execPath);
	return env;
}
