import type { MessageKey } from "./i18n";
import { t as i18nT } from "./i18n";
export class ApiError extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly code = "error",
	) {
		super(message);
		this.name = "ApiError";
	}
}

async function request<T>(method: string, url: string, body?: unknown): Promise<T> {
	let res: Response;
	try {
		res = await fetch(url, {
			method,
			cache: "no-store",
			headers: body !== undefined ? { "Content-Type": "application/json" } : undefined,
			body: body !== undefined ? JSON.stringify(body) : undefined,
		});
	} catch (error) {
		throw new ApiError(0, i18nT("common.networkError", { method, url, detail: errorText(error) }), "network_error");
	}
	const text = await res.text();
	let payload: any = null;
	if (text) {
		try {
			payload = JSON.parse(text);
		} catch {
			payload = null;
		}
	}
	if (!res.ok) {
		if (res.status === 401 && !url.startsWith("/api/auth/")) {
			window.dispatchEvent(new CustomEvent("moor:unauthorized"));
		}
		const serverError = payload?.error;
		const serverMessage =
			typeof serverError === "string"
				? serverError
				: typeof serverError?.message === "string"
					? serverError.message
					: typeof payload?.message === "string"
						? payload.message
						: "";
		const code = typeof serverError?.code === "string" && serverError.code ? serverError.code : "http_error";
		const fallback = text.trim()
			? i18nT("common.httpErrorFallback", { status: res.status, detail: text.trim().slice(0, 500) })
			: res.statusText
				? i18nT("common.httpStatusError", { status: res.status, statusText: res.statusText })
				: i18nT("common.httpStatusError", { status: res.status, statusText: "" });
		const localized = serverError && typeof serverError === "object" ? serverError : undefined;
		const key = `error.${code}`;
		const translated = i18nT((key) as MessageKey, { ...(localized?.params ?? {}), detail: serverMessage, status: res.status });
		const hasCodeTranslation = translated !== key && !translated.startsWith("⟦");
		const message = hasCodeTranslation && (localized?.params || !serverMessage) ? translated : (serverMessage || (hasCodeTranslation ? translated : fallback));
		throw new ApiError(res.status, message, code);
	}
	return payload as T;
}

export const api = {
	get: <T>(url: string) => request<T>("GET", url),
	post: <T>(url: string, body?: unknown) => request<T>("POST", url, body ?? {}),
	put: <T>(url: string, body: unknown) => request<T>("PUT", url, body),
	patch: <T>(url: string, body: unknown) => request<T>("PATCH", url, body),
	del: <T>(url: string) => request<T>("DELETE", url),
};

function causeDetail(cause: unknown, depth = 0): string {
	if (cause === undefined || cause === null) return "";
	let text = "";
	if (typeof cause === "string") text = cause.trim();
	else if (cause instanceof Error) text = cause.message?.trim() || cause.name || "";
	else if (typeof cause === "object") {
		const record = cause as Record<string, unknown>;
		if (typeof record.message === "string" && record.message.trim()) text = record.message.trim();
		else {
			try {
				text = JSON.stringify(cause);
			} catch {
				text = String(cause);
			}
		}
	} else text = String(cause);
	if (!text) return "";
	if (typeof cause === "object" && cause && depth < 3) {
		const record = cause as Record<string, unknown>;
		const code = record.code;
		if ((typeof code === "string" || typeof code === "number") && String(code).trim() && !text.includes(String(code))) text += ` (${String(code)})`;
		const nested = causeDetail(record.cause, depth + 1);
		if (nested && !text.includes(nested)) text += i18nT("common.reasonWrapper", { detail: nested });
	}
	return text;
}

export function errorText(error: unknown): string {
	if (error instanceof ApiError) {
		const meta = [error.code && error.code !== "error" ? error.code : "", error.status > 0 ? `HTTP ${error.status}` : ""].filter(Boolean).join(" · ");
		return meta ? `${error.message}${i18nT("api.errorMetaWrapper", { meta })}` : error.message;
	}
	if (error instanceof Error) {
		let text = error.message?.trim() || error.name || i18nT("common.unknownError");
		if ((error.name === "AbortError" || error.name === "TimeoutError") && !text.includes(error.name)) text = `${error.name}: ${text}`;
		const nested = causeDetail((error as { cause?: unknown }).cause);
		if (nested && !text.includes(nested)) text += i18nT("common.reasonWrapper", { detail: nested });
		return text;
	}
	if (typeof error === "string") return error.trim() || i18nT("common.unknownError");
	if (error === undefined || error === null) return i18nT("common.unknownError");
	if (typeof error === "object") {
		const record = error as Record<string, unknown>;
		if (typeof record.message === "string" && record.message.trim()) return record.message.trim();
		try {
			const json = JSON.stringify(error);
			if (json && json !== "{}") return json;
		} catch {}
		return String(error);
	}
	return String(error);
}
