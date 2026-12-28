import { describe, expect, it } from "vitest";
import { SmoothPacer, takeDeltaSlice } from "./stream-smoothing";

describe("SmoothPacer", () => {
	it("paces steady releases instead of draining a small burst in one frame", () => {
		const pacer = new SmoothPacer({ baseCharsPerSec: 50 });
		pacer.recordArrival(5, 1000);
		// 5 chars arrived at once, backlog=5, frame=16.67ms -> ~0.83 chars credit: do not dump all 5 at once.
		const emit1 = pacer.step(16.67, 5);
		expect(emit1).toBeLessThan(5);
		let total = emit1;
		let backlog = 5 - emit1;
		for (let f = 0; f < 120 && backlog > 0; f++) {
			const e = pacer.step(16.67, backlog);
			total += e;
			backlog -= e;
		}
		expect(total).toBe(5);
	});

	it("accelerates when backlog exceeds the smoothing window and preserves non-text order", () => {
		const pacer = new SmoothPacer({ baseCharsPerSec: 50 });
		pacer.recordArrival(5, 1000);
		const catchUpEmit = pacer.step(16.67, 1500);
		expect(catchUpEmit).toBeGreaterThan(20);

		const queue = [
			{ type: "text", delta: "abcdefghij" },
			{ type: "thinking", delta: "思考片段" },
		];
		const sliced = takeDeltaSlice(queue, 4);
		expect(sliced.batch[0]!.delta).toBe("abcd");
		expect(sliced.rest).toEqual([{ type: "text", delta: "efghij" }, queue[1]]);

		const thinkingOnly = takeDeltaSlice([{ type: "thinking", delta: "abcdefghij" }], 3);
		expect(thinkingOnly.batch[0]!.delta).toBe("abc");
		expect(thinkingOnly.rest[0]!.delta).toBe("defghij");
	});
});
