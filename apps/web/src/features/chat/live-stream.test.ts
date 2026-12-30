import { describe, expect, it, vi } from "vitest";
import { LiveTextBuffer } from "./live-stream";

describe("LiveTextBuffer", () => {
	it("appends deltas and notifies subscribers", () => {
		const buffer = new LiveTextBuffer();
		const listener = vi.fn();
		const off = buffer.subscribe(listener);
		buffer.append("你好");
		buffer.append("，世界");
		expect(buffer.getSnapshot()).toBe("你好，世界");
		expect(listener).toHaveBeenCalledTimes(2);
		off();
		buffer.append("!");
		expect(listener).toHaveBeenCalledTimes(2);
	});

	it("ignores empty deltas and clearing an already empty buffer", () => {
		const buffer = new LiveTextBuffer();
		const listener = vi.fn();
		buffer.subscribe(listener);
		buffer.append("");
		buffer.clear();
		expect(listener).not.toHaveBeenCalled();
		expect(buffer.isEmpty).toBe(true);
	});

	it("clears back to the empty snapshot (turn end / conversation switch)", () => {
		const buffer = new LiveTextBuffer();
		buffer.append("流式文本");
		const listener = vi.fn();
		buffer.subscribe(listener);
		buffer.clear();
		expect(buffer.getSnapshot()).toBe("");
		expect(buffer.isEmpty).toBe(true);
		expect(listener).toHaveBeenCalledTimes(1);
	});
});
