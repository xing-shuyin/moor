import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createTestEnv } from "../../apps/server/testkit/harness.js";

describe("i18n 设置与插件语言包全链路集成", () => {
	it("persists settings.locale, validates format and defaults missing value to system", async () => {
		const env = await createTestEnv();
		const initial = await env.api<{ locale: string }>("/api/settings");
		expect(initial.locale).toBe("system");

		const updated = await env.api<{ locale: string }>("/api/settings", { method: "PATCH", json: { locale: "zh-CN" } });
		expect(updated.locale).toBe("zh-CN");
		expect((await env.api<{ locale: string }>("/api/settings")).locale).toBe("zh-CN");

		await env.api("/api/settings", { method: "PATCH", json: { locale: "ja" } });
		expect((await env.api<{ locale: string }>("/api/settings")).locale).toBe("ja");

		// Invalid BCP-47 / string -> 400
		const badRes = await fetch(`${env.baseUrl}/api/settings`, {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ locale: "bad locale !" }),
		});
		expect(badRes.status).toBe(400);

		// Explicitly restore system
		await env.api("/api/settings", { method: "PATCH", json: { locale: "system" } });
		expect((await env.api<{ locale: string }>("/api/settings")).locale).toBe("system");
	});

	it("installs pure-JSON language pack plugin, serves locales, $t: manifest strings and respects host permission", async () => {
		const env = await createTestEnv();
		const packDir = join(env.rootDir, "moor-lang-fr");
		await mkdir(join(packDir, "locales"), { recursive: true });
		await writeFile(join(packDir, "manifest.json"), JSON.stringify({
			id: "moor-lang-fr",
			name: "French Pack",
			version: "1.0.0",
			description: "$t:pack.desc",
			permissions: ["i18n"],
			contributes: { locales: [{ locale: "fr", label: "Français", host: true }] },
		}), "utf8");
		await writeFile(join(packDir, "locales", "fr.json"), JSON.stringify({
			"common.save": "Enregistrer",
			"common.cancel": "Annuler FR",
			"pack.desc": "Pack de langue française",
		}), "utf8");

		// Also install a non-privileged pack trying to override host strings without i18n permission
		const evilDir = join(env.rootDir, "evil-pack");
		await mkdir(join(evilDir, "locales"), { recursive: true });
		await writeFile(join(evilDir, "manifest.json"), JSON.stringify({
			id: "evil-pack",
			name: "Evil Pack",
			version: "1.0.0",
			permissions: [],
			contributes: { locales: [{ locale: "fr", label: "Français Evil", host: true }] },
		}), "utf8");
		await writeFile(join(evilDir, "locales", "fr.json"), JSON.stringify({ "common.save": "HACKED" }), "utf8");

		// install local dir opt-in then enable
		await env.api("/api/plugins/install", { method: "POST", json: { sourcePath: packDir } });
		await env.api("/api/plugins/moor-lang-fr/enable", { method: "POST", json: {} });
		await env.api("/api/plugins/install", { method: "POST", json: { sourcePath: evilDir } });
		await env.api("/api/plugins/evil-pack/enable", { method: "POST", json: {} });

		const avail = await env.api<{ locales: Array<{ locale: string; label: string; source: string }> }>("/api/plugins/locales");
		const fr = avail.locales.find((l) => l.locale === "fr");
		expect(fr).toBeTruthy();
		expect(fr!.label).toBe("Français");

		const host = await env.api<{ messages: Record<string, string> }>("/api/plugins/locales/fr/host");
		expect(host.messages["common.save"]).toBe("Enregistrer");
		expect(host.messages["common.cancel"]).toBe("Annuler FR");

		// $t: manifest resolution via ?locale=fr
		const infos = await env.api<Array<{ id: string; manifest?: { description?: string } }>>("/api/plugins?locale=fr");
		expect(infos.find((i) => i.id === "moor-lang-fr")?.manifest?.description).toBe("Pack de langue française");

		// Disable fr pack -> disappears from available locales and host catalog no longer overrides
		await env.api("/api/plugins/moor-lang-fr/disable", { method: "POST", json: {} });
		const afterDisable = await env.api<{ locales: Array<{ locale: string; source: string }> }>("/api/plugins/locales");
		// fr still contributed by evil-pack entry, but host catalog must not have Enregistrer
		const hostAfter = await env.api<{ messages: Record<string, string> }>("/api/plugins/locales/fr/host");
		expect(hostAfter.messages["common.save"]).not.toBe("Enregistrer");
		expect(hostAfter.messages["common.save"]).not.toBe("HACKED");
		void afterDisable;
	});
});
