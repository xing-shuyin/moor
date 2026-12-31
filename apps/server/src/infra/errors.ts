export class HttpError extends Error {
	constructor(
		readonly status: number,
		message: string,
		readonly code = "error",
		readonly params?: Record<string, string | number>,
	) {
		super(message);
		this.name = "HttpError";
	}
}

export function notFound(what: string): HttpError {
	return new HttpError(404, `${what} not found`, "not_found");
}

export function badRequest(message: string): HttpError {
	return new HttpError(400, message, "bad_request");
}

/**
 * Turn any thrown value into a detailed, actionable message: keeps the original message, adds an error code
 * that is not already in the text, and appends `cause` / AggregateError details (e.g. undici's "fetch failed"
 * becomes "fetch failed（原因：connect ECONNREFUSED ...）"). Never returns "[object Object]".
 */
export function describeError(error: unknown, depth = 0): string {
	if (error instanceof HttpError) return error.message.trim() || "未知错误";
	let text = "";
	if (typeof error === "string") {
		text = error.trim();
	} else if (error instanceof Error) {
		text = error.message?.trim() || error.name || "未知错误";
	} else if (error && typeof error === "object") {
		const record = error as Record<string, unknown>;
		if (typeof record.message === "string" && record.message.trim()) text = record.message.trim();
		else if (typeof record.error === "string" && record.error.trim()) text = record.error.trim();
		else if (typeof record.name === "string" && record.name.trim()) text = record.name.trim();
		else {
			try {
				const json = JSON.stringify(error);
				text = json && json !== "{}" ? json : "未知错误";
			} catch {
				text = "未知错误";
			}
		}
	} else if (error !== undefined && error !== null) {
		text = String(error);
	}
	if (!text) text = "未知错误";

	if (error && typeof error === "object") {
		const record = error as Record<string, unknown>;
		const code = record.code;
		if ((typeof code === "string" || typeof code === "number") && String(code).trim()) {
			const codeText = String(code);
			if (!text.toLowerCase().includes(codeText.toLowerCase())) text += `（${codeText}）`;
		}
		if (depth < 4) {
			const nested: unknown[] = [];
			if ("cause" in record && record.cause !== undefined && record.cause !== null) nested.push(record.cause);
			if (Array.isArray(record.errors)) nested.push(...record.errors.slice(0, 5));
			const causes: string[] = [];
			for (const cause of nested) {
				if (cause === error) continue;
				const detail = describeError(cause, depth + 1);
				if (detail && !text.includes(detail) && !causes.includes(detail)) causes.push(detail);
			}
			if (causes.length > 0) text += `（原因：${causes.join("；")}）`;
		}
	}
	return text.length > 4000 ? `${text.slice(0, 3999)}…` : text;
}
