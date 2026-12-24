import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProjectFs } from "../workspaces/types.js";
import type { WorkspaceRecord } from "../workspaces/types.js";
import { LocalProjectFs } from "../workspaces/local-fs.js";
import { detectProjectCommands, expandCommandTemplate, mergeCommands, resolveCommandCwd } from "./commands.js";

const tmpDirs: string[] = [];

async function makeWorkspace(files: Record<string, string>): Promise<{ ws: WorkspaceRecord; fs: ProjectFs }> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "keel-term-cmd-"));
	tmpDirs.push(dir);
	for (const [rel, content] of Object.entries(files)) {
		const full = path.join(dir, rel);
		await fs.mkdir(path.dirname(full), { recursive: true });
		await fs.writeFile(full, content, "utf8");
	}
	const ws: WorkspaceRecord = { id: "w1", name: "test", kind: "local", path: dir, createdAt: Date.now() };
	return { ws, fs: new LocalProjectFs(dir) };
}

afterEach(async () => {
	for (const dir of tmpDirs.splice(0)) {
		await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
	}
});

describe("detectProjectCommands", () => {
	it("detects npm scripts and resolves package manager from lockfile", async () => {
		const { ws, fs } = await makeWorkspace({
			"package.json": JSON.stringify({ packageManager: "pnpm@9.0.0", scripts: { dev: "vite", start: "node dist.js", test: "vitest" } }),
		});
		const res = await detectProjectCommands(fs, ws);
		expect(res.packageManager).toBe("pnpm");
		expect(res.commands.map((c) => c.command)).toEqual(["pnpm dev", "pnpm start", "pnpm test"]);
	});

	it("uses npm start / npm test shorthands and detects yarn/pnpm lockfiles", async () => {
		const { ws, fs } = await makeWorkspace({
			"package.json": JSON.stringify({ scripts: { start: "node a", test: "vitest", build: "tsc" } }),
			"yarn.lock": "",
		});
		const res = await detectProjectCommands(fs, ws);
		expect(res.packageManager).toBe("yarn");
		expect(res.commands.map((c) => c.command)).toEqual(["yarn start", "yarn test", "yarn build"]);
	});

	it("parses Makefile targets and ignores comments and dot targets", async () => {
		const { ws, fs } = await makeWorkspace({
			Makefile: "# comment\n.PHONY: all\nall: build\n\tgo build ./...\nrun-server: deps\n\t./server\nbuild:\n\tgo build\n",
		});
		const res = await detectProjectCommands(fs, ws);
		expect(res.commands.filter((c) => c.source === "Makefile").map((c) => c.name)).toEqual([
			"make all",
			"make run-server",
			"make build",
		]);
	});

	it("parses justfile, pyproject scripts and Cargo.toml", async () => {
		const { ws, fs } = await makeWorkspace({
			justfile: "alias b := build\nbuild:\n  cargo build\nlint: build\n  cargo clippy\n",
			"pyproject.toml": "[tool.pdm.scripts]\nstart = \"python app.py\"\n",
			"Cargo.toml": "[[bin]]\nname = \"app\"\n",
		});
		const res = await detectProjectCommands(fs, ws);
		const names = res.commands.map((c) => c.name);
		expect(names).toContain("just build");
		expect(names).toContain("just lint");
		expect(names).toContain("start");
		expect(names).toContain("cargo run");
	});

	it("supports sub-directory cwd and rejects escaping the workspace", async () => {
		const { ws, fs } = await makeWorkspace({
			"apps/web/package.json": JSON.stringify({ scripts: { dev: "vite" } }),
		});
		const res = await detectProjectCommands(fs, ws, "apps/web");
		expect(res.cwd).toBe("apps/web");
		expect(res.commands.map((c) => c.command)).toEqual(["npm run dev"]);
		expect(() => resolveCommandCwd(ws, "../../outside")).toThrow();
	});
});

describe("mergeCommands and templates", () => {
	it("puts custom commands first and deduplicates commands already customized", () => {
		const merged = mergeCommands(
			[{ name: "启动", command: "npm run dev" }],
			[
				{ name: "npm run dev", command: "npm run dev", source: "package.json" },
				{ name: "npm test", command: "npm test", source: "package.json" },
			],
		);
		expect(merged.custom).toHaveLength(1);
		expect(merged.detected.map((c) => c.command)).toEqual(["npm test"]);
	});

	it("expands ${pwd} placeholder", () => {
		expect(expandCommandTemplate("cd ${pwd} && echo ${pwd}", "/repo/app")).toBe("cd /repo/app && echo /repo/app");
	});
});
