import assert from "node:assert/strict";
import { test } from "vitest";
import { buildRegistryProfile, normalizeRegistry, registryTarget, type RegistryAgent } from "./registry.js";

test("registryTarget maps supported platforms", () => {
	assert.equal(registryTarget("win32", "x64", false), "windows-x86_64");
	assert.equal(registryTarget("win32", "arm64", false), "windows-aarch64");
	assert.equal(registryTarget("darwin", "arm64", false), "darwin-aarch64");
	assert.equal(registryTarget("linux", "x64", false), "linux-x86_64");
	assert.equal(registryTarget("linux", "arm64", true), "linux-aarch64-musl");
	assert.equal(registryTarget("freebsd", "x64", false), null);
});

test("normalizeRegistry keeps valid agents and ignores malformed entries", () => {
	const index = normalizeRegistry({ version: "1.0.0", agents: [{ id: "a", name: "A" }, { name: "missing id" }, null, { id: "b", distribution: { npx: { package: "pkg" } } }] });
	assert.equal(index.version, "1.0.0");
	assert.deepEqual(index.agents.map((agent) => agent.id), ["a", "b"]);
	assert.throws(() => normalizeRegistry({ version: "1.0.0" }), /agents array/);
});

test("buildRegistryProfile prefers npx and uvx distributions", () => {
	const npxAgent: RegistryAgent = {
		id: "codex-acp",
		name: "Codex",
		description: "ACP adapter",
		distribution: {
			npx: { package: "@agentclientprotocol/codex-acp@2.16.0", args: ["--acp"], env: { FOO: "registry" } },
		},
	};
	const npx = buildRegistryProfile(npxAgent, { policy: "deny", env: { FOO: "override", BAR: "1" }, maxConcurrent: 2 }, "windows-x86_64");
	assert.ok(npx.ok);
	if (!npx.ok) return;
	assert.equal(npx.source, "npx");
	assert.equal(npx.profile.command, "npx");
	assert.deepEqual(npx.profile.args, ["-y", "@agentclientprotocol/codex-acp@2.16.0", "--acp"]);
	assert.deepEqual(npx.profile.env, { FOO: "override", BAR: "1" });
	assert.equal(npx.profile.permissionPolicy, "deny");
	assert.equal(npx.profile.maxConcurrent, 2);
	assert.equal(npx.profile.description, "ACP adapter");

	const uvxAgent: RegistryAgent = {
		id: "fast-agent",
		name: "fast-agent",
		distribution: { uvx: { package: "fast-agent-acp==0.10.66", args: ["-x"] } },
	};
	const uvx = buildRegistryProfile(uvxAgent, {}, "linux-x86_64");
	assert.ok(uvx.ok);
	if (!uvx.ok) return;
	assert.equal(uvx.source, "uvx");
	assert.equal(uvx.profile.command, "uvx");
	assert.deepEqual(uvx.profile.args, ["fast-agent-acp==0.10.66", "-x"]);
});

test("buildRegistryProfile reports binary-only agents and supports a manual binary path", () => {
	const binaryAgent: RegistryAgent = {
		id: "amp-acp",
		name: "Amp",
		distribution: {
			binary: {
				"windows-x86_64": {
					archive: "https://example.com/amp-acp-windows-x86_64.zip",
					cmd: "amp-acp.exe",
					args: ["acp"],
					env: { AMP_MODE: "acp" },
					sha256: "abc123",
				},
			},
		},
	};
	const missing = buildRegistryProfile(binaryAgent, {}, "windows-x86_64");
	assert.equal(missing.ok, false);
	if (missing.ok) return;
	assert.equal(missing.reason, "binary-only");
	assert.equal(missing.target, "windows-x86_64");
	assert.equal(missing.targetInfo?.cmd, "amp-acp.exe");
	assert.match(missing.message, /--binary/);
	assert.equal(missing.binaries[0]?.platform, "windows-x86_64");

	const local = buildRegistryProfile(binaryAgent, { binary: "C:/tools/amp-acp.exe", env: { EXTRA: "1" } }, "windows-x86_64");
	assert.ok(local.ok);
	if (!local.ok) return;
	assert.equal(local.source, "binary");
	assert.equal(local.profile.command, "C:/tools/amp-acp.exe");
	assert.deepEqual(local.profile.args, ["acp"]);
	assert.deepEqual(local.profile.env, { AMP_MODE: "acp", EXTRA: "1" });

	const overridden = buildRegistryProfile(binaryAgent, { binary: "C:/tools/amp-acp.exe", args: ["serve"] }, "windows-x86_64");
	assert.ok(overridden.ok);
	if (!overridden.ok) return;
	assert.deepEqual(overridden.profile.args, ["serve"]);
});


