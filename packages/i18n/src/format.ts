import IntlMessageFormat from "intl-messageformat";
import { parse, TYPE, type MessageFormatElement } from "@formatjs/icu-messageformat-parser";
import type {
	CreateTranslatorOptions,
	LocalizedText,
	MessageCatalog,
	Translator,
} from "./types";

const FORMAT_CACHE_MAX = 10_000;
const formatterCache = new Map<string, IntlMessageFormat>();

export function getCachedFormatter(locale: string, message: string): IntlMessageFormat {
	const key = `${locale}\u0000${message}`;
	const cached = formatterCache.get(key);
	if (cached) return cached;
	const mf = new IntlMessageFormat(message, locale, undefined, { ignoreTag: false });
	if (formatterCache.size >= FORMAT_CACHE_MAX) {
		const first = formatterCache.keys().next().value;
		if (first !== undefined) formatterCache.delete(first);
	}
	formatterCache.set(key, mf);
	return mf;
}

export function clearFormatCache(): void {
	formatterCache.clear();
}

/** 纯字符串 ICU 格式化；语法异常时回退简单变量替换，绝不抛给界面。 */
export function formatMessage(
	locale: string,
	message: string,
	params?: Record<string, unknown>,
): string {
	try {
		const mf = getCachedFormatter(locale, message);
		const result = mf.format(params);
		return typeof result === "string" ? result : Array.isArray(result) ? result.map(String).join("") : String(result ?? "");
	} catch {
		return interpolateFallback(message, params);
	}
}

function interpolateFallback(message: string, params?: Record<string, unknown>): string {
	if (!params) return message;
	return message.replace(/\{([A-Za-z0-9_.-]+)\}/g, (whole, name: string) =>
		name in params && params[name] !== undefined ? String(params[name]) : whole,
	);
}

/**
 * ICU 富文本格式化：白名单标签通过 tagFns 映射为调用方节点（如 ReactElement），
 * 返回字符串与自定义节点的交错数组；未知标签自动降级为纯文本子节点，不拼 HTML。
 */
export function formatMessageRich<T>(
	locale: string,
	message: string,
	tagFns: Record<string, (chunks: Array<string | T>) => T> = {},
	params?: Record<string, unknown>,
): Array<string | T> {
	const meta = inspectIcuMessage(message);
	const values: Record<string, unknown> = { ...(params ?? {}) };
	for (const tag of meta.tags) {
		const fn = tagFns[tag];
		values[tag] = (chunks: Array<string | T>) => (fn ? fn(chunks) : (chunks.join("") as unknown as T));
	}
	try {
		const mf = getCachedFormatter(locale, message);
		const out = mf.format(values);
		return flattenRichOutput(out);
		return [String(out ?? "")];
	} catch {
		return [interpolateFallback(stripRichTags(message), params)];
	}
}

function flattenRichOutput<T>(out: unknown): Array<string | T> {
	if (Array.isArray(out)) return out.flatMap((item) => flattenRichOutput<T>(item));
	if (out === null || out === undefined) return [];
	if (typeof out === "string" || typeof out === "number") return [String(out)];
	return [out as T];
}

function stripRichTags(message: string): string {
	return message.replace(/<\/?([A-Za-z][A-Za-z0-9_-]*)[^>]*>/g, "");
}

export function resolveLocalizedText(
	text: LocalizedText,
	resolveCatalog: (key: string) => string | undefined,
	locale: string,
	fallback?: string,
): string {
	const template = resolveCatalog(text.key);
	if (template === undefined) return fallback ?? text.key;
	return formatMessage(locale, template, (text.params ?? {}) as Record<string, unknown>);
}

export interface IcuMeta {
	ok: boolean;
	placeholders: string[];
	tags: string[];
	pluralHasOther: boolean;
	/** 每个 plural/select 参数名 -> 分支键列表（排序） */
	branches: Record<string, string[]>;
	error?: string;
}

const metaCache = new Map<string, IcuMeta>();

/** 使用官方 parser 提取变量、富文本标签与 plural/select 分支，用于守卫测试与语言包校验。 */
export function inspectIcuMessage(message: string): IcuMeta {
	const cached = metaCache.get(message);
	if (cached) return cached;
	let result: IcuMeta;
	try {
		const ast = parse(message, { ignoreTag: false });
		const placeholders = new Set<string>();
		const tags = new Set<string>();
		const branches: Record<string, string[]> = {};
		let pluralHasOther = true;

		const walk = (nodes: MessageFormatElement[]) => {
			for (const node of nodes) {
				switch (node.type) {
					case TYPE.argument:
					case TYPE.number:
					case TYPE.date:
					case TYPE.time:
						placeholders.add(node.value);
						break;
					case TYPE.tag:
						tags.add(node.value);
						walk(node.children);
						break;
					case TYPE.select:
					case TYPE.plural: {
						const opts = Object.keys(node.options).sort();
						branches[node.value] = opts;
						placeholders.add(node.value);
						if (node.type === TYPE.plural && !node.options.other) pluralHasOther = false;
						for (const option of Object.values(node.options)) {
							walk(option.value);
						}
						break;
					}
					default:
						break;
				}
			}
		};
		walk(ast);
		result = {
			ok: true,
			placeholders: [...placeholders].sort(),
			tags: [...tags].sort(),
			pluralHasOther,
			branches,
		};
	} catch (err) {
		result = {
			ok: false,
			placeholders: [],
			tags: [],
			pluralHasOther: true,
			branches: {},
			error: err instanceof Error ? err.message : String(err),
		};
	}
	if (metaCache.size > 20_000) metaCache.clear();
	metaCache.set(message, result);
	return result;
}

export function createTranslator(options: CreateTranslatorOptions): Translator {
	const { locale, messages, onMissingKey } = options;
	const fallbacks: MessageCatalog[] = options.fallbacks
		? [...options.fallbacks]
		: options.fallbackMessages
			? [options.fallbackMessages]
			: [];
	const missingReported = new Set<string>();

	const lookup = (key: string): string | undefined => {
		if (Object.prototype.hasOwnProperty.call(messages, key)) return messages[key];
		for (const fb of fallbacks) {
			if (Object.prototype.hasOwnProperty.call(fb, key)) return fb[key];
		}
		return undefined;
	};

	const reportMissing = (key: string) => {
		if (!onMissingKey || missingReported.has(key)) return;
		missingReported.add(key);
		onMissingKey(key, locale);
	};

	const relativeFormatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
	const numberFmt = new Intl.NumberFormat(locale);
	const dateFmt = new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit" });
	const dateTimeFmt = new Intl.DateTimeFormat(locale, {
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
	});
	const timeFmt = new Intl.DateTimeFormat(locale, { hour: "2-digit", minute: "2-digit" });
	const listFmt = new Intl.ListFormat(locale, { style: "long", type: "conjunction" });
	const collator = new Intl.Collator(locale, { numeric: true, sensitivity: "base" });

	return {
		locale,
		t: (key, params) => {
			const msg = lookup(key);
			if (msg === undefined) {
				reportMissing(key);
				return key;
			}
			return formatMessage(locale, msg, params);
		},
		rich: (key, tags, params) => {
			const msg = lookup(key);
			if (msg === undefined) {
				reportMissing(key);
				return [key];
			}
			return formatMessageRich(locale, msg, tags, params);
		},
		has: (key) => lookup(key) !== undefined,
		formatNumber: (value, opts) => (opts ? new Intl.NumberFormat(locale, opts).format(value) : numberFmt.format(value)),
		formatDate: (value, opts) => (opts ? new Intl.DateTimeFormat(locale, opts).format(value) : dateFmt.format(value)),
		formatDateTime: (value, opts) => (opts ? new Intl.DateTimeFormat(locale, opts).format(value) : dateTimeFmt.format(value)),
		formatTime: (value, opts) => (opts ? new Intl.DateTimeFormat(locale, opts).format(value) : timeFmt.format(value)),
		relativeTime: (value, unit, opts) =>
			opts ? new Intl.RelativeTimeFormat(locale, { numeric: "auto", ...opts }).format(value, unit) : relativeFormatter.format(value, unit),
		formatRelativePast: (timestampMs: number, nowMs?: number) => {
			const now = nowMs ?? Date.now();
			const diffSec = Math.max(0, Math.floor((now - timestampMs) / 1000));
			if (diffSec < 10) return tSafe("time.justNow");
			if (diffSec < 60) return tSafe("time.secondsAgo", { count: diffSec });
			const diffMin = Math.floor(diffSec / 60);
			if (diffMin < 60) return tSafe("time.minutesAgo", { count: diffMin });
			const diffHour = Math.floor(diffMin / 60);
			if (diffHour < 24) return tSafe("time.hoursAgo", { count: diffHour });
			return tSafe("time.daysAgo", { count: Math.floor(diffHour / 24) });
		},
		formatList: (items, opts) => (opts ? new Intl.ListFormat(locale, opts).format(items) : listFmt.format(items)),
		collator: (a, b) => collator.compare(a, b),
	};

	function tSafe(key: string, params?: Record<string, unknown>): string {
		const msg = lookup(key);
		return msg === undefined ? key : formatMessage(locale, msg, params);
	}
}
