import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openAppDatabase } from "../../infra/db/index.js";
import { SettingsService } from "./service.js";

async function tempDirWithSettings(data: unknown) {
	const dir = await mkdtemp(join(tmpdir(), "app-settings-test-"));
	if (data !== undefined) await writeFile(join(dir, "settings.json"), JSON.stringify(data), "utf8");
	return openAppDatabase(dir).db;
}

describe("SettingsService prompt profiles", () => {
	it("provides built-in switchable profiles by default", async () => {
		const service = new SettingsService(await tempDirWithSettings(undefined));
		const settings = await service.get();
		expect(settings.activePromptProfileId).toBe("builtin:dsh-purge");
		const ids = settings.promptProfiles.map((p) => p.id);
		expect(ids).toEqual([
			"builtin:app",
			"builtin:claude-code",
			"builtin:concise",
			"builtin:explanatory",
			"builtin:learning",
			"builtin:proactive",
			"builtin:dsh-purge",
			"builtin:plugin-dev",
		]);
		expect(settings.promptProfiles.every((p) => p.context.autoCompact)).toBe(true);
	});

	it("migrates legacy custom systemPrompt into an active custom profile", async () => {
		const service = new SettingsService(await tempDirWithSettings({ systemPrompt: "Legacy soul." }));
		const settings = await service.get();
		expect(settings.activePromptProfileId).toBe("pf_legacy");
		const migrated = settings.promptProfiles.find((p) => p.id === "pf_legacy");
		expect(migrated?.systemPrompt).toBe("Legacy soul.");
		expect(migrated?.builtin).toBe(false);
	});

	it("switches active profile, keeps built-ins and saves custom profiles + context strategy", async () => {
		const service = new SettingsService(await tempDirWithSettings(undefined));
		const initial = await service.get();
		const builtinConcisePrompt = initial.promptProfiles.find((p) => p.id === "builtin:concise")!.systemPrompt;
		const customProfiles = [
			...initial.promptProfiles.map((p) =>
				p.id === "builtin:concise"
					? {
							...p,
							systemPrompt: "Edited concise.",
							context: { ...p.context, autoCompact: false, compactThreshold: 0.65, keepRecentMessages: 10, includeMemory: false },
						}
					: p,
			),
			{
				id: "pf_mine",
				name: "Mine",
				description: "custom",
				systemPrompt: "My prompt.",
				context: { ...initial.promptProfiles[0]!.context, compactInstructions: "Keep decisions." },
			},
		];
		await service.update({ promptProfiles: customProfiles, activePromptProfileId: "pf_mine" });
		const reloaded = await service.get();
		expect(reloaded.activePromptProfileId).toBe("pf_mine");
		expect(reloaded.promptProfiles.find((p) => p.id === "pf_mine")?.systemPrompt).toBe("My prompt.");
		// Built-in profiles keep their source systemPrompt; only context overrides are applied.
		const concise = reloaded.promptProfiles.find((p) => p.id === "builtin:concise")!;
		expect(concise.systemPrompt).toBe(builtinConcisePrompt);
		expect(concise.context.autoCompact).toBe(false);
		expect(concise.context.compactThreshold).toBe(0.65);
		expect(concise.context.keepRecentMessages).toBe(10);
		expect(concise.context.includeMemory).toBe(false);

		await expect(service.update({ activePromptProfileId: "no-such-profile" })).rejects.toThrow();
	});
});

describe("SettingsService notification sounds", () => {
	it("returns default sound settings for legacy settings.json without sounds", async () => {
		const service = new SettingsService(await tempDirWithSettings({ disabledTools: ["bash"] }));
		const settings = await service.get();
		expect(settings.sounds.enabled).toBe(true);
		expect(settings.sounds.volume).toBe(0.6);
		expect(settings.sounds.events).toEqual({
			turnEnd: { enabled: true, preset: "chime" },
			question: { enabled: true, preset: "rise" },
			approval: { enabled: true, preset: "pulse" },
			error: { enabled: true, preset: "alert" },
			aborted: { enabled: true, preset: "drop" },
		});
	});

	it("persists sound switches, volume and per-event presets", async () => {
		const service = new SettingsService(await tempDirWithSettings(undefined));
		const initial = await service.get();
		await service.update({
			sounds: {
				enabled: false,
				volume: 0.35,
				events: {
					...initial.sounds.events,
					turnEnd: { enabled: false, preset: "ding" },
					error: { enabled: true, preset: "drop" },
				},
			},
		});
		const reloaded = await service.get();
		expect(reloaded.sounds.enabled).toBe(false);
		expect(reloaded.sounds.volume).toBe(0.35);
		expect(reloaded.sounds.events.turnEnd).toEqual({ enabled: false, preset: "ding" });
		expect(reloaded.sounds.events.error).toEqual({ enabled: true, preset: "drop" });
		expect(reloaded.sounds.events.question.preset).toBe("rise");
		// A patch without `sounds` leaves the stored sound preferences untouched.
		await service.update({ linkAutoContinue: false });
		expect((await service.get()).sounds).toEqual(reloaded.sounds);
	});
});

describe("SettingsService system notifications", () => {
	it("returns default notification settings for legacy settings.json without notifications", async () => {
		const service = new SettingsService(await tempDirWithSettings({ disabledTools: ["bash"] }));
		const settings = await service.get();
		expect(settings.notifications).toEqual({
			enabled: false,
			events: { turnEnd: true, question: true, approval: true, error: true, aborted: true },
		});
	});

	it("persists notification master/per-event toggles and leaves them untouched when a patch omits notifications", async () => {
		const service = new SettingsService(await tempDirWithSettings(undefined));
		await service.update({
			notifications: {
				enabled: true,
				events: { turnEnd: false, question: true, approval: false, error: true, aborted: false },
			},
		});
		const reloaded = await service.get();
		expect(reloaded.notifications).toEqual({
			enabled: true,
			events: { turnEnd: false, question: true, approval: false, error: true, aborted: false },
		});
		// A patch without `notifications` leaves the stored notification preferences untouched.
		await service.update({ linkAutoContinue: false });
		expect((await service.get()).notifications).toEqual(reloaded.notifications);
	});

	it("fills missing/invalid notification fields with defaults", async () => {
		const service = new SettingsService(
			await tempDirWithSettings({
				notifications: { enabled: "yes", events: { turnEnd: false, approval: "off", unknown: true } },
			}),
		);
		const settings = await service.get();
		expect(settings.notifications).toEqual({
			enabled: false,
			events: { turnEnd: false, question: true, approval: true, error: true, aborted: true },
		});
	});
});

describe("SettingsService keyboard shortcuts", () => {
	it("returns default shortcut bindings for legacy settings.json without shortcuts", async () => {
		const service = new SettingsService(await tempDirWithSettings({ disabledTools: ["bash"] }));
		const settings = await service.get();
		expect(settings.shortcuts.bindings).toEqual({
			"conversation.previousRunning": "Ctrl+ArrowUp",
			"conversation.nextRunning": "Ctrl+ArrowDown",
		});
	});

	it("normalizes legacy/invalid chords and preserves explicitly unbound actions", async () => {
		const service = new SettingsService(
			await tempDirWithSettings({
				shortcuts: {
					bindings: {
						"conversation.previousRunning": " alt + shift + k ",
						"conversation.nextRunning": null,
					},
				},
			}),
		);
		const settings = await service.get();
		expect(settings.shortcuts.bindings).toEqual({
			"conversation.previousRunning": "Alt+Shift+K",
			"conversation.nextRunning": null,
		});
	});

	it("persists custom bindings and leaves them untouched when a patch omits shortcuts", async () => {
		const service = new SettingsService(await tempDirWithSettings(undefined));
		await service.update({
			shortcuts: {
				bindings: {
					"conversation.previousRunning": "Ctrl+Alt+ArrowUp",
					"conversation.nextRunning": null,
				},
			},
		});
		const reloaded = await service.get();
		expect(reloaded.shortcuts.bindings).toEqual({
			"conversation.previousRunning": "Ctrl+Alt+ArrowUp",
			"conversation.nextRunning": null,
		});
		await service.update({ linkAutoContinue: false });
		expect((await service.get()).shortcuts).toEqual(reloaded.shortcuts);
	});
});

describe("ACP Magpie model settings", () => {
	it("defaults to empty map and persists per-agent settings", async () => {
		const db = await tempDirWithSettings(undefined);
		try {
			const service = new SettingsService(db);
			expect((await service.get()).acpMagpie).toEqual({});

			await service.update({
				acpMagpie: {
					claude: { mode: "append", models: [" group/model-x ", "group/model-x"] },
					codex: { mode: "override", models: [] },
				},
			});
			expect((await service.get()).acpMagpie).toEqual({
				claude: { mode: "append", models: ["group/model-x"] },
				codex: { mode: "override", models: [] },
			});
		} finally {
			db.close();
		}
	});
});

describe("SettingsService locale preference", () => {
	it("defaults to system when missing and persists explicit BCP-47 preferences", async () => {
		const db = await tempDirWithSettings(undefined);
		const service = new SettingsService(db);
		const initial = await service.get();
		expect(initial.locale).toBe("system");
		expect(service.getSyncLocale()).toBe("system");

		const zh = await service.update({ locale: "zh-cn" });
		expect(zh.locale).toBe("zh-CN");
		expect(service.getSyncLocale()).toBe("zh-CN");

		const ja = await service.update({ locale: "ja" });
		expect(ja.locale).toBe("ja");
		expect((await service.get()).locale).toBe("ja");

		const back = await service.update({ locale: "system" });
		expect(back.locale).toBe("system");
	});
});
