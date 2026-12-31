import { formatMessage, type MessageCatalog } from "@app/i18n";
import type { ClientPluginI18n, DisposeFn } from "@app/plugin-sdk";
import { api } from "../api";
import { getActiveLocale, getLocaleDir, subscribeActiveLocaleForPlugins } from "./index";

const ownMessages = new Map<string, MessageCatalog>();
const loadingByKey = new Map<string, Promise<MessageCatalog>>();
const listeners = new Map<string, Set<() => void>>();

subscribeActiveLocaleForPlugins(() => {
	for (const set of [...listeners.values()]) {
		for (const cb of [...set]) {
			try { cb(); } catch { /* ignore */ }
		}
	}
});

function notifyPlugin(pluginId: string): void {
	for (const cb of [...(listeners.get(pluginId) ?? [])]) {
		try { cb(); } catch { /* ignore */ }
	}
}

export function loadPluginOwnCatalog(pluginId: string, locale: string): Promise<MessageCatalog> {
	const cacheKey = `${pluginId}@${locale}`;
	const cached = ownMessages.get(cacheKey);
	if (cached) return Promise.resolve(cached);
	const inflight = loadingByKey.get(cacheKey);
	if (inflight) return inflight;
	const promise = api.get<{ messages: MessageCatalog }>(`/api/plugins/${encodeURIComponent(pluginId)}/locales/${encodeURIComponent(locale)}`)
		.then((res) => {
			const msgs = res?.messages ?? {};
			ownMessages.set(cacheKey, msgs);
			return msgs;
		})
		.catch(() => ({}))
		.finally(() => {
			loadingByKey.delete(cacheKey);
		});
	loadingByKey.set(cacheKey, promise);
	return promise;
}

/** 插件停用/重载后清理其缓存词条（避免重载后读到旧语言包缓存）。 */
export function invalidatePluginOwnCatalog(pluginId: string): void {
	for (const key of [...ownMessages.keys()]) {
		if (key.startsWith(`${pluginId}@`)) ownMessages.delete(key);
	}
	notifyPlugin(pluginId);
}

export function createClientPluginI18n(pluginId: string): ClientPluginI18n {
	let active = true;
	const getCatalog = (): MessageCatalog => {
		const loc = getActiveLocale();
		return ownMessages.get(`${pluginId}@${loc}`) ?? ownMessages.get(`${pluginId}@${loc.split("-")[0]}`) ?? {};
	};
	void loadPluginOwnCatalog(pluginId, getActiveLocale()).then(() => {
		if (active) notifyPlugin(pluginId);
	});
	void loadPluginOwnCatalog(pluginId, "en");
	return {
		get locale() {
			return getActiveLocale();
		},
		get dir() {
			return getLocaleDir();
		},
		t: (key, params) => {
			const loc = getActiveLocale();
			const messages = getCatalog();
			const fallbackEn = ownMessages.get(`${pluginId}@en`) ?? {};
			const template = messages[key] ?? fallbackEn[key];
			return template !== undefined ? formatMessage(loc, template, params as Record<string, unknown>) : key;
		},
		rich: (key, params) => {
			const text = ownMessages.get(`${pluginId}@${getActiveLocale()}`)?.[key] ?? key;
			return [formatMessage(getActiveLocale(), text, params as Record<string, unknown>)];
		},
		onChange: (cb: (locale: string) => void): DisposeFn => {
			if (!active) return () => {};
			let lSet = listeners.get(pluginId);
			if (!lSet) {
				lSet = new Set();
				listeners.set(pluginId, lSet);
			}
			let lastLoc = getActiveLocale();
			const wrapped = () => {
				if (!active) return;
				const nextLoc = getActiveLocale();
				const localeChanged = nextLoc !== lastLoc;
				lastLoc = nextLoc;
				if (localeChanged) {
					void loadPluginOwnCatalog(pluginId, nextLoc).then(() => {
						if (active) cb(getActiveLocale());
					});
				} else {
					cb(nextLoc);
				}
			};
			lSet.add(wrapped);
			void loadPluginOwnCatalog(pluginId, lastLoc).then(() => {
				if (active) cb(getActiveLocale());
			});
			return () => {
				lSet!.delete(wrapped);
				if (lSet!.size === 0) listeners.delete(pluginId);
			};
		},
	};
}
