import assert from "node:assert/strict";
import { test } from "vitest";
import { extractPermissionWarning, normalizeDialectUpdate } from "./dialects.js";
import { buildPresetProfile, normalizePresetId, PRESET_DEFINITIONS } from "./presets.js";

test("preset aliases normalize to claude, codex and agy", () => {
	assert.equal(normalizePresetId("claude"), "claude");
	assert.equal(normalizePresetId("claude-code"), "claude");
	assert.equal(normalizePresetId("codex-acp"), "codex");
	assert.equal(normalizePresetId("antigravity"), "agy");
	assert.equal(normalizePresetId("agy"), "agy");
	assert.equal(normalizePresetId("unknown"), null);
});

test("preset builder uses detected local adapters, npx fallback, env inference and overrides", () => {
	const claudeEntry = "C:/global/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js";
	const claude = buildPresetProfile(
		"claude",
		{ command: "C:/node/node.exe", args: [claudeEntry], source: "local-package", path: "C:/global", version: "0.113.0" },
		{ policy: "deny" },
	);
	assert.equal(claude.profile.id, "claude");
	assert.equal(claude.profile.name, "Claude Code");
	assert.equal(claude.profile.command, "C:/node/node.exe");
	assert.deepEqual(claude.profile.args, [claudeEntry]);
	assert.deepEqual(claude.profile.env, { CLAUDE_AGENT_ACP_PROTOCOL: "v1" });
	assert.equal(claude.profile.permissionPolicy, "deny");
	assert.equal(claude.profile.dialect, undefined);
	assert.equal(claude.profile.authMethodId, undefined);
	assert.match(claude.source, /local-package v0\.113\.0/);
	assert.deepEqual(claude.warnings, []);

	const claudeFallback = buildPresetProfile("claude", null);
	assert.equal(claudeFallback.profile.command, "npx");
	assert.deepEqual(claudeFallback.profile.args, ["-y", "@agentclientprotocol/claude-agent-acp"]);
	assert.equal(claudeFallback.warnings.length, 1);
	assert.match(claudeFallback.warnings[0]!, /npx fallback|npx -y/);

	const codex = buildPresetProfile(
		"codex",
		{ command: "C:/node/node.exe", args: ["C:/global/codex-acp.js"], source: "local-package", path: "C:/global", version: "2.13.0" },
		{ env: { OPENAI_API_KEY: "sk-test" }, id: "codex-work" },
	);
	assert.equal(codex.profile.id, "codex-work");
	assert.equal(codex.profile.authMethodId, "api-key");
	assert.equal(codex.profile.env?.OPENAI_API_KEY, "sk-test");
	assert.equal(codex.profile.dialect, undefined);

	const codexCustom = buildPresetProfile("codex", null, { command: "C:/tools/codex-acp.cmd", env: { CODEX_API_KEY: "k" } });
	assert.equal(codexCustom.source, "custom");
	assert.equal(codexCustom.profile.command, "C:/tools/codex-acp.cmd");
	assert.deepEqual(codexCustom.profile.args, []);
	assert.equal(codexCustom.profile.authMethodId, "api-key");
	assert.deepEqual(codexCustom.warnings, []);

	const agy = buildPresetProfile("agy", { command: "C:/agy/bin/agy.exe", args: ["acp"], source: "known-path", path: "C:/agy/bin/agy.exe" }, { env: { GEMINI_API_KEY: "gem" } });
	assert.equal(agy.profile.command, "C:/agy/bin/agy.exe");
	assert.deepEqual(agy.profile.args, ["acp"]);
	assert.equal(agy.profile.dialect, "antigravity");
	assert.deepEqual(agy.profile.env, { AGY_CLI_DISABLE_AUTO_UPDATE: "true", GEMINI_API_KEY: "gem" });
	assert.equal(agy.profile.authMethodId, "gemini-api-key");

	const agyPlatform = buildPresetProfile("agy", null, { command: "C:/custom/agy.exe", env: { GOOGLE_APPLICATION_CREDENTIALS: "C:/adc.json" } });
	assert.deepEqual(agyPlatform.profile.args, ["acp"]);
	assert.equal(agyPlatform.profile.authMethodId, "agent-platform");
	assert.equal(agyPlatform.profile.env?.AGY_CLI_DISABLE_AUTO_UPDATE, "true");

	assert.throws(() => buildPresetProfile("agy", null), /Antigravity \(agy\) preset not found/);

	assert.equal(normalizePresetId("Kimi"), "kimi");
	assert.equal(normalizePresetId("kimi-code"), "kimi");
	assert.equal(normalizePresetId("kimi acp"), null);

	const kimi = buildPresetProfile(
		"kimi",
		{ command: "C:/Users/c/.kimi-code/bin/kimi.exe", args: ["acp"], source: "known-path", path: "C:/Users/c/.kimi-code/bin/kimi.exe" },
		{ policy: "ask" },
	);
	assert.deepEqual(kimi.profile, {
		id: "kimi",
		name: "Kimi Code CLI",
		description: "Moonshot Kimi Code CLI over its native `kimi acp` stdio server",
		command: "C:/Users/c/.kimi-code/bin/kimi.exe",
		args: ["acp"],
		permissionPolicy: "ask",
	});
	assert.equal(kimi.profile.authMethodId, undefined);
	assert.equal(kimi.profile.dialect, undefined);
	assert.equal(kimi.profile.env, undefined);
	assert.deepEqual(kimi.warnings, []);

	const kimiCustom = buildPresetProfile("kimi", null, { command: "C:/custom/kimi.exe", args: ["acp"] });
	assert.equal(kimiCustom.profile.command, "C:/custom/kimi.exe");
	assert.deepEqual(kimiCustom.profile.args, ["acp"]);

	assert.throws(() => buildPresetProfile("kimi", null), /Kimi Code CLI preset not found/);
	assert.match(PRESET_DEFINITIONS.agy.authNote, /agy login/);
});

test("antigravity dialect normalizes tool call payloads and preserves unknown fields", () => {
	const toolCall = normalizeDialectUpdate("antigravity", {
		sessionUpdate: "tool_call",
		toolCallId: "c1",
		rawInput: { CommandLine: "npm test", WorkingDirectory: "D:/repo" },
		extra: "kept",
	});
	assert.deepEqual(toolCall.rawInput, { command: "npm test", cwd: "D:/repo" });
	assert.equal((toolCall as any).extra, "kept");

	const rawOutput = normalizeDialectUpdate("antigravity", {
		sessionUpdate: "tool_call_update",
		toolCallId: "c1",
		rawInput: { Path: "a.ts", Content: "x", Replacement: "y" },
		rawOutput: { combinedOutput: "ok", exit_code: 0 },
	});
	assert.deepEqual(rawOutput.rawInput, { file_path: "a.ts", content: "x", new_string: "y" });
	assert.deepEqual(rawOutput.rawOutput, { stdout: "ok", exitCode: 0 });

	const edits = normalizeDialectUpdate("antigravity", {
		sessionUpdate: "tool_call",
		toolCallId: "c2",
		rawInput: { Edits: [{ Target: "old", Replacement: "new" }, { file_path: "canonical.ts", Target: "a", Replacement: "b" }] },
	});
	assert.deepEqual(edits.rawInput, {
		edits: [{ old_string: "old", new_string: "new" }, { file_path: "canonical.ts", old_string: "a", new_string: "b" }],
	});

	const textUpdate = { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Path: untouched" } };
	assert.equal(normalizeDialectUpdate("antigravity", textUpdate), textUpdate);
	const nonAgy = { sessionUpdate: "tool_call", rawInput: { CommandLine: "untouched" } };
	assert.equal(normalizeDialectUpdate(undefined, nonAgy), nonAgy);
});

test("antigravity permission warnings are extracted only for the dialect", () => {
	const params = {
		options: [
			{ optionId: "allow", _meta: { "agy.security.warning": { title: "Risky", message: "  Can write outside workspace  " } } },
			{ optionId: "reject" },
		],
	};
	assert.equal(extractPermissionWarning("antigravity", params), "Can write outside workspace");
	assert.equal(extractPermissionWarning(undefined, params), undefined);
	const titleOnly = { options: [{ optionId: "allow", _meta: { "agy.security.warning": { title: "Careful" } } }] };
	assert.equal(extractPermissionWarning("antigravity", titleOnly), "Careful");
	assert.equal(extractPermissionWarning("antigravity", { options: "bad" }), undefined);
});


