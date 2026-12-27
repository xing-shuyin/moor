import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import {
	discoverPromptContextFiles,
	discoverSkillSummaries,
	type ContextFileEntry,
	type ExecutionBackend,
} from "@app/engine";
import { appDirName, legacyAppDirNames } from "../../identity.js";
import type { WorkspaceRecord } from "../workspaces/index.js";

export interface DiscoveredSkill {
	name: string;
	description: string;
	filePath: string;
	/** "project" | "global" | "remote" */
	source: string;
	/** SKILL.md raw text. */
	content: string;
	/** POSIX path of the skill directory relative to the workspace root (undefined for global skills). */
	relativeDir?: string;
}

export interface WorkspacePromptContext {
	contextFiles: ContextFileEntry[];
	skills: DiscoveredSkill[];
}

const MAX_CONTEXT_BYTES = 512 * 1024;

export function defaultAgentDir(): string {
	return join(homedir(), ".pi", "agent");
}

function readTextSafe(filePath: string): string | null {
	try {
		if (!existsSync(filePath)) return null;
		const st = statSync(filePath);
		if (!st.isFile() || st.size === 0 || st.size > MAX_CONTEXT_BYTES) return null;
		const text = readFileSync(filePath, "utf8");
		if (text.includes("\0")) return null;
		const trimmed = text.trim();
		return trimmed.length > 0 ? trimmed : null;
	} catch {
		return null;
	}
}

/** Parse SKILL.md YAML-ish frontmatter for name/description (mirrors engine's parser). */
export function parseSkillFrontmatter(raw: string, fallbackName: string): { name: string; description: string } {
	const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
	let name = fallbackName;
	let description = "";
	if (match?.[1]) {
		for (const line of match[1].split(/\r?\n/)) {
			const m = line.match(/^\s*(name|description)\s*:\s*(.+?)\s*$/);
			if (!m) continue;
			const val = m[2]!.replace(/^["']|["']$/g, "").trim();
			if (m[1] === "name" && val) name = val;
			else if (m[1] === "description" && val) description = val;
		}
	}
	if (!description) {
		const body = raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
		description =
			body
				.split(/\r?\n/)
				.find((l) => l.trim() && !l.startsWith("#"))
				?.trim()
				.slice(0, 200) ?? "";
	}
	return { name, description };
}

/** Body of SKILL.md without the YAML frontmatter. */
export function skillBody(raw: string): string {
	return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

export function slugifySkillName(name: string): string {
	const slug = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return slug || "skill";
}

/** Build SKILL.md text with YAML frontmatter. */
export function formatSkillFile(name: string, description: string | undefined, content: string): string {
	const desc = (description ?? "").trim();
	return `---\nname: ${name}\n${desc ? `description: ${desc}\n` : ""}---\n\n${content.trim()}\n`;
}

function localRelativeDir(workspaceRoot: string, dir: string): string | undefined {
	const rel = relative(resolve(workspaceRoot), resolve(dir)).replace(/\\/g, "/");
	if (!rel || rel.startsWith("..") || rel === ".") return undefined;
	return rel;
}

function scanLocalSkillDir(workspaceRoot: string, dir: string, source: string, out: Map<string, DiscoveredSkill>): void {
	if (!existsSync(dir)) return;
	let entries;
	try {
		entries = readdirSync(dir, { withFileTypes: true });
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
		const skillDir = join(dir, entry.name);
		const skillFile = join(skillDir, "SKILL.md");
		const raw = readTextSafe(skillFile);
		if (!raw) continue;
		const { name, description } = parseSkillFrontmatter(raw, entry.name);
		if (out.has(name)) continue;
		out.set(name, {
			name,
			description,
			filePath: skillFile.replace(/\\/g, "/"),
			source,
			content: raw,
			...(source === "project" ? { relativeDir: localRelativeDir(workspaceRoot, skillDir) } : {}),
		});
	}
}

function discoverLocalSkills(cwd: string, agentDir: string, homeDir: string = homedir()): DiscoveredSkill[] {
	const out = new Map<string, DiscoveredSkill>();
	const normalizedAgent = resolve(agentDir).replace(/\\/g, "/");
	for (const s of discoverSkillSummaries({ cwd, agentDir })) {
		const filePath = s.filePath.replace(/\\/g, "/");
		const isGlobal = filePath.startsWith(`${normalizedAgent}/`);
		const raw = readTextSafe(s.filePath) ?? "";
		const dir = dirname(s.filePath);
		out.set(s.name, {
			name: s.name,
			description: s.description,
			filePath,
			source: isGlobal ? "global" : "project",
			content: raw,
			...(isGlobal ? {} : { relativeDir: localRelativeDir(cwd, dir) }),
		});
	}
	const home = homeDir;
	scanLocalSkillDir(cwd, join(cwd, ".claude", "skills"), "project", out);
	scanLocalSkillDir(cwd, join(cwd, ".cursor", "skills"), "project", out);
	// Earlier releases' directories first, so the current app directory wins on name clashes.
	for (const dir of legacyAppDirNames()) {
		scanLocalSkillDir(cwd, join(cwd, dir, "skills"), "project", out);
		scanLocalSkillDir(cwd, join(home, dir, "skills"), "global", out);
	}
	scanLocalSkillDir(cwd, join(cwd, appDirName(), "skills"), "project", out);
	scanLocalSkillDir(cwd, join(home, appDirName(), "skills"), "global", out);
	scanLocalSkillDir(cwd, join(home, ".claude", "skills"), "global", out);
	return [...out.values()].sort((a, b) => a.name.localeCompare(b.name));
}

async function readBackendTextSafe(backend: ExecutionBackend, relPath: string): Promise<string | null> {
	try {
		const text = await backend.readFile(relPath);
		if (!text || text.includes("\0") || text.trim().length === 0) return null;
		return text.trim();
	} catch {
		return null;
	}
}

/**
 * Discover prompt context files (AGENTS.md / CLAUDE.md / .pi files) and skills for a workspace.
 * Local workspaces read from disk; remote SSH workspaces read through their ExecutionBackend (remote paths only).
 */
export async function discoverWorkspacePromptContext(
	workspace: WorkspaceRecord,
	backend: ExecutionBackend,
	agentDir: string = defaultAgentDir(),
	/** 可选覆盖全局 skill 扫描根目录（默认 homedir()，测试可传临时目录避免依赖本机已装 skill） */
	homeDir?: string,
): Promise<WorkspacePromptContext> {
	if (workspace.kind === "local") {
		const discovered = discoverPromptContextFiles({ cwd: workspace.path, agentDir });
		const contextFiles: ContextFileEntry[] = [...discovered.contextFiles];
		for (const content of discovered.appendFiles) {
			contextFiles.push({ path: "APPEND_SYSTEM.md", content });
		}
		return { contextFiles, skills: discoverLocalSkills(workspace.path, agentDir, homeDir) };
	}

	// Remote SSH workspace: only inspect the remote root through the backend (never the local filesystem).
	const root = workspace.path;
	const contextFiles: ContextFileEntry[] = [];
	for (const rel of ["AGENTS.md", "CLAUDE.md", ".pi/APPEND_SYSTEM.md", ".pi/SYSTEM.md"]) {
		const content = await readBackendTextSafe(backend, rel);
		if (content) contextFiles.push({ path: `${root}/${rel}`, content });
	}
	const skills = new Map<string, DiscoveredSkill>();
	for (const dir of [
		".pi/skills",
		".agents/skills",
		".claude/skills",
		...legacyAppDirNames().map((name) => `${name}/skills`),
		`${appDirName()}/skills`,
	]) {
		let entries;
		try {
			entries = await backend.listDir(dir);
		} catch {
			continue;
		}
		for (const entry of entries) {
			if (entry.kind !== "dir" && entry.kind !== "symlink") continue;
			const relDir = `${dir}/${entry.name}`;
			const file = `${relDir}/SKILL.md`;
			const raw = await readBackendTextSafe(backend, file);
			if (!raw) continue;
			const { name, description } = parseSkillFrontmatter(raw, entry.name);
			if (skills.has(name)) continue;
			skills.set(name, {
				name,
				description,
				filePath: `${root}/${file}`,
				source: "remote",
				content: raw,
				relativeDir: relDir,
			});
		}
	}
	return { contextFiles, skills: [...skills.values()].sort((a, b) => a.name.localeCompare(b.name)) };
}
