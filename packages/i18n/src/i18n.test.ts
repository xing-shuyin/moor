import { describe, expect, it } from "vitest";
import {
	BUILTIN_CATALOGS,
	buildFallbackChain,
	createTranslator,
	en,
	formatMessage,
	inspectIcuMessage,
	mergePluginLocalePacks,
	normalizeLocalePreference,
	resolveSystemLocaleFrom,
	validateLocalePack,
	zhCN,
} from "./index";
import { createPseudoLocale } from "./locales/pseudo";

describe("@app/i18n core", () => {
	it("resolves system locales: any zh preference -> zh-CN, otherwise en", () => {
		expect(resolveSystemLocaleFrom(["zh-TW", "en-US"])).toBe("zh-CN");
		expect(resolveSystemLocaleFrom(["en-US", "zh-CN"])).toBe("zh-CN");
		expect(resolveSystemLocaleFrom(["zh-Hant-HK"])).toBe("zh-CN");
		expect(resolveSystemLocaleFrom(["ZH-hans-CN"])).toBe("zh-CN");
		expect(resolveSystemLocaleFrom(["ja-JP", "zh-CN"])).toBe("zh-CN");
		expect(resolveSystemLocaleFrom(["ja-JP", "en-US"])).toBe("en");
		expect(resolveSystemLocaleFrom(["fr-FR"])).toBe("en");
		expect(resolveSystemLocaleFrom([])).toBe("en");
		expect(resolveSystemLocaleFrom(null)).toBe("en");
	});

	it("formats ICU plural, select, number and rich tags", () => {
		const msgEn = "{count, plural, =0 {No items} one {# item} other {# items}}";
		expect(formatMessage("en", msgEn, { count: 0 })).toBe("No items");
		expect(formatMessage("en", msgEn, { count: 1 })).toBe("1 item");
		expect(formatMessage("en", msgEn, { count: 5 })).toBe("5 items");

		const zhMsg = "{gender, select, male {他} female {她} other {对方}}有 {count} 条未读消息";
		expect(formatMessage("zh-CN", zhMsg, { gender: "male", count: 3 })).toBe("他有 3 条未读消息");

		const tr = createTranslator({ locale: "en", messages: en, fallbacks: [zhCN] });
		const rich = tr.rich("chat.copyTest" in en ? "chat.copyTest" : "common.copied", {});
		expect(Array.isArray(rich)).toBe(true);
	});

	it("supports rich tags and never crashes on malformed ICU", () => {
		const parts = (createTranslator({ locale: "en", messages: { m: "Copied <link>details</link> now" } })).rich(
			"m",
			{ link: (chunks) => ({ tag: "a", text: chunks.join("") }) },
		);
		expect(parts.some((p) => typeof p === "object")).toBe(true);
		// malformed braces fallback gracefully
		expect(formatMessage("en", "Broken {count", { count: 1 })).toContain("Broken");
	});

	it("builds deterministic fallback chain", () => {
		expect(buildFallbackChain("ja-JP", "zh-CN")).toEqual(["ja-JP", "ja", "zh-CN", "en"]);
		expect(buildFallbackChain("zh-TW", "zh-CN")).toEqual(["zh-TW", "zh", "zh-CN", "en"]);
	});

	it("normalizes locale preferences", () => {
		expect(normalizeLocalePreference(undefined)).toBe("system");
		expect(normalizeLocalePreference("SYSTEM")).toBe("system");
		expect(normalizeLocalePreference("zh-cn")).toBe("zh-CN");
		expect(normalizeLocalePreference("not a locale!!")).toBe("system");
	});

	it("rejects prototype pollution, nested objects, bad ICU and missing plural other", () => {
		const polluted = JSON.parse('{"__proto__": {"polluted": true}, "ok.key": "hello"}');
		const r1 = validateLocalePack(polluted);
		expect(r1.ok).toBe(false);
		expect(r1.errors.join(" ")).toContain("__proto__");

		const r2 = validateLocalePack({ "a": { nested: "x" } });
		expect(r2.ok).toBe(false);

		const r3 = validateLocalePack({ "a": "{count, plural, one {# item}}" });
		expect(r3.ok).toBe(false);
		expect(r3.errors.join(" ")).toMatch(/other/i);

		const r4 = validateLocalePack({ "a": "Unclosed {tag" });
		expect(r4.ok).toBe(false);
	});

	it("merges plugin packs deterministically and blocks host override without i18n permission", () => {
		const merged = mergePluginLocalePacks([
			{ pluginId: "b-pack", locale: "ja", priority: 0, enabledOrder: 2, allowHostOverride: true, messages: { "common.ok": "B-OK", "plugin.b-pack.hi": "B hi" } },
			{ pluginId: "a-pack", locale: "ja", priority: 0, enabledOrder: 1, allowHostOverride: true, messages: { "common.ok": "A-OK" } },
		]);
		expect(merged.messages["common.ok"]).toBe("B-OK");
		expect(merged.conflicts.length).toBe(1);

		const noPerm = mergePluginLocalePacks([
			{ pluginId: "evil", locale: "ja", allowHostOverride: false, messages: { "common.ok": "hacked", "plugin.evil.hi": "self ok", "evil.other": "own ns" } },
		]);
		expect(noPerm.messages["common.ok"]).toBeUndefined();
		expect(noPerm.messages["plugin.evil.hi"]).toBe("self ok");
		expect(noPerm.messages["evil.other"]).toBe("own ns");
		expect(noPerm.skippedHostKeys["evil"]).toEqual(["common.ok"]);
	});

	it("inspectIcuMessage extracts placeholders, tags and plural branches", () => {
		const meta = inspectIcuMessage("Hello {name}, <b>{count, plural, one {# item} other {# items}}</b>");
		expect(meta.ok).toBe(true);
		expect(meta.placeholders).toEqual(["count", "name"]);
		expect(meta.tags).toEqual(["b"]);
		expect(meta.pluralHasOther).toBe(true);
		expect(meta.branches.count).toEqual(["one", "other"]);
	});

	it("builtin catalogs stay 100% key-matched with identical ICU variables/tags", () => {
		expect(Object.keys(en).sort()).toEqual(Object.keys(zhCN).sort());
		for (const [k, zhVal] of Object.entries(zhCN)) {
			const enVal = (en as Record<string, string>)[k]!;
			expect(enVal.trim().length).toBeGreaterThan(0);
			const mZh = inspectIcuMessage(zhVal);
			const mEn = inspectIcuMessage(enVal);
			expect(mZh.ok && mEn.ok).toBe(true);
			expect(mEn.tags).toEqual(mZh.tags);
			expect(mEn.placeholders).toEqual(mZh.placeholders);
			expect(mEn.pluralHasOther).toBe(true);
		}
	});

	it("pseudo locale wraps strings without dropping keys", () => {
		const pseudo = createPseudoLocale({ "common.save": "Save changes" });
		expect(pseudo["common.save"]).toMatch(/^⟦.*⟧$/);
		expect(BUILTIN_CATALOGS["zh-CN"]["common.save"]).toBe("保存");
	});
});
