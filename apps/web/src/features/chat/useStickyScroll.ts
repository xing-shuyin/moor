import { useCallback, useEffect, useRef, useState } from "react";

/** Distance from the bottom (px) that still counts as "following" the latest output. */
export const STICKY_BOTTOM_THRESHOLD = 24;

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
 * - Any upward movement (wheel, touch, scrollbar drag, keyboard) leaves following, even within the
 *   24px re-engage band; scrolling back down into that band resumes following.
 */
export function resolveScroll({ distance, scrollTop, previousTop, following }: ScrollSample): ScrollOutcome {
	if (distance <= 1) return { following: true, pin: false };
	if (scrollTop < previousTop - 0.5) return { following: false, pin: false };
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
	/** Count of scroll events expected from programmatic scrollTop writes (so reflow/self-writes never look like user escape). */
	const programmaticScrollsRef = useRef(0);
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

	const scrollToBottom = useCallback(() => {
		cancelSmoothScroll();
		const el = ref.current;
		if (!el) return;
		el.scrollTop = el.scrollHeight;
		anchorRef.current = null;
		// Record our own pinned position so the async scroll event it schedules is not read as user movement.
		lastScrollTopRef.current = el.scrollTop;
	}, [cancelSmoothScroll]);

	/**
	 * Continuously chase the live bottom while following is on.
	 * Unlike a fixed-duration tween from a captured startTop, this loop retargets every frame against the
	 * current `scrollHeight`, keeps running until it actually reaches the bottom, and never bails on large
	 * single-chunk growth (e.g. a code block rendering at once). Never causes `following` to turn off.
	 */
	const follow = useCallback(() => {
		if (!followRef.current) return;
		const el = ref.current;
		if (!el) return;
		if (el.scrollHeight - el.clientHeight - el.scrollTop <= 0.5) {
			cancelSmoothScroll();
			return;
		}
		if (smoothRafRef.current !== null) return; // loop already running and retargeting every frame
		const step = (now: number) => {
			smoothRafRef.current = null;
			const current = ref.current;
			if (!current || !followRef.current) return;
			const goal = current.scrollHeight - current.clientHeight;
			const remaining = goal - current.scrollTop;
			if (remaining <= 0.6) {
				current.scrollTop = goal;
				lastScrollTopRef.current = current.scrollTop;
				return;
			}
			// Exponential ease-out per 16.67ms frame, with a gentle floor so tails never creep.
			// If layout temporarily shrinks (e.g. fence highlight swap), keep scrollTop clamped to current goal
			// via an immediate correction that `onScroll` will not mistake for a user scroll-up.
			if (remaining < 0) {
				programmaticScrollsRef.current += 1;
				current.scrollTop = goal;
			} else {
				const dtScale = 16.67; // rAF cadence
				const factor = 1 - Math.exp(-dtScale / 48); // ~48ms time constant: ~3–5 frames for a line
				const delta = Math.min(remaining, Math.max(2, remaining * factor));
				programmaticScrollsRef.current += 1;
				current.scrollTop = Math.min(goal, current.scrollTop + delta);
			}
			lastScrollTopRef.current = current.scrollTop;
			void now;
			smoothRafRef.current = window.requestAnimationFrame(step);
		};
		smoothRafRef.current = window.requestAnimationFrame(step);
	}, [cancelSmoothScroll]);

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
		scrollEl.scrollTop = nextTop;
		lastScrollTopRef.current = scrollEl.scrollTop;
	}, [contentEl]);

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
		const isProgrammatic = programmaticScrollsRef.current > 0;
		if (programmaticScrollsRef.current > 0) programmaticScrollsRef.current -= 1;
		lastScrollTopRef.current = scrollTop;
		// Only genuine external upward movement (scrollbar drag / keyboard PageUp, not from our own writes)
		// stops following via onScroll. Layout reflow or self-issued easing never disables following.
		if (followRef.current && !(isProgrammatic === false && scrollTop < previousTop - 0.5)) {
			anchorRef.current = null;
			// If following is active and the browser fires a trailing scroll event without a loop running,
			// resume chasing the bottom instead of snapping (`scrollToBottom`).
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
