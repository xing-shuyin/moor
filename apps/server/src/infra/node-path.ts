import { delimiter, dirname, resolve } from "node:path";

/**
 * Make sure the directory of the Node binary running App is on PATH for this process (and every child:
 * executor shells + host check commands). This keeps `node` / `npm` / `npx` reachable even when the server
 * was launched from a desktop/shortcut/fnm shell whose PATH did not include the active Node installation.
 */
export function ensureNodeBinOnPath(env: NodeJS.ProcessEnv = process.env, execPath: string = process.execPath): void {
	const nodeDir = dirname(execPath);
	if (!nodeDir) return;
	const key = Object.keys(env).find((k) => k.toLowerCase() === "path") ?? "PATH";
	const current = env[key] ?? "";
	const normalize = (value: string): string => {
		const resolved = resolve(value);
		return process.platform === "win32" ? resolved.toLowerCase() : resolved;
	};
	const parts = current.split(delimiter).filter(Boolean);
	if (parts.some((part) => normalize(part) === normalize(nodeDir))) return;
	env[key] = parts.length > 0 ? `${nodeDir}${delimiter}${current}` : nodeDir;
}
