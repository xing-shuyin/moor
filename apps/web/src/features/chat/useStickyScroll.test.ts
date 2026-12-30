import { describe, expect, it } from "vitest";
import {
	anchorScrollDelta,
	compensateAnchorScrollTop,
	distanceFromBottom,
	GLIDE_MAX_FRAME_MS,
	GLIDE_MAX_SPEED_PX_PER_MS,
	GLIDE_MIN_LIMIT_PX,
	glideLimit,
	glideStep,
	PIN_INSTANTLY_PX,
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

	it("eases big layout leaps out over a few frames instead of teleporting", () => {
		// One frame of a viewport-high leap covers only a fraction of it and never overshoots the goal.
		const first = glideStep(600, 16.67);
		expect(first).toBeGreaterThan(0);
		expect(first).toBeLessThan(600 * 0.3);
		// A second frame advances further but by less than the first (ease-out), and the sequence converges.
		let remaining = 600 - first;
		let previous = first;
		for (let frame = 0; frame < 40; frame++) {
			const step = glideStep(remaining, 16.67);
			expect(step).toBeLessThanOrEqual(remaining);
			expect(step).toBeLessThanOrEqual(previous + 0.001);
			previous = step;
			remaining -= step;
		}
		expect(remaining).toBeLessThan(PIN_INSTANTLY_PX);
	});

	it("glides the same wall-clock distance on 60Hz and 120Hz frames", () => {
		// Two 8.33ms frames must land close to one 16.67ms frame: the ease is time-based, not frame-based.
		const oneFrame = glideStep(600, 16.67);
		let remaining = 600;
		for (let i = 0; i < 2; i++) remaining -= glideStep(remaining, 8.335);
		expect(Math.abs((600 - remaining) - oneFrame)).toBeLessThan(1.5);
	});

	it("caps the glide speed so a huge leap starts calmly, and clamps late frames", () => {
		// 5000px in one frame is capped by the speed ceiling, not the exponential.
		expect(glideStep(5000, 16.67)).toBeLessThanOrEqual(GLIDE_MAX_SPEED_PX_PER_MS * 16.67 + 0.001);
		// A very late frame (tab was hidden) is clamped: it can never cover the whole jump in one frame.
		expect(glideStep(5000, 5000)).toBeLessThanOrEqual(GLIDE_MAX_SPEED_PX_PER_MS * GLIDE_MAX_FRAME_MS);
		expect(glideStep(0, 16.67)).toBe(0);
		expect(glideStep(600, 0)).toBe(0);
	});

	it("keeps line-sized streamed growth inside the same-frame pin window", () => {
		// A streamed line (~28px) or two (~56px) must stay inside the window so the tail never lags behind.
		expect(PIN_INSTANTLY_PX).toBeGreaterThanOrEqual(40);
		expect(PIN_INSTANTLY_PX).toBeLessThanOrEqual(80);
		// Anything bigger than the window is a block landing, which is exactly what the glide is for.
		expect(glideStep(PIN_INSTANTLY_PX * 4, 16.67)).toBeGreaterThan(0);
	});

	it("glides a screenful of layout at most and snaps when a whole page lands", () => {
		// A card/message landing (a few hundred px) is inside the glide window.
		expect(glideLimit(0)).toBe(GLIDE_MIN_LIMIT_PX);
		expect(glideLimit(400)).toBe(GLIDE_MIN_LIMIT_PX);
		// One viewport of growth still glides; a whole page behind the viewport snaps instead of crawling.
		expect(glideLimit(900)).toBe(900);
		expect(PIN_INSTANTLY_PX).toBeLessThan(glideLimit(900));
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

	it("treats reaching the exact bottom as following again only after moving down", () => {
		// Scrolled down onto the bottom: following resumes.
		expect(resolveScroll({ distance: 0, scrollTop: 620, previousTop: 600, following: false })).toEqual({
			following: true,
			pin: false,
		});
		// Content above the viewport shrank and the browser clamped scrollTop down to the new maximum: an
		// upward move, so the reader's escape stands instead of the view yanking back to live output.
		expect(resolveScroll({ distance: 0, scrollTop: 580, previousTop: 600, following: false })).toEqual({
			following: false,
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
