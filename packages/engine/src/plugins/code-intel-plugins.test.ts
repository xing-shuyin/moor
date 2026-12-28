import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LocalExecutionBackend } from "../backends/local.js";
import { PluginHost, createToolRegistryPlugin } from "../index.js";
import { findEditMatch } from "./edit-matcher.js";
import { suggestSimilarLines } from "./actionable-error.js";
import { createFsToolsPlugin } from "./fs-tools.js";
import { createShellToolPlugin, looksLikeInteractivePrompt, summarizeTerminalOutput } from "./shell-tool.js";
import { createCheckpointPlugin } from "./checkpoint.js";
import { createStopGatePlugin } from "./stop-gate.js";
import { applyContextPolicy } from "../runtime/context-policy.js";
import type { CoreMessage } from "../transport/types.js";

const tempDirs: string[] = [];
async function makeTempDir(): Promise<string> {
	const d = await mkdtemp(path.join(tmpdir(), "moor-intel-"));
	tempDirs.push(d);
	return d;
}
afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});

describe("edit-matcher tiered fallback", () => {
	it("prefers exact match", () => {
		const m = findEditMatch("  a\n  b\n", "  b", "  c");
		expect(m?.mode).toBe("exact");
		const orig = "  a" + "\n" + "  b" + "\n";
		expect(orig.slice(0, m!.index) + m!.replacement + orig.slice(m!.index + m!.length)).toBe("  a" + "\n" + "  c" + "\n");
	});

	it("matches ignoring trailing whitespace", () => {
		const text = "function foo() {   \n  return 1;\t\n}\n";
		const m = findEditMatch(text, "function foo() {\n  return 1;\n}", "function foo() {\n  return 2;\n}");
		expect(m?.mode).toBe("trailing-whitespace");
		expect(text.slice(0, m!.index) + m!.replacement + text.slice(m!.index + m!.length)).toBe(
			"function foo() {\n  return 2;\n}\n",
		);
	});

	it("matches ignoring indentation offset and aligns newText to file indent", () => {
		const text = "export function run() {\n    if (ok) {\n        doWork();\n    }\n}\n";
		const m = findEditMatch(text, "  if (ok) {\n    doWork();\n  }", "  if (ok) {\n    doBetterWork();\n  }");
		expect(m?.mode).toBe("indent");
		const result = text.slice(0, m!.index) + m!.replacement + text.slice(m!.index + m!.length);
		expect(result).toBe(["export function run() {", "    if (ok) {", "      doBetterWork();", "    }", "}", ""].join("\n"));
	});

	it("throws on ambiguous matches", () => {
		const text = "x();\nx();\n";
		expect(() => findEditMatch(text, "x();", "z();")).toThrow(/ambiguous/);
	});

	it("suggestSimilarLines returns real line numbers near the target", () => {
		const content =
			Array.from({ length: 30 }, (_, i) => `line ${i + 1}`).join("\n") + "\nconst answer = 42;\nreturn answer;\n";
		const hint = suggestSimilarLines(content, "const answer = 43;\nreturn answer;");
		expect(hint).toMatch(/\d+\|/);
		expect(hint.length).toBeGreaterThan(0);
	});
});

import type { ToolRegistry } from "../runtime/tool-registry.js";
function execOf(tools: ToolRegistry, name: string, args: Record<string, unknown>, callId: string) {
	return tools.execute({ name, args, callId, sessionId: "s", signal: new AbortController().signal });
}

describe("fs-tools integration with fuzzy edit and Did-you-mean", () => {
	it("edits via indent fallback and suggests similar paths on missing read", async () => {
		const dir = await makeTempDir();
		await writeFile(path.join(dir, "foo.ts"), "function f() {\n    return 1;\n}\n");
		const local = new LocalExecutionBackend(dir, { pathGuard: () => true });
		const host = new PluginHost([
			createToolRegistryPlugin(),
			{ id: "be", provides: ["execBackend"], apply: (ctx) => ctx.provide("execBackend", local) },
			createFsToolsPlugin(),
		]);
		await host.start();
		try {
			const tools = host.get("tools");
			await execOf(tools, "read", { path: "foo.ts" }, "r0");
			const res = await execOf(tools, "edit", { path: "foo.ts", oldText: "  return 1;", newText: "  return 2;" }, "c1");
			expect(res.isError).toBeFalsy();
			expect(await readFile(path.join(dir, "foo.ts"), "utf8")).toContain("    return 2;");

			const miss = await execOf(tools, "read", { path: "fo.ts" }, "c2");
			expect(miss.isError).toBe(true);
			expect(JSON.stringify(miss.content)).toContain("Did you mean");
		} finally {
			await host.dispose();
		}
	});
});

describe("shell idle guard and output summary", () => {
	it("aborts commands that go silent (interactive prompt hang)", async () => {
		const local = new LocalExecutionBackend(process.cwd(), { pathGuard: () => true });
		const host = new PluginHost([
			createToolRegistryPlugin(),
			{ id: "be", provides: ["execBackend"], apply: (ctx) => ctx.provide("execBackend", local) },
			createShellToolPlugin(),
		]);
		await host.start();
		try {
			const bash = host.get("tools").listAll().find((t) => t.name === "bash")!;
			const cmd = process.platform === "win32" ? "echo Continue? (y/n) & ping -n 30 127.0.0.1 > nul" : 'echo "Continue? (y/n)"; sleep 30';
			const start = Date.now();
			const res = await bash.execute(
				{ command: cmd, idleTimeoutMs: 800, timeoutMs: 10_000 },
				{ sessionId: "s", callId: "c1", signal: new AbortController().signal } as never,
			);
			const elapsed = Date.now() - start;
			expect(elapsed).toBeLessThan(8000);
			expect(JSON.stringify(res.content)).toContain("no output");
		} finally {
			await host.dispose();
		}
	}, 15_000);

	it("summarizeTerminalOutput preserves head, tail and ERROR lines", () => {
		const lines = Array.from({ length: 500 }, (_, i) => (i === 200 ? "ERROR: something broke" : `line ${i}`));
		const s = summarizeTerminalOutput(lines.join("\n"), "", 1500);
		expect(s).toContain("line 0");
		expect(s).toContain("line 499");
		expect(s).toContain("ERROR: something broke");
		expect(s).toContain("collapsed");
		expect(looksLikeInteractivePrompt("Do you want to continue? (y/n)")).toBe(true);
	});
});

describe("checkpoint and microcompact evidence", () => {
	it("restores files on rollback and tags compacted tool results with checkpoint info", async () => {
		const dir = await makeTempDir();
		const file = path.join(dir, "a.txt");
		await writeFile(file, "original\n");
		const local = new LocalExecutionBackend(dir, { pathGuard: () => true });
		const host = new PluginHost([
			createToolRegistryPlugin(),
			{ id: "be", provides: ["execBackend"], apply: (ctx) => ctx.provide("execBackend", local) },
			createFsToolsPlugin(),
			createCheckpointPlugin(),
		]);
		await host.start();
		try {
			const tools = host.get("tools");
			await execOf(tools, "read", { path: "a.txt" }, "r0");
			const r = await execOf(tools, "edit", { path: "a.txt", oldText: "original", newText: "broken" }, "call_1");
			expect(r.isError).toBeFalsy();

			const listRes = await execOf(tools, "checkpoint", { action: "list" }, "c2");
			expect(JSON.stringify(listRes.content)).toContain("#1");

			const rb = await execOf(tools, "checkpoint", { action: "rollback", checkpointId: 1 }, "c3");
			expect(rb.isError).toBeFalsy();
			expect(await readFile(file, "utf8")).toBe("original\n");

			const messages: CoreMessage[] = [
				{
					role: "assistant",
					content: [{ type: "tool_call", callId: "call_1", name: "edit", args: { path: "a.txt", oldText: "original", newText: "broken" } }],
					stopReason: "tool_use",
					timestamp: 1,
				},
				{ role: "tool_result", callId: "call_1", toolName: "edit", content: [{ type: "text", text: "Updated a.txt" }], isError: false, timestamp: 2 },
			];
			const compacted = applyContextPolicy(messages, { microcompact: true, keepRecentToolResults: 0, sessionId: "s" });
			const b = (compacted[1] as { content: unknown }).content as { text: string }[];
			const text = b[0]!.text;
			expect(text).toContain("a.txt");
			expect(text).toContain("Checkpoint #1");
		} finally {
			await host.dispose();
		}
	});
});

describe("stop gate", () => {
	it("blocks turn end with compiler feedback after edits and skips read-only turns", async () => {
		const dir = await makeTempDir();
		const local = new LocalExecutionBackend(dir, { pathGuard: () => true });
		const host = new PluginHost([
			createToolRegistryPlugin(),
			{ id: "be", provides: ["execBackend"], apply: (ctx) => ctx.provide("execBackend", local) },
			createFsToolsPlugin(),
			createStopGatePlugin({ command: process.platform === "win32" ? "exit /b 1" : "exit 1" }),
		]);
		await host.start();
		try {
			const gate = host.get("stopGate")!;
			expect(await gate()).toBeNull();
			// Non-code files do NOT trigger the gate.
			await execOf(host.get("tools"), "write", { path: "x.txt", content: "hi" }, "w0");
			expect(await gate()).toBeNull();

			// Code files DO trigger the gate on turn end.
			await execOf(host.get("tools"), "write", { path: "x.ts", content: "const x = 1;" }, "w1");
			const feedback = await gate();
			expect(feedback).toContain("System Stop-hook check");
			expect(feedback).toContain("exit code 1");
		} finally {
			await host.dispose();
		}
	});
});

describe("LSP real server (tsgo --lsp --stdio)", () => {
	it("finds exact symbol definition and reports real TS2322 type errors via pull diagnostics", async () => {
		const { resolveTsgoCommand, TsLspClient } = await import("./lsp-tools.js");
		const root = process.cwd();
		const cmd = resolveTsgoCommand(root);
		if (!cmd) return;
		const client = new TsLspClient(root, cmd);
		const badFile = path.join(root, "tmp-vitest-ts2322-fixture.ts");
		await writeFile(badFile, 'export function add(a: number, b: number): number { return a + b; }\nexport const bad: number = add("oops", 1);\n');
		try {
			const line2 = 'export const bad: number = add("oops", 1);';
			// client.definition takes 0-based line index (second line of file => 1).
			const defs = await client.definition(badFile, 1, line2.indexOf("add"));
			expect(defs.length).toBeGreaterThan(0);
			const firstUri = (defs[0] as { uri?: string; targetUri?: string }).uri ?? (defs[0] as { targetUri?: string }).targetUri;
			expect(firstUri).toContain("tmp-vitest-ts2322-fixture.ts");

			const t0 = Date.now();
			const diags = await client.getDiagnostics(badFile);
			const elapsed = Date.now() - t0;
			expect(diags.length).toBeGreaterThan(0);
			expect(diags.some((d) => String(d.code) === "2345" || d.message.includes("not assignable"))).toBe(true);
			expect(elapsed).toBeLessThan(4000);
		} finally {
			await client.close();
			await rm(badFile, { force: true });
		}
	}, 30_000);
});

describe("checkpoint safety hardening", () => {
	it("protects external file edits from being blindly overwritten on rollback (force bypasses)", async () => {
		const dir = await makeTempDir();
		const file = path.join(dir, "safe.txt");
		await writeFile(file, "v1\n");
		const local = new LocalExecutionBackend(dir, { pathGuard: () => true });
		const host = new PluginHost([
			createToolRegistryPlugin(),
			{ id: "be", provides: ["execBackend"], apply: (ctx) => ctx.provide("execBackend", local) },
			createFsToolsPlugin(),
			createCheckpointPlugin(),
		]);
		await host.start();
		try {
			const tools = host.get("tools");
			await execOf(tools, "read", { path: "safe.txt" }, "r0");
			await execOf(tools, "edit", { path: "safe.txt", oldText: "v1", newText: "v2-agent" }, "e1");
			await execOf(tools, "edit", { path: "safe.txt", oldText: "v2-agent", newText: "v3-agent" }, "e2");

			// External user/process modifies the file after agent's edit.
			await writeFile(file, "external-human-change\n");
			const rb = await execOf(tools, "checkpoint", { action: "rollback", checkpointId: 2 }, "rb1");
			expect(JSON.stringify(rb.content)).toContain("Skipped");
			expect(await readFile(file, "utf8")).toBe("external-human-change\n");

			const rbForce = await execOf(tools, "checkpoint", { action: "rollback", checkpointId: 2, force: true }, "rb2");
			expect(rbForce.isError).toBeFalsy();
			expect(await readFile(file, "utf8")).toBe("v2-agent\n");
		} finally {
			await host.dispose();
		}
	});
});

describe("checkpoint sequential agent edits and path suggestions", () => {
	it("does not mistake consecutive agent edits for external modifications when rolling back an older checkpoint", async () => {
		const dir = await makeTempDir();
		const file = path.join(dir, "seq.txt");
		await writeFile(file, "v1\n");
		const local = new LocalExecutionBackend(dir, { pathGuard: () => true });
		const host = new PluginHost([
			createToolRegistryPlugin(),
			{ id: "be", provides: ["execBackend"], apply: (ctx) => ctx.provide("execBackend", local) },
			createFsToolsPlugin(),
			createCheckpointPlugin(),
		]);
		await host.start();
		try {
			const tools = host.get("tools");
			await execOf(tools, "read", { path: "seq.txt" }, "r0");
			await execOf(tools, "edit", { path: "seq.txt", oldText: "v1", newText: "v2" }, "e1");
			await execOf(tools, "edit", { path: "seq.txt", oldText: "v2", newText: "v3" }, "e2");
			await execOf(tools, "edit", { path: "seq.txt", oldText: "v3", newText: "v4" }, "e3");
			expect(await readFile(file, "utf8")).toBe("v4\n");

			const rb = await execOf(tools, "checkpoint", { action: "rollback", checkpointId: 1 }, "rb1");
			expect(JSON.stringify(rb.content)).not.toContain("Skipped");
			expect(await readFile(file, "utf8")).toBe("v1\n");
		} finally {
			await host.dispose();
		}
	});

	it("finds same-directory filename typos even inside deeply nested packages", async () => {
		const { LocalExecutionBackend: LEB } = await import("../backends/local.js");
		const { suggestSimilarPaths } = await import("./actionable-error.js");
		const root = process.cwd();
		const backend = {
			cwd: root,
			listDir: async (rel?: string) => new LEB(root, { pathGuard: () => true }).listDir(rel ?? "."),
		};
		const hint = await suggestSimilarPaths(backend, "packages/engine/src/plugins/lsp-tool.ts");
		expect(hint).toContain("packages/engine/src/plugins/lsp-tools.ts");
			});
});
