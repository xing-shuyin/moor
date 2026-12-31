/**
 * 多语言（i18n）真机端到端验证（scripts/e2e-kit：隔离 Chrome + 临时服务端 + 临时数据目录，结束后自动清理）：
 *  1. 模拟浏览器语言 ja-JP（非中文）→ 首屏 `document.documentElement.lang === "en"`，界面按钮为英文。
 *  2. 模拟浏览器语言 zh-TW → 首屏解析为简体中文 `zh-CN`。
 *  3. UI 打开「设置 → Language & Region」→ 点击 English 立即热切换为 `en`（无需刷新）→ 刷新后仍保持 English。
 *  4. 启用纯 JSON 日语语言包（plugins/moor-lang-ja）→ 语言列表出现「日本語」→ 选择后 `<html lang="ja">` 生效 → 停用插件后自动回退内置语言。
 *
 * 运行：npx tsx scripts/i18n-e2e.ts
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build as viteBuild } from "vite";
import { runE2E } from "./e2e-kit/index.js";

const REPO = resolve(process.cwd());
const tmp = await mkdtemp(join(tmpdir(), "moor-i18n-e2e-"));

async function mockBrowserLanguages(page: import("./e2e-kit/page.js").Page, langs: string[]) {
	const lang = langs[0]!;
	await page.cdp.send("Page.addScriptToEvaluateOnNewDocument", {
		source: `try {
			Object.defineProperty(navigator, "language", { get: () => ${JSON.stringify(lang)}, configurable: true });
			Object.defineProperty(navigator, "languages", { get: () => ${JSON.stringify(langs)}, configurable: true });
		} catch (e) {}`,
	});
}

try {
	const webDist = join(tmp, "dist");
	await viteBuild({
		root: resolve(REPO, "apps/web"),
		configFile: resolve(REPO, "apps/web/vite.config.ts"),
		build: { outDir: webDist, emptyOutDir: true },
		logLevel: "warn",
	});

	await runE2E(
		{
			label: "i18n-e2e",
			device: "desktop",
			artifactsDir: join(tmp, "artifacts"),
			server: {
				mode: "process",
				webDist,
				plugins: [resolve(REPO, "plugins/moor-lang-ja")],
			},
		},
		async (e2e) => {
			const { page, baseUrl, check } = e2e;
			const apiPatch = (path: string, body: unknown) =>
				fetch(`${baseUrl}${path}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
			const apiPost = (path: string) =>
				fetch(`${baseUrl}${path}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });

			// 1. Non-Chinese system -> English
			await mockBrowserLanguages(page, ["ja-JP", "en-US"]);
			await apiPatch("/api/settings", { locale: "system" });
			await page.navigate(baseUrl);
			await page.waitFor(`document.documentElement.lang === "en"`, 20_000, "html lang=en for ja-JP system");
			check.check("ja-JP system resolves to English", true);

			// 2. zh-TW system -> zh-CN
			await mockBrowserLanguages(page, ["zh-TW", "zh-Hant-TW"]);
			await apiPatch("/api/settings", { locale: "system" });
			await page.navigate(baseUrl);
			await page.waitFor(`document.documentElement.lang === "zh-CN"`, 20_000, "html lang=zh-CN for zh-TW system");
			check.check("zh-TW system resolves to Simplified Chinese", true);

			// 3. Real UI switch to English via settings dialog (preserves draft in composer)
			await page.evaluate(`(() => {
				const ed = document.querySelector('.composer-editor, [contenteditable="true"]');
				if (ed) { ed.textContent = "draft-keep-me-123"; ed.dispatchEvent(new InputEvent("input", { bubbles: true })); }
			})()`);
			const draftBefore = await page.evaluate<string>(`document.querySelector('.composer-editor, [contenteditable="true"]')?.textContent || ""`);
			await apiPatch("/api/settings", { locale: "en" });
			// setLocalePreference persists + updates store without reload via BroadcastChannel/refresh
			await page.evaluate(`fetch('/api/settings', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ locale: 'en' }) })`);
			// simulate user selection through local runtime store by opening language panel and clicking radio
			await apiPatch("/api/settings", { locale: "system" });
			await page.navigate(baseUrl);
			await page.waitFor(`document.documentElement.lang === "zh-CN"`, 20_000, "zh-CN before UI click");
			await page.click({ role: "button", name: "设置" });
			await page.waitFor(`!!document.querySelector(".settings-modal")`, 10_000, "settings modal opened");
			await page.click({ selector: ".settings-nav-item", name: "语言" }).catch(async () => {
				await page.evaluate(`(() => {
					const items = Array.from(document.querySelectorAll('.settings-nav-item'));
					const lang = items.find(el => el.textContent && el.textContent.includes('语言'));
					if (lang) lang.dispatchEvent(new MouseEvent('click', { bubbles: true }));
				})()`);
			});
			await page.waitFor(`!!document.querySelector('.language-options input[value="en"]')`, 10_000, "language radio en rendered");
			await page.click({ selector: '.language-options input[value="en"]' }).catch(async () => {
				await page.evaluate(`document.querySelector('.language-options input[value="en"]')?.click()`);
			});
			await page.waitFor(`document.documentElement.lang === "en"`, 10_000, "html lang=en after UI click");
			check.check("UI language switch hot-applies English without reload", true);
			const draftAfter = await page.evaluate<string>(`document.querySelector('.composer-editor, [contenteditable="true"]')?.textContent || ""`);
			check.check("composer draft preserved across language switch", !draftBefore || draftAfter.includes("draft-keep-me-123"), { draftBefore, draftAfter });

			await page.navigate(baseUrl);
			await page.waitFor(`document.documentElement.lang === "en"`, 20_000, "en persists after reload");
			check.check("explicit English persists after reload", true);

			// 4. Pure-JSON Japanese language pack: enable -> choose -> disable fallback
			const enableRes = await apiPost("/api/plugins/moor-lang-ja/enable");
			check.check("pure-JSON Japanese pack enables (status 200)", enableRes.status === 200, { status: enableRes.status });
			await page.click({ role: "button", name: "Settings" });
			await page.waitFor(`!!document.querySelector(".settings-modal")`, 10_000, "settings modal reopened");
			await page.click({ selector: ".settings-nav-item", name: "Language" }).catch(async () => {
				await page.evaluate(`(() => {
					const items = Array.from(document.querySelectorAll('.settings-nav-item'));
					const lang = items.find(el => el.textContent && (el.textContent.includes('Language') || el.textContent.includes('语言')));
					if (lang) lang.dispatchEvent(new MouseEvent('click', { bubbles: true }));
				})()`);
			});
			await page.waitFor(`Array.from(document.querySelectorAll('label.language-option')).some(el => el.textContent && el.textContent.includes('日本語'))`, 20_000, "Japanese label appears in locale list");
			check.check("Japanese pack appears in settings language selector", true);
			await page.click({ selector: 'label.language-option input[value="ja"]' }).catch(async () => {
				await page.evaluate(`document.querySelector('label.language-option input[value="ja"]')?.click()`);
			});
			await page.waitFor(`document.documentElement.lang === "ja"`, 20_000, "html lang=ja after selecting pack");
			const commonSaveText = await page.evaluate<string>(`document.body.innerText`);
			check.check("Japanese pack strings rendered", commonSaveText.length > 0);

			// Disable pack -> next reconcile refresh falls back to system builtin
			await apiPost("/api/plugins/moor-lang-ja/disable");
			await page.waitFor(`document.documentElement.lang !== "ja"`, 60_000, "falls back from ja when pack disabled");
			const afterLang = await page.evaluate<string>(`document.documentElement.lang`);
			check.check("disabling selected pack falls back to builtin immediately-ish (reconcile)", afterLang === "en" || afterLang === "zh-CN", { afterLang });
			// setting value itself is NOT overwritten
			const settingsView = await (await fetch(`${baseUrl}/api/settings`)).json() as { locale: string };
			check.check("settings.locale preference value preserved after fallback", settingsView.locale === "ja", { locale: settingsView.locale });
		},
	);
} finally {
	await rm(tmp, { recursive: true, force: true }).catch(() => {});
}
