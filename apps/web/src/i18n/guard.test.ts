import { transformSync } from "esbuild";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { inspectIcuMessage } from "@app/i18n";
import zhCN from "@app/i18n/locales/zh-CN";
import en from "@app/i18n/locales/en";
import { LEGACY_CHINESE_ALLOWLIST } from "./legacy-allowlist";

const SRC_ROOT = resolve(process.cwd(), "apps/web/src");
const CJK_RE = /[\u4e00-\u9fff]/;

function collectSourceFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name === "node_modules") continue;
			collectSourceFiles(full, out);
		} else if ((entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) && !entry.name.endsWith(".test.ts") && !entry.name.endsWith(".test.tsx")) {
			out.push(full);
		}
	}
	return out;
}

/**
 * 非用户可见中文字符串白名单（精确逐条模式匹配，只匹配非 UI 用途）：
 * 1. 协议/持久化消息前缀标记匹配（如 [定时]、[后台子代理完成通知]、[对话来信）——匹配后展示标签走 i18n；
 * 2. 设置面板内部搜索过滤关键字 matches(...) ——不展示给用户，同时已包含 t(...) 本地化文案；
 * 3. 斜杠命令输入参数中文别名（THINKING_ALIASES / PERMISSION_ALIASES）——把用户中文参数映射成枚举值；
 * 4. 发给 AI 模型的提示词（submitText("上次运行因错误中断…")）——按设计绝不随界面语言翻译；
 * 5. 语言自身母语自称标签（简体中文）——语言选择器惯例固定用母语显示。
 */
function isNonUiChineseLine(line: string): boolean {
	const t = line.trim();
	if (/\.startsWith\(\s*"(\[定时\]|\[后台子代理完成通知\]|\[对话回复 ·|\[对话来信)/.test(t)) return true;
	if (/^matches\(|, matches\(/.test(t) || /\bmatches\((?:"[^"]*[\u4e00-\u9fff][^"]*"\s*,?)+/.test(t)) return true;
	if (/^\}\s*=\s*(?:THINKING_ALIASES|PERMISSION_ALIASES)|^(?:THINKING_ALIASES|PERMISSION_ALIASES)\s*=/.test(t)) return true;
	if (/^\s*"?(?:关闭|关|极简|低|中|高|极高|完全|完全权限|工作区|工作区权限|只读|只读权限)"?\s*:/.test(t)) return true;
	if (t.includes('submitText("上次运行因错误中断。请从中断处继续完成原任务。")')) return true;
	if (t === '"zh-CN": "简体中文",') return true;
	return false;
}

describe("i18n catalog & Chinese hardcoding guards", () => {
	it("zh-CN and en catalogs have identical keys, non-empty values, valid ICU and matching variables/tags", () => {
		const zhKeys = Object.keys(zhCN).sort();
		const enKeys = Object.keys(en).sort();
		expect(zhKeys.length).toBeGreaterThan(3000);
		expect(enKeys).toEqual(zhKeys);
		for (const key of zhKeys) {
			const z = (zhCN as Record<string, string>)[key]!;
			const e = (en as Record<string, string>)[key]!;
			expect(z.trim().length, `zh empty: ${key}`).toBeGreaterThan(0);
			expect(e.trim().length, `en empty: ${key}`).toBeGreaterThan(0);
			const mz = inspectIcuMessage(z);
			const me = inspectIcuMessage(e);
			expect(mz.ok, `zh ICU invalid ${key}: ${mz.error}`).toBe(true);
			expect(me.ok, `en ICU invalid ${key}: ${me.error}`).toBe(true);
			expect(mz.pluralHasOther, `zh plural other missing: ${key}`).toBe(true);
			expect(me.pluralHasOther, `en plural other missing: ${key}`).toBe(true);
			expect(me.tags, `tags mismatch at ${key}`).toEqual(mz.tags);
			expect(me.placeholders, `placeholders mismatch at ${key}`).toEqual(mz.placeholders);
		}
	});

	it("legacy Chinese hardcoding allowlist is empty (ratchet: never grows)", () => {
		expect(LEGACY_CHINESE_ALLOWLIST).toEqual([]);
	});

	it("source files outside allowlist contain no user-facing hardcoded Chinese string literals", () => {
		const allow = new Set(LEGACY_CHINESE_ALLOWLIST);
		const offenders: string[] = [];
		for (const file of collectSourceFiles(SRC_ROOT)) {
			const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
			if (rel.startsWith("i18n/locales/") || allow.has(rel)) continue;
			// esbuild 转译剥离全部注释并把 JSX 文本变成字符串参数；charset: utf8 保留真实中文字符
			const { code } = transformSync(readFileSync(file, "utf8"), {
				loader: file.endsWith(".tsx") ? "tsx" : "ts",
				legalComments: "none",
				charset: "utf8",
			});
			for (const rawLine of code.replace(/\/\*[\s\S]*?\*\//g, "").split("\n")) {
				const line = rawLine.trim();
				if (!CJK_RE.test(line) || line.startsWith("//")) continue;
				// 去掉正则字面量（如 /not fully merged|未合并/i 或 /[，。]/）
				const withoutRegex = line.replace(/\/(?:\\.|\[[^\]]*\]|[^/\n])+\/[gimsuy]*/g, (m) => (m.includes("\\u") || m.length < 2 ? m : ""));
				if (!CJK_RE.test(withoutRegex)) continue;
				if (isNonUiChineseLine(line)) continue;
				offenders.push(`${rel}: ${line.slice(0, 130)}`);
			}
		}
		expect(offenders, `New hardcoded Chinese UI strings found (use useI18n().t() or global t()):\n${offenders.join("\n")}`).toEqual([]);
	});

	it("template-literal dynamic key prefixes map to at least one real catalog key", () => {
		const zhKeys = Object.keys(zhCN);
		// find patterns like t((`prefix.${...}`) as MessageKey) or i18nT(`prefix.${key}`)
		const templateRe = /`([A-Za-z0-9_.-]*\.)\$\{[^`]*`/g;
		const bad: string[] = [];
		for (const file of collectSourceFiles(SRC_ROOT)) {
			const rel = relative(SRC_ROOT, file).replace(/\\/g, "/");
			const src = readFileSync(file, "utf8");
			for (const m of src.matchAll(templateRe)) {
				const lineStart = src.lastIndexOf("\n", m.index);
				const lineEnd = src.indexOf("\n", m.index);
				const lineText = src.slice(lineStart + 1, lineEnd < 0 ? src.length : lineEnd);
				// only check lines actually used as translation keys
				if (!/\b(t|i18nT|tDynamic)\s*\(/.test(lineText)) continue;
				const prefix = m[1]!;
				const sample = prefix.replace(/\.$/, ".");
				const hasAny = zhKeys.some((k) => k.startsWith(sample));
				if (!hasAny) bad.push(`${rel}: dynamic prefix "${prefix}" matches 0 keys in zh-CN catalog (${lineText.trim()})`);
			}
		}
		expect(bad, `Dynamic key prefixes that never match any catalog key:\n${bad.join("\n")}`).toEqual([]);
	});

	it("plugin i18n contracts stay documented in plugin manual, plugin-dev prompt and SDK mock", () => {
		const manual = readFileSync(resolve(process.cwd(), "docs/plugin-development.md"), "utf8");
		const devPrompt = readFileSync(resolve(process.cwd(), "apps/server/src/modules/prompts/plugin-dev-prompt.ts"), "utf8");
		const protoPlugin = readFileSync(resolve(process.cwd(), "packages/protocol/src/plugin.ts"), "utf8");
		const sdkIndex = readFileSync(resolve(process.cwd(), "packages/plugin-sdk/src/index.ts"), "utf8");
		const guide = docsI18nExists();
		expect(guide, "docs/i18n.md must exist (referenced by AGENTS.md)").toBe(true);

		// Permission declared in protocol must be documented in manual and plugin-dev prompt
		if (protoPlugin.includes('"i18n"')) {
			expect(manual).toContain("`i18n`");
			expect(manual).toContain("contributes.locales");
			expect(devPrompt).toContain("contributes.locales");
			expect(devPrompt).toContain("host.i18n");
		}
		// SDK public i18n surfaces must be present in manual
		for (const surface of ["tAsync", "localeFor", "onChange"]) {
			if (sdkIndex.includes(surface)) expect(manual).toContain(surface);
		}
	});
});

function docsI18nExists(): boolean {
	return existsSync(resolve(process.cwd(), "docs/i18n.md"));
}
