import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import type { TerminalCommandDef } from "@app/protocol";
import type { ProjectFs, WorkspaceRecord } from "../workspaces/types.js";
import { resolveRemoteInside } from "../workspaces/paths.js";
import { resolveLocalInside } from "../workspaces/paths.js";

export type ProjectPackageManager = "npm" | "pnpm" | "yarn" | "bun";

export interface DetectedProjectCommand extends TerminalCommandDef {
	source: string;
}

export interface ProjectCommandsResult {
	cwd: string;
	packageManager: ProjectPackageManager;
	scripts: Record<string, string>;
	commands: DetectedProjectCommand[];
}

const MAX_SCRIPTS = 60;
const MAX_EXTRA = 40;

function runScriptCommand(pm: ProjectPackageManager, scriptName: string): string {
	if (pm === "npm") {
		return scriptName === "start" || scriptName === "test"
			? `npm ${scriptName}`
			: `npm run ${scriptName}`;
	}
	if (pm === "yarn") return `yarn ${scriptName}`;
	if (pm === "bun") return `bun run ${scriptName}`;
	return `pnpm ${scriptName}`;
}

function detectPackageManager(files: Map<string, string>, declared?: unknown): ProjectPackageManager {
	if (typeof declared === "string") {
		const name = declared.split("@")[0]?.trim();
		if (name === "npm" || name === "pnpm" || name === "yarn" || name === "bun") return name;
	}
	if (files.has("pnpm-lock.yaml")) return "pnpm";
	if (files.has("yarn.lock")) return "yarn";
	if (files.has("bun.lockb") || files.has("bun.lock")) return "bun";
	return "npm";
}

function parseMakefileTargets(text: string): TerminalCommandDef[] {
	const out: TerminalCommandDef[] = [];
	const seen = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		if (/^\s*(?:#|\.)/.test(line) || !line.includes(":")) continue;
		const match = /^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*:(?![=])/.exec(line);
		if (!match) continue;
		const target = match[1]!;
		if (target.startsWith(".") || seen.has(target)) continue;
		seen.add(target);
		out.push({ name: `make ${target}`, command: `make ${target}` });
		if (out.length >= MAX_EXTRA) break;
	}
	return out;
}

function parseJustfileRecipes(text: string): TerminalCommandDef[] {
	const out: TerminalCommandDef[] = [];
	const seen = new Set<string>();
	for (const line of text.split(/\r?\n/)) {
		if (/^\s*(?:alias|export|set)\b/.test(line)) continue;
		const match = /^([A-Za-z][A-Za-z0-9_-]*)(?:\s+[^:=]+)?\s*:(?:\s+[^#]*)?(?:#.*)?$/.exec(line);
		if (!match) continue;
		const recipe = match[1]!;
		if (seen.has(recipe)) continue;
		seen.add(recipe);
		out.push({ name: `just ${recipe}`, command: `just ${recipe}` });
		if (out.length >= MAX_EXTRA) break;
	}
	return out;
}

function parsePyprojectScripts(text: string): TerminalCommandDef[] {
	const out: TerminalCommandDef[] = [];
	const seen = new Set<string>();
	let section = "";
	for (const rawLine of text.split(/\r?\n/)) {
		const line = rawLine.trim();
		if (!line || line.startsWith("#")) continue;
		const sec = /^\[([^\]]+)\]$/.exec(line);
		if (sec) {
			section = sec[1]!.trim();
			continue;
		}
		const kv = /^"?([A-Za-z0-9_.-]+)"?\s*=\s*(.+)$/.exec(line);
		if (!kv) continue;
		const key = kv[1]!;
		if (seen.has(key)) continue;
		let command: string | undefined;
		if (section === "tool.pdm.scripts") command = `pdm run ${key}`;
		else if (section === "tool.poe.tasks") command = `poe ${key}`;
		else if (["project.scripts", "tool.poetry.scripts", "tool.uv.scripts"].includes(section)) {
			command = `uv run ${key}`;
		}
		if (!command) continue;
		seen.add(key);
		out.push({ name: key, command });
		if (out.length >= MAX_EXTRA) break;
	}
	return out;
}

function parseCargoCommands(text: string): TerminalCommandDef[] {
	const cmds: TerminalCommandDef[] = [
		{ name: "cargo build", command: "cargo build" },
		{ name: "cargo test", command: "cargo test" },
		{ name: "cargo check", command: "cargo check" },
	];
	if (text.includes("[[bin]]")) cmds.unshift({ name: "cargo run", command: "cargo run" });
	return cmds;
}

async function readTextSafe(fs: ProjectFs, rel: string): Promise<string | undefined> {
	try {
		const file = await fs.read(rel);
		return file.kind === "text" ? file.content : undefined;
	} catch {
		return undefined;
	}
}

/** Join a workspace-relative directory with a relative cwd (or absolute path inside the workspace). */
export function resolveCommandCwd(workspace: WorkspaceRecord, relCwd?: string): { rel: string; abs: string } {
	const base = workspace.path.replace(/[\\/]+$/, "");
	const raw = (relCwd ?? "").trim();
	if (workspace.kind === "ssh") {
		const abs = raw ? resolveRemoteInside(base, raw) : base;
		const rel = abs === base ? "" : abs.slice(base.length + 1);
		return { rel, abs };
	}
	const abs = raw ? resolveLocalInside(base, raw) : base;
	const rel = abs === base ? "" : abs.slice(base.length + 1).replace(/\\/g, "/");
	return { rel, abs };
}

/** Scan package.json scripts plus common project task files in `cwd` (relative to the workspace root). */
export async function detectProjectCommands(
	fs: ProjectFs,
	workspace: WorkspaceRecord,
	cwd = "",
): Promise<ProjectCommandsResult> {
	const resolved = resolveCommandCwd(workspace, cwd);
	const files = new Map<string, string>();
	for (const name of [
		"package.json",
		"pnpm-lock.yaml",
		"yarn.lock",
		"bun.lockb",
		"bun.lock",
		"Makefile",
		"makefile",
		"justfile",
		"Justfile",
		"pyproject.toml",
		"Cargo.toml",
	]) {
		const text = await readTextSafe(fs, resolved.rel ? `${resolved.rel}/${name}` : name);
		if (text !== undefined) files.set(name, text);
	}

	let scripts: Record<string, string> = {};
	let packageManager: ProjectPackageManager = detectPackageManager(files);
	const pkgText = files.get("package.json");
	if (pkgText) {
		try {
			const pkg = JSON.parse(pkgText) as { scripts?: unknown; packageManager?: unknown };
			packageManager = detectPackageManager(files, pkg.packageManager);
			if (pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts)) {
				for (const [key, value] of Object.entries(pkg.scripts as Record<string, unknown>)) {
					if (typeof value === "string" && value.trim()) scripts[key] = value;
				}
			}
		} catch {
			// Ignore malformed package.json; still surface other project files.
		}
	}

	const commands: DetectedProjectCommand[] = [];
	for (const [scriptName, body] of Object.entries(scripts).slice(0, MAX_SCRIPTS)) {
		commands.push({
			name: runScriptCommand(packageManager, scriptName),
			command: runScriptCommand(packageManager, scriptName),
			source: "package.json",
		});
		void body;
	}
	const pushAll = (items: TerminalCommandDef[], source: string) => {
		for (const item of items) {
			commands.push({ ...item, source });
			if (commands.length >= MAX_SCRIPTS + MAX_EXTRA * 3) return;
		}
	};
	if (files.has("Makefile")) pushAll(parseMakefileTargets(files.get("Makefile")!), "Makefile");
	else if (files.has("makefile")) pushAll(parseMakefileTargets(files.get("makefile")!), "makefile");
	if (files.has("justfile")) pushAll(parseJustfileRecipes(files.get("justfile")!), "justfile");
	else if (files.has("Justfile")) pushAll(parseJustfileRecipes(files.get("Justfile")!), "Justfile");
	if (files.has("pyproject.toml")) {
		pushAll(parsePyprojectScripts(files.get("pyproject.toml")!), "pyproject.toml");
	}
	if (files.has("Cargo.toml")) pushAll(parseCargoCommands(files.get("Cargo.toml")!), "Cargo.toml");

	return { cwd: resolved.rel, packageManager, scripts, commands };
}

/** Merge custom commands and project-detected commands, putting custom ones first and deduplicating by command. */
export function mergeCommands(
	custom: TerminalCommandDef[],
	detected: DetectedProjectCommand[],
): { custom: TerminalCommandDef[]; detected: DetectedProjectCommand[] } {
	const seenCommands = new Set<string>();
	const customOut: TerminalCommandDef[] = [];
	for (const item of custom) {
		const key = item.command.trim();
		if (seenCommands.has(key)) continue;
		seenCommands.add(key);
		customOut.push({ name: item.name, command: item.command, ...(item.cwd ? { cwd: item.cwd } : {}) });
	}
	const detectedOut: DetectedProjectCommand[] = [];
	for (const item of detected) {
		const key = item.command.trim();
		if (seenCommands.has(key)) continue;
		seenCommands.add(key);
		detectedOut.push(item);
	}
	return { custom: customOut, detected: detectedOut };
}

/** Expand command template placeholders. Supported: ${pwd} (absolute working directory). */
export function expandCommandTemplate(template: string, cwdAbs: string): string {
	return template.replace(/\$\{pwd\}/g, cwdAbs);
}

export interface AgentCliItem {
	id: string;
	name: string;
	/** Full command line inserted into the terminal (bin + args). */
	command: string;
	bin: string;
	args: string;
	defaultArgs: string;
	resolvedPath: string;
}

interface AgentCliDef {
	bin: string;
	name: string;
	defaultArgs?: string;
	aliases?: string[];
}

const AGENT_CLI_CATALOG: AgentCliDef[] = [
	{ bin: "claude", name: "Claude Code" },
	{ bin: "codex", name: "Codex CLI" },
	{ bin: "gemini", name: "Gemini CLI" },
	{ bin: "opencode", name: "OpenCode" },
	{ bin: "kimi", name: "Kimi CLI" },
	{ bin: "qwen", name: "Qwen Code" },
	{ bin: "crush", name: "Crush" },
	{ bin: "cursor-agent", name: "Cursor Agent", aliases: ["agent"] },
	{ bin: "copilot", name: "GitHub Copilot CLI" },
	{ bin: "goose", name: "Goose" },
	{ bin: "aider", name: "Aider" },
	{ bin: "amp", name: "Amp" },
	{ bin: "agy", name: "Antigravity CLI" },
	{ bin: "droid", name: "Droid" },
	{ bin: "pi", name: "Pi" },
];

const agentArgsFile = (dataDir: string): string => path.join(dataDir, "terminal-agent-cli-args.json");

function loadAgentArgsOverrides(dataDir: string): Record<string, string> {
	try {
		const raw = JSON.parse(fs.readFileSync(agentArgsFile(dataDir), "utf8")) as Record<string, unknown>;
		const out: Record<string, string> = {};
		for (const [k, v] of Object.entries(raw)) if (typeof v === "string") out[k] = v;
		return out;
	} catch {
		return {};
	}
}

function resolveOnPath(names: string[]): string | null {
	const finder = process.platform === "win32" ? "where.exe" : "which";
	for (const name of names) {
		try {
			const out = execFileSync(finder, [name], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] });
			const first = out.split(/\r?\n/).map((s) => s.trim()).find(Boolean);
			if (first) return first;
		} catch {
			// try next alias
		}
	}
	return null;
}

export function listAgentClis(dataDir: string): AgentCliItem[] {
	const overrides = loadAgentArgsOverrides(dataDir);
	const items: AgentCliItem[] = [];
	for (const def of AGENT_CLI_CATALOG) {
		const resolvedPath = resolveOnPath([def.bin, ...(def.aliases ?? [])]);
		if (!resolvedPath) continue;
		const defaultArgs = def.defaultArgs ?? "";
		const args = overrides[def.bin] ?? defaultArgs;
		items.push({
			id: `agent-cli:${def.bin}`,
			name: def.name,
			command: [def.bin, args].filter(Boolean).join(" "),
			bin: def.bin,
			args,
			defaultArgs,
			resolvedPath,
		});
	}
	return items;
}

export function saveAgentCliArgs(dataDir: string, bin: string, args: string): AgentCliItem[] {
	if (!AGENT_CLI_CATALOG.some((d) => d.bin === bin)) throw new Error(`未知的 Agent CLI：${bin}`);
	if (/[\r\n]/.test(args)) throw new Error("参数不能包含换行符");
	const overrides = loadAgentArgsOverrides(dataDir);
	overrides[bin] = args.trim();
	fs.mkdirSync(dataDir, { recursive: true });
	fs.writeFileSync(agentArgsFile(dataDir), JSON.stringify(overrides, null, 2), "utf8");
	return listAgentClis(dataDir);
}
