import { describe, expect, it } from "vitest";
import { PluginHost, textResult, type ExecutionBackend } from "@app/engine";
import { DEFAULT_CONTEXT_STRATEGY } from "../prompts/index.js";
import type { StoredSettings } from "../settings/index.js";
import { DEFAULT_DEFERRED_TOOLS, listBuiltinTools } from "../tools/index.js";
import { buildChatTurnToolset, type ChatTurnToolsetInput } from "./turn-toolset.js";

function stubBackend(): ExecutionBackend {
	return {
		kind: "local",
		cwd: "/",
		async readFile() {
			return "hello";
		},
		async writeFile() {},
		async listDir() {
			return [];
		},
		async exec() {
			return { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
		},
	};
}

function stubSettings(overrides: Partial<StoredSettings> = {}): StoredSettings {
	return {
		promptProfiles: [],
		activePromptProfileId: "",
		extraPrompts: [],
		disabledSkills: [],
		mcpServers: [],
		disabledTools: [],
		approvalEnabled: true,
		approvalRules: null,
		subagentMaxDepth: 3,
		subagentAutoContinue: true,
		linkCrossWorkspace: false,
		linkAutoContinue: true,
		deferredTools: null,
		sounds: {},
		notifications: {},
		shortcuts: {},
		auto: {},
		...overrides,
	} as unknown as StoredSettings;
}

function input(overrides: Partial<ChatTurnToolsetInput> = {}): ChatTurnToolsetInput {
	const never = async () => textResult("stub", true);
	return {
		conversationId: "conv-1",
		workspaceId: "ws-1",
		workspaceName: "Workspace",
		root: "/workspace",
		backend: stubBackend(),
		model: { provider: "magpie", id: "model-1" },
		permission: "workspace",
		interactive: true,
		settings: stubSettings(),
		context: DEFAULT_CONTEXT_STRATEGY,
		promptSections: [],
		skills: [],
		linkHop: 0,
		acp: null,
		mcp: { getRuntimeTools: async () => [], callTool: never } as never,
		interactions: {
			ask: async () => ({ answers: {}, cancelled: true, interactionId: "" }),
			requestApproval: async () => ({ approved: false, interactionId: "", reason: "stub" }),
		} as never,
		todos: { set: async () => [] } as never,
		bgTasks: {
			start: never,
			list: async () => textResult("[]"),
			output: async () => textResult(""),
			stop: async () => textResult("stopped"),
		} as never,
		memory: {
			list: async () => ({ global: "", workspace: "" }),
			read: async () => "",
			write: async () => "",
			append: async () => "",
		} as never,
		schedules: {
			list: async () => [],
			create: never,
			update: never,
			remove: never,
			runNow: never,
		} as never,
		subagents: { spawn: never, cancel: never, list: never, wait: never } as never,
		links: { list: never, read: never, send: never, start: never } as never,
		claimFiles: () => textResult("claimed"),
		magpie: { ensureReady: async () => ({ baseUrl: "http://localhost", models: [] }) } as never,
		hooks: {
			promoteTools: () => {},
			getPolicy: () => ({}),
			requestCompaction: async () => ({ ok: true }),
		},
		...overrides,
	};
}

async function coreToolNames(toolset: ReturnType<typeof buildChatTurnToolset>): Promise<string[]> {
	const host = new PluginHost([...toolset.plugins]);
	await host.start();
	try {
		return host
			.get("tools")
			.listAll()
			.filter((t) => (t.namespace ?? "core") === "core")
			.map((t) => t.name)
			.sort();
	} finally {
		await host.dispose();
	}
}

describe("buildChatTurnToolset", () => {
	it("registers exactly the built-in tools listed by the settings catalog (drift guard)", async () => {
		const toolset = buildChatTurnToolset(input());
		const runtimeNames = await coreToolNames(toolset);
		const catalogNames = (await listBuiltinTools())
			.filter((t) => t.namespace === "core")
			.map((t) => t.name)
			.sort();
		expect(runtimeNames).toEqual(catalogNames);
	});

	it("derives the AgentSession policy from the same deferred policy used by tool_search", async () => {
		const defaults = buildChatTurnToolset(input());
		expect(defaults.policy).toEqual({
			disabled: [],
			onDemand: [...DEFAULT_DEFERRED_TOOLS],
		});

		const custom = buildChatTurnToolset(
			input({
				settings: stubSettings({ deferredTools: ["memory"], disabledTools: ["bash"] }),
				permission: "readonly",
			}),
		);
		expect(custom.policy.disabled).toEqual(["bash"]);
		expect(custom.policy.onDemand).toEqual(["memory"]);
		expect(custom.policy.reveal).toContain("list_models");
		expect(custom.policy.reveal).not.toContain("memory");
		expect(custom.policy.readOnlyOnly).toBe(true);

		const host = new PluginHost([...custom.plugins]);
		await host.start();
		try {
			const guideline = host.get("tools").get("tool_search")?.promptGuideline ?? "";
			expect(guideline).toContain("memory");
			expect(guideline).not.toContain("schedule_task");
		} finally {
			await host.dispose();
		}
	});
});
