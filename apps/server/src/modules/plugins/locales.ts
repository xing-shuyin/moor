import { readFile, stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
	BCP47_PATTERN,
	BUILTIN_CATALOGS,
	MAX_LOCALE_FILE_BYTES,
	isValidLocaleTag,
	mergePluginLocalePacks,
	normalizeLocaleTag,
	resolveSystemLocaleFrom,
	summarizeHostCoverage,
	validateLocalePack,
	type LocalePackSource,
	type MessageCatalog,
} from "@app/i18n";
import type { PluginInfo, PluginManifest, LocaleContribution } from "@app/protocol";
import { createTranslator, formatMessage } from "@app/i18n";
import { resolvePluginEntry } from "./manifest.js";

export interface LoadedPluginLocalePack {
	pluginId: string;
	locale: string;
	contribution: LocaleContribution;
	messages: MessageCatalog;
	errors: string[];
	allowHostOverride: boolean;
}

export function localeFileRelPath(locale: string): string | null {
	if (!isValidLocaleTag(locale)) return null;
	return `locales/${locale}.json`;
}

/** 读取并校验单个插件的某个 locale 文件（不存在返回 null，解析/校验失败抛出带说明的错误）。 */
export async function readPluginLocaleFile(
	dir: string,
	pluginId: string,
	locale: string,
	allowHostOverride: boolean,
): Promise<LoadedPluginLocalePack | null> {
	const rel = localeFileRelPath(locale);
	if (!rel) return null;
	let full: string;
	try {
		full = await resolvePluginEntry(dir, rel);
	} catch {
		return null;
	}
	const info = await stat(full);
	if (info.size > MAX_LOCALE_FILE_BYTES) {
		throw new Error(`Locale pack ${rel} exceeds ${MAX_LOCALE_FILE_BYTES} bytes`);
	}
	const rawText = await readFile(full, "utf8");
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch (err) {
		throw new Error(`Invalid JSON in ${rel}: ${err instanceof Error ? err.message : String(err)}`);
	}
	const checked = validateLocalePack(parsed, { jsonByteLength: info.size });
	if (!checked.ok) {
		throw new Error(`Invalid locale pack ${rel}: ${checked.errors.slice(0, 5).join("; ")}`);
	}
	const contribution: LocaleContribution = {
		locale: normalizeLocaleTag(locale),
		label: locale,
		host: allowHostOverride,
	};
	return { pluginId, locale: contribution.locale, contribution, messages: checked.messages, errors: [], allowHostOverride };
}

export interface AvailablePluginLocale {
	locale: string;
	label: string;
	dir: "ltr" | "rtl";
	priority: number;
	pluginIds: string[];
	hostPluginIds: string[];
	hostCoverage?: number;
	conflicts?: number;
}

export interface LocalePackDiagnostic {
	pluginId: string;
	locale: string;
	errors: string[];
}

/**
 * 插件语言包聚合器：每次请求按需读取磁盘（插件目录很小且有操作系统页缓存），
 * 保证启用/停用/热更新立即生效，不常驻过期缓存。
 */
export class PluginLocaleService {
	constructor(private readonly getRecords: () => Iterable<{ id: string; dir: string; enabled: boolean; manifest: PluginManifest | null }>) {}

	private async collectForLocale(locale: string): Promise<LoadedPluginLocalePack[]> {
		const norm = normalizeLocaleTag(locale);
		const base = norm.split("-")[0]!;
		const out: LoadedPluginLocalePack[] = [];
		for (const rec of this.getRecords()) {
			if (!rec.enabled || !rec.manifest) continue;
			const contribs = rec.manifest.contributes?.locales ?? [];
			for (const c of contribs) {
				const cNorm = normalizeLocaleTag(c.locale);
				if (cNorm !== norm && cNorm.split("-")[0] !== base) continue;
				// 精确匹配优先；主语言回退（如 ja -> ja-JP）只在该 locale 未精确提供时补充
				const pack = await readPluginLocaleFile(
					rec.dir,
					rec.id,
					c.locale,
					Boolean(c.host) && rec.manifest.permissions.includes("i18n"),
				).catch(() => null);
				if (pack) out.push({ ...pack, locale: norm });
			}
		}
		return out;
	}

	/** 返回合并后的宿主可用消息表（只包含声明 host=true 且有 i18n 权限的贡献）。 */
	async getHostLocaleCatalog(locale: string): Promise<{ messages: MessageCatalog; conflicts: number; dir: "ltr" | "rtl" }> {
		const packs = await this.collectForLocale(locale);
		const sources: LocalePackSource[] = packs
			.filter((p) => p.allowHostOverride)
			.map((p, i) => ({
				pluginId: p.pluginId,
				locale,
				priority: this.findContribution(p.pluginId, locale)?.priority ?? 0,
				enabledOrder: i,
				allowHostOverride: p.allowHostOverride,
				messages: p.messages,
			}));
		const merged = mergePluginLocalePacks(sources);
		// hostCatalog 用于宿主界面：无 i18n 权限已被 merge 过滤；同时过滤插件私有命名空间（plugin.<id>.*）减少下发体积
		const hostMessages: MessageCatalog = {};
		for (const [k, v] of Object.entries(merged.messages)) {
			if (!k.startsWith(`plugin.`)) hostMessages[k] = v;
		}
		const firstContrib = packs.find((p) => p.allowHostOverride) ?? packs[0];
		return {
			messages: hostMessages,
			conflicts: merged.conflicts.length,
			dir: this.findContribution(packs[0]?.pluginId ?? "", locale)?.dir ?? (firstContrib?.contribution.dir as "ltr" | "rtl") ?? "ltr",
		};
	}

	private findContribution(pluginId: string, locale: string): LocaleContribution | undefined {
		const norm = normalizeLocaleTag(locale);
		for (const rec of this.getRecords()) {
			if (rec.id !== pluginId || !rec.manifest) continue;
			const list = rec.manifest.contributes?.locales ?? [];
			return list.find((c) => normalizeLocaleTag(c.locale) === norm) ?? list.find((c) => c.locale.split("-")[0] === norm.split("-")[0]);
		}
		return undefined;
	}

	/** 列出当前所有已启用插件贡献的可选语言。 */
	async listAvailableLocales(builtinLocales: Array<{ locale: string; label: string }>): Promise<{
		locales: Array<{
			locale: string;
			label: string;
			dir: "ltr" | "rtl";
			source: "builtin" | "plugin";
			pluginIds?: string[];
			hostCoverage?: number;
			conflicts?: number;
		}>;
		diagnostics: LocalePackDiagnostic[];
	}> {
		const byLocale = new Map<string, { labels: string[]; dirs: ("ltr" | "rtl")[]; priorities: number[]; pluginIds: Set<string>; hostPluginIds: Set<string>; contribs: LocaleContribution[] }>();
		const diagnostics: LocalePackDiagnostic[] = [];
		for (const rec of this.getRecords()) {
			if (!rec.enabled || !rec.manifest) continue;
			for (const c of rec.manifest.contributes?.locales ?? []) {
				if (!isValidLocaleTag(c.locale)) continue;
				const norm = normalizeLocaleTag(c.locale);
				const hasHost = Boolean(c.host) && rec.manifest.permissions.includes("i18n");
				const pack = await readPluginLocaleFile(rec.dir, rec.id, c.locale, hasHost).catch((err) => {
					diagnostics.push({ pluginId: rec.id, locale: norm, errors: [err instanceof Error ? err.message : String(err)] });
					return null;
				});
				const entry = byLocale.get(norm) ?? {
					labels: [],
					dirs: [],
					priorities: [],
					pluginIds: new Set<string>(),
					hostPluginIds: new Set<string>(),
					contribs: [],
				};
				entry.labels.push(c.label);
				entry.dirs.push(c.dir ?? "ltr");
				entry.priorities.push(c.priority ?? 0);
				entry.pluginIds.add(rec.id);
				if (hasHost) entry.hostPluginIds.add(rec.id);
				entry.contribs.push(c);
				if (pack && hasHost) {
					entry.contribs[entry.contribs.length - 1] = { ...c, host: true };
				}
				byLocale.set(norm, entry);
			}
		}
		const builtin = builtinLocales.map((b) => ({ ...b, dir: "ltr" as const, source: "builtin" as const }));
		const pluginEntries = [...byLocale.entries()].map(([locale, info]) => {
			const bestLabel = info.labels[0] ?? locale;
			const dir = info.dirs.includes("rtl") ? "rtl" : info.dirs[0] ?? "ltr";
			const hostPriority = Math.max(0, ...info.priorities);
			return {
				locale,
				label: bestLabel,
				dir,
				source: "plugin" as const,
				pluginIds: [...info.pluginIds].sort(),
				priority: hostPriority,
				host: info.hostPluginIds.size > 0,
			};
		});
		// 补充 hostCoverage / conflicts（异步计算合并）
		const enriched = await Promise.all(pluginEntries.map(async (e) => {
			if (!e.host) return { ...e, hostCoverage: 0 };
			const hostCat = await this.getHostLocaleCatalog(e.locale);
			const coverage = summarizeHostCoverage(hostCat.messages, Object.keys(BUILTIN_CATALOGS["zh-CN"]));
			return { locale: e.locale, label: e.label, dir: e.dir, source: e.source, pluginIds: e.pluginIds, hostCoverage: coverage, conflicts: hostCat.conflicts };
		}));
		return { locales: [...builtin, ...enriched], diagnostics };
	}

	/** 插件自身 UI 文案目录：合并该插件贡献到指定 locale 的全部 locale 文件（含主语言回退）。 */
	async getPluginOwnCatalog(pluginId: string, locale: string): Promise<MessageCatalog> {
		const norm = normalizeLocaleTag(locale);
		const chain = [norm];
		const base = norm.split("-")[0]!;
		if (base !== norm) chain.push(base);
		if (!chain.includes("en")) chain.push("en");
		const merged: MessageCatalog = {};
		// 逆序合并，高优先级 locale 覆盖低优先级
		for (const tag of [...chain].reverse()) {
			for (const rec of this.getRecords()) {
				if (rec.id !== pluginId || !rec.manifest) continue;
				const contribs = rec.manifest.contributes?.locales ?? [];
				const match = contribs.find((c) => normalizeLocaleTag(c.locale) === tag) ?? (tag === base ? contribs.find((c) => c.locale.split("-")[0] === base) : undefined);
				const readLocale = match?.locale ?? tag;
				const pack = await readPluginLocaleFile(rec.dir, rec.id, readLocale, false).catch(() => null);
				if (pack) Object.assign(merged, pack.messages);
			}
		}
		return merged;
	}

	/** 解析 manifest 中 "$t:key" 引用（插件自身语言包优先，回退宿主内置目录，最后回退原字符串）。 */
	async resolveManifestText(text: string, locale: string, pluginId: string): Promise<string> {
		if (!text.startsWith("$t:")) return text;
		const key = text.slice(3).trim();
		if (!key) return text;
		const own = await this.getPluginOwnCatalog(pluginId, locale);
		const builtinFallback = /^zh/i.test(locale) ? BUILTIN_CATALOGS["zh-CN"] : BUILTIN_CATALOGS.en;
		const hostCatalog = await this.getHostLocaleCatalog(locale).catch(() => ({ messages: {} as MessageCatalog }));
		const fallbackChain = locale === "zh-CN" ? [BUILTIN_CATALOGS.en] : [BUILTIN_CATALOGS["zh-CN"]];
		const tr = createTranslator({
			locale,
			messages: { ...builtinFallback, ...hostCatalog.messages, ...own },
			fallbacks: [own, builtinFallback, ...fallbackChain],
		});
		const out = tr.t(key);
		return out === key ? text : out;
	}

	/** 返回本地化后的插件信息列表（manifest 展示字段 + localePacks 摘要）。 */
	async localizePluginInfos(infos: PluginInfo[], locale: string, resolveLocale: (info: PluginInfo) => string): Promise<PluginInfo[]> {
		return Promise.all(infos.map(async (info) => {
			const targetLocale = resolveLocale(info);
			const loc = info.manifest?.contributes?.locales ?? [];
			const localePacks = await Promise.all(loc.map(async (c) => {
				const hasHost = Boolean(c.host) && (info.manifest?.permissions.includes("i18n") ?? false);
				const pack = await readPluginLocaleFile(info.manifest ? "" : "", info.id, c.locale, hasHost).catch(() => null);
				void pack;
				return {
					locale: normalizeLocaleTag(c.locale),
					label: c.label,
					dir: c.dir ?? "ltr",
					host: hasHost,
					priority: c.priority ?? 0,
				};
			}));
			if (!info.manifest) return { ...info, ...(localePacks.length ? { localePacks } : {}) };
			const m = info.manifest;
			const desc = m.description ? await this.resolveManifestText(m.description, targetLocale, info.id) : m.description;
			const tools = m.contributes?.tools
				? await Promise.all(m.contributes.tools.map(async (t) => ({ ...t, description: await this.resolveManifestText(t.description, targetLocale, info.id) })))
				: undefined;
			const commands = m.contributes?.commands
				? await Promise.all(m.contributes.commands.map(async (c) => ({ ...c, description: await this.resolveManifestText(c.description, targetLocale, info.id) })))
				: undefined;
			const slots = m.contributes?.slots
				? await Promise.all(m.contributes.slots.map(async (s) => s.title ? { ...s, title: await this.resolveManifestText(s.title, targetLocale, info.id) } : s))
				: undefined;
			return {
				...info,
				...(localePacks.length ? { localePacks } : {}),
				manifest: {
					...m,
					...(desc !== undefined ? { description: desc } : {}),
					contributes: {
						...m.contributes,
						...(tools ? { tools } : {}),
						...(commands ? { commands } : {}),
						...(slots ? { slots } : {}),
					},
				},
			};
		}));
	}

	/** 服务端插件 host.i18n.t：先查插件自身语言包，再查插件可见的宿主合并语言包与内置目录。 */
	async translateForPlugin(pluginId: string, key: string, params: Record<string, unknown> | undefined, locale: string): Promise<string> {
		const norm = normalizeLocaleTag(locale);
		const own = await this.getPluginOwnCatalog(pluginId, norm);
		const hostCat = await this.getHostLocaleCatalog(norm).catch(() => ({ messages: {} as MessageCatalog }));
		const baseBuiltin = /^zh/i.test(norm) ? BUILTIN_CATALOGS["zh-CN"] : BUILTIN_CATALOGS.en;
		const otherBuiltin = /^zh/i.test(norm) ? BUILTIN_CATALOGS.en : BUILTIN_CATALOGS["zh-CN"];
		return formatMessageWithFallback(norm, key, params, [{ ...baseBuiltin, ...hostCat.messages, ...own }, own, otherBuiltin]);
	}
}

function formatMessageWithFallback(
	locale: string,
	key: string,
	params: Record<string, unknown> | undefined,
	catalogs: MessageCatalog[],
): string {
	for (const cat of catalogs) {
		if (Object.prototype.hasOwnProperty.call(cat, key)) {
			return formatMessage(locale, cat[key]!, params);
		}
	}
	return key;
}

/** 服务端无 navigator：按显式 locale / Accept-Language / 环境变量解析内置语言。 */
export function resolveServerLocale(preference?: string, acceptLanguage?: string): string {
	if (preference && preference !== "system" && BCP47_PATTERN.test(preference)) return normalizeLocaleTag(preference);
	if (acceptLanguage) {
		const tags = acceptLanguage.split(",").map((part) => part.trim().split(";")[0]!).filter(Boolean);
		return resolveSystemLocaleFrom(tags);
	}
	const envLang = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG || "";
	return resolveSystemLocaleFrom(envLang ? [envLang.split(".")[0]!.replace(/_/g, "-")] : []);
}
