import { describe, expect, it } from "vitest";
import { badRequest, describeError, HttpError } from "./errors.js";

describe("describeError", () => {
	it("keeps plain messages and HttpError messages unchanged", () => {
		expect(describeError(new Error("boom"))).toBe("boom");
		expect(describeError(badRequest("字段无效"))).toBe("字段无效");
		expect(describeError(new HttpError(409, "状态冲突", "conflict"))).toBe("状态冲突");
	});

	it("adds error codes that are not already in the message", () => {
		const coded = Object.assign(new Error("permission denied"), { code: "EACCES" });
		expect(describeError(coded)).toBe("permission denied（EACCES）");
		const alreadyIncluded = Object.assign(new Error("open failed: ENOENT"), { code: "ENOENT" });
		expect(describeError(alreadyIncluded)).toBe("open failed: ENOENT");
	});

	it("appends cause chains and aggregate errors", () => {
		const refused = Object.assign(new Error("dial tcp refused"), { code: "ECONNREFUSED" });
		const fetchFailed = Object.assign(new TypeError("fetch failed"), { cause: refused });
		expect(describeError(fetchFailed)).toBe("fetch failed（原因：dial tcp refused（ECONNREFUSED））");
		const aggregate = new AggregateError([new Error("first"), new Error("second")], "all failed");
		expect(describeError(aggregate)).toBe("all failed（原因：first；second）");
	});

	it("handles plain objects, strings and empty values without [object Object]", () => {
		expect(describeError({ code: "E_CUSTOM", message: "boom" })).toBe("boom（E_CUSTOM）");
		expect(describeError({ detail: "x" })).toBe('{"detail":"x"}');
		expect(describeError("plain")).toBe("plain");
		expect(describeError("")).toBe("未知错误");
		expect(describeError(undefined)).toBe("未知错误");
		expect(describeError(null)).toBe("未知错误");
	});
});
