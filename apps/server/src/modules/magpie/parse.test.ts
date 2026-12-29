import { describe, expect, it } from "vitest";
import { cliErrorText, parseGatewayModels, parsePresetsOutput, parseProvidersOutput } from "./parse.js";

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
	});

	it("extracts CLI error text", () => {
		const text = cliErrorText({ stdout: "", stderr: "magpie.com : unknown provider \"x\"\n", code: 1 });
		expect(text).toContain("unknown provider");
	});
});
