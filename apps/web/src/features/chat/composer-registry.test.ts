import { describe, expect, it } from "vitest";
import {
	getSlashCommand,
	listSlashCommands,
	listMentionProviders,
	registerMentionProvider,
	registerSlashCommand,
	searchMentions,
} from "./composer-registry";

describe("composer registry", () => {
	it("registers, replaces and unregisters slash commands", () => {
		const off = registerSlashCommand({
			name: "Test-Cmd",
			description: "first",
			source: "plugin",
			order: 5,
			run: () => true,
		});
		expect(getSlashCommand("/test-cmd")?.description).toBe("first");
		expect(listSlashCommands().some((c) => c.name === "test-cmd")).toBe(true);

		const offSecond = registerSlashCommand({
			name: "test-cmd",
			description: "second",
			source: "plugin",
			run: () => true,
		});
		expect(getSlashCommand("test-cmd")?.description).toBe("second");
		// Unregistering the stale first registration must not remove the newer definition.
		off();
		expect(getSlashCommand("test-cmd")?.description).toBe("second");
		offSecond();
		expect(getSlashCommand("test-cmd")).toBeUndefined();
	});

	it("searches registered @ mention providers in order and tolerates failures", async () => {
		const offA = registerMentionProvider({
			id: "test.provider.a",
			label: "A",
			order: 1,
			search: (query) => [
				{
					id: "hit",
					providerId: "test.provider.a",
					providerLabel: "A",
					title: `a:${query}`,
				},
			],
		});
		const offB = registerMentionProvider({
			id: "test.provider.b",
			label: "B",
			order: 2,
			search: async () => {
				throw new Error("boom");
			},
		});
		const offC = registerMentionProvider({
			id: "test.provider.c",
			label: "C",
			order: 3,
			search: () => [
				{
					id: "hit",
					providerId: "test.provider.c",
					providerLabel: "C",
					title: "c:hit",
				},
			],
		});
		try {
			expect(listMentionProviders().map((p) => p.id)).toEqual(
				expect.arrayContaining(["test.provider.a", "test.provider.b", "test.provider.c"]),
			);
			const results = await searchMentions("xyz", {});
			const ours = results.filter((r) => r.providerId.startsWith("test.provider."));
			expect(ours.map((r) => r.title)).toEqual(["a:xyz", "c:hit"]);
		} finally {
			offA();
			offB();
			offC();
		}
	});
});
