import { useSyncExternalStore } from "react";
import {
	BUILTIN_CATALOGS,
	BUILTIN_LOCALES,
	createTranslator,
	formatMessage,
	formatMessageRich,
	isBuiltinLocale,
	normalizeLocalePreference,
	resolveBuiltinLocale,
	resolveSystemLocaleFrom,
	type BuiltinLocale,
	type MessageCatalog,
	type MessageKey,
	type Translator,
} from "@app/i18n";
import { api } from "../api";
import { storageKey } from "../app-identity";

export const LOCALE_STORAGE_KEY = storageKey("locale");

export interface LocaleOption {
	locale: string;
	label: string;
	dir: "ltr" | "rtl";
	source: "builtin" | "plugin";
	pluginIds?: string[];
	hostCoverage?: number;
}

export interface I18nSnapshot {
	preference: string;
	locale: string;
	dir: "ltr" | "rtl";
	systemBuiltin: BuiltinLocale;
	catalog: MessageCatalog;
	translator: Translator;
	availableLocales: LocaleOption[];
	/** 已显式选择的插件语言包当前是否仍可用（false 时回退到系统内置语言，但不改设置值） */
	packMissing: boolean;
}

const builtinLabels: Record<BuiltinLocale, string> = {
	"zh-CN": "简体中文",
	en: "English",
};

function systemCandidates(): string[] {
	if (typeof navigator === "undefined") return [];
	const list = Array.isArray(navigator.languages) ? navigator.languages.filter((x): x is string => Boolean(x)) : [];
	if (list.length > 0) return list;
	return navigator.language ? [navigator.language] : [];
}

export function resolveSystemLocale(): BuiltinLocale {
	return resolveSystemLocaleFrom(systemCandidates());
}

function readCachedPreference(): string {
	try {
		const saved = localStorage.getItem(LOCALE_STORAGE_KEY);
		if (saved) return normalizeLocalePreference(saved, "system");
	} catch {}
	return "system";
}

let preference = readCachedPreference();
let systemBuiltin: BuiltinLocale = resolveSystemLocale();
let pluginCatalogs: Record<string, MessageCatalog> = {};
let pluginLocalesInfo: LocaleOption[] = [];
let pluginLocaleDirs: Record<string, "ltr" | "rtl"> = {};
let pluginLocaleLabels: Record<string, string> = {};
let activeLocale = "zh-CN";
let activeDir: "ltr" | "rtl" = "ltr";
let activeCatalog: MessageCatalog = BUILTIN_CATALOGS["zh-CN"];
let packMissing = false;
let initialized = false;
let generation = 0;
const warnedMissing = new Set<string>();
const listeners = new Set<() => void>();
const pluginLocaleListeners = new Set<() => void>();
let broadcast: BroadcastChannel | null = null;

const devMode = Boolean((import.meta as unknown as { env?: { DEV?: boolean } }).env?.DEV);

let translator: Translator = buildTranslator("zh-CN", BUILTIN_CATALOGS["zh-CN"], [BUILTIN_CATALOGS["zh-CN"], BUILTIN_CATALOGS.en]);

function buildTranslator(locale: string, catalog: MessageCatalog, fallbacks: MessageCatalog[]): Translator {
	return createTranslator({
		locale,
		messages: catalog,
		fallbacks,
		...(devMode
			? {
					onMissingKey: (key) => {
						if (!warnedMissing.has(key)) {
							warnedMissing.add(key);
							console.warn(`[i18n] missing translation key: "${key}" (locale=${locale})`);
						}
					},
				}
			: {}),
	});
}

function applyDocumentLocale(locale: string, dir: "ltr" | "rtl"): void {
	if (typeof document === "undefined") return;
	const html = document.documentElement;
	html.setAttribute("lang", locale);
	html.setAttribute("dir", dir);
}

function recompute(notify: boolean): void {
	systemBuiltin = resolveSystemLocale();
	const want = preference === "system" ? systemBuiltin : normalizeLocalePreference(preference, systemBuiltin);
	let effective = want;
	let nextPackMissing = false;
	let dir: "ltr" | "rtl" = "ltr";
	let catalog: MessageCatalog;

	if (isBuiltinLocale(want)) {
		// 内置语言也可以被声明了 host 的语言包覆盖增强（如 zh-TW 插件若注册在 zh-TW 则不冲突）
		const overrides = pluginCatalogs[want];
		const base = BUILTIN_CATALOGS[want];
		catalog = overrides ? { ...base, ...overrides } : base;
		const fb = want === "zh-CN" ? [BUILTIN_CATALOGS.en] : [BUILTIN_CATALOGS["zh-CN"]];
		translator = buildTranslator(want, catalog, [base, ...fb]);
	} else {
		const overrides = pluginCatalogs[want];
		const sysCat = BUILTIN_CATALOGS[systemBuiltin];
		const otherCat = systemBuiltin === "zh-CN" ? BUILTIN_CATALOGS.en : BUILTIN_CATALOGS["zh-CN"];
		if (overrides) {
			catalog = { ...sysCat, ...overrides };
			translator = buildTranslator(want, catalog, [sysCat, otherCat]);
			dir = pluginLocaleDirs[want] ?? "ltr";
		} else {
			// 语言包未加载或已被停用：回退系统内置语言
			nextPackMissing = initialized;
			effective = systemBuiltin;
			catalog = sysCat;
			translator = buildTranslator(systemBuiltin, sysCat, [otherCat]);
		}
	}

	const changed =
		effective !== activeLocale ||
		dir !== activeDir ||
		catalog !== activeCatalog ||
		nextPackMissing !== packMissing;

	activeLocale = effective;
	activeDir = dir;
	activeCatalog = catalog;
	packMissing = nextPackMissing;
	applyDocumentLocale(activeLocale, activeDir);
	if (changed && notify) {
		for (const l of [...listeners]) l();
		for (const l of [...pluginLocaleListeners]) l();
	}
}

export function getI18nSnapshot(): I18nSnapshot {
	return {
		preference,
		locale: activeLocale,
		dir: activeDir,
		systemBuiltin,
		catalog: activeCatalog,
		translator,
		availableLocales: currentAvailableLocales(),
		packMissing,
	};
}

function currentAvailableLocales(): LocaleOption[] {
	const builtin: LocaleOption[] = BUILTIN_LOCALES.map((code) => ({ locale: code, label: builtinLabels[code], dir: "ltr", source: "builtin" }));
	return [...builtin, ...pluginLocalesInfo.filter((p) => p.source === "plugin" && !BUILTIN_LOCALES.includes(p.locale as BuiltinLocale))];
}

let snapshotCache: I18nSnapshot | null = null;
let snapshotVersion = -1;
let stateVersion = 0;
function getSnapshotStable(): I18nSnapshot {
	if (snapshotVersion !== stateVersion || !snapshotCache) {
		snapshotCache = getI18nSnapshot();
		snapshotVersion = stateVersion;
	}
	return snapshotCache;
}

function notifyAll(): void {
	stateVersion++;
	for (const l of [...listeners]) l();
	for (const l of [...pluginLocaleListeners]) l();
}

export function subscribeActiveLocaleForPlugins(cb: () => void): () => void {
	pluginLocaleListeners.add(cb);
	return () => pluginLocaleListeners.delete(cb);
}

function subscribe(cb: () => void): () => void {
	listeners.add(cb);
	return () => listeners.delete(cb);
}

/** 全局非 React 翻译函数：永不抛错，回退到内置目录。 */
export function t(key: MessageKey, params?: Record<string, unknown>): string {
	const result = translator.t(key, params);
	if (result === key && !translator.has(key)) {
		return devMode ? `⟦${key}⟧` : (BUILTIN_CATALOGS[resolveBuiltinLocale(preference === "system" ? systemBuiltin : preference)][key] ?? BUILTIN_CATALOGS.en[key] ?? key);
	}
	return result;
}

/** 动态拼接键入口：仅用于已由代码/测试保证前缀合法的键，或带 hasMessage 判断的键。普通字面量一律用 t() 享受编译期 MessageKey 校验。 */
export function tDynamic(key: string, params?: Record<string, unknown>): string {
	return t(key as MessageKey, params);
}

export function hasMessage(key: string): boolean {
	return translator.has(key);
}

export function getTranslator(): Translator {
	return translator;
}

export function getActiveLocale(): string {
	return activeLocale;
}

export function getLocaleDir(locale?: string): "ltr" | "rtl" {
	if (locale) return pluginLocaleDirs[locale] ?? "ltr";
	return activeDir;
}

export function useI18n() {
	useSyncExternalStore(subscribe, getSnapshotStable, getSnapshotStable);
	return {
		preference,
		locale: activeLocale,
		dir: activeDir,
		systemBuiltin,
		packMissing,
		availableLocales: currentAvailableLocales(),
		t,
		tDynamic,
		rich: <T,>(key: MessageKey, tags: Record<string, (chunks: Array<string | T>) => T>, params?: Record<string, unknown>) =>
			translator.rich<T>(key, tags, params),
		formatNumber: translator.formatNumber,
		formatDate: translator.formatDate,
		formatDateTime: translator.formatDateTime,
		formatTime: translator.formatTime,
		relativeTime: translator.relativeTime,
		formatRelativePast: translator.formatRelativePast,
		formatList: translator.formatList,
		collator: translator.collator,
	};
}

async function ensureBuiltinCatalog(locale: BuiltinLocale): Promise<void> {
	// 两套内置目录都打包在 @app/i18n 主入口中；保留异步接口兼容首屏初始化流程。
	void locale;
}

async function loadPluginCatalogFor(locale: string): Promise<void> {
	try {
		const res = await api.get<{ messages: MessageCatalog }>(`/api/plugins/locales/${encodeURIComponent(locale)}/host`);
		if (res && res.messages) {
			pluginCatalogs[locale] = res.messages;
		} else {
			delete pluginCatalogs[locale];
		}
	} catch {
		// 网络异常时保留已有缓存，不清空正在使用的目录
	}
}

/** 拉取最新可用插件语言列表 + 当前插件语言对应的宿主词条。 */
export async function refreshPluginLocales(): Promise<void> {
	try {
		const res = await api.get<{ locales: LocaleOption[] }>("/api/plugins/locales");
		if (res?.locales) {
			pluginLocalesInfo = res.locales.filter((l) => l.source === "plugin");
			pluginLocaleDirs = {};
			pluginLocaleLabels = {};
			for (const l of pluginLocalesInfo) {
				pluginLocaleDirs[l.locale] = l.dir;
				pluginLocaleLabels[l.locale] = l.label;
			}
		}
	} catch {
		// ignore plugin locale discovery failures
	}
	if (preference !== "system" && !isBuiltinLocale(preference)) {
		const known = pluginLocalesInfo.some((l) => l.locale === preference || preference.startsWith(`${l.locale}-`));
		if (known) {
			await loadPluginCatalogFor(preference);
		} else {
			delete pluginCatalogs[preference];
		}
	} else {
		// 内置语言若被语言包覆盖，加载覆盖词条
		await loadPluginCatalogFor(preference);
	}
	const prevMissing = packMissing;
	recompute(false);
	notifyAll();
	if (packMissing && !prevMissing) {
		try {
			window.dispatchEvent(new CustomEvent("moor:i18n-pack-missing", { detail: { preference, fallback: activeLocale } }));
		} catch {}
	}
}

export function setLocalePreference(nextPreference: string, opts?: { persist?: boolean }): Promise<string> {
	preference = normalizeLocalePreference(nextPreference, "system");
	try {
		localStorage.setItem(LOCALE_STORAGE_KEY, preference);
	} catch {}
	recompute(false);
	notifyAll();
	void refreshPluginLocales().then(() => notifyAll());

	if (broadcast) {
		try { broadcast.postMessage({ preference }); } catch {}
	}

	if (opts?.persist !== false) {
		return api.patch<{ locale?: string }>("/api/settings", { locale: preference }).then(() => preference).catch(() => preference);
	}
	return Promise.resolve(preference);
}

/** 应用服务端 settings.locale（启动或收到 settings 刷新时调用）。 */
export function applyServerLocale(serverLocale: unknown): void {
	if (serverLocale === undefined || serverLocale === null) return;
	const norm = normalizeLocalePreference(serverLocale, "system");
	if (norm === preference) return;
	preference = norm;
	try { localStorage.setItem(LOCALE_STORAGE_KEY, preference); } catch {}
	recompute(false);
	notifyAll();
	void refreshPluginLocales().then(() => notifyAll());
}

export async function initI18n(initialServerLocale?: unknown): Promise<string> {
	initialized = true;
	if (initialServerLocale !== undefined) {
		preference = normalizeLocalePreference(initialServerLocale, preference);
	} else {
		preference = readCachedPreference();
	}
	try { localStorage.setItem(LOCALE_STORAGE_KEY, preference); } catch {}
	// 首屏先同步解析，立即设置 <html lang>
	recompute(false);
	await Promise.all([
		ensureBuiltinCatalog("zh-CN"),
		ensureBuiltinCatalog("en"),
		refreshPluginLocales(),
	]);
	// 首次应用（避免把刚启动未加载的语言包误报为 packMissing）
	const wasInitialized = initialized;
	initialized = false;
	recompute(true);
	initialized = wasInitialized;
	void refreshPluginLocales().then(() => notifyAll());

	if (typeof BroadcastChannel !== "undefined" && !broadcast) {
		try {
			broadcast = new BroadcastChannel("moor-locale");
			broadcast.onmessage = (ev) => {
				const p = ev.data?.preference;
				if (typeof p === "string") {
					preference = normalizeLocalePreference(p, "system");
					recompute(false);
					notifyAll();
					void refreshPluginLocales().then(() => notifyAll());
				}
			};
		} catch {}
	}
	return activeLocale;
}

/** 测试辅助：重置为指定语言（默认简体中文以保持存量断言稳定），不写服务端。 */
export function resetI18nForTests(locale = "zh-CN"): void {
	preference = locale;
	pluginCatalogs = {};
	pluginLocalesInfo = [];
	pluginLocaleDirs = {};
	initialized = false;
	recompute(false);
	initialized = true;
	notifyAll();
}

export { formatMessage, formatMessageRich };
export type { MessageKey } from "@app/i18n";
