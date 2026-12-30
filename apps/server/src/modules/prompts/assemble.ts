import type { ConversationPermission } from "@app/protocol";
import { formatContextFilesSection, formatSkillsSection } from "@app/engine";
import { DEFAULT_SYSTEM_PROMPT } from "../settings/defaults.js";
import type { StoredSettings } from "../settings/service.js";
import type { WorkspaceRecord } from "../workspaces/index.js";
import type { WorkspacePromptContext } from "./context.js";
import { resolveActivePromptProfile } from "./profiles.js";

export interface PromptSection {
	id: string;
	title: string;
	priority: number;
	content: string;
}

/** Fixed formatting contract for explicit previewable-file blocks (kept outside editable profiles so every model sees it). */
export const FILE_CARD_PROMPT_SECTION = `## File cards
When you want to show a workspace file that the user can click to preview, emit a \`file\` fenced block with one file path per line (workspace-relative paths are preferred; absolute paths and \`~/...\` are supported):
\`\`\`file
path/to/file.ext
\`\`\`
Use a file block only when you are intentionally presenting files the user may open (e.g. files you changed, created, or key files being discussed). For ordinary filename or path mentions inside explanations, keep them as inline code in prose and do not create a file block or link.

Images (png/jpg/jpeg/gif/webp/bmp/avif/svg), video (mp4/m4v/webm/mov/mkv/avi/ogv) and audio (mp3/wav/ogg/flac/m4a/aac/opus) listed in a file block are rendered **inline** in the conversation: the picture is shown directly and video/audio get a player the user can play immediately. Use a file block whenever the user should actually see or hear a media file — do not describe it in prose only, and never inline base64 data instead.`;

/** Fixed formatting contract for rich preview blocks (mermaid diagrams, sandboxed HTML snippets, SVG). */
export const RICH_BLOCKS_PROMPT_SECTION = `## Rich preview blocks
Besides plain Markdown, you may use these fenced blocks when they genuinely help the explanation (each must be a top-level block, never inside a list or blockquote):
- \`mermaid\` — Mermaid diagrams (flowcharts, sequence, state, class, ER, gantt, pie, etc.). Use valid Mermaid syntax, keep node labels short, and quote labels that contain spaces or punctuation:
\`\`\`mermaid
flowchart LR
  A[Input] --> B{Valid?}
  B -- Yes --> C[Render]
\`\`\`
- \`html\` — a self-contained HTML snippet (inline CSS and JavaScript are allowed) rendered as an interactive sandboxed preview inside the reply. Use it for small interactive demos, widgets, styled cards or visualizations. It cannot access the parent page, cookies or local files, so do not rely on external build tools or local assets.
- \`svg\` — a standalone SVG document for vector illustrations or custom diagrams.
- \`echarts\` — an Apache ECharts option object written as pure JSON or JSON5 (double-quoted strings, no JavaScript functions, no callbacks). Use it for data charts (line, bar, pie, scatter, radar, gauge, heatmap, candlestick, etc.) when numbers or trends are better shown visually:
\`\`\`echarts
{
  "tooltip": { "trigger": "axis" },
  "xAxis": { "type": "category", "data": ["Mon", "Tue", "Wed"] },
  "yAxis": { "type": "value" },
  "series": [{ "type": "bar", "data": [120, 200, 150] }]
}
\`\`\`
Prefer ordinary Markdown (headings, lists, tables, fenced code with a language) for normal prose. Use rich blocks only when a diagram, interactive preview, vector illustration or data chart communicates better than text; never wrap an entire answer in one.`;

/** Permission-mode line appended to the workspace section so the model knows its filesystem/command boundary. */
function permissionLine(permission: ConversationPermission, remote: boolean): string | null {
	if (permission === "readonly") {
		return remote
			? "- Permission mode: read-only. Only read-only tools are available; writing files and executing commands (write/edit/bash/bg_task/etc.) are disabled. You may read/search within the remote root."
			: "- Permission mode: read-only. Only read-only tools are available; writing files and executing commands (write/edit/bash/bg_task/etc.) are disabled. You may read/search within the workspace.";
	}
	if (permission === "full") {
		return remote
			? "- Permission mode: full. You may read and write files anywhere on the remote host (absolute paths outside the remote root are allowed); the remote root above remains the default working directory."
			: "- Permission mode: full. You may read and write files anywhere on this machine (absolute paths outside the workspace are allowed); the workspace above remains the default working directory.";
	}
	return null;
}

/** Declare what kind of workspace the tools operate on. Remote SSH workspaces get an explicit, unmistakable persona. */
export function buildWorkspaceSection(workspace: WorkspaceRecord, permission: ConversationPermission = "workspace"): PromptSection {
	if (workspace.kind === "ssh" && workspace.ssh) {
		const { host, port, username } = workspace.ssh;
		const root = workspace.path;
		const localOs = process.platform === "win32" ? "Windows" : process.platform === "darwin" ? "macOS" : "Linux";
		const content = [
			`## Remote SSH workspace (IMPORTANT)`,
			`You are operating inside a REMOTE SSH workspace "${workspace.name}": ${username}@${host}:${port} -> ${root}.`,
			`- Target host: ${username}@${host}:${port}`,
			`- Remote working directory: ${root} (a POSIX path on the remote host)`,
			`- All built-in workspace tools (bash, read, write, edit, ls, grep, find) are ALREADY transparently bridged to execute directly on the remote host inside "${root}".`,
			`- Use normal POSIX relative paths (e.g. "src/index.ts") or remote absolute paths (e.g. "${root}/src/index.ts") directly in read/write/edit/bash/ls/find/grep. Do NOT wrap bash commands in "ssh ..." and do NOT treat this workspace as the local client OS (${localOs}); never use local drive letters, Windows/PowerShell paths, or inspect the local machine.`,
			...(permission === "full" ? [] : [`- Paths outside the remote root are rejected.`]),
			...(permissionLine(permission, true) ? [permissionLine(permission, true)!] : []),
		].join("\n");
		return { id: "workspace", title: "远程 SSH 工作区声明", priority: 15, content };
	}
	return {
		id: "workspace",
		title: "本地工作区声明",
		priority: 15,
		content: [
			"## Workspace",
			`- Local workspace "${workspace.name}" at: ${workspace.path}`,
			...(permission === "full"
				? ["- All built-in workspace tools operate with this directory as the default working directory."]
				: ["- All built-in workspace tools operate on this local directory; paths outside it are rejected."]),
			...(permissionLine(permission, false) ? [permissionLine(permission, false)!] : []),
		].join("\n"),
	};
}

export interface BuildPromptSectionsInput {
	settings: StoredSettings;
	workspace: WorkspaceRecord;
	context: WorkspacePromptContext;
	permission?: ConversationPermission;
}

/** Assemble the structured system-prompt sections (base prompt → file cards → rich blocks → workspace → extra prompts → context files → skills). */
/** Cap the total characters of injected context files, truncating the last file and noting omitted ones. */
function limitContextFiles(files: WorkspacePromptContext["contextFiles"], maxChars: number): WorkspacePromptContext["contextFiles"] {
	if (maxChars <= 0 || files.length === 0) return files;
	let remaining = maxChars;
	const out: WorkspacePromptContext["contextFiles"] = [];
	for (let i = 0; i < files.length; i++) {
		const file = files[i]!;
		if (remaining <= 0) break;
		if (file.content.length <= remaining) {
			out.push(file);
			remaining -= file.content.length;
		} else {
			const omitted = file.content.length - remaining;
			out.push({
				...file,
				content: `${file.content.slice(0, remaining)}\n[truncated: ${omitted} chars omitted from ${file.path}]`,
			});
			remaining = 0;
		}
	}
	const omittedFiles = files.length - out.length;
	if (omittedFiles > 0) {
		out.push({ path: "(context limit)", content: `[${omittedFiles} more context file(s) omitted: contextFilesMaxChars=${maxChars} reached]` });
	}
	return out;
}

export function buildPromptSections(input: BuildPromptSectionsInput): PromptSection[] {
	const { settings, workspace, context } = input;
	const profile = resolveActivePromptProfile(settings);
	const strategy = profile.context;
	const sections: PromptSection[] = [];
	sections.push({
		id: "base-soul",
		title: `系统提示词 · ${profile.name}`,
		priority: 10,
		content: profile.systemPrompt.trim() || DEFAULT_SYSTEM_PROMPT,
	});
	sections.push({
		id: "file-cards",
		title: "文件展示块（file）",
		priority: 12,
		content: FILE_CARD_PROMPT_SECTION,
	});
	sections.push({
		id: "rich-blocks",
		title: "富媒体展示块（mermaid / html / svg / echarts）",
		priority: 13,
		content: RICH_BLOCKS_PROMPT_SECTION,
	});
	sections.push(buildWorkspaceSection(workspace, input.permission));
	settings.extraPrompts.forEach((prompt, index) => {
		if (!prompt.enabled || !prompt.content.trim()) return;
		sections.push({
			id: `extra-${prompt.id}`,
			title: `额外提示词 · ${prompt.name || "未命名"}`,
			priority: 20 + index,
			content: `## ${prompt.name || "额外指令"}\n${prompt.content.trim()}`,
		});
	});
	if (strategy.includeContextFiles && context.contextFiles.length > 0) {
		const limited = limitContextFiles(context.contextFiles, strategy.contextFilesMaxChars);
		const text = formatContextFilesSection(limited);
		if (text.trim()) sections.push({ id: "project-context", title: "项目上下文文件", priority: 100, content: text });
	}
	const enabledSkills = strategy.includeSkills
		? context.skills.filter((skill) => !settings.disabledSkills.includes(skill.name))
		: [];
	if (enabledSkills.length > 0) {
		const text = formatSkillsSection(enabledSkills.map((s) => ({ name: s.name, description: s.description, filePath: s.filePath })));
		if (text.trim()) sections.push({ id: "skills", title: "可用 Skills", priority: 110, content: text });
	}
	return sections.filter((section) => section.content.trim().length > 0);
}

export function composePromptSections(sections: readonly PromptSection[]): string {
	return [...sections]
		.sort((a, b) => a.priority - b.priority)
		.map((section) => section.content.trim())
		.filter(Boolean)
		.join("\n\n");
}

export { DEFAULT_SYSTEM_PROMPT };
