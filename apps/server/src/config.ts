import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_APP_NAME, LEGACY_APP_NAMES, normalizeAppName } from "@app/protocol";

const here = dirname(fileURLToPath(import.meta.url));

export const APP_VERSION = "0.4.0";

export interface AppConfig {
	readonly appName: string;
	readonly port: number;
	readonly host: string;
	readonly dataDir: string;
	readonly pluginsDir: string;
	readonly webDist: string;
	readonly defaultWorkspace: string;
}

export type CliCommand = "start" | "status" | "stop" | "restart" | "migrate" | "backup";

export interface ParsedCli {
	readonly command: CliCommand;
	readonly config: AppConfig;
	readonly help: boolean;
	readonly version: boolean;
}

interface RawFlags {
	port?: string;
	host?: string;
	dataDir?: string;
	pluginsDir?: string;
	workspace?: string;
	webDist?: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, argv: readonly string[] = [], cwd = process.cwd()): AppConfig {
	return buildConfig(env, parseFlags(argv), cwd);
}

export function parseCli(argv: readonly string[] = process.argv.slice(2), env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()): ParsedCli {
	const { command, help, version, flags, unknown } = parseCommand(argv);
	if (unknown.length > 0) {
		throw new Error(`Unknown argument${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Run with --help for usage.`);
	}
	return { command, config: buildConfig(env, flags, cwd), help, version };
}

export function usageText(appName: string = DEFAULT_APP_NAME): string {
	return [
		`Usage: ${appName} [start|status|stop|restart] [options]`,
		"",
		"Commands:",
		`  start              Start the ${appName} server (default)`,
		"  stop               Stop the running server (sends SIGTERM to lock owner)",
		"  restart            Stop then start in the foreground",
		"  status             Print instance lock + health status as JSON",
		"  migrate            Migrate legacy JSON/JSONL data into SQLite (start also auto-migrates)",
		"  backup             Create a consistent SQLite backup under <data-dir>/backups/",
		"",
		"Options:",
		"  --port <n>         Listen port (env APP_PORT, default 8787)",
		"  --host <addr>      Listen host (env APP_HOST, default 127.0.0.1)",
		"  --data-dir <dir>   Data directory (env APP_DATA_DIR, default ./data)",
		"  --plugins-dir <dir> Plugin directory (env APP_PLUGINS_DIR, default <data-dir>/plugins)",
		"  --workspace <dir>  Default workspace directory (env APP_WORKSPACE)",
		"  --web-dist <dir>   Built web assets directory (env APP_WEB_DIST)",
		"  -h, --help         Show this help",
		"  -v, --version      Show the version",
	].join("\n");
}

function buildConfig(env: NodeJS.ProcessEnv, flags: RawFlags, cwd: string): AppConfig {
	const repoRoot = resolve(here, "../../..");
	const defaultDataDir = resolve(repoRoot, "data");
	const defaultWorkspace = repoRoot;
	const rawDataDir = flags.dataDir ?? envValue(env, "DATA_DIR");
	const dataDir = rawDataDir ? resolve(cwd, rawDataDir) : defaultDataDir;
	const rawPluginsDir = flags.pluginsDir ?? envValue(env, "PLUGINS_DIR");
	const rawWorkspace = flags.workspace ?? envValue(env, "WORKSPACE");
	const rawWebDist = flags.webDist ?? envValue(env, "WEB_DIST");
	return {
		appName: normalizeAppName(envValue(env, "NAME")),
		port: toPort(flags.port ?? envValue(env, "PORT"), 8787),
		host: flags.host?.trim() || envValue(env, "HOST") || "127.0.0.1",
		dataDir,
		pluginsDir: rawPluginsDir ? resolve(cwd, rawPluginsDir) : resolve(dataDir, "plugins"),
		webDist: rawWebDist ? resolve(cwd, rawWebDist) : resolve(here, "../../web/dist"),
		defaultWorkspace: rawWorkspace ? resolve(cwd, rawWorkspace) : defaultWorkspace,
	};
}

/** Read APP_<name>, falling back to the prefixes of earlier releases. */
function envValue(env: NodeJS.ProcessEnv, name: string): string | undefined {
	const value = env[`APP_${name}`]?.trim();
	if (value) return value;
	for (const legacy of LEGACY_APP_NAMES) {
		const legacyValue = env[`${legacy.toUpperCase()}_${name}`]?.trim();
		if (legacyValue) return legacyValue;
	}
	return undefined;
}

function parseCommand(argv: readonly string[]): {
	command: CliCommand;
	help: boolean;
	version: boolean;
	flags: RawFlags;
	unknown: string[];
} {
	let command: CliCommand = "start";
	let commandSet = false;
	let help = false;
	let version = false;
	const flags: RawFlags = {};
	const unknown: string[] = [];
	const items = [...argv];
	while (items.length > 0) {
		const arg = items.shift()!;
		if (arg === "-h" || arg === "--help") {
			help = true;
			continue;
		}
		if (arg === "-v" || arg === "--version") {
			version = true;
			continue;
		}
		if (arg === "start" || arg === "status" || arg === "stop" || arg === "restart" || arg === "migrate" || arg === "backup") {
			if (!commandSet) {
				command = arg;
				commandSet = true;
			} else {
				unknown.push(arg);
			}
			continue;
		}
		const [name, inlineValue] = splitFlag(arg);
		const nextValue = () => {
			if (inlineValue !== undefined) return inlineValue;
			const value = items.shift();
			if (value === undefined) {
				unknown.push(`${arg} (missing value)`);
				return undefined;
			}
			return value;
		};
		if (name === "--port") {
			const value = nextValue();
			if (value !== undefined) flags.port = value;
		} else if (name === "--host") {
			const value = nextValue();
			if (value !== undefined) flags.host = value;
		} else if (name === "--data-dir") {
			const value = nextValue();
			if (value !== undefined) flags.dataDir = value;
		} else if (name === "--plugins-dir") {
			const value = nextValue();
			if (value !== undefined) flags.pluginsDir = value;
		} else if (name === "--workspace") {
			const value = nextValue();
			if (value !== undefined) flags.workspace = value;
		} else if (name === "--web-dist") {
			const value = nextValue();
			if (value !== undefined) flags.webDist = value;
		} else {
			unknown.push(arg);
		}
	}
	return { command, help, version, flags, unknown };
}

function parseFlags(argv: readonly string[]): RawFlags {
	return parseCommand(argv).flags;
}

function splitFlag(arg: string): [string, string | undefined] {
	const eq = arg.indexOf("=");
	if (eq < 0) return [arg, undefined];
	return [arg.slice(0, eq), arg.slice(eq + 1)];
}

function toPort(raw: string | undefined, fallback: number): number {
	const n = Number(raw);
	return Number.isInteger(n) && n > 0 && n < 65536 ? n : fallback;
}
