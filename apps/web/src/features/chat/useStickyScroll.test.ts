import { describe, expect, it } from "vitest";
import {
	anchorScrollDelta,
	compensateAnchorScrollTop,
	distanceFromBottom,
	resolveScroll,
	STICKY_BOTTOM_THRESHOLD,
} from "./useStickyScroll";

describe("useStickyScroll helpers", () => {
	it("returns 0 when parked at the bottom and clamps overscroll to 0", () => {
		expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 600, clientHeight: 400 })).toBe(0);
		expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 650, clientHeight: 400 })).toBe(0);
		expect(distanceFromBottom({ scrollHeight: 200, scrollTop: 0, clientHeight: 400 })).toBe(0);
	});

	it("counts remaining scroll distance upward from the viewport bottom", () => {
		expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 576, clientHeight: 400 })).toBe(
			STICKY_BOTTOM_THRESHOLD,
		);
		expect(distanceFromBottom({ scrollHeight: 1000, scrollTop: 570, clientHeight: 400 })).toBeGreaterThan(
			STICKY_BOTTOM_THRESHOLD,
		);
	});

	it("keeps following and re-pins when content growth leaves scrollTop behind", () => {
		// Streaming grew scrollHeight by 400px before the observer pinned again: top did not move up.
		expect(resolveScroll({ distance: 400, scrollTop: 600, previousTop: 600, following: true })).toEqual({
			following: true,
			pin: true,
		});
	});

	it("leaves following on any upward scroll, even within the bottom threshold", () => {
		expect(resolveScroll({ distance: 10, scrollTop: 590, previousTop: 600, following: true })).toEqual({
			following: false,
			pin: false,
		});
		expect(resolveScroll({ distance: 100, scrollTop: 500, previousTop: 600, following: true })).toEqual({
			following: false,
			pin: false,
		});
	});

	it("resumes following only after scrolling back down into the threshold", () => {
		expect(resolveScroll({ distance: 100, scrollTop: 500, previousTop: 400, following: false })).toEqual({
			following: false,
			pin: false,
		});
		expect(resolveScroll({ distance: 12, scrollTop: 588, previousTop: 560, following: false })).toEqual({
			following: true,
			pin: false,
		});
	});

	it("treats reaching the exact bottom or content clamping as following again", () => {
		expect(resolveScroll({ distance: 0, scrollTop: 580, previousTop: 600, following: false })).toEqual({
			following: true,
			pin: false,
		});
	});

	it("compensates the scroll position when older messages are prepended above the anchor", () => {
		// Anchor was 20px below the viewport top; prepending 1800px of history moves it to 1820px.
		const delta = anchorScrollDelta(1820, 0, 20);
		expect(delta).toBe(1800);
		expect(compensateAnchorScrollTop(500, delta)).toBe(2300);
		// After applying, the anchor is back at its original viewport offset.
		expect(1820 - 1800).toBe(20);
	});

	it("keeps scrollTop unchanged when content grows below the anchor (streaming / turn end)", () => {
		// Streaming text or a newly finished turn below the viewport does not move the anchored element.
		expect(anchorScrollDelta(20, 0, 20)).toBe(0);
		expect(compensateAnchorScrollTop(500, 0)).toBe(500);
	});

	it("compensates asynchronous height growth above the anchor (images / rich blocks)", () => {
		// A lazy image above the anchor finishes loading and grows by 320px.
		expect(compensateAnchorScrollTop(500, anchorScrollDelta(340, 0, 20))).toBe(820);
		// Content above shrinks: scrollTop moves back but clamps at 0.
		expect(compensateAnchorScrollTop(100, -200)).toBe(0);
	});

	it("following keeps pinning to the bottom while a reader stays anchored", () => {
		// Following: content grew at the bottom -> re-pin.
		expect(resolveScroll({ distance: 300, scrollTop: 600, previousTop: 600, following: true })).toEqual({
			following: true,
			pin: true,
		});
		// Reading history: the same growth does not pull the viewport; anchor math keeps the view still.
		const delta = anchorScrollDelta(20, 0, 20);
		expect(resolveScroll({ distance: 300, scrollTop: 600, previousTop: 600, following: false })).toEqual({
			following: false,
			pin: false,
		});
		expect(compensateAnchorScrollTop(600, delta)).toBe(600);
	});
});
