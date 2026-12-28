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
		throw new ApiError(0, `无法连接到 App 服务（${method} ${url}，请确认服务仍在运行）：${errorText(error)}`, "network_error");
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
			? `HTTP ${res.status}：${text.trim().slice(0, 500)}`
			: res.statusText
				? `HTTP ${res.status} ${res.statusText}`
				: `HTTP ${res.status}`;
		throw new ApiError(res.status, serverMessage || fallback, code);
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
		if ((typeof code === "string" || typeof code === "number") && String(code).trim() && !text.includes(String(code))) text += `（${String(code)}）`;
		const nested = causeDetail(record.cause, depth + 1);
		if (nested && !text.includes(nested)) text += `（原因：${nested}）`;
	}
	return text;
}

export function errorText(error: unknown): string {
	if (error instanceof ApiError) {
		const meta = [error.code && error.code !== "error" ? error.code : "", error.status > 0 ? `HTTP ${error.status}` : ""].filter(Boolean).join(" · ");
		return meta ? `${error.message}（${meta}）` : error.message;
	}
	if (error instanceof Error) {
		let text = error.message?.trim() || error.name || "未知错误";
		if ((error.name === "AbortError" || error.name === "TimeoutError") && !text.includes(error.name)) text = `${error.name}: ${text}`;
		const nested = causeDetail((error as { cause?: unknown }).cause);
		if (nested && !text.includes(nested)) text += `（原因：${nested}）`;
		return text;
	}
	if (typeof error === "string") return error.trim() || "未知错误";
	if (error === undefined || error === null) return "未知错误";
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
