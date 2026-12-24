import type { Express } from "express";
import type { AcpComponent } from "@app/acp";
import {
	McpServerInput,
	SettingsPatchInput,
	SkillDeleteInput,
	SkillSaveInput,
	type PromptPreview,
	type PromptPreviewSection,
	type SettingsView,
	type SkillInfo,
	type ToolInfo,
	type ToolsView,
} from "@app/protocol";
import { handle } from "../../http/handle.js";
import { badRequest, notFound } from "../../infra/errors.js";
import { DEFAULT_APPROVAL_RULES, resolveApprovalRules } from "../chat/approval-policy.js";
import type { McpService } from "../mcp/index.js";
import type { MemoryService } from "../memory/index.js";
import { buildToolSearchGuideline, DEFAULT_DEFERRED_TOOLS, resolveDeferredTools } from "../tools/deferred.js";
import { listBuiltinTools } from "../tools/index.js";
import {
	composePromptSections,
	discoverWorkspacePromptContext,
	formatSkillFile,
	prepareSessionPrompt,
	slugifySkillName,
} from "../prompts/index.js";
import type { WorkspaceService } from "../workspaces/index.js";
import { builtinPromptProfiles } from "../prompts/profiles.js";
import { DEFAULT_SYSTEM_PROMPT } from "./defaults.js";
import { normalizeMcpServer, type SettingsService } from "./service.js";

export interface SettingsRouteDeps {
	settings: SettingsService;
	workspaces: WorkspaceService;
	mcp: McpService;
	acp?: AcpComponent;
	memory?: MemoryService;
}

function queryString(value: unknown, name: string): string {
	if (typeof value === "string") return value;
	if (value === undefined) return "";
	throw badRequest(`${name} must be a string`);
}

export function registerSettingsRoutes(app: Express, deps: SettingsRouteDeps): void {
	const discover = async (workspaceId: string) => {
		const workspace = await deps.workspaces.getRecord(workspaceId);
		const backend = await deps.workspaces.getBackend(workspaceId);
		const context = await discoverWorkspacePromptContext(workspace, backend);
		return { workspace, backend, context };
	};

	app.get("/api/settings", handle(async (req) => {
		const workspaceId = queryString(req.query.workspaceId, "workspaceId");
		const stored = await deps.settings.get();
		let skills: SkillInfo[] = [];
		if (workspaceId) {
			try {
				const { context } = await discover(workspaceId);
				skills = context.skills.map((s) => ({
					name: s.name,
					description: s.description,
					filePath: s.filePath,
					enabled: !stored.disabledSkills.includes(s.name),
					source: s.source,
					content: s.content,
					editable: Boolean(s.relativeDir),
				}));
			} catch {
				// Workspace may have been removed; still return global settings.
			}
		}
		const defaults = [...DEFAULT_DEFERRED_TOOLS];
		const view: SettingsView = {
			promptProfiles: stored.promptProfiles,
			activePromptProfileId: stored.activePromptProfileId,
			defaultPromptProfiles: builtinPromptProfiles(),
			defaultSystemPrompt: DEFAULT_SYSTEM_PROMPT,
			extraPrompts: stored.extraPrompts,
			disabledSkills: stored.disabledSkills,
			skills,
			mcpServers: stored.mcpServers,
			disabledTools: stored.disabledTools,
			approvalEnabled: stored.approvalEnabled,
			approvalRules: resolveApprovalRules(stored.approvalRules),
			defaultApprovalRules: DEFAULT_APPROVAL_RULES.map((rule) => ({ ...rule })),
			subagentMaxDepth: stored.subagentMaxDepth,
			subagentAutoContinue: stored.subagentAutoContinue,
			linkCrossWorkspace: stored.linkCrossWorkspace,
			linkAutoContinue: stored.linkAutoContinue,
			deferredTools: resolveDeferredTools(stored),
			defaultDeferredTools: defaults,
			sounds: stored.sounds,
			notifications: stored.notifications,
			shortcuts: stored.shortcuts,
			auto: stored.auto,
			terminalCommands: stored.terminalCommands,
		};
		return view;
	}));

	app.patch("/api/settings", handle(async (req) => {
		const patch = SettingsPatchInput.parse(req.body);
		const updated = await deps.settings.update(patch);
		deps.mcp.reload();
		return {
			ok: true,
			promptProfiles: updated.promptProfiles,
			activePromptProfileId: updated.activePromptProfileId,
			defaultPromptProfiles: builtinPromptProfiles(),
			defaultSystemPrompt: DEFAULT_SYSTEM_PROMPT,
			extraPrompts: updated.extraPrompts,
			disabledSkills: updated.disabledSkills,
			mcpServers: updated.mcpServers,
			disabledTools: updated.disabledTools,
			approvalEnabled: updated.approvalEnabled,
			approvalRules: resolveApprovalRules(updated.approvalRules),
			defaultApprovalRules: DEFAULT_APPROVAL_RULES.map((rule) => ({ ...rule })),
			subagentMaxDepth: updated.subagentMaxDepth,
			subagentAutoContinue: updated.subagentAutoContinue,
			linkCrossWorkspace: updated.linkCrossWorkspace,
			linkAutoContinue: updated.linkAutoContinue,
			deferredTools: resolveDeferredTools(updated),
			defaultDeferredTools: [...DEFAULT_DEFERRED_TOOLS],
			sounds: updated.sounds,
			notifications: updated.notifications,
			shortcuts: updated.shortcuts,
			auto: updated.auto,
		};
	}));

	// ---- Tools manager: built-in engine tools + tools discovered from enabled MCP servers ----
	app.get("/api/settings/tools", handle(async () => {
		const stored = await deps.settings.get();
		const disabled = new Set(stored.disabledTools);
		const effectiveDeferred = resolveDeferredTools(stored);
		const deferred = new Set(effectiveDeferred);
		const builtin = await listBuiltinTools();
		const tools: ToolInfo[] = builtin.map((tool) => ({
			name: tool.name,
			namespace: tool.namespace,
			source: "builtin",
			description: tool.description,
			parameters: tool.parameters,
			capabilities: tool.capabilities,
			readOnly: tool.readOnly,
			enabled: !disabled.has(tool.name),
			exposure: tool.exposure,
			deferred: deferred.has(tool.name),
			chars: tool.name.length + tool.description.length + JSON.stringify(tool.parameters).length,
			...(tool.promptGuideline ? { promptGuideline: tool.promptGuideline } : {}),
		}));
		// Built-in ACP component tools are listed as built-in tools so they can be inspected,
		// disabled or deferred like any other tool.
		if (deps.acp) {
			for (const tool of deps.acp.toolDefinitions) {
				tools.push({
					name: tool.name,
					namespace: "acp",
					source: "builtin",
					description: tool.description,
					parameters: tool.parameters,
					capabilities: [],
					readOnly: tool.readOnly,
					enabled: !disabled.has(tool.name),
					exposure: "direct",
					deferred: deferred.has(tool.name),
					chars: tool.name.length + tool.description.length + JSON.stringify(tool.parameters).length,
				});
			}
		}
		let mcpErrors: ToolsView["mcpErrors"] = [];
		try {
			const { tools: mcpTools, errors } = await deps.mcp.getRuntimeToolsDetailed();
			mcpErrors = errors;
			for (const tool of mcpTools) {
				tools.push({
					name: tool.registeredName,
					namespace: "mcp",
					source: "mcp",
					serverId: tool.serverId,
					serverName: tool.serverName,
					description: tool.description,
					parameters: tool.parameters,
					// MCP servers self-report read-only-ness only through `readOnlyHint`; we conservatively treat them as mutating.
					capabilities: [],
					readOnly: false,
					enabled: !disabled.has(tool.registeredName),
					exposure: "direct",
					deferred: deferred.has(tool.registeredName),
					chars: tool.registeredName.length + tool.description.length + JSON.stringify(tool.parameters).length,
				});
			}
		} catch (error) {
			console.warn(`[app] failed to list MCP tools: ${error instanceof Error ? error.message : String(error)}`);
		}
		const view: ToolsView = {
			tools,
			disabledTools: stored.disabledTools,
			deferredTools: effectiveDeferred,
			defaultDeferredTools: [...DEFAULT_DEFERRED_TOOLS],
			mcpErrors,
		};
		return view;
	}));

	app.get("/api/settings/prompt", handle(async (req) => {
		const workspaceId = queryString(req.query.workspaceId, "workspaceId");
		if (!workspaceId) throw badRequest("workspaceId is required");
		const stored = await deps.settings.get();
		const workspace = await deps.workspaces.getRecord(workspaceId);
		const backend = await deps.workspaces.getBackend(workspaceId);
		// Same bootstrap the chat runtime uses (profile, workspace/context/skills sections, memory sections).
		const prompt = await prepareSessionPrompt({
			settings: stored,
			workspace,
			backend,
			...(deps.memory ? { memory: deps.memory } : {}),
		});
		const profile = prompt.profile;

		// The engine appends the `promptGuideline` of every active tool as a `## Tool Guidelines` section
		// at the end of the system prompt on each request; include it so the full preview matches reality.
		const disabled = new Set(stored.disabledTools);
		let guidelines: string[] = [];
		try {
			const builtin = await listBuiltinTools();
			const dynamicDeferred = resolveDeferredTools(stored);
			guidelines = builtin
				.filter((tool) => !disabled.has(tool.name) && tool.promptGuideline?.trim())
				.map((tool) =>
					tool.name === "tool_search"
						? buildToolSearchGuideline(dynamicDeferred)
						: tool.promptGuideline!.trim(),
				);
		} catch {
			guidelines = [];
		}
		const guidanceSections: PromptPreviewSection[] =
			guidelines.length > 0
				? [
						{
							id: "tool-guidelines",
							title: "工具准则（引擎附加）",
							priority: 200,
							content: ["## Tool Guidelines", ...guidelines.map((g) => `- ${g}`)].join("\n"),
						},
					]
				: [];
		const sections = [...prompt.promptSections, ...guidanceSections].sort((a, b) => a.priority - b.priority);
		const preview: PromptPreview = {
			workspaceId,
			workspaceName: workspace.name,
			remote: workspace.kind === "ssh",
			profileId: profile.id,
			profileName: profile.name,
			sections: sections.map((s) => ({ id: s.id, title: s.title, priority: s.priority, content: s.content })),
			fullPrompt: composePromptSections(sections),
		};
		return preview;
	}));

	app.post("/api/settings/mcp/test", handle(async (req) => {
		const input = McpServerInput.parse(req.body);
		const record = normalizeMcpServer({
			id: input.id || "test",
			name: input.name,
			enabled: input.enabled !== false,
			transport: input.transport,
			...(input.command !== undefined ? { command: input.command } : {}),
			...(input.args !== undefined ? { args: input.args } : {}),
			...(input.env !== undefined ? { env: input.env } : {}),
			...(input.url !== undefined ? { url: input.url } : {}),
		});
		return deps.mcp.testServer(record);
	}));

	// ---- Skills manager: create / update / delete workspace skills ----
	app.put("/api/settings/skills", handle(async (req) => {
		const input = SkillSaveInput.parse(req.body);
		const { workspace, backend, context } = await discover(input.workspaceId);
		const existing = input.originalName ? context.skills.find((s) => s.name === input.originalName) : undefined;
		if (input.originalName && !existing) throw notFound("Skill");
		const slug = slugifySkillName(input.name);
		const editingInPlace = Boolean(existing?.relativeDir && existing.name === input.name);
		let targetRel = editingInPlace ? existing!.relativeDir! : `.pi/skills/${slug}`;
		if (!editingInPlace) {
			const taken = new Set(context.skills.filter((s) => s.name !== existing?.name && s.relativeDir).map((s) => s.relativeDir!));
			let candidate = targetRel;
			let n = 2;
			while (taken.has(candidate)) candidate = `.pi/skills/${slug}-${n++}`;
			targetRel = candidate;
		}
		await backend.writeFile(`${targetRel}/SKILL.md`, formatSkillFile(input.name, input.description, input.content));
		if (existing?.relativeDir && existing.relativeDir !== targetRel) {
			const fs = await deps.workspaces.getFs(workspace.id);
			await fs.remove(existing.relativeDir).catch(() => {});
		}
		return { ok: true, name: input.name, path: `${targetRel}/SKILL.md` };
	}));

	app.post("/api/settings/skills/delete", handle(async (req) => {
		const input = SkillDeleteInput.parse(req.body);
		const { workspace, context } = await discover(input.workspaceId);
		const skill = context.skills.find((s) => s.name === input.name);
		if (!skill) throw notFound("Skill");
		if (!skill.relativeDir) throw badRequest("Only skills inside the workspace can be deleted here; global skills are read-only");
		const fs = await deps.workspaces.getFs(workspace.id);
		await fs.remove(skill.relativeDir);
		return { ok: true };
	}));
}
