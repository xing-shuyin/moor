import { describe, expect, it } from "vitest";
import { autoAlertNotification, autoSoundEvent } from "./auto-alerts";

describe("autoSoundEvent", () => {
	it("maps lifecycle transitions onto the existing chat sound event ids", () => {
		expect(autoSoundEvent({ status: "drafting" }, { status: "awaiting_confirm" })).toBe("question");
		expect(autoSoundEvent({ status: "running" }, { status: "needs_input", pauseReason: "stagnant" })).toBe("question");
		expect(autoSoundEvent({ status: "running" }, { status: "paused", pauseReason: "budget" })).toBe("question");
		expect(autoSoundEvent({ status: "running" }, { status: "paused", pauseReason: "user" })).toBe("aborted");
		expect(autoSoundEvent({ status: "running" }, { status: "failed" })).toBe("error");
		expect(autoSoundEvent({ status: "running" }, { status: "cancelled" })).toBe("aborted");
		expect(autoSoundEvent({ status: "running" }, { status: "done" })).toBe("turnEnd");
	});

	it("does not repeat sounds for unchanged states or in-progress transitions", () => {
		expect(autoSoundEvent(null, { status: "failed" })).toBeNull();
		expect(autoSoundEvent({ status: "failed" }, { status: "failed" })).toBeNull();
		expect(autoSoundEvent({ status: "running" }, { status: "running" })).toBeNull();
		expect(autoSoundEvent({ status: "awaiting_confirm" }, { status: "running" })).toBeNull();
		expect(autoSoundEvent({ status: "drafting", pauseReason: null }, { status: "drafting", pauseReason: "error" })).toBeNull();
	});

	it("alerts when auto-apply fails or rolls back while the run status stays done", () => {
		expect(autoSoundEvent({ status: "done", applyStatus: null }, { status: "done", applyStatus: "failed" })).toBe("error");
		expect(autoSoundEvent({ status: "done", applyStatus: null }, { status: "done", applyStatus: "rolled_back" })).toBe("error");
		expect(autoSoundEvent({ status: "done", applyStatus: null }, { status: "done", applyStatus: "applied" })).toBeNull();
	});
});

describe("autoAlertNotification", () => {
	it("builds contextual notifications for confirm, pause, error, stop and done", () => {
		expect(autoAlertNotification("question", { goal: "拆分模块", status: "awaiting_confirm" })).toEqual({
			title: "自动任务待确认章程",
			body: "「拆分模块」已完成章程起草，等待你确认后开始运行。",
		});
		const paused = autoAlertNotification("question", { goal: "拆分模块", status: "needs_input", pauseReason: "stagnant" });
		expect(paused.title).toBe("自动任务需要你处理");
		expect(paused.body).toContain("连续无改善");
		const failed = autoAlertNotification("error", { goal: "拆分模块", status: "failed", error: "boom" });
		expect(failed.title).toBe("自动任务失败");
		expect(failed.body).toContain("boom");
		expect(autoAlertNotification("aborted", { goal: "拆分模块", status: "cancelled" }).title).toBe("自动任务已停止");
		expect(autoAlertNotification("turnEnd", { goal: "拆分模块", status: "done" }).title).toBe("自动任务已完成");
		expect(autoAlertNotification("error", { goal: "拆分模块", status: "done", applyStatus: "failed" }).title).toBe("自动任务应用失败");
	});
});
