import { describe, expect, it } from "vitest";
import { cliErrorText, parseGatewayModels, parsePresetsOutput, parseProvidersOutput, parseQuotaCards } from "./parse.js";

describe("magpie CLI output parsing", () => {
	it("parses the providers table", () => {
		const text = [
			"  OpenCode Go        opencode-go        opencode.ai          ● oc_s…MR1i     15 of 43 models · fetched 4h ago   ← Pi",
			"  WorkBuddy          workbuddy          copilot.tencent.com  ○ switched off  2 of 18 models · fetched 45m ago   magpie provider on workbuddy",
		].join("\n");
		const rows = parseProvidersOutput(text);
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatchObject({ name: "OpenCode Go", id: "opencode-go", host: "opencode.ai", enabled: true, usedBy: "Pi" });
		expect(rows[1]).toMatchObject({ name: "WorkBuddy", id: "workbuddy", enabled: false });
		expect(rows[1]!.usedBy).toContain("magpie provider on workbuddy");
	});

	it("parses presets with group headers", () => {
		const text = [
			"  partners (sponsors)",
			"  Kimi Code                     kimi            magpie provider add kimi <key>",
			"  vendors",
			"  DeepSeek                      deepseek        magpie provider add deepseek <key>",
			"  Anthropic                     anthropic       magpie provider add anthropic <key>",
		].join("\n");
		const presets = parsePresetsOutput(text);
		expect(presets).toEqual([
			{ group: "partners (sponsors)", id: "kimi", name: "Kimi Code" },
			{ group: "vendors", id: "deepseek", name: "DeepSeek" },
			{ group: "vendors", id: "anthropic", name: "Anthropic" },
		]);
	});

	it("parses gateway /v1/models payload", () => {
		const models = parseGatewayModels({
			data: [
				{
					id: "auto/deepseek-v4.1-flash-free",
					display_name: "DeepSeek V4.1 Flash Free",
					owned_by: "opencode-go",
					context_window: 200000,
					max_output_tokens: 32000,
					reasoning: true,
					supported_reasoning_levels: [{ effort: "low" }, { effort: "high" }],
					modalities: { input: ["text", "image"] },
					free: true,
				},
				{ id: "opencode-go/glm-5.3", owned_by: "opencode-go" },
				{ id: "opencode-go/fake-free", free: "yes" },
				{ display_name: "no id" },
			],
		});
		expect(models).toHaveLength(3);
		expect(models[0]).toMatchObject({
			id: "auto/deepseek-v4.1-flash-free",
			provider: "opencode-go",
			name: "DeepSeek V4.1 Flash Free",
			contextWindow: 200000,
			maxTokens: 32000,
			reasoning: true,
			reasoningLevels: ["low", "high"],
			inputModalities: ["text", "image"],
			free: true,
		});
		expect(models[1]).toMatchObject({ id: "opencode-go/glm-5.3", name: "opencode-go/glm-5.3", contextWindow: 128000, free: false });
		expect(models[2]).toMatchObject({ id: "opencode-go/fake-free", free: false });
		expect(models[0]!.pricing).toBeUndefined();
	});

	it("parses per-token pricing blocks from the gateway catalog", () => {
		const models = parseGatewayModels({
			data: [
				{
					id: "opencode-go/deepseek-v4.1-flash",
					owned_by: "opencode-go",
					// magpie sends prices as decimal strings under snake_case keys
					pricing: { prompt: "0.00000015", completion: "0.0000006", input_cache_read: "0.000000003" },
				},
				{ id: "workbuddy/hy4.1-flash", pricing: { prompt: "0", completion: "0" } },
				{ id: "qoder-cn/lite", pricing: {} },
				{ id: "trae-global/x" },
			],
		});
		expect(models[0]!.pricing).toEqual({ prompt: 0.00000015, completion: 0.0000006, cacheRead: 0.000000003 });
		// free model: published zeros are kept so it prices at 0 instead of "unpriced"
		expect(models[1]!.pricing).toEqual({ prompt: 0, completion: 0 });
		expect(models[2]!.pricing).toBeUndefined();
		expect(models[3]!.pricing).toBeUndefined();
	});

	it("parses balance field on balance-type quota cards", () => {
		const cards = parseQuotaCards([
			{ provider: "deepseek", name: "DeepSeek", kind: "balance", balance: "¥0.63", windows: [] },
			{ provider: "opencode-go", name: "OpenCode Go", kind: "plan", windows: [{ name: "Month", used: 10 }] },
		]);
		expect(cards[0]).toMatchObject({ provider: "deepseek", kind: "balance", balance: "¥0.63" });
		expect(cards[1]?.balance).toBeNull();
	});

	it("extracts CLI error text", () => {
		const text = cliErrorText({ stdout: "", stderr: "magpie.com : unknown provider \"x\"\n", code: 1 });
		expect(text).toContain("unknown provider");
	});
});
