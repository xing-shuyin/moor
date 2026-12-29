import type { AcpComponent } from "@app/acp";
import {
	textResult,
	type ClaimFilesInput,
	type ModelRef,
	type PluginDef,
	type ThinkingLevel,
	type ToolPolicy,
	type ToolResult,
} from "@app/engine";
import { describeError } from "../../infra/errors.js";
import type { ConversationPermission, PromptContextStrategy } from "@app/protocol";
import type { BgTaskService } from "../bgtasks/index.js";
import type { InteractionService } from "../interactions/index.js";
import type { MagpieService } from "../magpie/index.js";
import type { McpService } from "../mcp/index.js";
import type { MemoryService } from "../memory/index.js";
import { skillBody, type DiscoveredSkill, type PromptSection } from "../prompts/index.js";
import type { SchedulesService } from "../schedules/index.js";
import type { StoredSettings } from "../settings/index.js";
import type { TodoService } from "../todos/index.js";
import {
	buildSessionToolPolicy,
	buildSessionToolset,
	resolveDeferredPolicy,
	type DeferredToolPolicy,
	type SessionHostToolOptions,
	type SessionToolsetHooks,
} from "../tools/index.js";
import { fetchAsText } from "../webtools/index.js";
import type { ConversationLinkFacade, LinkCallerContext, SubagentCallerContext, SubagentFacade } from "./agent-contracts.js";
import { createHostApprovalPlugin } from "./host-approval.js";

function clip(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

/**
 * Everything a main-conversation turn needs to assemble its engine toolset.
 * Kept outside ChatRuntime so the assembly is a pure function of host adapters
 * (testable without booting the server, and the drift guard compares it against the settings catalog).
 */
export interface ChatTurnToolsetInput {
	readonly conversationId: string;
	readonly workspaceId: string;
	readonly workspaceName: string;
	readonly root: string;
	readonly backend: Parameters<typeof buildSessionToolset>[0]["backend"];
	readonly model: ModelRef;
	readonly permission: ConversationPermission;
	readonly interactive: boolean;
	readonly thinkingLevel?: ThinkingLevel;
	readonly settings: StoredSettings;
	readonly context: PromptContextStrategy;
	/** Final prompt sections in display order (workspace/profile sections + memory sections). */
	readonly promptSections: readonly PromptSection[];
	/** Enabled skills visible to the `skill` tool. */
	readonly skills: readonly DiscoveredSkill[];
	/** Hop count for letters sent from this turn (prepared.link.hop + 1, or 0). */
	readonly linkHop: number;
	readonly acp: AcpComponent | null;
	readonly mcp: McpService;
	readonly interactions: Pick<InteractionService, "ask" | "requestApproval">;
	readonly todos: Pick<TodoService, "set">;
	readonly bgTasks: Pick<BgTaskService, "start" | "list" | "output" | "stop">;
	readonly memory: Pick<MemoryService, "list" | "read" | "write" | "append">;
	readonly schedules: Pick<SchedulesService, "list" | "create" | "update" | "remove" | "runNow"> | null;
	readonly subagents: SubagentFacade | null;
	readonly links: ConversationLinkFacade | null;
	/** Host implementation of `claim_files` (workspace file claims for parallel work). */
	readonly claimFiles?: ((input: ClaimFilesInput) => ToolResult | Promise<ToolResult>) | null;
	/**
	 * Host hook for successful `write` / `edit` calls: registers the produced path (auto-claim or
	 * auto-wait) and returns a warning line to append to the tool result, if any.
	 */
	readonly touchProduced?: ((path: string) => string | null) | null;
	/** Pre-write guard for `write` / `edit` against active file claims (supports force override). */
	readonly checkBeforeWrite?:
		| ((path: string, force: boolean, forceReason: string | undefined) => { allow: boolean; message?: string })
		| null;
	readonly magpie: Pick<MagpieService, "ensureReady">;
	readonly hooks: SessionToolsetHooks;
	/** 外部插件会话桥等附加引擎插件（追加到 session toolset 末尾）。 */
	readonly extraSessionPlugins?: readonly PluginDef[];
}

export interface ChatTurnToolset {
	readonly plugins: readonly PluginDef[];
	readonly policy: ToolPolicy;
	readonly deferred: DeferredToolPolicy;
}

/** Build the main-conversation engine plugin list, session policy and deferred-tool policy. */
export function buildChatTurnToolset(input: ChatTurnToolsetInput): ChatTurnToolset {
	const {
		conversationId,
		workspaceId,
		workspaceName,
		model,
		permission,
		interactive,
		settings,
		interactions,
		todos,
		bgTasks,
		memory,
		schedules,
		subagents,
		links,
		magpie,
	} = input;
	const deferred = resolveDeferredPolicy(settings);
	const disabledTools = settings.disabledTools;

	const hostTools: SessionHostToolOptions = {
		ask: {
			ask: (questions, signal, _sessionId, callId) =>
				interactions.ask({
					conversationId,
					callId,
					questions: questions.map((q) => ({
						id: q.id,
						question: q.question,
						...(q.header ? { header: q.header } : {}),
						...(q.options
							? {
									options: q.options.map((o) => ({
										label: o.label,
										...(o.description ? { description: o.description } : {}),
									})),
								}
							: {}),
						...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}),
						...(q.allowCustom !== undefined ? { allowCustom: q.allowCustom } : {}),
					})),
					signal,
					interactive,
				}),
		},
		skill: {
			list: async () => input.skills.map((s) => ({ name: s.name, description: s.description })),
			read: async (name) => {
				const skill = input.skills.find((s) => s.name === name);
				if (!skill) return null;
				return {
					name: skill.name,
					description: skill.description,
					content: skillBody(skill.content),
					filePath: skill.filePath,
				};
			},
		},
		modelList: {
			list: async () => {
				try {
					const ready = await magpie.ensureReady();
					return {
						current: model.id,
						models: ready.models.map((m) => ({
							id: m.id,
							name: m.name,
							provider: m.provider,
							contextWindow: m.contextWindow,
							reasoning: m.reasoning,
						})),
					};
				} catch {
					return { current: model.id, models: [] };
				}
			},
		},
		fetch: { fetch: (fetchInput, execCtx) => fetchAsText(fetchInput, execCtx.signal) },
		todo: {
			apply: async (list) => {
				const saved = await todos.set(conversationId, list);
				if (saved.length === 0) return textResult("Task list cleared.", false, { todos: [] });
				const marks: Record<string, string> = { pending: "[ ]", in_progress: "[~]", completed: "[x]" };
				const lines = saved.map(
					(t) => `- ${marks[t.status] ?? "[ ]"} ${t.content}${t.priority ? ` (${t.priority})` : ""}`,
				);
				const done = saved.filter((t) => t.status === "completed").length;
				return textResult(`Task list updated (${done}/${saved.length} completed):\n${lines.join("\n")}`, false, {
					todos: saved,
				});
			},
		},
		bgTask: {
			start: (bgInput) => bgTasks.start(workspaceId, bgInput, { fullAccess: permission === "full" }),
			list: () => bgTasks.list(workspaceId),
			output: (bgInput) => bgTasks.output(workspaceId, bgInput.taskId, bgInput.lines),
			stop: (bgInput) => bgTasks.stop(workspaceId, bgInput.taskId),
		},
		memory: {
			run: async (memInput) => {
				const { action, scope, content } = memInput;
				const label = scope === "global" ? "global" : "workspace";
				if (action === "list") {
					const both = await memory.list(workspaceId);
					const fmt = (text: string) => (text.trim() ? clip(text, 1500) : "(empty)");
					return textResult(
						`Global memory:\n${fmt(both.global)}\n\nWorkspace memory (${workspaceName}):\n${fmt(both.workspace)}`,
						false,
						both,
					);
				}
				if (action === "read") {
					const text = await memory.read(scope, workspaceId);
					return textResult(
						text.trim() ? text : `(${label} memory is empty. Use action:append or action:write to add notes.)`,
						false,
						{ scope, content: text },
					);
				}
				if (action === "write") {
					const saved = await memory.write(scope, workspaceId, content ?? "");
					return textResult(
						saved ? `Replaced ${label} memory (${saved.length} chars).` : `Cleared ${label} memory.`,
						false,
						{ scope, content: saved },
					);
				}
				const saved = await memory.append(scope, workspaceId, content ?? "");
				return textResult(`Appended to ${label} memory (now ${saved.length} chars).`, false, { scope, content: saved });
			},
		},
	};
	if (schedules) {
		hostTools.schedule = {
			manage: async (scheduleInput) => {
				try {
					if (scheduleInput.action === "list") {
						const list = await schedules.list();
						if (list.length === 0) return textResult("No scheduled tasks yet.", false, { schedules: [] });
						const lines = list.map(
							(s) =>
								`- ${s.id} "${s.name}" cron=${s.cron}${s.timezone ? ` tz=${s.timezone}` : ""} ${s.enabled ? "enabled" : "disabled"} workspace=${s.workspaceId} ${s.reuseConversation ? "same-conversation" : "new-conversation"}${s.nextRunAt ? ` next=${new Date(s.nextRunAt).toISOString()}` : ""} · ${clip(s.prompt, 80)}`,
						);
						return textResult(lines.join("\n"), false, { schedules: list });
					}
					if (scheduleInput.action === "create") {
						if (!scheduleInput.cron || !scheduleInput.prompt) {
							return textResult("schedule_task action:create requires both `cron` and `prompt`.", true);
						}
						const created = await schedules.create({
							name: scheduleInput.name || `定时任务：${clip(scheduleInput.prompt, 30)}`,
							cron: scheduleInput.cron,
							timezone: scheduleInput.timezone ?? null,
							prompt: scheduleInput.prompt,
							workspaceId: scheduleInput.workspaceId || workspaceId,
							model: scheduleInput.model ?? null,
							...(scheduleInput.reuseConversation !== undefined
								? { reuseConversation: scheduleInput.reuseConversation }
								: {}),
							enabled: scheduleInput.enabled ?? true,
						});
						return textResult(
							`Created scheduled task ${created.id} ("${created.name}") with cron \`${created.cron}\`${created.timezone ? ` (${created.timezone})` : ""} in workspace ${created.workspaceId}. ${created.reuseConversation ? "Each run continues in the same conversation." : "Each run starts a new conversation."}`,
							false,
							{ schedule: created },
						);
					}
					if (!scheduleInput.id) {
						return textResult(`schedule_task action:${scheduleInput.action} requires \`id\` (use action:"list" to see ids).`, true);
					}
					if (scheduleInput.action === "update") {
						const updated = await schedules.update(scheduleInput.id, {
							...(scheduleInput.name !== undefined ? { name: scheduleInput.name } : {}),
							...(scheduleInput.cron !== undefined ? { cron: scheduleInput.cron } : {}),
							...(scheduleInput.timezone !== undefined ? { timezone: scheduleInput.timezone } : {}),
							...(scheduleInput.prompt !== undefined ? { prompt: scheduleInput.prompt } : {}),
							...(scheduleInput.workspaceId !== undefined ? { workspaceId: scheduleInput.workspaceId } : {}),
							...(scheduleInput.model !== undefined ? { model: scheduleInput.model } : {}),
							...(scheduleInput.reuseConversation !== undefined
								? { reuseConversation: scheduleInput.reuseConversation }
								: {}),
							...(scheduleInput.enabled !== undefined ? { enabled: scheduleInput.enabled } : {}),
						});
						return textResult(
							`Updated scheduled task ${updated.id} "${updated.name}" (cron ${updated.cron}, ${updated.enabled ? "enabled" : "disabled"}).`,
							false,
							{ schedule: updated },
						);
					}
					if (scheduleInput.action === "delete") {
						await schedules.remove(scheduleInput.id);
						return textResult(`Deleted scheduled task ${scheduleInput.id}.`, false, { id: scheduleInput.id });
					}
					const run = await schedules.runNow(scheduleInput.id);
					return textResult(
						`Triggered scheduled task ${scheduleInput.id} now: run ${run.id} (${run.status})${run.conversationId ? `, conversation ${run.conversationId}` : ""}.`,
						false,
						{ run },
					);
				} catch (error) {
					return textResult(`schedule_task failed: ${describeError(error)}`, true);
				}
			},
		};
	}

	if (subagents) {
		const base: Omit<SubagentCallerContext, "parentCallId"> = {
			rootConversationId: conversationId,
			conversationId,
			depth: 0,
			workspaceId,
			model,
			permission,
			...(input.thinkingLevel ? { thinkingLevel: input.thinkingLevel } : {}),
			interactive,
		};
		hostTools.subagents = {
			spawn: (spawnInput, execCtx) =>
				subagents.spawn(
					spawnInput,
					{ ...base, parentCallId: execCtx.callId },
					spawnInput.background ? undefined : execCtx.signal,
				),
			cancel: (sessionId, execCtx) => subagents.cancel(sessionId, { ...base, parentCallId: execCtx.callId }),
			list: (filter, execCtx) => subagents.list(filter, { ...base, parentCallId: execCtx.callId }),
			wait: (sessionId, timeoutMs, execCtx) =>
				subagents.wait(sessionId, timeoutMs, { ...base, parentCallId: execCtx.callId }, execCtx.signal),
		};
	}
	if (input.claimFiles) {
		const claimFiles = input.claimFiles;
		hostTools.claimFiles = { claim: (claimInput) => claimFiles(claimInput) };
	}
	if (input.touchProduced) {
		const touchProduced = input.touchProduced;
		const checkBeforeWrite = input.checkBeforeWrite;
		hostTools.fileProduction = {
			onProduced: (path) => touchProduced(path),
			...(checkBeforeWrite
				? { beforeWrite: (path, _tool, force, forceReason) => checkBeforeWrite(path, force, forceReason) }
				: {}),
		};
	}
	if (links) {
		const caller: LinkCallerContext = { conversationId, hop: input.linkHop, interactive };
		hostTools.links = {
			...(links.reply ? { reply: (replyInput: { letterId: string; reply: string; status?: "answered" | "partial" | "declined" }) => links.reply!(replyInput, caller) } : {}),
			list: (linkInput) => links.list(linkInput, caller),
			read: (linkInput) => links.read(linkInput, caller),
			send: (linkInput, execCtx) => links.send(linkInput, caller, execCtx.signal),
			start: (linkInput, execCtx) => links.start(linkInput, caller, execCtx.signal),
		};
	}

	const approvalPlugin = createHostApprovalPlugin({
		settings,
		mode: "interactive",
		requestApproval: (call, risk) =>
			interactions.requestApproval({
				conversationId,
				callId: call.callId,
				approval: {
					tool: risk.tool,
					command: risk.command,
					reason: risk.reason,
					args: call.args,
				},
				signal: call.signal,
				interactive,
			}),
	});

	const plugins = buildSessionToolset({
		backend: input.backend,
		promptSections: input.promptSections,
		context: input.context,
		disabledTools,
		readOnly: permission === "readonly",
		approval: approvalPlugin,
		mcp: input.mcp,
		...(input.acp ? { acp: { component: input.acp, defaultCwd: input.root, conversationId: input.conversationId } } : {}),
		deferred,
		hooks: input.hooks,
		hostTools,
	});
	return {
		plugins: input.extraSessionPlugins?.length ? [...plugins, ...input.extraSessionPlugins] : plugins,
		policy: buildSessionToolPolicy({
			disabledTools,
			deferred,
			readOnly: permission === "readonly",
		}),
		deferred,
	};
}
