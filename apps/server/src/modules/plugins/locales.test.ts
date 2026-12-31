import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { PluginManifest } from "@app/protocol";
import { BUILTIN_CATALOGS, summarizeHostCoverage } from "@app/i18n";
import { PluginLocaleService, resolveServerLocale } from "./locales.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
	while (cleanups.length) await cleanups.pop()!();
});

async function makePluginRoot(id: string, locale: string, messages: Record<string, unknown>, opts: { host?: boolean; perm?: boolean; label?: string } = {}) {
	const base = await mkdtemp(join(tmpdir(), "moor-i18n-test-"));
	cleanups.push(async () => { await rm(base, { recursive: true, force: true }); });
	const dir = join(base, id);
	mkdirSync(join(dir, "locales"), { recursive: true });
	const manifest: PluginManifest = {
		id,
		name: id,
		version: "1.0.0",
		permissions: opts.perm === false ? [] : ["i18n"],
		contributes: { locales: [{ locale, label: opts.label ?? locale, host: opts.host !== false, priority: 0 }] },
	};
	writeFileSync(join(dir, "manifest.json"), JSON.stringify(manifest));
	writeFileSync(join(dir, "locales", `${locale}.json`), JSON.stringify(messages));
	return { id, dir, enabled: true, manifest };
}

describe("PluginLocaleService", () => {
	it("loads pure-JSON host language pack, lists coverage and localizes $t: manifest strings", async () => {
		const rec = await makePluginRoot("lang-test", "ja", {
			"common.save": "保存JA",
			"plugin.lang-test.greet": "こんにちは {name}",
			"desc.test": "日本語の説明",
		}, { label: "日本語" });
		rec.manifest.description = "$t:desc.test";
		const svc = new PluginLocaleService(() => [rec]);
		const host = await svc.getHostLocaleCatalog("ja");
		const avail = await svc.listAvailableLocales([{ locale: "zh-CN", label: "简体中文" }, { locale: "en", label: "English" }]);
		const ja = avail.locales.find((l) => l.locale === "ja");
		expect(ja).toBeTruthy();
		expect(ja?.label).toBe("日本語");
		expect(ja?.source).toBe("plugin");
		expect(ja?.hostCoverage).toBe(summarizeHostCoverage(host.messages, Object.keys(BUILTIN_CATALOGS["zh-CN"])));
		expect(host.messages["common.save"]).toBe("保存JA");

		const desc = await svc.resolveManifestText("$t:desc.test", "ja", "lang-test");
		expect(desc).toBe("日本語の説明");
		expect(await svc.resolveManifestText("plain text", "ja", "lang-test")).toBe("plain text");

		const infos = [{
			id: rec.id, manifest: rec.manifest, enabled: true, status: "active" as const, epoch: 1,
			hasServer: false, hasClient: false, tools: [],
		}];
		const localized = await svc.localizePluginInfos(infos, "ja", () => "ja");
		expect(localized[0].manifest?.description).toBe("日本語の説明");

		const own = await svc.getPluginOwnCatalog("lang-test", "ja");
		expect(own["plugin.lang-test.greet"]).toBe("こんにちは {name}");
	});

	it("excludes plugins without i18n permission from host catalog", async () => {
		const rec = await makePluginRoot("no-perm", "fr", { "common.save": "HACKED" }, { host: true, perm: false });
		const svc = new PluginLocaleService(() => [rec]);
		const host = await svc.getHostLocaleCatalog("fr");
		expect(host.messages["common.save"]).toBeUndefined();
	});

	it("resolves server locale from explicit preference or Accept-Language", () => {
		expect(resolveServerLocale("system", "zh-TW, en;q=0.8")).toBe("zh-CN");
		expect(resolveServerLocale("system", "ja-JP, fr;q=0.8")).toBe("en");
		expect(resolveServerLocale("ja", "zh-CN")).toBe("ja");
	});
});
