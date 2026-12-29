import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ExecutionBackend } from "@app/engine";
import {
	builtinPromptProfiles,
	DEFAULT_ACTIVE_PROMPT_PROFILE_ID,
	DEFAULT_CONTEXT_STRATEGY,
	prepareSessionPrompt,
	type PromptSection,
} from "./index.js";
import type { StoredSettings } from "../settings/index.js";
import type { WorkspaceRecord } from "../workspaces/index.js";

const tempDirs: string[] = [];

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

function stubBackend(): ExecutionBackend {
	return {
		kind: "local",
		cwd: "/",
		async readFile() {
			return "";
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

async function makeWorkspace(): Promise<WorkspaceRecord> {
	const dir = await mkdtemp(join(tmpdir(), "app-prompt-session-"));
	tempDirs.push(dir);
	await writeFile(join(dir, "AGENTS.md"), "Follow the repository rules.\n");
	const alphaDir = join(dir, ".app", "skills", "alpha");
	await mkdir(alphaDir, { recursive: true });
	await writeFile(join(alphaDir, "SKILL.md"), "---\nname: alpha\ndescription: Alpha skill\n---\n\nAlpha body\n");
	const betaDir = join(dir, ".app", "skills", "beta");
	await mkdir(betaDir, { recursive: true });
	await writeFile(join(betaDir, "SKILL.md"), "---\nname: beta\ndescription: Beta skill\n---\n\nBeta body\n");
	return { id: "ws-1", name: "Test Workspace", kind: "local", path: dir, createdAt: 1 } as WorkspaceRecord;
}

function settings(overrides: Partial<StoredSettings> = {}): StoredSettings {
	return {
		promptProfiles: builtinPromptProfiles(),
		activePromptProfileId: DEFAULT_ACTIVE_PROMPT_PROFILE_ID,
		extraPrompts: [],
		disabledSkills: ["beta"],
		...overrides,
	} as StoredSettings;
}

function memoryStub(calls: string[]): Pick<NonNullable<Parameters<typeof prepareSessionPrompt>[0]["memory"]>, "sections"> {
	return {
		async sections(workspaceId) {
			calls.push(workspaceId ?? "");
			return [{ id: "memory", title: "长期记忆", priority: 140, content: "## Memory\nremember this" }];
		},
	};
}

describe("prepareSessionPrompt", () => {
	it("assembles prefix → workspace/context/skills → memory sections and filters disabled skills", async () => {
		const workspace = await makeWorkspace();
		const memoryCalls: string[] = [];
		const prefix: PromptSection = { id: "prefix", title: "前缀", priority: 1, content: "PREFIX SECTION" };

		const prepared = await prepareSessionPrompt({
			settings: settings(),
			workspace,
			backend: stubBackend(),
			permission: "workspace",
			memory: memoryStub(memoryCalls),
			prefixSections: [prefix],
			agentDir: join(workspace.path, "test-home"),
			homeDir: join(workspace.path, "test-home"),
		});

		expect(prepared.profile.id).toBe(DEFAULT_ACTIVE_PROMPT_PROFILE_ID);
		expect(prepared.contextStrategy).toEqual(DEFAULT_CONTEXT_STRATEGY);
		expect(prepared.modelCompactionEnabled).toBe(true);
		expect(memoryCalls).toEqual(["ws-1"]);

		const ids = prepared.promptSections.map((section) => section.id);
		expect(ids[0]).toBe("prefix");
		expect(ids).toContain("base-soul");
		expect(ids).toContain("project-context");
		expect(ids).toContain("skills");
		expect(ids[ids.length - 1]).toBe("memory");

		const projectContext = prepared.promptSections.find((section) => section.id === "project-context")!;
		expect(projectContext.content).toContain("Follow the repository rules.");
		const skills = prepared.promptSections.find((section) => section.id === "skills")!;
		expect(skills.content).toContain("alpha");
		expect(skills.content).not.toContain("beta");

		expect(prepared.enabledSkills.map((skill) => skill.name)).toEqual(["alpha"]);
		// 停用的技能只是不进提示词清单：`skill` 工具（和技能斜杠命令）仍拿到全部技能。
		expect(prepared.skills.map((skill) => skill.name).sort()).toEqual(["alpha", "beta"]);
		expect(prepared.promptContext.skills.map((skill) => skill.name).sort()).toEqual(["alpha", "beta"]);
	});

	it("omits memory sections when no memory service is supplied or the profile disables includeMemory", async () => {
		const workspace = await makeWorkspace();

		const withoutMemory = await prepareSessionPrompt({
			settings: settings(),
			workspace,
			backend: stubBackend(),
			agentDir: join(workspace.path, "test-home"),
			homeDir: join(workspace.path, "test-home"),
		});
		expect(withoutMemory.promptSections.some((section) => section.id === "memory")).toBe(false);

		const memoryCalls: string[] = [];
		const profiles = builtinPromptProfiles().map((p) =>
			p.id === DEFAULT_ACTIVE_PROMPT_PROFILE_ID ? { ...p, context: { ...p.context, includeMemory: false } } : p,
		);
		const disabledMemory = await prepareSessionPrompt({
			settings: settings({ promptProfiles: profiles }),
			workspace,
			backend: stubBackend(),
			memory: memoryStub(memoryCalls),
			agentDir: join(workspace.path, "test-home"),
			homeDir: join(workspace.path, "test-home"),
		});
		expect(disabledMemory.promptSections.some((section) => section.id === "memory")).toBe(false);
		expect(memoryCalls).toEqual([]);
	});

	it("reports model compaction disabled when the active profile turns it off", async () => {
		const workspace = await makeWorkspace();
		const profiles = builtinPromptProfiles().map((p) =>
			p.id === DEFAULT_ACTIVE_PROMPT_PROFILE_ID ? { ...p, context: { ...p.context, modelCompaction: false } } : p,
		);
		const prepared = await prepareSessionPrompt({
			settings: settings({ promptProfiles: profiles }),
			workspace,
			backend: stubBackend(),
			agentDir: join(workspace.path, "test-home"),
			homeDir: join(workspace.path, "test-home"),
		});
		expect(prepared.modelCompactionEnabled).toBe(false);
	});

	it("does not inject skills sections when includeSkills is off but still exposes enabled skills to the skill tool", async () => {
		const workspace = await makeWorkspace();
		const profiles = builtinPromptProfiles().map((p) =>
			p.id === DEFAULT_ACTIVE_PROMPT_PROFILE_ID ? { ...p, context: { ...p.context, includeSkills: false } } : p,
		);
		const prepared = await prepareSessionPrompt({
			settings: settings({ promptProfiles: profiles }),
			workspace,
			backend: stubBackend(),
			agentDir: join(workspace.path, "test-home"),
			homeDir: join(workspace.path, "test-home"),
		});
		expect(prepared.promptSections.some((section) => section.id === "skills")).toBe(false);
		expect(prepared.enabledSkills.map((skill) => skill.name)).toEqual(["alpha"]);
	});
});
