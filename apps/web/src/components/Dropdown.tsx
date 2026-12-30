import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon";
import { armClickSwallow } from "../click-swallow";

export interface DropdownProps {
	trigger: ReactNode;
	children: (close: () => void) => ReactNode;
	/** Instant tooltip text (shown via data-tip, no native title delay). */
	title?: string;
	tipAlign?: "start" | "end";
	align?: "left" | "right";
	direction?: "up" | "down";
	disabled?: boolean;
	className?: string;
	/** `icon` renders a bare icon button (no chevron) — used by the top-bar menus. */
	variant?: "chip" | "icon";
}

/**
 * Chip-style popover used in the composer, toolbars and forms.
 * The menu is portaled to <body> with fixed positioning so scroll/overflow containers (modals, lists)
 * can never clip it; the wrapper keeps the trigger's className so variant rules like
 * `.project-select .dropdown-menu` still match. It flips to the side with more room when needed.
 */
export function Dropdown({
	trigger,
	children,
	title,
	tipAlign,
	align = "left",
	direction = "up",
	disabled,
	className,
	variant = "chip",
}: DropdownProps) {
	const [open, setOpen] = useState(false);
	const ref = useRef<HTMLDivElement>(null);
	const triggerRef = useRef<HTMLButtonElement>(null);
	const menuRef = useRef<HTMLDivElement>(null);
	// width:auto from the first render so `.selector-field { width: 100% }` on the copied classes cannot stretch
	// the fixed wrapper to the viewport width while we measure the natural menu width.
	const [menuStyle, setMenuStyle] = useState<CSSProperties>({ width: "auto" });

	useEffect(() => {
		if (!open) return;
		const onDown = (event: MouseEvent | TouchEvent) => {
			const target = event.target as Node;
			if (ref.current?.contains(target) || menuRef.current?.contains(target)) return;
			// A touch that dismisses the menu must not also activate whatever sits behind it
			// (in the chat view that is the conversation itself, so an outside tap easily misfires).
			if (event.type === "touchstart") armClickSwallow();
			setOpen(false);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setOpen(false);
		};
		document.addEventListener("mousedown", onDown);
		document.addEventListener("touchstart", onDown, true);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			document.removeEventListener("touchstart", onDown, true);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);

	// Fixed-position placement relative to the trigger button (runs before paint, so no flicker).
	useLayoutEffect(() => {
		if (!open) return;
		const position = () => {
			const triggerEl = triggerRef.current;
			const menuEl = menuRef.current;
			if (!triggerEl || !menuEl) return;
			const rect = triggerEl.getBoundingClientRect();
			const vw = window.innerWidth;
			const vh = window.innerHeight;
			const gap = 6;
			const margin = 8;
			const menuRect = menuEl.getBoundingClientRect();
			const menuWidth = Math.min(menuRect.width || 260, Math.max(0, vw - margin * 2));
			const menuHeight = menuRect.height || 0;
			const spaceBelow = vh - rect.bottom - gap - margin;
			const spaceAbove = rect.top - gap - margin;
			// direction="down" means the menu opens below the trigger; flip when that side lacks room.
			let below = direction === "down";
			if (below && menuHeight > spaceBelow && spaceAbove > spaceBelow) below = false;
			else if (!below && menuHeight > spaceAbove && spaceBelow > spaceAbove) below = true;
			let left = align === "right" ? rect.right - menuWidth : rect.left;
			left = Math.min(Math.max(margin, left), Math.max(margin, vw - menuWidth - margin));
			setMenuStyle({
				left: Math.round(left),
				...(below ? { top: Math.round(rect.bottom + gap) } : { bottom: Math.round(vh - rect.top + gap) }),
				width: "auto",
			});
		};
		position();
		window.addEventListener("resize", position);
		document.addEventListener("scroll", position, true);
		return () => {
			window.removeEventListener("resize", position);
			document.removeEventListener("scroll", position, true);
		};
	}, [open, direction, align, className]);

	return (
		<div className={`dropdown ${className ?? ""}`} ref={ref}>
			<button
				ref={triggerRef}
				type="button"
				className={variant === "icon" ? `icon-btn${open ? " active" : ""}` : "chip"}
				aria-label={typeof title === "string" ? title : undefined}
				aria-expanded={open}
				disabled={disabled}
				data-tip={open ? undefined : title}
				data-tip-align={tipAlign}
				onClick={() => setOpen((o) => !o)}
			>
				{trigger}
				{variant === "icon" ? null : <Icon name="chevron-down" size={11} />}
			</button>
			{open &&
				createPortal(
					<div ref={menuRef} className={`dropdown-portal ${className ?? ""}`} style={menuStyle}>
						<div className={`dropdown-menu ${align === "right" ? "right" : ""} ${direction === "down" ? "up" : ""}`}>
							{children(() => setOpen(false))}
						</div>
					</div>,
					document.body,
				)}
		</div>
	);
}
