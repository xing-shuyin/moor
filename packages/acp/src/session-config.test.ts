import { describe, expect, it } from "vitest";
import { normalizeChatConfigOptions } from "./session-config.js";

describe("normalizeChatConfigOptions", () => {
	it("keeps select and boolean options and flattens grouped options", () => {
		const options = normalizeChatConfigOptions([
			{
				id: "model",
				name: "Model",
				category: "model",
				type: "select",
				currentValue: "m1",
				options: [
					{ value: "m1", name: "Model One", description: "first" },
					{
						group: "g2",
						name: "Group Two",
						options: [
							{ value: "m2", name: "Model Two" },
							{ value: "m1", name: "Duplicate" },
							{ bad: true },
						],
					},
				],
			},
			{ id: "fast", name: "Fast", category: "speed", type: "boolean", currentValue: true },
		]);
		expect(options).toEqual([
			{
				id: "model",
				name: "Model",
				category: "model",
				type: "select",
				currentValue: "m1",
				options: [
					{ value: "m1", name: "Model One", description: "first" },
					{ value: "m2", name: "Model Two", group: "Group Two" },
				],
			},
			{ id: "fast", name: "Fast", category: "speed", type: "boolean", currentValue: true },
		]);
	});

	it("ignores malformed entries and non-arrays", () => {
		expect(normalizeChatConfigOptions(undefined)).toEqual([]);
		expect(normalizeChatConfigOptions({ configOptions: [] })).toEqual([]);
		expect(
			normalizeChatConfigOptions([
				null,
				{ id: "bad", type: "select", currentValue: 3, options: [] },
				{ id: "model", name: "Model", type: "select", currentValue: "x", options: [] },
				{ id: "model", name: "Dup", type: "select", currentValue: "y", options: [] },
			]),
		).toEqual([{ id: "model", name: "Model", type: "select", currentValue: "x", options: [] }]);
	});
});
