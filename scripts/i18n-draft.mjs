#!/usr/bin/env node
/**
 * 可选：语言包翻译草稿生成器（开发期工具，不进 CI、不改源码、不进运行时）。
 * 读取内置 en / zh-CN 参考词条，找出目标语言包缺失的宿主键，调用 OpenAI 兼容网关生成翻译草稿到临时目录，人工审核后合并进插件 locales/<locale>.json。
 *
 * 用法：
 *   MOOR_I18N_API_BASE=https://api.openai.com/v1 \
 *   MOOR_I18N_API_KEY=sk-... \
 *   MOOR_I18N_MODEL=gpt-4o-mini \
 *   node scripts/i18n-draft.mjs --locale fr --label "Français" [--out /tmp/moor-lang-fr.json] [--limit 200]
 */
import { readFileSync, writeFileSync, mkdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, dirname, join } from "node:path";

const args = process.argv.slice(2);
const getArg = (flag, def) => {
	const i = args.indexOf(flag);
	return i >= 0 && args[i + 1] ? args[i + 1] : def;
};
const locale = getArg("--locale", "");
const label = getArg("--label", locale);
if (!locale) {
	console.error("Usage: i18n-draft.mjs --locale <bcp47> [--label \"Native name\"] [--pack <dir>] [--out <file>] [--limit N]");
	process.exit(1);
}
const packDir = getArg("--pack", "");
const limit = Number(getArg("--limit", "200")) || 200;
const outPath = getArg("--out", join(tmpdir(), `moor-i18n-draft-${locale}.json`));

const { default: en } = await import("../packages/i18n/src/locales/en.ts");
const { default: zhCN } = await import("../packages/i18n/src/locales/zh-CN.ts");

let existing = {};
if (packDir && existsSync(join(packDir, "locales", `${locale}.json`))) {
	existing = JSON.parse(readFileSync(join(packDir, "locales", `${locale}.json`), "utf8"));
}
const missing = Object.keys(zhCN).filter((k) => !(k in existing)).slice(0, limit);
if (missing.length === 0) {
	console.log("No missing keys.");
	process.exit(0);
}

const apiBase = process.env.MOOR_I18N_API_BASE || process.env.OPENAI_BASE_URL || "https://api.openai.com/v1";
const apiKey = process.env.MOOR_I18N_API_KEY || process.env.OPENAI_API_KEY || "";
const model = process.env.MOOR_I18N_MODEL || "gpt-4o-mini";
if (!apiKey) {
	console.error("Missing MOOR_I18N_API_KEY / OPENAI_API_KEY (AI drafts run offline outside CI).");
	process.exit(1);
}

const payload = {};
for (const k of missing) payload[k] = { zh: zhCN[k], en: en[k] };
const res = await fetch(`${apiBase.replace(/\/$/, "")}/chat/completions`, {
	method: "POST",
	headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey}` },
	body: JSON.stringify({
		model,
		temperature: 0.2,
		response_format: { type: "json_object" },
		messages: [
			{ role: "system", content: `You are a professional UI localizer. Translate Moor (a coding agent workbench) UI strings into ${label} (${locale}). Keep ICU MessageFormat syntax, variable names inside {curlyBraces}, plural/select keywords (one, other, etc.) and <tag> names intact. Do NOT translate technical identifiers, file paths or brand names (Moor, Magpie, Git, ACP, MCP). Output a single flat JSON object mapping each input key to its translated string only.` },
			{ role: "user", content: JSON.stringify(payload) },
		],
	}),
});
if (!res.ok) {
	console.error(`LLM request failed: HTTP ${res.status} ${await res.text()}`);
	process.exit(1);
}
const data = await res.json();
const text = data.choices?.[0]?.message?.content || "{}";
const parsed = JSON.parse(text);
const draft = { ...existing, ...parsed };
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(draft, null, 2) + "\n", "utf8");
console.log(`Draft written to ${outPath} (${Object.keys(parsed).length} new keys). Review manually before merging into locales/${locale}.json.`);
