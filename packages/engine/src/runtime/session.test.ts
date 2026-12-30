import { describe, expect, it } from "vitest";
import { PluginHost } from "../kernel/host.js";
import type { CoreMessage, ModelInfo, ModelTransport, StreamChunk, StreamTurnRequest } from "../transport/types.js";
import { createCompactContextToolPlugin } from "../plugins/compact-tool.js";
import { createCompactorPlugin, estimateTokens } from "./compactor.js";
import { createPromptComposerPlugin } from "./prompt-composer.js";
import { AgentSession, type SessionContextSettings } from "./session.js";
import { createToolRegistryPlugin, type ToolPolicy } from "./tool-registry.js";
import { Transcript } from "./transcript.js";

const MODEL_INFO: ModelInfo = {
	provider: "p",
	id: "m",
	name: "m",
	contextWindow: 1000,
	maxTokens: 100,
	reasoning: false,
};

const SUMMARY_SYSTEM_PROMPT = "You are a concise conversation compactor. Output plain summary text only.";

type StepScript = (req: StreamTurnRequest) => StreamChunk[];

function finalStep(text: string): StepScript {
	return () => [
		{ type: "text_delta", delta: text },
		{
			type: "done",
			message: { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp: 2 },
		},
	];
}

function toolUseStep(calls: Array<{ callId: string; name: string; args: Record<string, unknown> }>): StepScript {
	return () => [
		{
			type: "done",
			message: {
				role: "assistant",
				content: calls.map((call) => ({
					type: "tool_call" as const,
					callId: call.callId,
					name: call.name,
					args: call.args,
				})),
				stopReason: "tool_use",
				timestamp: 1,
			},
		},
	];
}

function msg(role: "user" | "assistant", text: string, timestamp = 1): CoreMessage {
	if (role === "user") return { role: "user", content: text, timestamp };
	return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp };
}

interface Harness {
	readonly session: AgentSession;
	readonly transcript: Transcript;
	readonly requests: StreamTurnRequest[];
	readonly summaryRequests: StreamTurnRequest[];
	readonly events: Array<{ trigger: string; keptCount: number; tokensBefore?: number; tokensAfter?: number }>;
	dispose(): Promise<void>;
}

async function createHarness(options: {
	readonly initialMessages?: CoreMessage[];
	readonly scripts: StepScript[];
	readonly settings: SessionContextSettings | (() => SessionContextSettings);
	readonly compactorKeepRecent?: number;
	readonly policy?: ToolPolicy;
	readonly registerCompactTool?: boolean;
	readonly failSummary?: boolean;
	readonly echoResult?: string;
	readonly getEphemeralMessages?: (step: number) => readonly CoreMessage[] | undefined;
}): Promise<Harness> {
	const requests: StreamTurnRequest[] = [];
	const summaryRequests: StreamTurnRequest[] = [];
	let scriptIndex = 0;
	const transport: ModelTransport = {
		async listModels() {
			return [MODEL_INFO];
		},
		getModelInfo() {
			return MODEL_INFO;
		},
		validateToolArgs(_tool, _callId, args) {
			return args;
		},
		isContextOverflow() {
			return false;
		},
		async *stream(req) {
			const snapshot: StreamTurnRequest = { ...req, messages: [...req.messages] };
			if (req.systemPrompt === SUMMARY_SYSTEM_PROMPT) {
				summaryRequests.push(snapshot);
				if (options.failSummary) throw new Error("summary backend down");
				yield { type: "text_delta", delta: "COMPACTED" };
				yield {
					type: "done",
					message: {
						role: "assistant",
						content: [{ type: "text", text: "COMPACTED" }],
						stopReason: "stop",
						timestamp: 3,
					},
				};
				return;
			}
			requests.push(snapshot);
			const script = options.scripts[Math.min(scriptIndex++, options.scripts.length - 1)];
			const chunks = script ? script(req) : [];
			for (const chunk of chunks) yield chunk;
		},
	};

	let sessionRef: AgentSession | null = null;
	const host = new PluginHost([
		createToolRegistryPlugin(),
		createPromptComposerPlugin("You are a test agent."),
		createCompactorPlugin({ keepRecent: options.compactorKeepRecent ?? 1 }),
		...(options.registerCompactTool !== false
			? [
					createCompactContextToolPlugin({
						request: (input, execCtx) =>
							sessionRef
								? sessionRef.requestCompaction(input, { callId: execCtx.callId })
								: { ok: false, reason: "no session" },
					}),
				]
			: []),
	]);
	host.preProvide("transport", transport);
	await host.start();
	if (options.echoResult !== undefined) {
		host.get("tools").register({
			name: "echo",
			description: "Return a fixed text result.",
			parameters: { type: "object", properties: {} },
			capabilities: [],
			async execute() {
				return { content: [{ type: "text" as const, text: options.echoResult! }] };
			},
		});
	}
	const transcript = Transcript.inMemory({ sessionId: "s1" });
	const session = new AgentSession({
		id: "s1",
		host,
		model: { provider: "p", id: "m" },
		transcript,
		...(options.initialMessages ? { initialMessages: options.initialMessages } : {}),
		...(options.policy ? { policy: options.policy } : {}),
		...(options.getEphemeralMessages ? { getEphemeralMessages: options.getEphemeralMessages } : {}),
		autoCompactOnOverflow: true,
		getContextSettings: () =>
			typeof options.settings === "function" ? options.settings() : options.settings,
	});
	sessionRef = session;
	const events: Harness["events"] = [];
	session.ctx.on("session:compacted", (payload) => {
		events.push(payload as never);
	});
	return {
		session,
		transcript,
		requests,
		summaryRequests,
		events,
		async dispose() {
			await session.dispose();
			await host.dispose();
		},
	};
}

// Long enough that replacing the older half with a structured summary actually shrinks the context.
const initialFour: CoreMessage[] = [
	msg("user", "old user one ".repeat(25), 1),
	msg("assistant", "old answer one ".repeat(25), 2),
	msg("user", "old user two ".repeat(25), 3),
	msg("assistant", "old answer two ".repeat(25), 4),
];

describe("AgentSession model-driven compaction", () => {
	it("applies a compact_context request at the step boundary, keeping the tool call paired and the tail intact", async () => {
		const h = await createHarness({
			initialMessages: initialFour,
			scripts: [
				toolUseStep([
					{
						callId: "c1",
						name: "compact_context",
						args: {
							reason: "new task",
							handoff: "MISSION",
							preserve: ["src/a.ts"],
							keep_recent: 1,
							focus: "login",
						},
					},
				]),
				finalStep("done"),
			],
			settings: {
				softCapTokens: 950,
				nudgeTokens: 900,
				modelCompactionEnabled: true,
				keepRecent: 1,
				autoCompactionInstructions: "Keep file paths.",
			},
		});
		try {
			const result = await h.session.submit("new task");
			expect(result.steps).toBe(2);
			expect(h.requests).toHaveLength(2);
			// The model's next request sees the summary + kept anchor pair only (old history removed).
			const next = h.requests[1]!.messages;
			expect(next.map((m) => m.role)).toEqual(["user", "assistant", "tool_result"]);
			const summary = next[0]!;
			expect(typeof summary.content).toBe("string");
			expect(summary.content as string).toContain("[Conversation Summary]\n## State\nMISSION");
			expect(summary.content as string).toContain("## Pinned\n- src/a.ts");
			expect(summary.content as string).toContain("## Digest\nlogin");
			expect(JSON.stringify(next)).not.toContain("old user one");
			// Tool call / result pairing is legal (no orphan tool_result).
			const assistant = next[1]!;
			expect(assistant.role).toBe("assistant");
			const call =
				assistant.role === "assistant" && typeof assistant.content !== "string"
					? assistant.content.find((b) => b.type === "tool_call")
					: undefined;
			expect(call && call.type === "tool_call" ? call.callId : undefined).toBe("c1");
			expect(next[2]!.role).toBe("tool_result");
			expect((next[2] as { callId: string }).callId).toBe("c1");

			// Model-written args are used directly — no extra summary LLM call.
			expect(h.summaryRequests).toHaveLength(0);
			expect(summary.content as string).toContain("## Digest\nlogin");

			expect(h.events).toHaveLength(1);
			expect(h.events[0]).toMatchObject({ trigger: "model", keptCount: 2 });
			expect(h.events[0]!.tokensBefore!).toBeGreaterThan(h.events[0]!.tokensAfter!);

			// Transcript: raw history preserved, compaction node appended, replay matches live messages.
			const branch = h.transcript.getBranchPath();
			expect(branch.map((e) => e.type)).toEqual(["message", "message", "message", "compaction", "message"]);
			const active = h.transcript.getActiveMessages();
			expect(active.map((m) => m.role)).toEqual(h.session.getMessages().map((m) => m.role));
			expect(String(active[0]!.content)).toBe(String(h.session.getMessages()[0]!.content));
			expect(String(active[0]!.content)).toContain("## State\nMISSION");
		} finally {
			await h.dispose();
		}
	});

	it("injects a one-shot budget nudge at the soft threshold, not persisted, and throttles repeats", async () => {
		const h = await createHarness({
			initialMessages: [msg("user", "x".repeat(1300), 1), msg("assistant", "y".repeat(1300), 2)],
			scripts: [toolUseStep([{ callId: "c1", name: "echo", args: {} }]), finalStep("ok")],
			settings: { softCapTokens: 900, nudgeTokens: 600, modelCompactionEnabled: true, keepRecent: 1 },
			echoResult: "small",
		});
		try {
			await h.session.submit("hi");
			expect(h.requests).toHaveLength(2);
			const firstMessages = h.requests[0]!.messages;
			const firstNudge = firstMessages.at(-1);
			expect(firstNudge?.role).toBe("user");
			expect(String(firstNudge?.content)).toMatch(/^\[Context budget\] Context usage is about 65%/);
			expect(String(firstNudge?.content)).toContain("compact_context");
			// Throttled: usage did not grow by 5% of the window, so the next step gets no second nudge.
			expect(h.requests[1]!.messages.some((m) => String(m.content).includes("[Context budget]"))).toBe(false);
			// Nudge never enters the live history / transcript.
			expect(JSON.stringify(h.session.getMessages())).not.toContain("[Context budget]");
			expect(JSON.stringify(h.transcript.getEntries())).not.toContain("[Context budget]");
			expect(h.events).toHaveLength(0);
		} finally {
			await h.dispose();
		}
	});

	it("falls back to automatic compaction at the hard threshold at a step boundary", async () => {
		const h = await createHarness({
			initialMessages: [msg("user", "a".repeat(1400), 1), msg("assistant", "b".repeat(1400), 2)],
			scripts: [toolUseStep([{ callId: "c1", name: "echo", args: {} }]), finalStep("done")],
			settings: { softCapTokens: 800, modelCompactionEnabled: false, keepRecent: 1 },
			echoResult: "z".repeat(600),
		});
		try {
			expect(estimateTokens(h.session.getMessages())).toBeLessThan(800);
			await h.session.submit("hi");
			expect(h.requests).toHaveLength(2);
			// Turn start did not compact; the step-1 request still has the full history and no nudge.
			expect(JSON.stringify(h.requests[0]!.messages)).not.toContain("[Conversation Summary]");
			expect(JSON.stringify(h.requests[0]!.messages)).not.toContain("[Context budget]");
			// After the oversized tool result pushes usage over the hard cap, the boundary compacts automatically.
			const next = h.requests[1]!.messages;
			expect(next.map((m) => m.role)).toEqual(["user", "assistant", "tool_result"]);
			expect(String(next[0]!.content)).toBe("[Conversation Summary]\n## Digest\nCOMPACTED");
			expect(JSON.stringify(next)).not.toContain("a".repeat(100));
			expect(h.events).toHaveLength(1);
			expect(h.events[0]).toMatchObject({ trigger: "auto", keptCount: 2 });
		} finally {
			await h.dispose();
		}
	});

	it("builds the model-requested summary from args even if the summary backend is unavailable", async () => {
		const h = await createHarness({
			initialMessages: initialFour,
			scripts: [
				toolUseStep([
					{
						callId: "c1",
						name: "compact_context",
						args: { handoff: "MISSION", preserve: ["src/a.ts"], focus: "login details" },
					},
				]),
				finalStep("done"),
			],
			settings: { softCapTokens: 950, modelCompactionEnabled: true, keepRecent: 1 },
			failSummary: true,
		});
		try {
			const result = await h.session.submit("new task");
			expect(result.steps).toBe(2);
			expect(h.summaryRequests).toHaveLength(0);
			expect(h.events).toHaveLength(1);
			const next = h.requests[1]!.messages;
			expect(String(next[0]!.content)).toContain("## State\nMISSION");
			expect(String(next[0]!.content)).toContain("- src/a.ts");
			expect(String(next[0]!.content)).toContain("## Digest\nlogin details");
			expect(JSON.stringify(next)).not.toContain("old user one");
			expect(h.transcript.getBranchPath().map((e) => e.type)).toContain("compaction");
		} finally {
			await h.dispose();
		}
	});

	it("appends host request-only messages per step without persisting them", async () => {
		const h = await createHarness({
			scripts: [toolUseStep([{ callId: "c1", name: "echo", args: {} }]), finalStep("ok")],
			settings: {},
			echoResult: "small",
			getEphemeralMessages: (step) => [{ role: "user", content: `[Task plan] step ${step}`, timestamp: 9 }],
		});
		try {
			await h.session.submit("hi");
			expect(h.requests).toHaveLength(2);
			expect(String(h.requests[0]!.messages.at(-1)?.content)).toBe("[Task plan] step 1");
			expect(String(h.requests[1]!.messages.at(-1)?.content)).toBe("[Task plan] step 2");
			// Host notices are request-only: never in live history or transcript.
			expect(JSON.stringify(h.session.getMessages())).not.toContain("[Task plan]");
			expect(JSON.stringify(h.transcript.getEntries())).not.toContain("[Task plan]");
		} finally {
			await h.dispose();
		}
	});

	it("rejects compact_context when the tool is disabled by policy", async () => {
		const h = await createHarness({
			initialMessages: initialFour,
			scripts: [
				toolUseStep([{ callId: "c1", name: "compact_context", args: { handoff: "MISSION" } }]),
				finalStep("done"),
			],
			settings: { softCapTokens: 950, modelCompactionEnabled: true, keepRecent: 1 },
			policy: { disabled: ["compact_context"] },
		});
		try {
			await h.session.submit("new task");
			expect(h.events).toHaveLength(0);
			expect(h.summaryRequests).toHaveLength(0);
			const next = h.requests[1]!.messages;
			const toolResult = next.find((m) => m.role === "tool_result");
			expect(toolResult && toolResult.role === "tool_result" ? toolResult.isError : false).toBe(true);
			expect(JSON.stringify(toolResult)).toContain("compact_context was not applied");
			expect(JSON.stringify(next)).toContain("old user one");
		} finally {
			await h.dispose();
		}
	});

	it("rejects duplicate requests in one step and further requests during the cooldown", async () => {
		const h = await createHarness({
			initialMessages: initialFour,
			scripts: [
				toolUseStep([
					{ callId: "c1", name: "compact_context", args: { handoff: "FIRST" } },
					{ callId: "c2", name: "compact_context", args: { handoff: "SECOND" } },
				]),
				toolUseStep([{ callId: "c3", name: "compact_context", args: { handoff: "THIRD" } }]),
				finalStep("done"),
			],
			settings: { softCapTokens: 950, modelCompactionEnabled: true, keepRecent: 1 },
		});
		try {
			await h.session.submit("new task");
			expect(h.events).toHaveLength(1);
			const toolResults = h.requests[1]!.messages.filter((m) => m.role === "tool_result");
			expect(toolResults).toHaveLength(2);
			const errors = toolResults.filter((m) => m.role === "tool_result" && m.isError);
			expect(errors).toHaveLength(1);
			expect(JSON.stringify(errors[0])).toContain("already scheduled");
			// The kept tail must contain the assistant tool_call plus BOTH tool results, paired.
			expect(h.requests[1]!.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool_result", "tool_result"]);
			// A second request right after compaction is rejected by the cooldown; compaction itself made no summary request.
			expect(h.summaryRequests).toHaveLength(0);
			const laterResult = h.requests[2]!.messages.filter((m) => m.role === "tool_result").at(-1);
			expect(laterResult && laterResult.role === "tool_result" ? laterResult.isError : false).toBe(true);
			expect(JSON.stringify(laterResult)).toContain("too recently");
			expect(h.events).toHaveLength(1);
		} finally {
			await h.dispose();
		}
	});
});

describe("AgentSession.continueTurn", () => {
	it("resumes from an interrupted assistant without appending a user prompt", async () => {
		const h = await createHarness({
			initialMessages: [msg("user", "initial task", 1)],
			scripts: [finalStep("resumed answer")],
			settings: { softCapTokens: 950, modelCompactionEnabled: false, keepRecent: 1 },
		});
		try {
			const result = await h.session.continueTurn();
			expect(result.aborted).toBe(false);
			expect(h.requests).toHaveLength(1);
			expect(h.requests[0]!.messages.filter((m) => m.role === "user")).toHaveLength(1);
			expect(h.requests[0]!.messages[0]!.role).toBe("user");
			expect(h.transcript.getActiveMessages().filter((m) => m.role === "user")).toHaveLength(0);
		} finally {
			await h.dispose();
		}
	});

	it("closes unanswered trailing tool calls with error tool_results before resuming", async () => {
		const initial = [
			msg("user", "run tools", 1),
			{
				role: "assistant" as const,
				content: [
					{ type: "tool_call" as const, callId: "done-1", name: "echo", args: {} },
					{ type: "tool_call" as const, callId: "cut-1", name: "echo", args: {} },
				],
				stopReason: "tool_use" as const,
				timestamp: 2,
			},
			{
				role: "tool_result" as const,
				callId: "done-1",
				toolName: "echo",
				content: [{ type: "text" as const, text: "ok" }],
				isError: false,
				timestamp: 3,
			},
		];
		const h = await createHarness({
			initialMessages: initial,
			scripts: [finalStep("handled remaining")],
			settings: { softCapTokens: 950, modelCompactionEnabled: false, keepRecent: 1 },
		});
		try {
			await h.session.continueTurn();
			const sent = h.requests[0]!.messages;
			const cutResults = sent.filter((m) => m.role === "tool_result" && m.callId === "cut-1");
			expect(cutResults).toHaveLength(1);
			expect(cutResults[0]!.role === "tool_result" && cutResults[0]!.isError).toBe(true);
			expect(sent.filter((m) => m.role === "user")).toHaveLength(1);
		} finally {
			await h.dispose();
		}
	});
});

describe("AgentSession steer withdrawal", () => {
	it("removes only unconsumed steers by object reference and emits steer_drained once consumed", async () => {
		const releaseTool = () => {};
		const h = await createHarness({
			scripts: [
				toolUseStep([{ callId: "c1", name: "echo", args: {} }]),
				finalStep("done"),
			],
			settings: { softCapTokens: 950, modelCompactionEnabled: false, keepRecent: 1 },
		});
		try {
			expect(h.session.enqueueSteer("early")).toBeNull();
			const keepMsg = h.session.submit("start", "prompt");
			// startTurn flips phase synchronously before its first await
			expect(h.session.currentPhase).toBe("running");
			const withdrawn = h.session.enqueueSteer("withdraw me");
			const kept = h.session.enqueueSteer("keep me");
			expect(withdrawn).not.toBeNull();
			expect(kept).not.toBeNull();
			const drained: CoreMessage[][] = [];
			h.session.ctx.on("session:steer_drained", (payload) => {
				drained.push([...payload.messages]);
			});
			expect(h.session.removeSteer(withdrawn!)).toBe(true);
			expect(h.session.removeSteer(withdrawn!)).toBe(false);
			releaseTool();
			await keepMsg;
			expect(drained.flat()).toContain(kept);
			expect(drained.flat()).not.toContain(withdrawn);
			const allUserText = h.requests.at(-1)!.messages
				.filter((m) => m.role === "user")
				.map((m) => (typeof m.content === "string" ? m.content : m.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("")));
			expect(allUserText.join("\n")).toContain("keep me");
			expect(allUserText.join("\n")).not.toContain("withdraw me");
		} finally {
			releaseTool();
			await h.dispose();
		}
	});
});
