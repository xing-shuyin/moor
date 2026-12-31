import type { MessageCatalog } from "../types";

/** 伪语言标记字符池（带附加符号拉丁字母，直观拉长且不破坏阅读定位）。 */
const ACCENT_MAP: Record<string, string> = {
	a: "á", A: "Á", e: "ë", E: "Ë", i: "ï", I: "Ï", o: "ó", O: "Ó", u: "û", U: "Û",
	é: "é", s: "š", c: "ç", n: "ñ",
};

/**
 * 生成 en-XA 伪语言目录：基于 en 模板拉长约 35% 并包裹 ⟦…⟧，用于开发/E2E 检查长文案截断溢出。
 */
export function createPseudoLocale(enCatalog: MessageCatalog): MessageCatalog {
	const out: MessageCatalog = {};
	for (const [key, value] of Object.entries(enCatalog)) {
		// 不拉长纯插值模板，避免干扰参数替换；普通模板按词拉长
		let stretched = value.replace(/[aAeEiIoOuUs cn]/g, (ch) => ACCENT_MAP[ch] ?? ch);
		if (stretched.length > 6 && !stretched.includes("{")) {
			stretched = `${stretched} ··${stretched.slice(0, Math.max(4, Math.floor(stretched.length / 3)))}`;
		}
		out[key] = `⟦${stretched}⟧`;
	}
	return out;
}
