export { default as zhCN } from "./locales/zh-CN";
export { default as en } from "./locales/en";
export {
	createTranslator,
	formatMessage,
	formatMessageRich,
	inspectIcuMessage,
	resolveLocalizedText,
	clearFormatCache,
} from "./format";
export type { IcuMeta } from "./format";
export {
	validateLocalePack,
	mergePluginLocalePacks,
	summarizeHostCoverage,
	buildFallbackChain,
	resolveSystemLocaleFrom,
	normalizeLocaleTag,
	normalizeLocalePreference,
	isValidLocaleTag,
	isChineseLocale,
	MAX_LOCALE_FILE_BYTES,
	BCP47_PATTERN,
} from "./merge";
export type {
	LocalePackSource,
	LocalePackValidationResult,
	MergeConflict,
	MergeResult,
} from "./merge";
export type {
	CreateTranslatorOptions,
	DateTimeFormatOptions,
	LocalizedText,
	LocaleDir,
	MessageCatalog,
	MessageKey,
	NumberFormatOptions,
	Translator,
} from "./types";

import zhCN from "./locales/zh-CN";
import en from "./locales/en";
import { resolveSystemLocaleFrom } from "./merge";

export const BUILTIN_LOCALES = ["zh-CN", "en"] as const;
export type BuiltinLocale = (typeof BUILTIN_LOCALES)[number];

export const BUILTIN_CATALOGS: Record<BuiltinLocale, Record<string, string>> = {
	"zh-CN": zhCN,
	en: en,
};

export const BUILTIN_LOCALE_LABELS: Record<BuiltinLocale, string> = {
	"zh-CN": "简体中文",
	en: "English",
};

export function isBuiltinLocale(locale: string): locale is BuiltinLocale {
	return (BUILTIN_LOCALES as readonly string[]).includes(locale);
}

/**
 * 解析 BCP-47 locale 到最接近的内置目录：zh 开头 -> zh-CN，其余 -> en。
 */
export function resolveBuiltinLocale(locale: string): BuiltinLocale {
	return /^zh(-|_|$)/i.test(locale) ? "zh-CN" : "en";
}

export function getBuiltinCatalog(locale: string): Record<string, string> {
	return isBuiltinLocale(locale) ? BUILTIN_CATALOGS[locale] : BUILTIN_CATALOGS[resolveBuiltinLocale(locale)];
}
