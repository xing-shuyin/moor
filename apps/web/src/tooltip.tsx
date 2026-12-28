import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

interface TooltipState {
	text: string;
	anchor: HTMLElement;
}

/**
 * Single global tooltip for every `[data-tip]` element. It reads only the attribute text (short button names),
 * measures the trigger and the tooltip, then positions it with `position: fixed` so it always stays inside the
 * viewport: below the trigger by default, flipped above when there is more room there, and shifted
 * horizontally near the left/right screen edges (top bar, bottom bar, both sidebars, dialogs, etc.).
 */
export function TooltipLayer() {
	const [tip, setTip] = useState<TooltipState | null>(null);
	const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
	const tipRef = useRef<HTMLDivElement>(null);
	const activeRef = useRef<HTMLElement | null>(null);

	useEffect(() => {
		const show = (el: HTMLElement) => {
			const text = el.getAttribute("data-tip");
			if (!text) return;
			if (activeRef.current === el) return;
			activeRef.current = el;
			setTip({ text, anchor: el });
		};
		const hide = () => {
			activeRef.current = null;
			setTip(null);
			setPos(null);
		};
		const findTip = (target: EventTarget | null): HTMLElement | null => {
			if (!(target instanceof Element)) return null;
			return target.closest("[data-tip]") as HTMLElement | null;
		};
		// Timestamps guard against synthetic hover/focus emitted right after touch or click.
		let suppressUntil = 0;
		let lastPointerType = "mouse";
		const suppressBriefly = (ms = 350) => {
			suppressUntil = performance.now() + ms;
		};
		const isSuppressed = () => lastPointerType !== "mouse" || performance.now() < suppressUntil;

		const onOver = (event: MouseEvent) => {
			if (isSuppressed()) return;
			const el = findTip(event.target);
			if (!el) {
				if (activeRef.current) hide();
				return;
			}
			show(el);
		};
		const onOut = (event: MouseEvent) => {
			const cur = activeRef.current;
			if (!cur) return;
			const related = event.relatedTarget as Node | null;
			if (related && cur.contains(related)) return;
			// Moving straight onto another tooltip trigger: its mouseover will show the new one.
			if (related instanceof Element && related.closest("[data-tip]")) return;
			hide();
		};
		const onFocusIn = (event: FocusEvent) => {
			const el = event.target instanceof HTMLElement ? event.target : null;
			// Only keyboard focus shows tooltips; tapping/clicking a button also focuses it.
			if (!el || isSuppressed() || !el.matches(":focus-visible")) return;
			const tipEl = findTip(el);
			if (tipEl) show(tipEl);
		};
		const onFocusOut = () => hide();
		const onPointerDown = (event: PointerEvent) => {
			lastPointerType = event.pointerType || "mouse";
			suppressBriefly();
			hide();
		};
		const onScroll = () => {
			suppressBriefly(500);
			hide();
		};
		const onResize = () => hide();
		document.addEventListener("mouseover", onOver, true);
		document.addEventListener("mouseout", onOut, true);
		document.addEventListener("focusin", onFocusIn, true);
		document.addEventListener("focusout", onFocusOut, true);
		document.addEventListener("pointerdown", onPointerDown, true);
		window.addEventListener("scroll", onScroll, true);
		window.addEventListener("resize", onResize);
		window.addEventListener("blur", onFocusOut);
		return () => {
			document.removeEventListener("mouseover", onOver, true);
			document.removeEventListener("mouseout", onOut, true);
			document.removeEventListener("focusin", onFocusIn, true);
			document.removeEventListener("focusout", onFocusOut, true);
			document.removeEventListener("pointerdown", onPointerDown, true);
			window.removeEventListener("scroll", onScroll, true);
			window.removeEventListener("resize", onResize);
			window.removeEventListener("blur", onFocusOut);
		};
	}, []);

	useLayoutEffect(() => {
		if (!tip) {
			setPos(null);
			return;
		}
		const el = tipRef.current;
		if (!el) return;
		const rect = tip.anchor.getBoundingClientRect();
		const tipW = el.offsetWidth;
		const tipH = el.offsetHeight;
		const vw = window.innerWidth;
		const vh = window.innerHeight;
		const gap = 6;
		const margin = 6;
		const spaceBelow = vh - rect.bottom - margin;
		const spaceAbove = rect.top - margin;
		const placeBelow = spaceBelow >= tipH + gap || spaceBelow >= spaceAbove;
		let top = placeBelow ? rect.bottom + gap : rect.top - tipH - gap;
		top = Math.max(margin, Math.min(vh - tipH - margin, top));
		let left = rect.left + rect.width / 2 - tipW / 2;
		left = Math.max(margin, Math.min(vw - tipW - margin, left));
		setPos({ left: Math.round(left), top: Math.round(top) });
	}, [tip]);

	if (!tip) return null;
	return createPortal(
		<div
			ref={tipRef}
			className="global-tooltip"
			role="tooltip"
			style={{ left: pos ? pos.left : -9999, top: pos ? pos.top : -9999, visibility: pos ? "visible" : "hidden" }}
		>
			{tip.text}
		</div>,
		document.body,
	);
}
