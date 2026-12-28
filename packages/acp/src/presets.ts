import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentDialect, PermissionPolicy, ProfileConfig } from "./types.js";

export type PresetId = "claude" | "codex" | "agy" | "kimi" | "opencode";

export interface PresetDefinition {
	id: PresetId;
	title: string;
	description: string;
	env: Record<string, string>;
	dialect?: AgentDialect;
	modulePackage?: string;
	moduleEntry?: string;
	wrapperNames: string[];
	npxPackage?: string;
	authNote: string;
	installHint?: string;
}

export interface PresetLaunch {
	command: string;
	args: string[];
	source: "local-package" | "known-path" | "path";
	path: string;
	version?: string;
}

export interface PresetProfileOptions {
	id?: string;
	name?: string;
	policy?: PermissionPolicy;
	description?: string;
	cwd?: string;
	maxConcurrent?: number;
	authMethodId?: string;
	env?: Record<string, string>;
	/** Manual executable override. Unless --args is also given, agy keeps ["acp"], others get []. */
	command?: string;
	args?: string[];
}

export interface PresetResolution {
	profile: ProfileConfig;
	source: string;
	warnings: string[];
}

export interface PresetInfo {
	id: PresetId;
	title: string;
	description: string;
	dialect?: AgentDialect;
	authNote: string;
	installed: PresetLaunch | null;
	fallback?: string;
	installHint?: string;
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO_ROOT = resolve(PACKAGE_ROOT, "..", "..");

export const PRESET_DEFINITIONS: Record<PresetId, PresetDefinition> = {
	claude: {
		id: "claude",
		title: "Claude Code",
		description: "Anthropic Claude Code via @agentclientprotocol/claude-agent-acp",
		env: { CLAUDE_AGENT_ACP_PROTOCOL: "v1" },
		modulePackage: "@agentclientprotocol/claude-agent-acp",
		moduleEntry: "dist/index.js",
		wrapperNames: ["claude-agent-acp"],
		npxPackage: "@agentclientprotocol/claude-agent-acp",
		authNote:
			"Claude Code handles its own login (no ACP auth methods). Sign in with `claude auth login` (or `claude` then /login), or put ANTHROPIC_API_KEY in the profile env.",
	},
	codex: {
		id: "codex",
		title: "Codex",
		description: "OpenAI Codex via @agentclientprotocol/codex-acp",
		env: {},
		modulePackage: "@agentclientprotocol/codex-acp",
		moduleEntry: "dist/index.js",
		wrapperNames: ["codex-acp"],
		npxPackage: "@agentclientprotocol/codex-acp",
		authNote:
			"Run `codex login` (or `codex login --with-api-key`) for ChatGPT/API-key sign-in, or put CODEX_API_KEY / OPENAI_API_KEY in the profile env (authMethodId=api-key is inferred). If authenticate is still required, add --auth-method chat-gpt.",
	},
	agy: {
		id: "agy",
		title: "Antigravity (agy)",
		description: "Google Antigravity CLI over its native `agy acp` stdio server (dialect=antigravity)",
		env: { AGY_CLI_DISABLE_AUTO_UPDATE: "true" },
		dialect: "antigravity",
		wrapperNames: ["agy"],
		authNote:
			"Run `agy login` (or `agy login --no-browser` on headless/SSH; check with `agy login --status`) for Google sign-in, or put GEMINI_API_KEY in the profile env (authMethodId=gemini-api-key is inferred), or use --auth-method agent-platform.",
		installHint: "Install the Antigravity CLI so `agy` is on PATH or at %LOCALAPPDATA%\\agy\\bin\\agy.exe.",
	},
	kimi: {
		id: "kimi",
		title: "Kimi Code CLI",
		description: "Moonshot Kimi Code CLI over its native `kimi acp` stdio server",
		env: {},
		wrapperNames: ["kimi"],
		authNote:
			"Kimi Code CLI handles its own login (do not set authMethodId for terminal login). Run `kimi login` (or `kimi acp --login`) in a terminal to sign in before starting tasks.",
		installHint: "Install Kimi Code CLI so `kimi` is on PATH or at %USERPROFILE%\\.kimi-code\\bin\\kimi.exe.",
	},
	opencode: {
		id: "opencode",
		title: "OpenCode",
		description: "OpenCode over its native `opencode acp` stdio server",
		env: {
			// Isolated data dir avoids clashing with OpenCode desktop's custom SQLite schema.
			XDG_DATA_HOME: join(PACKAGE_ROOT, "..", "..", "data", "opencode-cli"),
			// Provide a Magpie-backed default model without requiring OpenCode account login.
			OPENCODE_CONFIG_CONTENT: JSON.stringify({
				// Without an explicit default, OpenCode picks its free model which fails once free quota is exhausted.
				model: "magpie/kimi-k3.2-flash",
				provider: {
					magpie: {
						name: "Magpie",
						npm: "@ai-sdk/openai-compatible",
						options: { baseURL: process.env.MOOR_MAGPIE_BASE_URL || "http://127.0.0.1:3425/v1", apiKey: "magpie-app" },
						models: {
							"kimi-k3.2-flash": { name: "Kimi K3.2 Flash", limit: { context: 200000, output: 8192 } },
						},
					},
				},
			}),
		},
		wrapperNames: ["opencode"],
		authNote: "Auto-configured with Magpie provider (no OpenCode login needed). Select model `magpie/kimi-k3.2-flash` or change it via Magpie.",
		installHint: "Install the OpenCode CLI via `npm install -g opencode-ai` (not only the desktop app).",
	},
};

export function normalizePresetId(input: string): PresetId | null {
	const value = input.trim().toLowerCase();
	if (value === "claude" || value === "claude-code" || value === "claude-agent-acp") return "claude";
	if (value === "codex" || value === "codex-acp") return "codex";
	if (value === "agy" || value === "antigravity" || value === "antigravity-acp" || value === "agy-acp") return "agy";
	if (value === "kimi" || value === "kimi-code" || value === "kimi-acp" || value === "kimi-code-cli") return "kimi";
	if (value === "opencode" || value === "opencode-acp") return "opencode";
	return null;
}

function isFile(path: string): boolean {
	try {
		return statSync(path).isFile();
	} catch {
		return false;
	}
}

function listDirectories(dir: string): string[] {
	try {
		return readdirSync(dir, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
	} catch {
		return [];
	}
}

function candidateModuleRoots(): string[] {
	const roots: string[] = [];
	const appData = process.env.APPDATA;
	const localAppData = process.env.LOCALAPPDATA;
	const home = homedir();

	if (appData) {
		const fnm = join(appData, "fnm", "node-versions");
		for (const version of listDirectories(fnm)) roots.push(join(fnm, version, "installation", "node_modules"));
		roots.push(join(appData, "npm", "node_modules"));
		const pnpmGlobal = join(appData, "pnpm", "global");
		for (const version of listDirectories(pnpmGlobal)) roots.push(join(pnpmGlobal, version, "node_modules"));
	}
	if (localAppData) {
		roots.push(join(localAppData, "npm", "node_modules"));
		const pnpmGlobal = join(localAppData, "pnpm", "global");
		for (const version of listDirectories(pnpmGlobal)) roots.push(join(pnpmGlobal, version, "node_modules"));
	}
	if (home) {
		const fnm = join(home, ".local", "share", "fnm", "node-versions");
		for (const version of listDirectories(fnm)) roots.push(join(fnm, version, "installation", "lib", "node_modules"));
		const nvm = join(home, ".nvm", "versions", "node");
		for (const version of listDirectories(nvm)) roots.push(join(nvm, version, "lib", "node_modules"));
		const pnpmGlobal = join(home, ".local", "share", "pnpm", "global");
		for (const version of listDirectories(pnpmGlobal)) roots.push(join(pnpmGlobal, version, "node_modules"));
		roots.push(join(home, ".npm-global", "lib", "node_modules"));
		roots.push(join(home, ".bun", "install", "global", "node_modules"));
	}
	for (const entry of (process.env.NODE_PATH ?? "").split(delimiter)) {
		if (entry.trim()) roots.push(entry.trim());
	}
	const execDir = dirname(process.execPath);
	roots.push(join(execDir, "node_modules"), join(execDir, "..", "lib", "node_modules"));
	roots.push(join(PACKAGE_ROOT, "node_modules"), join(REPO_ROOT, "node_modules"));
	return [...new Set(roots.map((root) => resolve(root)))].filter((root) => existsSync(root));
}

function nodeForModuleRoot(root: string): string {
	const parent = dirname(root);
	const candidates =
		process.platform === "win32"
			? [join(parent, "node.exe"), join(parent, "bin", "node.exe")]
			: [join(parent, "bin", "node"), join(parent, "..", "bin", "node")];
	for (const candidate of candidates) {
		if (isFile(candidate)) return resolve(candidate);
	}
	return process.execPath;
}

function detectModulePackage(pkg: string, entry: string): PresetLaunch | null {
	for (const root of candidateModuleRoots()) {
		const pkgDir = join(root, ...pkg.split("/"));
		const entryPath = join(pkgDir, ...entry.split("/"));
		if (!isFile(entryPath)) continue;
		let version: string | undefined;
		try {
			const parsed = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as { version?: unknown };
			if (typeof parsed.version === "string") version = parsed.version;
		} catch {}
		return {
			command: nodeForModuleRoot(root),
			args: [entryPath],
			source: "local-package",
			path: pkgDir,
			...(version ? { version } : {}),
		};
	}
	return null;
}

function findExecutableOnPath(baseNames: string[]): string | null {
	const dirs = (process.env.PATH ?? "")
		.split(delimiter)
		.map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
		.filter(Boolean);
	const extensions =
		process.platform === "win32"
			? (process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
					.split(";")
					.map((ext) => ext.trim().toLowerCase())
					.filter((ext) => ext.length > 0)
			: [];
	for (const dir of dirs) {
		for (const base of baseNames) {
			const names = [base];
			if (process.platform === "win32" && !/\.[A-Za-z0-9]+$/.test(base)) {
				for (const ext of extensions) {
					names.push(`${base}${ext}`);
					names.push(`${base}${ext.toUpperCase()}`);
				}
			}
			for (const name of names) {
				const candidate = join(dir, name);
				if (isFile(candidate)) return candidate;
			}
		}
	}
	return null;
}

function knownAgyPaths(): string[] {
	const home = homedir();
	const paths: string[] = [];
	if (process.platform === "win32") {
		if (process.env.LOCALAPPDATA) paths.push(join(process.env.LOCALAPPDATA, "agy", "bin", "agy.exe"));
		paths.push(join(home, ".local", "bin", "agy.exe"));
	} else {
		paths.push(join(home, ".local", "bin", "agy"), "/usr/local/bin/agy", "/opt/homebrew/bin/agy");
	}
	return paths;
}

function knownKimiPaths(): string[] {
	const home = homedir();
	const paths: string[] = [];
	if (process.platform === "win32") {
		paths.push(join(home, ".kimi-code", "bin", "kimi.exe"));
		if (process.env.LOCALAPPDATA) paths.push(join(process.env.LOCALAPPDATA, "Programs", "kimi-code", "kimi.exe"));
		paths.push(join(home, ".local", "bin", "kimi.exe"));
	} else {
		paths.push(join(home, ".kimi-code", "bin", "kimi"), join(home, ".local", "bin", "kimi"), "/usr/local/bin/kimi");
	}
	return paths;
}

function nativeAcpPreset(id: PresetId): boolean {
	return id === "agy" || id === "kimi" || id === "opencode";
}

function defaultArgs(id: PresetId): string[] {
	return id === "opencode" ? ["acp", "--pure"] : nativeAcpPreset(id) ? ["acp"] : [];
}

function detectOpenCodeBinary(): PresetLaunch | null {
	for (const root of candidateModuleRoots()) {
		const binDir = join(root, "opencode-ai", "bin");
		const exe = join(binDir, process.platform === "win32" ? "opencode.exe" : "opencode");
		if (isFile(exe)) {
			return { command: exe, args: ["acp", "--pure"], source: "local-package", path: binDir };
		}
	}
	return null;
}

/** Finds a locally installed adapter for a built-in preset. */
export function detectPreset(id: PresetId): PresetLaunch | null {
	const def = PRESET_DEFINITIONS[id];
	if (def.modulePackage && def.moduleEntry) {
		const detected = detectModulePackage(def.modulePackage, def.moduleEntry);
		if (detected) return detected;
	}
	if (id === "opencode") {
		const bin = detectOpenCodeBinary();
		if (bin) return bin;
	}
	const knownPaths = id === "agy" ? knownAgyPaths() : id === "kimi" ? knownKimiPaths() : [];
	for (const path of knownPaths) {
		if (isFile(path)) {
			return { command: path, args: defaultArgs(id), source: "known-path", path };
		}
	}
	const wrapper = findExecutableOnPath(def.wrapperNames);
	if (wrapper) {
		return { command: wrapper, args: defaultArgs(id), source: "path", path: wrapper };
	}
	return null;
}

function inferAuthMethod(id: PresetId, env: Record<string, string>): string | undefined {
	if (id === "codex") {
		if (env.CODEX_API_KEY?.trim() || env.OPENAI_API_KEY?.trim()) return "api-key";
		return undefined;
	}
	if (id === "agy") {
		if (env.GEMINI_API_KEY?.trim() || env.GOOGLE_API_KEY?.trim()) return "gemini-api-key";
		if (env.GOOGLE_APPLICATION_CREDENTIALS?.trim()) return "agent-platform";
		return undefined;
	}
	return undefined;
}

/**
 * Pure profile builder from a preset, a detected launch (or null), and user overrides.
 * Exported separately from detection so tests can exercise it without touching the host.
 */
export function buildPresetProfile(id: PresetId, launch: PresetLaunch | null, options: PresetProfileOptions = {}): PresetResolution {
	const def = PRESET_DEFINITIONS[id];
	const warnings: string[] = [];
	let command: string;
	let args: string[];
	let source: string;

	if (options.command?.trim()) {
		command = options.command.trim();
		args = options.args ?? defaultArgs(id);
		source = "custom";
	} else if (launch) {
		command = launch.command;
		args = options.args ?? [...launch.args];
		source = launch.version ? `${launch.source} v${launch.version}` : launch.source;
	} else if (def.npxPackage) {
		command = "npx";
		args = options.args ?? ["-y", def.npxPackage];
		source = "npx-fallback";
		warnings.push(`${def.title} adapter was not found locally; using \`npx -y ${def.npxPackage}\`. Ensure npx is on PATH or pass --command.`);
	} else {
		throw new Error(`${def.title} preset not found. ${def.installHint ?? ""}`.trim());
	}

	const env = { ...def.env, ...(options.env ?? {}) };
	const authMethodId = options.authMethodId ?? inferAuthMethod(id, env);
	const profile: ProfileConfig = {
		id: options.id?.trim() || id,
		name: options.name?.trim() || def.title,
		description: options.description?.trim() || def.description,
		command,
		args,
		...(Object.keys(env).length > 0 ? { env } : {}),
		permissionPolicy: options.policy ?? "ask",
		...(def.dialect ? { dialect: def.dialect } : {}),
		...(options.cwd ? { cwd: options.cwd } : {}),
		...(options.maxConcurrent ? { maxConcurrent: options.maxConcurrent } : {}),
		...(authMethodId ? { authMethodId } : {}),
	};
	return { profile, source, warnings };
}

export function resolvePresetProfile(input: string, options: PresetProfileOptions = {}): PresetResolution {
	const id = normalizePresetId(input);
	if (!id) throw new Error(`unknown preset "${input}" (available: claude, codex, agy, kimi, opencode)`);
	const launch = detectPreset(id);
	return buildPresetProfile(id, launch, options);
}

export function listPresetInfos(): PresetInfo[] {
	return (Object.keys(PRESET_DEFINITIONS) as PresetId[]).map((id) => {
		const def = PRESET_DEFINITIONS[id];
		return {
			id,
			title: def.title,
			description: def.description,
			...(def.dialect ? { dialect: def.dialect } : {}),
			authNote: def.authNote,
			installed: detectPreset(id),
			...(def.npxPackage ? { fallback: `npx -y ${def.npxPackage}` } : {}),
			...(def.installHint ? { installHint: def.installHint } : {}),
		};
	});
}
