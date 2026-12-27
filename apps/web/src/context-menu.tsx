import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./components/Icon";

export interface ContextMenuItem {
	id: string;
	label?: string;
	icon?: string;
	danger?: boolean;
	disabled?: boolean;
	checked?: boolean;
	separator?: boolean;
	onClick?: () => void;
}

export interface ContextMenuState {
	x: number;
	y: number;
	/** Optional header label (the target being acted on). */
	title?: string;
	items: ContextMenuItem[];
}

/** Floating right-click menu, clamped to the viewport; closes on outside click / Escape / scroll / resize. */
export function ContextMenu({ state, onClose }: { state: ContextMenuState | null; onClose: () => void }) {
	const ref = useRef<HTMLDivElement>(null);
	const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

	useLayoutEffect(() => {
		if (!state) {
			setPos(null);
			return;
		}
		const el = ref.current;
		const menuW = el?.offsetWidth ?? 200;
		const menuH = el?.offsetHeight ?? 260;
		const left = Math.max(6, Math.min(state.x, window.innerWidth - menuW - 6));
		const top = Math.max(6, Math.min(state.y, window.innerHeight - menuH - 6));
		setPos({ left, top });
	}, [state]);

	useEffect(() => {
		if (!state) return;
		const onDown = (event: Event) => {
		if (!(event.target instanceof Node)) return;
			if (ref.current && ref.current.contains(event.target as Node)) return;
			onClose();
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		const onScroll = (event: Event) => {
			// Only close when the page itself or the menu itself scrolls. Chat streaming auto-scrolls
			// inner containers (messages, code blocks, diff views) and would otherwise dismiss the menu
			// as soon as the pointer moves while a turn is generating.
			if (
				event.target === document ||
				event.target === document.documentElement ||
				event.target === document.body ||
				(ref.current && event.target instanceof Node && ref.current.contains(event.target))
			) {
				onClose();
			}
		};
		const onBlur = (event: FocusEvent) => {
			// Element blur bubbles in capture phase when focus moves between rows and menu buttons;
			// only dismiss when the window itself loses focus.
			if (event.target === window || event.target === document) onClose();
		};
		document.addEventListener("mousedown", onDown, true);
		document.addEventListener("touchstart", onDown, true);
		document.addEventListener("keydown", onKey);
		window.addEventListener("blur", onBlur);
		window.addEventListener("resize", onClose);
		document.addEventListener("scroll", onScroll, { capture: true, passive: true });
		return () => {
			document.removeEventListener("mousedown", onDown, true);
		document.removeEventListener("touchstart", onDown, true);
			document.removeEventListener("keydown", onKey);
			window.removeEventListener("blur", onBlur);
			window.removeEventListener("resize", onClose);
			document.removeEventListener("scroll", onScroll, true);
		};
	}, [state, onClose]);

	if (!state) return null;
	const items = state.items.filter((item) => item.separator || !item.disabled || item.label);
	if (items.length === 0) return null;

	return createPortal(
		<div
			ref={ref}
			className="ctx-menu"
			role="menu"
			style={{ left: pos?.left ?? state.x, top: pos?.top ?? state.y, visibility: pos ? "visible" : "hidden" }}
			onContextMenu={(e) => e.preventDefault()}
		>
			{state.title && <div className="ctx-title">{state.title}</div>}
			{items.map((item) =>
				item.separator ? (
					<div key={item.id} className="ctx-sep" role="separator" />
				) : (
					<button
						key={item.id}
						type="button"
						className={`ctx-item${item.danger ? " danger" : ""}`}
						role="menuitem"
						disabled={item.disabled}
						onClick={() => {
							onClose();
							item.onClick?.();
						}}
					>
						<span className="ctx-icon">{item.icon ? <Icon name={item.icon} size={13} /> : null}</span>
						<span className="ctx-label-text">{item.label}</span>
						{item.checked && (
							<span className="ctx-check">
								<Icon name="check" size={12} />
							</span>
						)}
					</button>
				),
			)}
		</div>,
		document.body,
	);
}
