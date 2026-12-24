import { describe, expect, it } from "vitest";
import {
	createCodemodePlugin,
	createToolRegistryPlugin,
	PluginHost,
	textResult,
	type CodemodeRunRequest,
	type CodemodeToolCallResult,
} from "@app/engine";
import { runCodemodeScript } from "./runner.js";

function makeRequest(
	code: string,
	override: Partial<CodemodeRunRequest> & { callTool?: CodemodeRunRequest["callTool"] } = {},
): CodemodeRunRequest {
	const names = override.tools ?? [{ name: "read", description: "Read file", parameters: { type: "object" } }];
	return {
		code,
		timeoutMs: 5000,
		sessionId: "s",
		callId: "c",
		signal: new AbortController().signal,
		callTool: async (name, args) => ({ isError: false, text: `${name}:${JSON.stringify(args)}` }),
		...override,
		tools: names,
	};
}

describe("codemode QuickJS runner", () => {
	it("runs async scripts with tools.<name>(args), parallel calls and JSON-serializable returns", async () => {
		const calls: string[] = [];
		const request = makeRequest(
			`const [a, b] = await Promise.all([
				tools.read({ path: "a.txt" }),
				tools.read({ path: "b.txt" }),
			]);
			return { keys: Object.keys(tools), texts: [a.text, b.text] };`,
			{
				tools: [
					{ name: "read", description: "Read", parameters: {} },
					{ name: "grep", description: "Grep", parameters: {} },
				],
				callTool: async (name, args) => {
					calls.push(`${name}:${String(args.path)}`);
					await new Promise((resolve) => setTimeout(resolve, 10));
					return { isError: false, text: `content of ${String(args.path)}` };
				},
			},
		);
		const result = await runCodemodeScript(request);
		expect(result.isError).toBe(false);
		expect(calls.sort()).toEqual(["read:a.txt", "read:b.txt"]);
		const parsed = JSON.parse(result.output) as { keys: string[]; texts: string[] };
		expect(parsed.keys).toEqual(["read", "grep"]);
		expect(parsed.texts).toEqual(["content of a.txt", "content of b.txt"]);
	});

	it("returns strings as-is and captures console output", async () => {
		const result = await runCodemodeScript(
			makeRequest(`console.log("hello", { n: 1 }); console.warn("careful"); return "plain text";`),
		);
		expect(result.isError).toBe(false);
		expect(result.output).toBe("plain text");
		expect(result.logs).toEqual(['[log] hello {"n":1}', "[warn] careful"]);
	});

	it("surfaces tool errors to the script and catches unknown tool names", async () => {
		const result = await runCodemodeScript(
			makeRequest(
				`const bad = await tools.read({ path: "x" });
				let caught = "";
				try { await tools.missing({}); } catch (error) { caught = error.message; }
				return { bad, caught };`,
				{ callTool: async () => ({ isError: true, text: "file not found" }) },
			),
		);
		expect(result.isError).toBe(false);
		const parsed = JSON.parse(result.output) as { bad: CodemodeToolCallResult; caught: string };
		expect(parsed.bad).toEqual({ isError: true, text: "file not found" });
		expect(parsed.caught).toContain('Tool "missing" is not available in codemode');
		expect(parsed.caught).toContain("read");
	});

	it("reports syntax/runtime errors and rejected tool promises as errors with logs", async () => {
		const thrown = await runCodemodeScript(makeRequest(`throw new Error("boom");`));
		expect(thrown.isError).toBe(true);
		expect(thrown.output).toContain("boom");

		const syntax = await runCodemodeScript(makeRequest(`return (`));
		expect(syntax.isError).toBe(true);
		expect(syntax.output.length).toBeGreaterThan(0);

		const rejected = await runCodemodeScript(
			makeRequest(`console.log("before"); await tools.read({ path: "x" });`, {
				callTool: async () => {
					throw new Error("inner failure");
				},
			}),
		);
		expect(rejected.isError).toBe(true);
		expect(rejected.output).toContain("inner failure");
		expect(rejected.logs).toEqual(["[log] before"]);
	});

	it("interrupts blocking scripts at the timeout deadline", async () => {
		const started = Date.now();
		const result = await runCodemodeScript(makeRequest(`while (true) {}`, { timeoutMs: 80 }));
		expect(result.isError).toBe(true);
		expect(result.timedOut).toBe(true);
		expect(result.output).toContain("timed out");
		expect(Date.now() - started).toBeLessThan(2000);
	});

	it("stops waiting for unresolved promises when the abort signal fires", async () => {
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 25);
		const started = Date.now();
		const result = await runCodemodeScript(
			makeRequest(`await new Promise(() => {}); return "never";`, {
				signal: controller.signal,
				timeoutMs: 5000,
			}),
		);
		expect(result.isError).toBe(true);
		expect(result.aborted).toBe(true);
		expect(Date.now() - started).toBeLessThan(2000);
	});

	it("truncates oversized output and treats non-object args as errors", async () => {
		const big = await runCodemodeScript(makeRequest(`return "x".repeat(500);`), { maxOutputChars: 120 });
		expect(big.isError).toBe(false);
		expect(big.output).toContain("output truncated");
		expect(big.output.length).toBeLessThan(400);

		const badArgs = await runCodemodeScript(makeRequest(`try { await tools.read("nope"); return "no"; } catch (e) { return e.message; }`));
		expect(badArgs.isError).toBe(false);
		expect(badArgs.output).toContain("must be a JSON object");
	});

	it("integrates with the engine codemode plugin and the shared tool registry", async () => {
		const host = new PluginHost([
			createToolRegistryPlugin(),
			createCodemodePlugin({ run: (request) => runCodemodeScript(request), getPolicy: () => ({}) }),
		]);
		await host.start();
		try {
			const registry = host.get("tools");
			registry.register({
				name: "sum",
				description: "Add two numbers",
				parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "number" } } },
				capabilities: [],
				execute: async (args) => textResult(String(Number(args.a) + Number(args.b))),
			});
			registry.register({
				name: "ask",
				description: "Model-only tool",
				parameters: { type: "object", properties: {} },
				capabilities: [],
				defaultExposure: "model-only",
				execute: async () => textResult("nope"),
			});
			const result = await registry.get("codemode")!.execute(
				{
					code: `const results = await Promise.all([
						tools.sum({ a: 1, b: 2 }),
						tools.sum({ a: 10, b: 20 }),
					]);
					return { keys: Object.keys(tools), total: results.reduce((n, r) => n + Number(r.text), 0) };`,
				},
				{ sessionId: "s", callId: "call-1", signal: new AbortController().signal },
			);
			expect(result.isError ?? false).toBe(false);
			const text = result.content[0]?.type === "text" ? result.content[0].text : "";
			const parsed = JSON.parse(text) as { keys: string[]; total: number };
			expect(parsed.keys).toEqual(["sum"]);
			expect(parsed.total).toBe(33);
			expect(result.details).toMatchObject({ toolCalls: 2 });
		} finally {
			await host.dispose();
		}
	});
});
