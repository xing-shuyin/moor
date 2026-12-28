import { describe, expect, it } from "vitest";
import {
	PluginHost,
	createApprovalPlugin,
	textResult,
	type ExecutionBackend,
	type PluginDef,
	type ToolDef,
} from "@app/engine";
import { DEFAULT_CONTEXT_STRATEGY } from "../prompts/index.js";
import {
	buildSessionToolPolicy,
	buildSessionToolset,
	resolveDeferredPolicy,
	SUBAGENT_UNAVAILABLE_TOOLS,
	type SessionHostToolOptions,
	type SessionToolsetOptions,
} from "./session-toolset.js";

function stubBackend(): ExecutionBackend & { writes: string[] } {
	const writes: string[] = [];
	return {
		kind: "local",
		cwd: "/",
		writes,
		async readFile() {
			return "hello";
		},
		async writeFile(path, content) {
			writes.push(`${path}:${content}`);
		},
		async listDir() {
			return [];
		},
		async exec() {
			return { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
		},
	};
}

const unavailable = async () => textResult("stub: not executable", true);

function allHostTools(): SessionHostToolOptions {
	return {
		ask: { ask: async () => ({ answers: {}, cancelled: true }) },
		skill: { list: async () => [], read: async () => null },
		modelList: { list: async () => ({ models: [] }) },
		fetch: { fetch: unavailable },
		todo: { apply: unavailable },
		bgTask: { start: unavailable, list: unavailable, output: unavailable, stop: unavailable },
		memory: { run: unavailable },
		schedule: { manage: unavailable },
		subagents: { spawn: unavailable, cancel: unavailable, list: unavailable, wait: unavailable },
		links: { list: unavailable, read: unavailable, send: unavailable, start: unavailable },
	};
}

function baseOptions(overrides: Partial<SessionToolsetOptions> = {}): SessionToolsetOptions {
	const allow = createApprovalPlugin({ decide: async (): Promise<"allow"> => "allow" });
	return {
		backend: stubBackend(),
		promptSections: [],
		context: DEFAULT_CONTEXT_STRATEGY,
		disabledTools: [],
		approval: allow,
		...overrides,
	};
}

async function toolNames(options: SessionToolsetOptions): Promise<string[]> {
	const host = new PluginHost(buildSessionToolset(options));
	await host.start();
	try {
		return host.get("tools").listAll().map((t) => t.name);
	} finally {
		await host.dispose();
	}
}

function fakeTool(name: string): ToolDef {
	return {
		name,
		description: `${name} tool`,
		parameters: { type: "object", properties: {} },
		capabilities: [],
		execute: async () => textResult("ok"),
	};
}

describe("resolveDeferredPolicy", () => {
	it("resolves the main-scope on-demand list, reveal list and searchable guideline list", () => {
		const policy = resolveDeferredPolicy({ deferredTools: ["memory", "mcp__docs__search"] });
		expect(policy.onDemand).toEqual(["memory", "mcp__docs__search"]);
		expect(policy.reveal).toContain("list_models");
		expect(policy.reveal).not.toContain("memory");
		expect([...policy.deferred].sort()).toEqual(["mcp__docs__search", "memory"]);
		expect(policy.searchable).toEqual(["memory", "mcp__docs__search"]);
	});

	it("excludes scope-unavailable tools from the subagent search guideline but keeps the policy list", () => {
		const settings = { deferredTools: ["memory", "schedule_task", "mcp__docs__search", "todo_write"] };
		const main = resolveDeferredPolicy(settings);
		expect(main.searchable).toEqual(["memory", "schedule_task", "mcp__docs__search", "todo_write"]);

		const sub = resolveDeferredPolicy(settings, { exclude: SUBAGENT_UNAVAILABLE_TOOLS });
		expect(sub.searchable).toEqual(["mcp__docs__search"]);
		expect(sub.onDemand).toEqual(main.onDemand);
		expect(sub.reveal).toEqual(main.reveal);
	});

	it("builds the exact ToolPolicy from the same deferred policy", () => {
		const deferred = resolveDeferredPolicy({ deferredTools: null });
		expect(buildSessionToolPolicy({ disabledTools: ["bash"], deferred })).toEqual({
			disabled: ["bash"],
			onDemand: [...deferred.onDemand],
		});
		const readOnly = buildSessionToolPolicy({ disabledTools: [], deferred, readOnly: true });
		expect(readOnly.readOnlyOnly).toBe(true);
		const revealed = buildSessionToolPolicy({ disabledTools: [], deferred: resolveDeferredPolicy({ deferredTools: ["memory"] }) });
		expect(revealed.reveal).toEqual([...resolveDeferredPolicy({ deferredTools: ["memory"] }).reveal]);
	});
});

describe("buildSessionToolset", () => {
	it("registers platform tools plus only the host tool groups that are supplied", async () => {
		const minimal = await toolNames(baseOptions());
		expect(minimal.sort()).toEqual([
			"bash",
			"checkpoint",
			"edit",
			"find",
			"find_references",
			"get_diagnostics",
			"go_to_definition",
			"grep",
			"ls",
			"read",
			"write",
		]);

		const full = await toolNames(
			baseOptions({
				deferred: resolveDeferredPolicy({ deferredTools: null }),
				hooks: {
					promoteTools: () => {},
					getPolicy: () => ({}),
					requestCompaction: async () => ({ ok: true }),
				},
				hostTools: allHostTools(),
			}),
		);
		expect(full).toEqual(
			expect.arrayContaining([
				"read",
				"bash",
				"question",
				"skill",
				"list_models",
				"fetch",
				"todo_write",
				"compact_context",
				"bg_task",
				"memory",
				"tool_search",
				"codemode",
				"schedule_task",
				"spawn_subagent",
				"cancel_subagent",
				"list_subagents",
				"wait_subagent",
				"list_conversations",
				"read_conversation",
				"send_to_conversation",
				"start_conversation",
			]),
		);
	});

	it("gates shell, tool_search, codemode, compact_context and extra plugins by their options", async () => {
		const noShell = await toolNames(baseOptions({ shell: false }));
		expect(noShell).not.toContain("bash");

		const extras: PluginDef[] = [
			{
				id: "test-extra",
				requires: ["tools"],
				apply(ctx) {
					ctx.effect(ctx.get("tools").register(fakeTool("finish_iteration")));
				},
			},
		];
		const noOptional = await toolNames(baseOptions({ extraPlugins: extras }));
		expect(noOptional).not.toContain("tool_search");
		expect(noOptional).not.toContain("codemode");
		expect(noOptional).not.toContain("compact_context");
		expect(noOptional).toContain("finish_iteration");

		const withHooks = await toolNames(
			baseOptions({
				deferred: resolveDeferredPolicy({ deferredTools: null }),
				hooks: { promoteTools: () => {}, getPolicy: () => ({}) },
			}),
		);
		expect(withHooks).toContain("tool_search");
		expect(withHooks).toContain("codemode");
		expect(withHooks).not.toContain("compact_context");
	});

	it("enforces read-only mode, disabled tools and approval through the shared middleware chain", async () => {
		const backend = stubBackend();
		const host = new PluginHost(
			buildSessionToolset(
				baseOptions({
					backend,
					readOnly: true,
					disabledTools: ["grep"],
					approval: createApprovalPlugin({ decide: async () => ({ allow: false, reason: "blocked by test" }) }),
				}),
			),
		);
		await host.start();
		try {
			const registry = host.get("tools");
			const signal = new AbortController().signal;
			const read = await registry.execute({ name: "read", callId: "c1", args: { path: "a.txt" }, sessionId: "s", signal });
			expect(read.isError ?? false).toBe(false);
			expect(read.content).toEqual([{ type: "text", text: "hello\n\n[Lines 1-1 of 1]" }]);

			const write = await registry.execute({ name: "write", callId: "c2", args: { path: "a.txt", content: "x" }, sessionId: "s", signal });
			expect(write.isError).toBe(true);
			expect((write.content[0] as { text: string }).text).toContain("read-only permission mode");
			expect(backend.writes).toEqual([]);

			const grep = await registry.execute({ name: "grep", callId: "c3", args: { pattern: "x" }, sessionId: "s", signal });
			expect(grep.isError).toBe(true);
			expect((grep.content[0] as { text: string }).text).toContain("disabled in Settings");

			const bash = await registry.execute({ name: "bash", callId: "c4", args: { command: "echo hi" }, sessionId: "s", signal });
			expect(bash.isError).toBe(true);
			expect((bash.content[0] as { text: string }).text).toContain("read-only permission mode");
		} finally {
			await host.dispose();
		}
	});

	it("lets approval deny a non-read-only tool in a writable session", async () => {
		const backend = stubBackend();
		const host = new PluginHost(
			buildSessionToolset(
				baseOptions({
					backend,
					approval: createApprovalPlugin({ decide: async () => ({ allow: false, reason: "needs approval" }) }),
				}),
			),
		);
		await host.start();
		try {
			const result = await host.get("tools").execute({
				name: "write",
				callId: "c1",
				args: { path: "a.txt", content: "x" },
				sessionId: "s",
				signal: new AbortController().signal,
			});
			expect(result.isError).toBe(true);
			expect((result.content[0] as { text: string }).text).toContain("needs approval");
			expect(backend.writes).toEqual([]);
		} finally {
			await host.dispose();
		}
	});

	it("wires tool_search promotion and the compact_context callback to the session hooks", async () => {
		const promoted: string[][] = [];
		const compactCalls: string[] = [];
		const host = new PluginHost(
			buildSessionToolset(
				baseOptions({
					deferred: resolveDeferredPolicy({ deferredTools: ["memory", "todo_write", "mcp__docs__search"] }),
					hooks: {
						promoteTools: (names) => promoted.push([...names]),
						getPolicy: () => ({}),
						requestCompaction: async (_input, ctx) => {
							compactCalls.push(ctx.callId);
							return { ok: true };
						},
					},
					hostTools: allHostTools(),
				}),
			),
		);
		await host.start();
		try {
			const registry = host.get("tools");
			const signal = new AbortController().signal;
			const search = await registry.execute({ name: "tool_search", callId: "c1", args: { query: "todo" }, sessionId: "s", signal });
			expect(search.isError ?? false).toBe(false);
			expect(promoted).toEqual([["todo_write"]]);
			expect((search.content[0] as { text: string }).text).toContain("todo_write");

			const guideline = registry.get("tool_search")?.promptGuideline ?? "";
			expect(guideline).toContain("memory, todo_write, mcp__docs__search");

			const compact = await registry.execute({ name: "compact_context", callId: "c2", args: { reason: "context is long" }, sessionId: "s", signal });
			expect(compact.isError ?? false).toBe(false);
			expect(compactCalls).toEqual(["c2"]);
		} finally {
			await host.dispose();
		}
	});
});
