import { inspectIcuMessage } from "./format";
import type { MessageCatalog } from "./types";

export const MAX_LOCALE_FILE_BYTES = 256 * 1024;
export const MAX_KEYS_PER_PACK = 20_000;
export const MAX_KEY_LENGTH = 200;
export const MAX_VALUE_LENGTH = 20_000;
export const BCP47_PATTERN = /^[A-Za-z]{2,8}(-[A-Za-z0-9]{1,8})*$/;

const FORBIDDEN_KEYS = new Set(["__proto__", "prototype", "constructor"]);

export interface LocalePackValidationResult {
	ok: boolean;
	errors: string[];
	warnings: string[];
	messages: MessageCatalog;
}

export function isValidLocaleTag(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= 35 && BCP47_PATTERN.test(value);
}

export function normalizeLocaleTag(value: string): string {
	try {
		return Intl.getCanonicalLocales(value)[0] ?? value;
	} catch {
		return value;
	}
}

export function normalizeLocalePreference(value: unknown, fallback = "system"): string {
	if (typeof value !== "string") return fallback;
	const trimmed = value.trim();
	if (!trimmed) return fallback;
	if (trimmed.toLowerCase() === "system") return "system";
	if (!isValidLocaleTag(trimmed)) return fallback;
	return normalizeLocaleTag(trimmed);
}

/**
 * 解析系统语言：遍历候选语言列表（如 navigator.languages）。
 * 任意一项以 zh 开头 -> zh-CN；否则 -> en。
 */
export function resolveSystemLocaleFrom(
	candidates: readonly string[] | undefined | null,
): "zh-CN" | "en" {
	const list = candidates && candidates.length > 0 ? candidates : [];
	for (const raw of list) {
		if (typeof raw === "string" && /^zh(-|_|$)/i.test(raw.trim())) return "zh-CN";
	}
	return "en";
}

/** 语言偏好归一化后是否为中文系标签（如 zh、zh-Hant、zh-TW、zh-CN）。 */
export function isChineseLocale(locale: string): boolean {
	return /^zh(-|_|$)/i.test(locale);
}

/**
 * 语言回退链：精确标签 → 主语言子标签 → 系统解析出的内置语言 → 另一内置语言。
 * 内置语言目录始终可用，因此链尾必定落在 zh-CN 与 en。
 */
export function buildFallbackChain(locale: string, systemBuiltin: "zh-CN" | "en" = "en"): string[] {
	const chain: string[] = [];
	const push = (tag: string) => {
		const norm = normalizeLocaleTag(tag);
		if (norm && !chain.includes(norm)) chain.push(norm);
	};
	push(locale);
	const base = locale.split("-")[0];
	if (base && base !== locale) push(base);
	push(systemBuiltin);
	push(systemBuiltin === "zh-CN" ? "en" : "zh-CN");
	return chain;
}

/**
 * 校验语言包 JSON（纯字符串、扁平键、无原型污染键、无非法 ICU 语法、大小限制）。
 * 不允许嵌套对象（防止把复杂配置误传进宿主）。
 */
export function validateLocalePack(
	raw: unknown,
	options: { jsonByteLength?: number } = {},
): LocalePackValidationResult {
	const errors: string[] = [];
	const warnings: string[] = [];
	const messages: MessageCatalog = {};

	if (options.jsonByteLength !== undefined && options.jsonByteLength > MAX_LOCALE_FILE_BYTES) {
		errors.push(`Locale pack exceeds ${MAX_LOCALE_FILE_BYTES} bytes limit`);
		return { ok: false, errors, warnings, messages };
	}

	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		errors.push("Locale pack must be a flat JSON object of string values");
		return { ok: false, errors, warnings, messages };
	}

	const proto = Object.getPrototypeOf(raw);
	if (proto !== Object.prototype && proto !== null) {
		errors.push("Locale pack must be a plain JSON object");
		return { ok: false, errors, warnings, messages };
	}

	const entries = Object.entries(raw as Record<string, unknown>);
	if (entries.length > MAX_KEYS_PER_PACK) {
		errors.push(`Too many keys (${entries.length} > ${MAX_KEYS_PER_PACK})`);
	}

	for (const [key, value] of entries) {
		if (FORBIDDEN_KEYS.has(key)) {
			errors.push(`Forbidden prototype-polluting key: "${key}"`);
			continue;
		}
		if (!key || key.length > MAX_KEY_LENGTH) {
			errors.push(`Invalid key length for "${key.slice(0, 40)}"`);
			continue;
		}
		if (typeof value !== "string") {
			errors.push(`Value for "${key}" must be a string`);
			continue;
		}
		if (value.length > MAX_VALUE_LENGTH) {
			errors.push(`Value for "${key}" exceeds ${MAX_VALUE_LENGTH} characters`);
			continue;
		}
		const meta = inspectIcuMessage(value);
		if (!meta.ok) {
			errors.push(`Invalid ICU message at "${key}": ${meta.error}`);
			continue;
		}
		if (!meta.pluralHasOther) {
			errors.push(`Plural message at "${key}" is missing required "other" branch`);
			continue;
		}
		messages[key] = value;
	}

	return { ok: errors.length === 0, errors, warnings, messages };
}

export interface LocalePackSource {
	pluginId: string;
	locale: string;
	priority?: number;
	enabledOrder?: number;
	/** 只有声明了 i18n 权限才允许贡献宿主界面文案（host.* / 非插件命名空间键） */
	allowHostOverride: boolean;
	messages: MessageCatalog;
}

export interface MergeConflict {
	key: string;
	pluginIds: string[];
}

export interface MergeResult {
	messages: MessageCatalog;
	/** 实际生效的各插件覆盖统计 */
	conflicts: MergeConflict[];
	skippedHostKeys: Record<string, string[]>;
}

function isPluginNamespaceKey(key: string, pluginId: string): boolean {
	// 插件自身命名空间：plugin.<pluginId>.* 或 <pluginId>.* 均视为插件自身文案
	return key.startsWith(`plugin.${pluginId}.`) || key.startsWith(`${pluginId}.`);
}

/**
 * 按确定性顺序合并多个插件语言包：
 * 排序：priority 升序（大者优先覆盖）→ enabledOrder 升序 → pluginId 字典序升序。
 * 无 i18n 权限的插件只能写入自身命名空间键（plugin.<id>.* 或 <id>.*）。
 */
export function mergePluginLocalePacks(sources: readonly LocalePackSource[]): MergeResult {
	const sorted = [...sources].sort((a, b) => {
		const pa = a.priority ?? 0;
		const pb = b.priority ?? 0;
		if (pa !== pb) return pa - pb;
		const ea = a.enabledOrder ?? 0;
		const eb = b.enabledOrder ?? 0;
		if (ea !== eb) return ea - eb;
		return a.pluginId < b.pluginId ? -1 : a.pluginId > b.pluginId ? 1 : 0;
	});

	const owners = new Map<string, string[]>();
	const skippedHostKeys: Record<string, string[]> = {};
	const merged: MessageCatalog = {};

	for (const src of sorted) {
		for (const [key, value] of Object.entries(src.messages)) {
			if (FORBIDDEN_KEYS.has(key)) continue;
			if (!src.allowHostOverride && !isPluginNamespaceKey(key, src.pluginId)) {
				(skippedHostKeys[src.pluginId] ??= []).push(key);
				continue;
			}
			const prev = owners.get(key) ?? [];
			owners.set(key, [...prev, src.pluginId]);
			merged[key] = value;
		}
	}

	const conflicts: MergeConflict[] = [];
	for (const [key, ids] of [...owners.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
		if (ids.length > 1) conflicts.push({ key, pluginIds: ids });
	}
	return { messages: merged, conflicts, skippedHostKeys };
}

export interface LocalePackSummary {
	locale: string;
	translatedHostKeys: number;
	totalHostKeys: number;
	coveragePercent: number;
}

export function summarizeHostCoverage(
	messages: MessageCatalog,
	builtinKeys: Iterable<string>,
): LocalePackSummary["coveragePercent"] {
	let total = 0;
	let translated = 0;
	for (const key of builtinKeys) {
		total++;
		if (Object.prototype.hasOwnProperty.call(messages, key) && messages[key]!.trim().length > 0) {
			translated++;
		}
	}
	return total === 0 ? 100 : Math.round((translated / total) * 1000) / 10;
}
