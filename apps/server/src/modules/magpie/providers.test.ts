import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { buildProviderModels } from "./providers.js";

const roots: string[] = [];

function fixture(files: Record<string, unknown>): NodeJS.ProcessEnv {
	const root = mkdtempSync(join(tmpdir(), "app-magpie-"));
	roots.push(root);
	const config = join(root, "config", "magpie");
	const cache = join(root, "cache", "magpie");
	mkdirSync(config, { recursive: true });
	mkdirSync(join(cache, "models"), { recursive: true });
	for (const [name, data] of Object.entries(files)) {
		const target = name.startsWith("cache/")
			? join(cache, name.slice("cache/".length))
			: join(config, name);
		mkdirSync(join(target, ".."), { recursive: true });
		writeFileSync(target, JSON.stringify(data), "utf8");
	}
	return { XDG_CONFIG_HOME: join(root, "config"), XDG_CACHE_HOME: join(root, "cache") };
}

afterEach(() => {
	for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe("magpie provider model catalog", () => {
	it("merges exposed, catalog and metadata from magpie state files", () => {
		const env = fixture({
			"providers.json": {
				providers: [
					{
						id: "opencode-go",
						models: ["m1", "m3"],
						pickedFrom: ["m1", "m2", "m3", "gone", "m4"],
						delisted: ["gone"],
					},
				],
			},
			"cache/providers-state.json": {
				providers: {
					providers: [
						{
							id: "opencode-go",
							models: [
								{ id: "m1", name: "Model One", efforts: ["low", "high"], images: true, context: 200000, output: 32000 },
								{ id: "m3", name: "Model Three", efforts: [], images: false },
							],
						},
					],
				},
			},
			"cache/models/opencode-go.json": {
				models: [
					{ ID: "m2", Name: "Model Two", Efforts: ["max"], InputModalities: ["text"] },
					{ ID: "m3", Name: "Model Three", Efforts: [], InputModalities: ["text"] },
				],
			},
		});

		const models = buildProviderModels("opencode-go", env);
		expect(models.map((m) => m.id)).toEqual(["m1", "m3", "m2"]);
		expect(models[0]).toMatchObject({
			id: "m1",
			name: "Model One",
			exposed: true,
			reasoning: true,
			reasoningLevels: ["low", "high"],
			inputModalities: ["text", "image"],
			contextWindow: 200000,
			maxTokens: 32000,
		});
		expect(models[1]).toMatchObject({ id: "m3", name: "Model Three", exposed: true, reasoning: false });
		expect(models[2]).toMatchObject({
			id: "m2",
			name: "Model Two",
			exposed: false,
			reasoning: true,
			reasoningLevels: ["max"],
		});
		expect(models.some((m) => m.id === "gone")).toBe(false);
	});

	it("supports custom providers whose only model source is providers.json", () => {
		const env = fixture({
			"providers.json": {
				providers: [
					{
						id: "my-relay",
						name: "My Relay",
						models: ["custom-a", "custom-b"],
					},
				],
			},
		});
		const models = buildProviderModels("my-relay", env);
		expect(models.map((m) => m.id)).toEqual(["custom-a", "custom-b"]);
		expect(models.every((m) => m.exposed && m.name === m.id && m.inputModalities.includes("text"))).toBe(true);
	});

	it("returns an empty list when magpie has not written any state yet", () => {
		const env = fixture({});
		expect(buildProviderModels("missing", env)).toEqual([]);
	});
});
