#!/usr/bin/env node
/**
 * i18n 一致性 / 覆盖率报告：
 * - `node scripts/i18n-report.mjs --strict`：校验内置 zh-CN / en 键集合、空值、ICU 变量与标签一致性、plural other 分支
 * - `node scripts/i18n-report.mjs --pack <pluginDir>`：校验插件语言包合法性并输出宿主键覆盖率（不要求 100%）
 *
 * 使用 tsx 运行以直接读取 TS 目录：`npx tsx scripts/i18n-report.mjs --strict`（若 node 支持 type stripping 也可直接运行）。
 */
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { resolve, join } from "node:path";

const root = process.cwd();
const args = process.argv.slice(2);
const strict = args.includes("--strict");
const packIdx = args.indexOf("--pack");
const packDir = packIdx >= 0 ? resolve(args[packIdx + 1]) : null;

const zhMod = await import("../packages/i18n/src/locales/zh-CN.ts");
const enMod = await import("../packages/i18n/src/locales/en.ts");
const { inspectIcuMessage, validateLocalePack, summarizeHostCoverage, isValidLocaleTag } = await import("../packages/i18n/src/index.ts");

const zh = zhMod.default;
const en = enMod.default;
const zhKeys = Object.keys(zh).sort();
const enKeys = new Set(Object.keys(en));
const zhKeySet = new Set(zhKeys);

let failures = 0;
const fail = (msg) => {
	failures++;
	console.error(`[FAIL] ${msg}`);
};

const missingEn = zhKeys.filter((k) => !enKeys.has(k));
const extraEn = [...enKeys].filter((k) => !zhKeySet.has(k)).sort();
if (missingEn.length) fail(`en missing ${missingEn.length} keys: ${missingEn.slice(0, 10).join(", ")}${missingEn.length > 10 ? "..." : ""}`);
if (extraEn.length) fail(`en has ${extraEn.length} extra keys: ${extraEn.slice(0, 10).join(", ")}`);

for (const k of zhKeys) {
	const z = zh[k];
	const e = en[k];
	if (typeof z !== "string" || !z.trim()) fail(`zh-CN empty value: ${k}`);
	if (typeof e !== "string" || !e.trim()) {
		if (enKeys.has(k)) fail(`en empty value: ${k}`);
		continue;
	}
	const mz = inspectIcuMessage(z);
	const me = inspectIcuMessage(e);
	if (!mz.ok) fail(`zh-CN invalid ICU at ${k}: ${mz.error}`);
	if (!me.ok) fail(`en invalid ICU at ${k}: ${me.error}`);
	if (!mz.pluralHasOther) fail(`zh-CN plural missing 'other' at ${k}`);
	if (!me.pluralHasOther) fail(`en plural missing 'other' at ${k}`);
	const sameArr = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
	if (!sameArr(mz.tags, me.tags)) fail(`Rich tags mismatch at ${k}: zh=[${mz.tags}] en=[${me.tags}]`);
	if (!sameArr(mz.placeholders, me.placeholders)) fail(`Placeholders mismatch at ${k}: zh=[${mz.placeholders}] en=[${me.placeholders}]`);
	for (const branchKey of Object.keys(mz.branches)) {
		if (JSON.stringify(mz.branches[branchKey]) !== JSON.stringify(me.branches[branchKey] ?? [])) {
			// plural branches may legitimately differ across locales (e.g. zh has only 'other', en has 'one'+'other')
			// Only enforce 'other' presence (already checked above).
		}
	}
}

console.log(`Built-in catalogs: zh-CN=${zhKeys.length} keys, en=${Object.keys(en).length} keys, coverage=${zhKeys.length ? Math.round(((zhKeys.length - missingEn.length) / zhKeys.length) * 1000) / 10 : 100}%`);

if (packDir) {
	const manifestPath = join(packDir, "manifest.json");
	if (!existsSync(manifestPath)) {
		fail(`Pack manifest not found: ${manifestPath}`);
	} else {
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		for (const c of manifest.contributes?.locales ?? []) {
			if (!isValidLocaleTag(c.locale)) {
				fail(`Invalid locale tag: ${c.locale}`);
				continue;
			}
			const file = join(packDir, "locales", `${c.locale}.json`);
			if (!existsSync(file)) {
				fail(`Missing locale file: ${file}`);
				continue;
			}
			const rawText = readFileSync(file, "utf8");
			let parsed;
			try { parsed = JSON.parse(rawText); } catch (e) { fail(`Invalid JSON in ${file}: ${e.message}`); continue; }
			const checked = validateLocalePack(parsed, { jsonByteLength: Buffer.byteLength(rawText) });
			if (!checked.ok) {
				fail(`Pack ${c.locale} invalid: ${checked.errors.slice(0, 5).join("; ")}`);
				continue;
			}
			const coverage = summarizeHostCoverage(checked.messages, zhKeys);
			const missing = zhKeys.filter((k) => !(k in checked.messages));
			console.log(`Pack locale ${c.locale} (host=${Boolean(c.host)}): ${Object.keys(checked.messages).length} keys, host coverage=${coverage}%, missing=${missing.length}`);
		}
	}
}

if (strict && failures > 0) {
	console.error(`\n${failures} i18n guard failure(s).`);
	process.exit(1);
}
if (failures > 0) process.exit(1);
console.log("i18n report OK.");
