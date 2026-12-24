import { describe, expect, it } from "vitest";
import {
	acpAgentFromModel,
	acpModelSpec,
	DEFAULT_AUTO_SETTINGS,
	isAcpModelSpec,
	normalizeAutoModelOverrides,
	normalizeAutoRoleModels,
	normalizeAutoSettings,
} from "@app/protocol";
import { validateCharter } from "./charter.js";
import { assessAcpCommand, assessAcpPermission, isInsideRoot, pickAcpPermissionOption } from "./acp-policy.js";
import { extractAcpExecutorOutput, extractLastJsonObject } from "./acp-output.js";
import { resolveAutoModel, roleModelCandidates } from "./models.js";

const ROOT = process.platform === "win32" ? "D:\\app\\data\\auto-runs\\auto_test\\work" : "/tmp/auto_test/work";

function baseCharter(extra: Record<string, unknown> = {}): Record<string, unknown> {
	return {
		version: 1,
		goal: "实现功能",
		constraints: [],
		checks: [{ id: "C1", desc: "实现使用加法", expect: { file: "impl.mjs", contains: "return a + b" } }],
		milestones: [{ id: "M1", title: "实现", brief: "实现", checks: ["C1"] }],
		done: ["C1"],
		...extra,
	};
}

describe("auto model specs & settings", () => {
	it("serializes / detects `acp:<agent>` specs", () => {
		expect(acpModelSpec(" claude ")).toBe("acp:claude");
		expect(acpAgentFromModel("acp:codex")).toBe("codex");
		expect(acpAgentFromModel("gpt-4")).toBeNull();
		expect(acpAgentFromModel("acp:")).toBeNull();
		expect(isAcpModelSpec("acp:agy")).toBe(true);
		expect(isAcpModelSpec("default")).toBe(false);
	});

	it("normalizes per-role model overrides (trim / ignore empty / default / none)", () => {
		expect(normalizeAutoModelOverrides({ draft: " acp:claude ", executor: "", auditor: "default" })).toEqual({ draft: "acp:claude" });
		expect(normalizeAutoModelOverrides({ draft: 42, executor: null })).toBeNull();
		expect(normalizeAutoModelOverrides("x")).toBeNull();
		expect(normalizeAutoRoleModels({ draft: "m1", executor: "none", auditor: "acp:agy" })).toEqual({
			draft: "m1",
			executor: null,
			auditor: "acp:agy",
		});
	});

	it("keeps Settings role models through normalizeAutoSettings", () => {
		expect(normalizeAutoSettings(undefined).models).toEqual(DEFAULT_AUTO_SETTINGS.models);
		const parsed = normalizeAutoSettings({
			models: { draft: "acp:claude", executor: "big/model", auditor: null },
			maxTokens: 5000,
		});
		expect(parsed.models).toEqual({ draft: "acp:claude", executor: "big/model", auditor: null });
		expect(parsed.maxTokens).toBe(5000);
		// Invalid values fall back to null without leaking extra keys.
		expect(normalizeAutoSettings({ models: { draft: "  ", executor: 1, extra: "x" } }).models).toEqual({
			draft: null,
			executor: null,
			auditor: null,
		});
	});

	it("validates draft / executor / auditor model overrides in the charter", () => {
		const ok = validateCharter(baseCharter({ models: { draft: "acp:claude", executor: "m1", auditor: "acp:codex" } }));
		expect(ok.ok).toBe(true);
		if (ok.ok) expect(ok.charter.models).toEqual({ draft: "acp:claude", executor: "m1", auditor: "acp:codex" });

		expect(validateCharter(baseCharter({ models: "nope" })).ok).toBe(false);
		expect(validateCharter(baseCharter({ models: { executor: "" } })).ok).toBe(false);
		expect(validateCharter(baseCharter({ models: { auditor: 12 } })).ok).toBe(false);
		expect(validateCharter(baseCharter({ models: { draft: "x".repeat(201) } })).ok).toBe(false);
		// "default" is accepted as "follow default" and dropped from the normalized charter.
		const fallback = validateCharter(baseCharter({ models: { draft: "default" } }));
		expect(fallback.ok).toBe(true);
		if (fallback.ok) expect(fallback.charter.models).toBeUndefined();
	});
});

describe("roleModelCandidates & resolveAutoModel", () => {
	const magpieModels = [
		{ id: "small/model", provider: "small" },
		{ id: "big/model", provider: "big" },
	];
	const settings = { models: { draft: "acp:claude", executor: "big/model", auditor: null } };

	it("orders candidates: run override > charter > settings > task default, deduped", () => {
		expect(
			roleModelCandidates({
				role: "executor",
				runModel: "small/model",
				runModels: { executor: "run/model" },
				charter: { models: { executor: "charter/model" } },
				settings,
			}),
		).toEqual(["run/model", "charter/model", "big/model", "small/model"]);
		expect(roleModelCandidates({ role: "draft", settings })).toEqual(["acp:claude"]);
		expect(roleModelCandidates({ role: "auditor", settings, runModel: "small/model" })).toEqual(["small/model"]);
	});

	it("resolves an ACP spec without touching magpie and validates the agent profile", async () => {
		let magpieCalls = 0;
		const ref = await resolveAutoModel({
			role: "draft",
			settings,
			loadMagpieModels: async () => {
				magpieCalls++;
				return magpieModels;
			},
			loadAcpAgents: async () => [{ id: "claude" }, { id: "codex" }],
		});
		expect(ref).toEqual({ provider: "acp", id: "acp:claude" });
		expect(magpieCalls).toBe(0);

		await expect(
			resolveAutoModel({
				role: "executor",
				runModels: { executor: "acp:missing" },
				loadMagpieModels: async () => {
					throw new Error("should not load magpie");
				},
				loadAcpAgents: async () => [{ id: "claude" }],
			}),
		).rejects.toThrow(/ACP Agent "missing"/);
	});

	it("lets explicit run overrides beat settings/charter, and falls back to magpie models", async () => {
		const ref = await resolveAutoModel({
			role: "executor",
			runModels: { executor: "acp:codex" },
			settings,
			loadMagpieModels: async () => magpieModels,
			loadAcpAgents: async () => [{ id: "codex" }],
		});
		expect(ref).toEqual({ provider: "acp", id: "acp:codex" });

		const bySettings = await resolveAutoModel({
			role: "executor",
			runModel: "small/model",
			settings,
			loadMagpieModels: async () => magpieModels,
			loadAcpAgents: async () => [{ id: "claude" }],
		});
		expect(bySettings).toEqual({ provider: "big", id: "big/model" });

		const fallback = await resolveAutoModel({
			role: "auditor",
			runModel: "unknown/model",
			settings,
			loadMagpieModels: async () => magpieModels,
		});
		expect(fallback).toEqual({ provider: "small", id: "small/model" });

		await expect(
			resolveAutoModel({ role: "auditor", settings, loadMagpieModels: async () => [] }),
		).rejects.toThrow(/magpie 没有可用模型/);
	});
});

describe("ACP permission policy", () => {
	it("checks path containment case-insensitively on Windows", () => {
		expect(isInsideRoot(ROOT, "src/a.ts")).toBe(true);
		expect(isInsideRoot(ROOT, ROOT)).toBe(true);
		expect(isInsideRoot(ROOT, "../outside.ts")).toBe(false);
		if (process.platform === "win32") {
			expect(isInsideRoot(ROOT, "d:\\APP\\data\\auto-runs\\auto_test\\work\\src\\a.ts")).toBe(true);
			expect(isInsideRoot(ROOT, "D:\\pi-web-ui\\x.ts")).toBe(false);
		}
	});

	it("allows read-only tools for draft/auditor but denies mutations and outside paths", () => {
		expect(assessAcpPermission("draft", ROOT, { kind: "read", rawInput: { path: "README.md" } }).allow).toBe(true);
		expect(assessAcpPermission("auditor", ROOT, { kind: "search" }).allow).toBe(true);
		expect(assessAcpPermission("draft", ROOT, { kind: "edit", rawInput: { path: "a.ts" } }).allow).toBe(false);
		expect(assessAcpPermission("draft", ROOT, { kind: "execute", rawInput: { command: "npm test" } }).allow).toBe(false);
		expect(assessAcpPermission("auditor", ROOT, { kind: "read", rawInput: { path: "../secret.txt" } }).allow).toBe(false);
		// Missing kind: heuristic on the title.
		expect(assessAcpPermission("draft", ROOT, { title: "Read file" }).allow).toBe(true);
		expect(assessAcpPermission("draft", ROOT, { title: "Write file" }).allow).toBe(false);
	});

	it("screens executor file tools and shell commands", () => {
		expect(assessAcpPermission("executor", ROOT, { kind: "edit", rawInput: { file_path: "src/a.ts" } }).allow).toBe(true);
		expect(assessAcpPermission("executor", ROOT, { kind: "write", rawInput: { file_path: "../escape.ts" } }).allow).toBe(false);
		expect(assessAcpPermission("executor", ROOT, { kind: "edit", rawInput: { file_path: "D:\\pi-web-ui\\x.ts" } }).allow).toBe(false);
		expect(assessAcpPermission("executor", ROOT, { kind: "execute", rawInput: { command: "npm test" } }).allow).toBe(true);
		expect(assessAcpPermission("executor", ROOT, { kind: "execute", rawInput: { command: "git push -u origin main" } }).allow).toBe(false);
		expect(assessAcpPermission("executor", ROOT, { kind: "execute", rawInput: { command: "curl https://example.com" } }).allow).toBe(false);
		expect(assessAcpPermission("executor", ROOT, { kind: "execute", rawInput: { command: "rm -rf /" } }).allow).toBe(false);
		expect(assessAcpPermission("executor", ROOT, { kind: "execute", rawInput: { command: "cat D:\\pi-web-ui\\README.md" } }).allow).toBe(false);
		expect(assessAcpPermission("executor", ROOT, { kind: "execute", rawInput: { command: "cd .. && dir" } }).allow).toBe(false);
		expect(assessAcpPermission("executor", ROOT, { kind: "execute", rawInput: { command: "Get-Content ~/.ssh/id_rsa" } }).allow).toBe(false);
		expect(assessAcpPermission("executor", ROOT, { kind: "execute", rawInput: {} }).allow).toBe(false);
		expect(assessAcpPermission("executor", ROOT, { kind: "fetch" }).allow).toBe(false);
		expect(assessAcpPermission("executor", ROOT, { kind: "weird" }).allow).toBe(false);
		// Relative paths that stay inside the shadow root are allowed.
		expect(assessAcpCommand(ROOT, "node scripts/check.mjs && npm run build").allow).toBe(true);
		expect(assessAcpCommand(ROOT, "Get-Content src/a.ts").allow).toBe(true);
	});

	it("picks the closest allow/reject option and falls back to none", () => {
		const options = [
			{ optionId: "o1", kind: "reject_once" },
			{ optionId: "o2", kind: "allow_always" },
		];
		expect(pickAcpPermissionOption(options, true)).toBe("o2");
		expect(pickAcpPermissionOption(options, false)).toBe("o1");
		expect(pickAcpPermissionOption([{ optionId: "o3", kind: "allow_once" }], false)).toBeNull();
	});
});

describe("ACP executor output convention", () => {
	it("extracts the last JSON handover block after narration", () => {
		const text = [
			"我完成了修改，先看一下 diff：",
			"```json",
			'{"file":"src/a.ts","lines":12}',
			"```",
			"全部完成。",
			"```json",
			'{"handover":{"status":"milestone_ready","summary":"实现 add 并验证","decisions":["用加法"],"nextSteps":[]}}',
			"```",
		].join("\n");
		const out = extractAcpExecutorOutput(text);
		expect(out.handover).toEqual({
			status: "milestone_ready",
			summary: "实现 add 并验证",
			decisions: ["用加法"],
			nextSteps: [],
			updatedBy: "executor",
		});
		expect(out.question).toBeNull();
	});

	it("supports direct handover objects, questions and invalid fallbacks", () => {
		expect(extractAcpExecutorOutput('{"status":"continue","summary":"继续做"}').handover?.status).toBe("continue");
		const withQ = extractAcpExecutorOutput(
			'{"handover":{"status":"blocked","summary":"需要决定"},"question":{"question":"要删除旧接口吗？","options":[{"id":"keep","label":"保留","reversible":true}],"defaultOptionId":"keep"}}',
		);
		expect(withQ.handover?.status).toBe("blocked");
		expect(withQ.question?.question).toBe("要删除旧接口吗？");
		expect(extractAcpExecutorOutput('{"status":"done","summary":"x"}').handover).toBeNull();
		expect(extractAcpExecutorOutput("no json here")).toEqual({ handover: null, question: null });
	});

	it("handles nested braces and picks the last plain object", () => {
		const obj = extractLastJsonObject('first {"a":{"b":1}} then {"handover":{"status":"continue","summary":"x"}}');
		expect((obj?.handover as { status?: string } | undefined)?.status).toBe("continue");
	});
});
