import { describe, expect, it } from "vitest";
import type { CoreMessage, ModelTransport } from "../transport/types.js";
import { DefaultCompactor, type CompactionInput } from "./compactor.js";
import { COMPACTION_SUMMARY_PREFIX } from "./replay.js";

function makeTransport(reply: string, prompts: string[] = []): ModelTransport {
	return {
		async listModels() {
			return [];
		},
		getModelInfo() {
			return undefined;
		},
		validateToolArgs(_tool, _callId, args) {
			return args;
		},
		isContextOverflow() {
			return false;
		},
		async *stream(req) {
			const first = req.messages[0];
			if (first && typeof first.content === "string") prompts.push(first.content);
			yield { type: "text_delta", delta: reply };
			yield {
				type: "done",
				message: {
					role: "assistant",
					content: [{ type: "text", text: reply }],
					stopReason: "stop",
					timestamp: 1,
				},
			};
		},
	};
}

function msg(role: "user" | "assistant", text: string, timestamp = 1): CoreMessage {
	if (role === "user") return { role: "user", content: text, timestamp };
	return { role: "assistant", content: [{ type: "text", text }], stopReason: "stop", timestamp };
}

function compactInput(overrides: Partial<CompactionInput> & { prompts?: string[] } = {}): CompactionInput {
	const { prompts, ...rest } = overrides;
	const transport = makeTransport("DIGEST", prompts);
	return {
		messages: [msg("user", "old q"), msg("assistant", "old a"), msg("user", "recent q"), msg("assistant", "recent a")],
		model: { provider: "p", id: "m" },
		transport,
		signal: new AbortController().signal,
		keepRecent: 2,
		...rest,
	};
}

describe("DefaultCompactor structured summaries", () => {
	it("keeps only a Digest section when no directives or prior summary exist", async () => {
		const out = await new DefaultCompactor().compact(compactInput());
		expect(out.summary).toBe("## Digest\nDIGEST");
		expect(out.keptCount).toBe(2);
		expect(out.keptMessages.map((m) => m.role)).toEqual(["user", "assistant"]);
	});

	it("assembles State and Pinned deterministically and passes directives to the digest prompt", async () => {
		const prompts: string[] = [];
		const out = await new DefaultCompactor().compact(
			compactInput({
				prompts,
				customInstructions: "Keep file paths.",
				directives: {
					reason: "new task",
					handoff: "Continue the login fix",
					preserve: ["src/auth.ts", "npm test"],
					focus: "only auth-related facts",
				},
			}),
		);
		expect(out.summary).toBe(
			[
				"## State\nContinue the login fix",
				"## Pinned\n- src/auth.ts\n- npm test",
				"## Digest\nDIGEST",
			].join("\n\n"),
		);
		const prompt = prompts[0]!;
		expect(prompt).toContain("Focus especially on: only auth-related facts");
		expect(prompt).toContain("- src/auth.ts");
		expect(prompt).toContain("Continue the login fix");
		expect(prompt).toContain("Additional instructions: Keep file paths.");
	});

	it("carries previous State and Pinned forward deterministically and merges new preserve items first", async () => {
		const previousSummary = `${COMPACTION_SUMMARY_PREFIX}## State\nOLD STATE\n\n## Pinned\n- old pin\n- keep me\n\n## Digest\nold digest`;
		const messages: CoreMessage[] = [
			{ role: "user", content: previousSummary, timestamp: 1 },
			msg("user", "more work", 2),
			msg("assistant", "working", 3),
			msg("user", "latest", 4),
		];
		const carried = await new DefaultCompactor().compact(compactInput({ messages, keepRecent: 1 }));
		expect(carried.summary).toContain("## State\nOLD STATE");
		expect(carried.summary).toContain("## Pinned\n- old pin\n- keep me");
		expect(carried.summary).toContain("## Digest\nDIGEST");

		const merged = await new DefaultCompactor().compact(
			compactInput({
				messages,
				keepRecent: 1,
				directives: { handoff: "NEW STATE", preserve: ["new pin", "old pin"] },
			}),
		);
		expect(merged.summary).toContain("## State\nNEW STATE");
		expect(merged.summary).toContain("## Pinned\n- new pin\n- old pin\n- keep me");
		expect(merged.summary).not.toContain("OLD STATE");
	});

	it("truncates oversized State and Pinned sections with explicit markers", async () => {
		const out = await new DefaultCompactor().compact(
			compactInput({
				directives: { handoff: "x".repeat(4500), preserve: ["y".repeat(4500)] },
			}),
		);
		expect(out.summary).toContain("…(truncated)");
		expect(out.summary).toContain("…(older pinned items truncated)");
		expect(out.summary.length).toBeLessThan(9000);
	});

	it("honors a per-call keepRecent override", async () => {
		const messages = [msg("user", "a"), msg("assistant", "b"), msg("user", "c"), msg("assistant", "d")];
		const out = await new DefaultCompactor({ keepRecent: 4 }).compact(compactInput({ messages, keepRecent: 1 }));
		expect(out.keptCount).toBe(1);
		expect(out.keptMessages.map((m) => m.role)).toEqual(["assistant"]);
	});
});
