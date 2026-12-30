import { useCallback, useEffect, useRef, useState } from "react";

/** Distance from the bottom (px) that still counts as "following" the latest output. */
export const STICKY_BOTTOM_THRESHOLD = 24;

/**
 * Instant-pin window (px) while following. Growth up to roughly two streamed lines is written into
 * `scrollTop` in the same frame the layout appears: existing text stays exactly where it is on screen and
 * only the new line shows up at the fold, which is what makes steady token streaming read as "text appears"
 * instead of "text slides". Anything bigger (a message/paragraph/code block/tool card landing at once, the
 * live→persisted swap) glides instead of teleporting.
 */
export const PIN_INSTANTLY_PX = 48;

/** Time constant (ms) of the glide's exponential ease-out: ~95% of a jump is covered in ~3τ (≈240ms). */
export const GLIDE_TAU_MS = 80;

/** Frame delta clamp (ms): a late frame (tab switch, heavy render) must not turn the glide into a jump. */
export const GLIDE_MAX_FRAME_MS = 100;

/**
 * Speed ceiling (px/ms) for the glide: ~75px per 60Hz frame. Without it the exponential's first frame on a
 * tall jump (a whole card or code block) would cover ~20% of the distance at once, which reads as a flinch;
 * with it the motion ramps out of a calm constant speed and then eases to rest.
 */
export const GLIDE_MAX_SPEED_PX_PER_MS = 4.5;

/** Floor (px) for the glide distance window; the window itself is one viewport height. */
export const GLIDE_MIN_LIMIT_PX = 640;

/**
 * Longest distance that still glides. Up to a screenful of new layout is a block landing (a message, a code
 * block, an image finishing) and sliding it up reads better than a teleport. Beyond that the viewport is not
 * catching up with a landing but with a whole page of content that appeared at once (first paint, conversation
 * switch, pagination) — those must snap, or the transcript would crawl up the screen for half a second.
 */
export function glideLimit(clientHeight: number): number {
	return Math.max(GLIDE_MIN_LIMIT_PX, clientHeight);
}

/**
 * Distance to travel this frame while gliding toward the live bottom.
 * Time-based (per-frame delta, not a fixed 60Hz factor) so the motion feels the same on 60/120/144Hz displays,
 * capped by a speed ceiling and by the remaining distance.
 */
export function glideStep(remaining: number, dtMs: number): number {
	if (remaining <= 0) return 0;
	const dt = Math.min(Math.max(dtMs, 0), GLIDE_MAX_FRAME_MS);
	if (dt <= 0) return 0;
	const eased = remaining * (1 - Math.exp(-dt / GLIDE_TAU_MS));
	return Math.min(remaining, eased, GLIDE_MAX_SPEED_PX_PER_MS * dt);
}

let reducedMotionQuery: MediaQueryList | null = null;

/** Respect `prefers-reduced-motion: reduce` by pinning instantly instead of gliding. */
function prefersReducedMotion(): boolean {
	if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
	reducedMotionQuery ??= window.matchMedia("(prefers-reduced-motion: reduce)");
	return reducedMotionQuery.matches;
}

export interface ScrollMetrics {
	readonly scrollHeight: number;
	readonly scrollTop: number;
	readonly clientHeight: number;
}

/** Remaining scrollable distance below the current viewport (never negative). */
export function distanceFromBottom({ scrollHeight, scrollTop, clientHeight }: ScrollMetrics): number {
	return Math.max(0, scrollHeight - scrollTop - clientHeight);
}

export interface ScrollSample {
	readonly distance: number;
	readonly scrollTop: number;
	readonly previousTop: number;
	readonly following: boolean;
}

export interface ScrollOutcome {
	readonly following: boolean;
	readonly pin: boolean;
}

/**
 * Decide how a scroll event affects sticky-bottom state.
 * - Own pins / content growth can leave `scrollTop` behind a taller `scrollHeight` without any user
 *   scrolling; while following, that must re-pin instead of mistaking it for a user escape.
 * - Any upward movement (wheel, touch, scrollbar drag, keyboard, or the browser clamping `scrollTop`
 *   when content above the viewport shrinks) leaves following, even within the 24px re-engage band —
 *   landing on the bottom because the layout shrank is not the reader scrolling down.
 * - Only real downward movement into that band resumes following.
 */
export function resolveScroll({ distance, scrollTop, previousTop, following }: ScrollSample): ScrollOutcome {
	if (scrollTop < previousTop - 0.5) return { following: false, pin: false };
	if (distance <= 1) return { following: true, pin: false };
	if (following) return { following: true, pin: true };
	const movedDown = scrollTop > previousTop + 0.5;
	if (movedDown && distance <= STICKY_BOTTOM_THRESHOLD) return { following: true, pin: false };
	return { following: false, pin: false };
}

/**
 * How much `scrollTop` must change to keep an anchored element at the same viewport offset after layout
 * changes. Positive when content above the anchor grew (e.g. an older page was prepended) or the element
 * moved down; zero when only content below the anchor changed.
 */
export function anchorScrollDelta(elementTop: number, viewportTop: number, savedOffset: number): number {
	return elementTop - viewportTop - savedOffset;
}

/** Apply an anchor delta to `scrollTop`, clamping at the top of the scroll range. */
export function compensateAnchorScrollTop(scrollTop: number, delta: number): number {
	return Math.max(0, scrollTop + delta);
}

/**
 * Sticky-bottom scroll helper for streaming chat transcripts:
 * - `follow` is kept on while the user is parked at the bottom; any content growth (streaming text,
 *   tool cards, images, rich blocks, viewport resize) is followed via ResizeObserver.
 * - User upward scrolling (wheel / scrollbar / touch / keyboard) turns following off immediately,
 *   even when the scroll distance is still within 24px; live output never yanks the view back.
 * - Scrolling back down to within 24px of the bottom re-enables following.
 * - `jumpToBottom()` re-enables following and jumps to the bottom (conversation switch / sending).
 * - `following` lets the caller render a "back to bottom" control while the user is reading history.
 */
interface ScrollAnchor {
	el: HTMLElement;
	/** Element top relative to the scroll viewport top when captured. */
	offset: number;
	/** Stable message identity fallback if the anchored DOM node is remounted (e.g. a regrouped flow). */
	fallbackId: string | null;
	fallbackOffset: number;
}

export function useStickyScroll<T extends HTMLElement>() {
	const ref = useRef<T>(null);
	const followRef = useRef(true);
	const lastScrollTopRef = useRef(0);
	const anchorRef = useRef<ScrollAnchor | null>(null);
	const smoothRafRef = useRef<number | null>(null);
	/**
	 * Last `scrollTop` we wrote ourselves. The scroll event such a write schedules arrives asynchronously and
	 * must not be read as user movement (that would stop following mid-stream). Matched by value rather than a
	 * pending-event counter: the browser coalesces scroll events across frames, so a counter drifts upward and
	 * then silently swallows a real user scroll — the view yanks back to the bottom.
	 */
	const ownScrollTopRef = useRef<number | null>(null);
	const [following, setFollowingState] = useState(true);
	/** Growing content wrapper; stored in state so conditional mounts re-attach the observer. */
	const [contentEl, setContentEl] = useState<HTMLElement | null>(null);

	const setFollowing = useCallback((next: boolean) => {
		if (followRef.current === next) return;
		followRef.current = next;
		setFollowingState(next);
	}, []);

	const cancelSmoothScroll = useCallback(() => {
		if (smoothRafRef.current !== null) {
			window.cancelAnimationFrame(smoothRafRef.current);
			smoothRafRef.current = null;
		}
	}, []);

	/** Write `scrollTop` as our own move and remember the resulting position for the event it schedules. */
	const writeScrollTop = useCallback((el: HTMLElement, next: number) => {
		el.scrollTop = next;
		ownScrollTopRef.current = el.scrollTop;
		lastScrollTopRef.current = el.scrollTop;
	}, []);

	const scrollToBottom = useCallback(() => {
		cancelSmoothScroll();
		const el = ref.current;
		if (!el) return;
		anchorRef.current = null;
		writeScrollTop(el, el.scrollHeight);
	}, [cancelSmoothScroll, writeScrollTop]);

	/**
	 * Keep the viewport pinned to the live bottom while following is on.
	 *
	 * Two speeds, chosen by how much layout landed in one frame:
	 * - Up to `PIN_INSTANTLY_PX` (a streamed line or two, a re-wrapped paragraph, a caret) is written into
	 *   `scrollTop` in the very frame it appears. The ResizeObserver callback runs after layout and before
	 *   paint, so nothing is ever painted with the newest line below the fold, and since the viewport moves
	 *   by exactly the growth, existing text does not move at all on screen — only new text appears.
	 * - Anything bigger (a whole message/paragraph/code block/tool card landing at once, a live→persisted
	 *   swap, an image or rich block finishing) glides with a time-based exponential ease-out that retargets
	 *   every frame, so the transcript slides up instead of teleporting. The glide is never aborted by new
	 *   content arriving: it keeps retargeting, and its lag converges to `arrivalRate × τ`, which for real
	 *   streaming rates stays under a line — the tail is briefly below the fold while sliding, never lost.
	 * - Beyond `glideLimit` (a whole page of layout appeared at once, e.g. first paint / conversation
	 *   switch) it snaps: that is not a landing to animate but a viewport that must catch up.
	 * Never turns `following` off.
	 */
	const follow = useCallback(() => {
		if (!followRef.current) return;
		const el = ref.current;
		if (!el) return;
		const goal = el.scrollHeight - el.clientHeight;
		const remaining = goal - el.scrollTop;
		if (remaining <= 0.5) {
			cancelSmoothScroll();
			return;
		}
		if (prefersReducedMotion() || remaining <= PIN_INSTANTLY_PX || remaining > glideLimit(el.clientHeight)) {
			cancelSmoothScroll();
			writeScrollTop(el, goal);
			return;
		}
		if (smoothRafRef.current !== null) return; // loop already running and retargeting every frame
		let lastTs = performance.now();
		const step = (ts: number) => {
			smoothRafRef.current = null;
			const current = ref.current;
			if (!current || !followRef.current) return;
			const dt = ts - lastTs;
			lastTs = ts;
			const nextGoal = current.scrollHeight - current.clientHeight;
			const left = nextGoal - current.scrollTop;
			if (left <= 0.5) return;
			if (left <= PIN_INSTANTLY_PX || left > glideLimit(current.clientHeight)) {
				// Close enough to finish in this frame rather than creeping the last pixels — or the viewport
				// fell a screen behind (a whole page of layout landed), which must snap instead of crawling.
				writeScrollTop(current, nextGoal);
				return;
			}
			writeScrollTop(current, Math.min(nextGoal, current.scrollTop + glideStep(left, dt)));
			smoothRafRef.current = window.requestAnimationFrame(step);
		};
		smoothRafRef.current = window.requestAnimationFrame(step);
	}, [cancelSmoothScroll, writeScrollTop]);

	/**
	 * Remember the DOM element currently at the top of the reading viewport and its offset. When the user is
	 * reading history (not following the bottom), any later content height change (loading an older page above,
	 * images decoding, rich blocks rendering, cards expanding) is compensated so this element stays put.
	 */
	const captureAnchor = useCallback(() => {
		const scrollEl = ref.current;
		const content = contentEl;
		if (!scrollEl || !content) {
			anchorRef.current = null;
			return;
		}
		const scrollRect = scrollEl.getBoundingClientRect();
		// Controls pinned above the messages (the "load earlier" button, loading hints) are not reading
		// content: anchoring them would keep the button still while all messages jump when older entries
		// are inserted below it. Always anchor actual message content instead.
		const isControl = (el: Element) => Boolean(el.closest(".chat-load-earlier, .chat-loading"));
		let target: HTMLElement | null = null;
		if (typeof document !== "undefined" && typeof document.elementsFromPoint === "function") {
			const style = getComputedStyle(scrollEl);
			const left = scrollRect.left + (parseFloat(style.paddingLeft) || 0) + Math.min(20, Math.max(1, scrollEl.clientWidth / 2));
			const top = scrollRect.top + (parseFloat(style.paddingTop) || 0) + 4;
			for (const hit of document.elementsFromPoint(left, top)) {
				if (!(hit instanceof HTMLElement) || hit === content || !content.contains(hit) || isControl(hit)) continue;
				target = hit;
				break;
			}
		}
		if (!target) {
			for (const child of Array.from(content.children)) {
				if (!(child instanceof HTMLElement) || isControl(child)) continue;
				const rect = child.getBoundingClientRect();
				if (rect.bottom > scrollRect.top + 1) {
					target = child;
					break;
				}
			}
		}
		if (!target) {
			anchorRef.current = null;
			return;
		}
		let anchorTarget: HTMLElement = target;
		// A capsule-mode AssistantFlow is ONE message container whose body grows internally when an older
		// page merges earlier assistant steps into the front of the same turn. Anchoring the outer `.msg`
		// container would see an unchanged top while the already-visible text/pills shift down inside it.
		// Drill into the first visible block/pill so the anchor follows the actual reading content.
		for (let depth = 0; depth < 4; depth++) {
			let container: HTMLElement | null = null;
			if (anchorTarget.classList.contains("msg")) {
				container = anchorTarget.querySelector(":scope > .msg-assistant-body, :scope > .msg-user-body") as HTMLElement | null;
			} else if (anchorTarget.classList.contains("capsule-flow") || anchorTarget.classList.contains("msg-assistant-body")) {
				container = anchorTarget;
			}
			if (!container) break;
			const children = Array.from(container.children).filter((el): el is HTMLElement => el instanceof HTMLElement);
			if (children.length === 0) break;
			const next: HTMLElement = children.find((el) => el.getBoundingClientRect().bottom > scrollRect.top + 1) ?? children[0]!;
			if (next === anchorTarget) break;
			anchorTarget = next;
			if (anchorTarget.classList.contains("capsule") || anchorTarget.classList.contains("md-body") || anchorTarget.classList.contains("text-block")) break;
		}
		const identity = anchorTarget.closest("[data-entry-id], [data-pending-id]") as HTMLElement | null;
		const fallbackId = identity
			? (identity.getAttribute("data-entry-id") ?? identity.getAttribute("data-pending-id"))
			: null;
		const fallbackOffset = identity ? identity.getBoundingClientRect().top - scrollRect.top : anchorTarget.getBoundingClientRect().top - scrollRect.top;
		anchorRef.current = {
			el: anchorTarget,
			offset: anchorTarget.getBoundingClientRect().top - scrollRect.top,
			fallbackId,
			fallbackOffset,
		};
	}, [contentEl]);

	const preserveAnchor = useCallback(() => {
		const scrollEl = ref.current;
		const content = contentEl;
		let anchor = anchorRef.current;
		if (!scrollEl || !anchor) return;
		if (!anchor.el.isConnected || !scrollEl.contains(anchor.el)) {
			if (!content || !anchor.fallbackId) {
				anchorRef.current = null;
				return;
			}
			// The anchored element was remounted (e.g. an assistant flow restructured after prepending an
			// older page). Re-find the same message by its stable data-entry-id and continue anchoring there.
			const id = anchor.fallbackId;
			const escaped = typeof CSS !== "undefined" && typeof CSS.escape === "function" ? CSS.escape(id) : id.replace(/"/g, '\\"');
			const replacement = content.querySelector(
				`[data-entry-id="${escaped}"], [data-pending-id="${escaped}"]`,
			) as HTMLElement | null;
			if (!replacement) {
				anchorRef.current = null;
				return;
			}
			anchor = { el: replacement, offset: anchor.fallbackOffset, fallbackId: anchor.fallbackId, fallbackOffset: anchor.fallbackOffset };
			anchorRef.current = anchor;
		}
		const scrollRect = scrollEl.getBoundingClientRect();
		const delta = anchorScrollDelta(anchor.el.getBoundingClientRect().top, scrollRect.top, anchor.offset);
		if (Math.abs(delta) < 0.5) return;
		const nextTop = compensateAnchorScrollTop(scrollEl.scrollTop, delta);
		if (Math.abs(nextTop - scrollEl.scrollTop) < 0.5) return;
		writeScrollTop(scrollEl, nextTop);
	}, [contentEl, writeScrollTop]);

	const jumpToBottom = useCallback(() => {
		followRef.current = true;
		setFollowingState(true);
		scrollToBottom();
	}, [scrollToBottom]);

	const stopFollowing = useCallback(() => {
		setFollowing(false);
	}, [setFollowing]);

	const onScroll = useCallback(() => {
		const el = ref.current;
		if (!el) return;
		const previousTop = lastScrollTopRef.current;
		const scrollTop = el.scrollTop;
		// Our own writes schedule an async scroll event carrying exactly the value we wrote. Anything else is
		// the user (wheel / scrollbar / keyboard).
		const own = ownScrollTopRef.current;
		const isProgrammatic = own !== null && Math.abs(scrollTop - own) <= 1.5;
		if (isProgrammatic) ownScrollTopRef.current = null;
		lastScrollTopRef.current = scrollTop;
		// A scroll event caused by our own write (pin to the bottom, or anchor compensation after a prepend)
		// never changes `following`: landing on distance 0 that way is not the user arriving at the bottom.
		if (isProgrammatic) {
			if (followRef.current) {
				anchorRef.current = null;
				follow();
			} else {
				captureAnchor();
			}
			return;
		}
		// Only genuine external upward movement (scrollbar drag / keyboard PageUp, not from our own writes)
		// stops following via onScroll. Layout reflow or self-issued easing never disables following.
		if (followRef.current && !(scrollTop < previousTop - 0.5)) {
			anchorRef.current = null;
			// Content may have grown since the last layout pass; re-pin instead of assuming we are at the floor.
			follow();
			return;
		}
		const outcome = resolveScroll({
			distance: distanceFromBottom(el),
			scrollTop,
			previousTop,
			following: false,
		});
		if (outcome.following) {
			setFollowing(true);
			anchorRef.current = null;
			follow();
		} else {
			captureAnchor();
		}
	}, [captureAnchor, follow, setFollowing]);

	// Callback ref (not a RefObject) so `.chat-inner` mounting later (empty state -> conversation) is observed too.
	const contentRef = useCallback((node: HTMLElement | null) => {
		setContentEl(node);
	}, []);

	// Observe real layout height instead of guessing from render deps: catches streaming text, images,
	// async rich blocks, expanded cards and container resizes (composer growing, window/sidebar changes).
	// While the user is reading history (following off), preserve the top visible anchor instead of jumping.
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		const observer = new ResizeObserver(() => {
			if (followRef.current) follow();
			else preserveAnchor();
		});
		observer.observe(el);
		if (contentEl) observer.observe(contentEl);
		// Catch growth that already happened before this observer attached (snap once on mount).
		scrollToBottom();
		return () => {
			observer.disconnect();
			cancelSmoothScroll();
		};
	}, [contentEl, cancelSmoothScroll, preserveAnchor, scrollToBottom]);

	// Mark "escaped" immediately on upward user intent, before the async scroll event / ResizeObserver race.
	useEffect(() => {
		const el = ref.current;
		if (!el) return;
		let touchY: number | null = null;
		const escape = () => {
			ownScrollTopRef.current = null;
			setFollowing(false);
			captureAnchor();
		};
		const onWheel = (event: WheelEvent) => {
			if (event.deltaY < 0) {
				cancelSmoothScroll();
				if (el.scrollTop > 0) escape();
			}
		};
		const onTouchStart = (event: TouchEvent) => {
			touchY = event.touches[0]?.clientY ?? null;
		};
		const onTouchMove = (event: TouchEvent) => {
			const y = event.touches[0]?.clientY;
			if (touchY !== null && y !== undefined && y > touchY + 2 && el.scrollTop > 0) escape();
		};
		const onTouchEnd = () => {
			touchY = null;
		};
		el.addEventListener("wheel", onWheel, { passive: true });
		el.addEventListener("touchstart", onTouchStart, { passive: true });
		el.addEventListener("touchmove", onTouchMove, { passive: true });
		el.addEventListener("touchend", onTouchEnd, { passive: true });
		el.addEventListener("touchcancel", onTouchEnd, { passive: true });
		return () => {
			el.removeEventListener("wheel", onWheel);
			el.removeEventListener("touchstart", onTouchStart);
			el.removeEventListener("touchmove", onTouchMove);
			el.removeEventListener("touchend", onTouchEnd);
			el.removeEventListener("touchcancel", onTouchEnd);
		};
	}, [captureAnchor, setFollowing]);

	return { ref, contentRef, onScroll, follow, jumpToBottom, following, captureAnchor, preserveAnchor, stopFollowing };
}
