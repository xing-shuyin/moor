import type zhCN from "./locales/zh-CN";

/** 由内置 zh-CN 目录推导出的消息键联合类型（唯一键真源）。 */
export type MessageKey = keyof typeof zhCN;

export type MessageCatalog = Record<string, string>;
export type LocaleDir = "ltr" | "rtl";

/** 跨协议传递的可本地化描述符：前端/后端按当前 locale 渲染。 */
export interface LocalizedText {
	key: string;
	params?: Record<string, string | number | boolean | null>;
}

export interface NumberFormatOptions extends Intl.NumberFormatOptions {}
export interface DateTimeFormatOptions extends Intl.DateTimeFormatOptions {}

export interface Translator {
	readonly locale: string;
	t(key: string, params?: Record<string, unknown>): string;
	rich<T>(key: string, tags: Record<string, (chunks: Array<string | T>) => T>, params?: Record<string, unknown>): Array<string | T>;
	has(key: string): boolean;
	formatNumber(value: number | bigint, options?: NumberFormatOptions): string;
	formatDate(value: Date | number, options?: DateTimeFormatOptions): string;
	formatDateTime(value: Date | number, options?: DateTimeFormatOptions): string;
	formatTime(value: Date | number, options?: DateTimeFormatOptions): string;
	relativeTime(value: number, unit: Intl.RelativeTimeFormatUnit, options?: Intl.RelativeTimeFormatOptions): string;
	formatRelativePast(timestampMs: number, nowMs?: number): string;
	formatList(items: readonly string[], options?: Intl.ListFormatOptions): string;
	collator(a: string, b: string): number;
}

export interface CreateTranslatorOptions {
	locale: string;
	messages: MessageCatalog;
	/** 按顺序排列的回退目录（例如 [zh-CN, en]）。 */
	fallbacks?: MessageCatalog[];
	fallbackMessages?: MessageCatalog;
	onMissingKey?: (key: string, locale: string) => void;
}
