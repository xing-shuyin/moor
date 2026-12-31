/**
 * Feature-local HTTP client for the independent ACP sidebar, viewer and chats.
 * Intentionally does not import the app's shared api.ts, ws.ts or protocol package.
 */

export const ACP_TASK_LIST_URL = "/api/acp/tasks?limit=200";
export const ACP_CHAT_LIST_URL = "/api/acp/chats?limit=100";
export const ACP_AGENTS_URL = "/api/acp/agents";
export const ACP_CHANGED_EVENT = "app-acp-changed";

import { t } from "../../i18n";

export function acpTaskDetailUrl(taskId: string): string {
	return `/api/acp/tasks/${encodeURIComponent(taskId)}`;
}

export function acpChatDetailUrl(chatId: string): string {
	return `/api/acp/chats/${encodeURIComponent(chatId)}`;
}

export function acpChatTurnsUrl(chatId: string, options?: { limit?: number; beforeSeq?: number | null }): string {
	const params = new URLSearchParams();
	if (options?.limit !== undefined) params.set("limit", String(options.limit));
	if (options?.beforeSeq !== undefined && options.beforeSeq !== null) params.set("beforeSeq", String(options.beforeSeq));
	const qs = params.toString();
	return `/api/acp/chats/${encodeURIComponent(chatId)}/turns${qs ? `?${qs}` : ""}`;
}

export function acpChatCancelUrl(chatId: string): string {
	return `/api/acp/chats/${encodeURIComponent(chatId)}/cancel`;
}

export function acpChatApprovalUrl(chatId: string, approvalId: string): string {
	return `/api/acp/chats/${encodeURIComponent(chatId)}/approvals/${encodeURIComponent(approvalId)}/respond`;
}

export function acpChatConfigUrl(chatId: string): string {
	return `/api/acp/chats/${encodeURIComponent(chatId)}/config`;
}

export function acpChatMagpieModelUrl(chatId: string): string {
	return `/api/acp/chats/${encodeURIComponent(chatId)}/magpie-model`;
}

export function acpAgentMagpieUrl(agent: string): string {
	return `/api/acp/agents/${encodeURIComponent(agent)}/magpie`;
}

/** Tell the sidebar list (same feature) to refresh immediately after a chat mutation. */
export function notifyAcpChanged(): void {
	try {
		window.dispatchEvent(new Event(ACP_CHANGED_EVENT));
	} catch {
		// Non-critical: the sidebar still refreshes on its polling interval.
	}
}

export function isAcpAbortError(error: unknown): boolean {
	return Boolean(error && typeof error === "object" && (error as { name?: string }).name === "AbortError");
}

export function acpErrorText(error: unknown): string {
	if (error instanceof Error) {
		let text = error.message?.trim() || error.name || t("acp.common.unknownError");
		const code = (error as { code?: unknown }).code;
		if ((typeof code === "string" || typeof code === "number") && String(code).trim() && !text.includes(String(code))) text += `（${String(code)}）`;
		const cause = (error as { cause?: unknown }).cause;
		if (cause) {
			const detail = cause instanceof Error ? cause.message?.trim() || cause.name : typeof cause === "string" ? cause.trim() : "";
			if (detail && !text.includes(detail)) text += t("acp.error.cause", { detail });
		}
		return text;
	}
	if (typeof error === "string") return error.trim() || t("acp.common.unknownError");
	if (error === undefined || error === null) return t("acp.common.unknownError");
	return String(error);
}

async function requestAcpJson<T>(method: "GET" | "POST", url: string, body: unknown | undefined, signal?: AbortSignal): Promise<T> {
	let response: Response;
	try {
		response = await fetch(url, {
			method,
			headers: {
				Accept: "application/json",
				...(body !== undefined ? { "Content-Type": "application/json" } : {}),
			},
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
			cache: "no-store",
			...(signal ? { signal } : {}),
		});
	} catch (error) {
		if (isAcpAbortError(error)) throw error;
		throw new Error(t("acp.error.cannotConnect", { detail: acpErrorText(error) }));
	}
	const text = await response.text();
	let payload: unknown = null;
	if (text) {
		try {
			payload = JSON.parse(text);
		} catch {
			payload = null;
		}
	}
	if (!response.ok) {
		const error = payload && typeof payload === "object" ? (payload as { error?: { message?: unknown } }).error : undefined;
		const message = typeof error?.message === "string" && error.message ? error.message : response.statusText || `HTTP ${response.status}`;
		throw new Error(message);
	}
	return payload as T;
}

export function getAcpJson<T>(url: string, signal?: AbortSignal): Promise<T> {
	return requestAcpJson<T>("GET", url, undefined, signal);
}

export function postAcpJson<T>(url: string, body: unknown = {}, signal?: AbortSignal): Promise<T> {
	return requestAcpJson<T>("POST", url, body, signal);
}
