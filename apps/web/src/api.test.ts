import { describe, expect, it } from "vitest";
import { ApiError, errorText } from "./api";

describe("errorText", () => {
	it("includes code and HTTP status for API errors", () => {
		expect(errorText(new ApiError(400, "字段无效", "invalid_input"))).toBe("字段无效（invalid_input · HTTP 400）");
		expect(errorText(new ApiError(0, "无法连接到 App 服务", "network_error"))).toBe("无法连接到 App 服务（network_error）");
		expect(errorText(new ApiError(500, "服务器异常", "error"))).toBe("服务器异常（HTTP 500）");
	});

	it("expands causes and handles plain values without losing details", () => {
		expect(errorText(Object.assign(new Error("fetch failed"), { cause: new Error("connect ECONNREFUSED") }))).toBe(
			"fetch failed（原因：connect ECONNREFUSED）",
		);
		expect(errorText(Object.assign(new Error("AbortError"), { name: "AbortError" }))).toBe("AbortError");
		expect(errorText("纯文本错误")).toBe("纯文本错误");
		expect(errorText({ message: "对象里的消息" })).toBe("对象里的消息");
		expect(errorText({ code: "E_BAD" })).toBe('{"code":"E_BAD"}');
		expect(errorText(undefined)).toBe("未知错误");
		expect(errorText(null)).toBe("未知错误");
	});
});
