import { describe, expect, it } from "vitest";
import { normalizeSoundSettings } from "@app/protocol";
import { soundEventForTurnEnd } from "./sound";

describe("soundEventForTurnEnd", () => {
	it("uses 对话结束 for a normal completed turn", () => {
		expect(soundEventForTurnEnd({ aborted: false })).toBe("turnEnd");
	});

	it("uses 出现错误 when a turn ends with an error", () => {
		expect(soundEventForTurnEnd({ aborted: false, error: "boom" })).toBe("error");
	});

	it("uses 停止 when the turn was aborted, even if an error is also present", () => {
		expect(soundEventForTurnEnd({ aborted: true })).toBe("aborted");
		expect(soundEventForTurnEnd({ aborted: true, error: "boom" })).toBe("aborted");
	});
});

describe("normalizeSoundSettings", () => {
	it("fills defaults for legacy/missing values", () => {
		const settings = normalizeSoundSettings(undefined);
		expect(settings.enabled).toBe(true);
		expect(settings.volume).toBe(0.6);
		expect(settings.events.turnEnd).toEqual({ enabled: true, preset: "chime" });
		expect(settings.events.question.enabled).toBe(true);
		expect(settings.events.approval.enabled).toBe(true);
		expect(settings.events.error.enabled).toBe(true);
		expect(settings.events.aborted.enabled).toBe(true);
	});

	it("keeps valid fields, clamps volume and replaces unknown presets per event", () => {
		const settings = normalizeSoundSettings({
			enabled: false,
			volume: 4,
			events: { turnEnd: { enabled: false, preset: "nope" }, error: { enabled: false, preset: "ding" } },
		});
		expect(settings.enabled).toBe(false);
		expect(settings.volume).toBe(1);
		expect(settings.events.turnEnd).toEqual({ enabled: false, preset: "chime" });
		expect(settings.events.error).toEqual({ enabled: false, preset: "ding" });
		expect(settings.events.question.preset).toBe("rise");
	});
});
