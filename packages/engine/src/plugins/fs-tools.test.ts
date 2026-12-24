import { describe, expect, it } from "vitest";
import type { ExecutionBackend } from "../backends/types.js";
import { PluginHost, createToolRegistryPlugin } from "../index.js";
import { createFsToolsPlugin, globToRegExp } from "./fs-tools.js";

describe("fs-tools", () => {
	it("edit writes replacement text containing $-patterns literally", async () => {
		let content = "echo OLD\n";
		const backend: ExecutionBackend = {
			kind: "local",
			cwd: ".",
			async readFile() {
				return content;
			},
			async writeFile(_path, next) {
				content = next;
			},
			async listDir() {
				return [];
			},
			async exec() {
				return { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
			},
		};
		const host = new PluginHost([
			createToolRegistryPlugin(),
			{
				id: "test-backend",
				provides: ["execBackend"],
				apply(ctx) {
					ctx.provide("execBackend", backend);
				},
			},
			createFsToolsPlugin(),
		]);
		await host.start();
		try {
			const edit = host
				.get("tools")
				.listAll()
				.find((tool) => tool.name === "edit")!;
			const replacement = "echo $& $$ $1 $' $` ${HOME}";
			const res = await edit.execute(
				{ path: "script.sh", oldText: "OLD", newText: replacement },
				{ sessionId: "s", callId: "c", signal: new AbortController().signal },
			);
			expect(res.isError ?? false).toBe(false);
			expect(content).toBe(`echo ${replacement}\n`);
		} finally {
			await host.dispose();
		}
	});

	it("globToRegExp lets **/ match zero directory levels", () => {
		const ts = globToRegExp("src/**/*.ts");
		expect(ts.test("src/a.ts")).toBe(true);
		expect(ts.test("src/x/y/a.ts")).toBe(true);
		expect(ts.test("src/a.js")).toBe(false);
		expect(ts.test("other/a.ts")).toBe(false);
		expect(globToRegExp("**/*.md").test("README.md")).toBe(true);
		expect(globToRegExp("**/*.md").test("docs/a/b.md")).toBe(true);
		expect(globToRegExp("**/*.md").test("README.txt")).toBe(false);
	});

	async function runTools(backend: ExecutionBackend) {
		const host = new PluginHost([
			createToolRegistryPlugin(),
			{
				id: "test-backend",
				provides: ["execBackend"],
				apply(ctx) {
					ctx.provide("execBackend", backend);
				},
			},
			createFsToolsPlugin(),
		]);
		await host.start();
		const get = (name: string) => host.get("tools").listAll().find((t) => t.name === name)!;
		const ctx = { sessionId: "s", callId: "c", signal: new AbortController().signal };
		return { run: (name: string, args: Record<string, unknown>) => get(name).execute(args, ctx), dispose: () => host.dispose() };
	}

	function memBackend(initial: Record<string, string>, dirPaths: string[] = []) {
		const files = { ...initial };
		const backend: ExecutionBackend = {
			kind: "local",
			cwd: ".",
			async readFile(path) {
				if (dirPaths.includes(path)) {
					const err = new Error(`EISDIR: illegal operation on a directory, read '${path}'`);
					throw err;
				}
				const v = files[path];
				if (v === undefined) throw new Error(`ENOENT: no such file or directory, open '${path}'`);
				return v;
			},
			async writeFile(path, content) {
				files[path] = content;
			},
			async listDir(path = ".") {
				if (!dirPaths.includes(path)) throw new Error(`ENOENT: ${path}`);
				const prefix = path === "." ? "" : `${path}/`;
				const seen = new Map<string, "file" | "dir">();
				for (const k of Object.keys(files)) {
					if (!k.startsWith(prefix)) continue;
					const rest = k.slice(prefix.length);
					const name = rest.split("/")[0]!;
					seen.set(name, rest.includes("/") ? "dir" : "file");
				}
				return [...seen.entries()].map(([name, kind]) => ({ name, kind }));
			},
			async exec() {
				return { exitCode: 0, stdout: "", stderr: "", timedOut: false, aborted: false };
			},
		};
		return { backend, files };
	}

	it("edit matches LF oldText in CRLF file and keeps surrounding CRLF intact", async () => {
		const { backend, files } = memBackend({ "a.txt": "one\r\ntwo\r\nthree\r\n" });
		const t = await runTools(backend);
		try {
			const res = await t.run("edit", { path: "a.txt", oldText: "one\ntwo", newText: "ONE\nTWO" });
			expect(res.isError ?? false).toBe(false);
			expect(files["a.txt"]).toBe("ONE\r\nTWO\r\nthree\r\n");
		} finally {
			await t.dispose();
		}
	});

	it("edit matches CRLF oldText in LF file", async () => {
		const { backend, files } = memBackend({ "a.txt": "one\ntwo\nthree\n" });
		const t = await runTools(backend);
		try {
			const res = await t.run("edit", { path: "a.txt", oldText: "two\r\nthree", newText: "TWO\nTHREE" });
			expect(res.isError ?? false).toBe(false);
			expect(files["a.txt"]).toBe("one\nTWO\nTHREE\n");
		} finally {
			await t.dispose();
		}
	});

	it("read lists entries when path is a directory and preserves read errors for missing files", async () => {
		const { backend } = memBackend({ "src/a.ts": "foo", "src/sub/b.ts": "bar" }, ["src", "."]);
		const t = await runTools(backend);
		try {
			const ok = await t.run("read", { path: "src" });
			expect(ok.isError ?? false).toBe(false);
			expect(ok.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: "a.ts\nsub/" })]));
			const missing = await t.run("read", { path: "missing.txt" });
			expect(missing.isError).toBe(true);
			expect(JSON.stringify(missing.content)).toContain("ENOENT");
		} finally {
			await t.dispose();
		}
	});
});
