import { formatMessage, type MessageKey } from "@app/i18n";
import { getI18nSnapshot, t } from "./index";
import type { LocalizedText } from "@app/protocol";

export interface ErrorLikePayload {
	code?: string;
	message?: string;
	params?: Record<string, unknown>;
	detail?: string;
	localized?: LocalizedText;
}

/**
 * 统一把后端错误（code + params / LocalizedText / 纯 message）渲染为当前界面语言。
 * - 有 code 且目录中存在 error.<code>：优先用目录渲染（已显示的错误切换语言后可重新调用刷新）
 * - 无翻译但有 message：回退原文（不丢信息）
 * - 有 message 且为中文/英文用户自定错误：默认保留原文，避免把后端具体详情吞掉
 */
export function describeErrorText(input: unknown): string {
	if (!input) return t("common.unknownError");
	if (typeof input === "string") return input;
	if (input instanceof Error) {
		const anyErr = input as Error & { code?: string; params?: Record<string, unknown>; cause?: unknown };
		if (anyErr.params || (anyErr.code && lookupErrorTemplate(anyErr.code))) {
			return renderByCode(anyErr.code ?? "internal_error", anyErr.message, anyErr.params);
		}
		return formatStandardErrorMessage(anyErr.message || anyErr.name || t("common.unknownError"), anyErr.cause);
	}
	if (typeof input === "object") {
		const obj = input as Record<string, unknown>;
		if (obj.localized && typeof obj.localized === "object") {
			const loc = obj.localized as LocalizedText;
			return t(loc.key as MessageKey, loc.params as Record<string, unknown>);
		}
		const code = typeof obj.code === "string" ? obj.code : undefined;
		const msg = typeof obj.message === "string" ? obj.message : undefined;
		const params = (obj.params && typeof obj.params === "object" ? obj.params : undefined) as Record<string, unknown> | undefined;
		if (params || (code && lookupErrorTemplate(code))) {
			return renderByCode(code ?? "internal_error", msg, params);
		}
		if (msg) return formatStandardErrorMessage(msg, obj.cause);
	}
	return t("common.unknownError");
}

function renderByCode(code: string, serverMessage?: string, params?: Record<string, unknown>): string {
	const key = code.startsWith("error.") ? code : `error.${code}`;
	const merged = { ...(serverMessage && code === "http_error" ? { detail: serverMessage } : {}), ...(params ?? {}) };
	const template = t((key) as MessageKey);
	if (template !== key) {
		return formatMessage(getI18nSnapshot().locale, template, merged);
	}
	if (serverMessage) return formatStandardErrorMessage(serverMessage, undefined);
	return code;
}

function lookupErrorTemplate(code: string): string | undefined {
	const { translator } = getI18nSnapshot();
	const key = code.startsWith("error.") ? code : `error.${code}`;
	return translator.has(key) ? translator.locale : undefined;
}

function formatStandardErrorMessage(message: string, cause: unknown): string {
	const causeStr = cause ? describeCause(cause) : "";
	const base = message.trim() || t("common.unknownError");
	if (causeStr && !base.includes(causeStr)) {
		return `${base}${t("common.reasonWrapper", { detail: causeStr })}`;
	}
	return base;
}

function describeCause(cause: unknown, depth = 0): string {
	if (cause === undefined || cause === null || depth > 3) return "";
	let text = "";
	if (typeof cause === "string") text = cause.trim();
	else if (cause instanceof Error) text = cause.message?.trim() || cause.name || "";
	else if (typeof cause === "object") {
		const rec = cause as Record<string, unknown>;
		if (typeof rec.message === "string" && rec.message.trim()) text = rec.message.trim();
		else {
			try { text = JSON.stringify(cause); } catch { text = String(cause); }
		}
	} else text = String(cause);
	if (!text) return "";
	if (cause && typeof cause === "object") {
		const code = (cause as Record<string, unknown>).code;
		if ((typeof code === "string" || typeof code === "number") && String(code).trim() && !text.includes(String(code))) {
			text += `（${String(code)}）`;
		}
		const nested = describeCause((cause as Record<string, unknown>).cause, depth + 1);
		if (nested && !text.includes(nested)) text += t("common.reasonWrapper", { detail: nested });
	}
	return text;
}
