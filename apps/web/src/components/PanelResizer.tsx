import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { useI18n } from "../i18n";

export interface PanelResizerProps {
	side: "left" | "right";
	/** Minimum / maximum width in px for the panel being resized. */
	min: number;
	max: number;
	/** Called with the clamped width while dragging. */
	onResize: (width: number) => void;
	/** Double-click resets the panel width to its default. */
	onReset: () => void;
}

/**
 * Zero-width drag handle placed between a sidebar and the main column. Dragging the inner edge of the left
 * or right sidebar resizes it live (pointer capture keeps events flowing over iframes / the terminal).
 * Double-click restores the default width.
 */
export function PanelResizer({ side, min, max, onResize, onReset }: PanelResizerProps) {
	const { t } = useI18n();
	const [dragging, setDragging] = useState(false);
	const startRef = useRef<{ x: number; width: number } | null>(null);

	const panelWidth = (selector: string): number => {
		const el = document.querySelector<HTMLElement>(selector);
		return el ? el.getBoundingClientRect().width : 0;
	};

	const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
		if (e.button !== 0) return;
		e.preventDefault();
		const width = side === "left" ? panelWidth(".left-panel") : panelWidth(".right-panel");
		startRef.current = { x: e.clientX, width };
		try {
			e.currentTarget.setPointerCapture(e.pointerId);
		} catch {
			// Pointer capture is best-effort; the overlay below still guards against iframe capture.
		}
		setDragging(true);
		document.body.classList.add("panel-resizing");
	};

	const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
		const start = startRef.current;
		if (!start) return;
		const dx = e.clientX - start.x;
		const viewport = window.innerWidth;
		const leftW = side === "left" ? 0 : panelWidth(".left-panel");
		const rightW = side === "right" ? 0 : panelWidth(".right-panel");
		const mainMin = 340;
		const availableMax = side === "left" ? viewport - rightW - mainMin : viewport - leftW - mainMin;
		const upper = Math.max(min, Math.min(max, availableMax));
		const raw = side === "left" ? start.width + dx : start.width - dx;
		const width = Math.max(min, Math.min(upper, raw));
		onResize(Math.round(width));
	};

	const endDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
		if (!startRef.current) return;
		startRef.current = null;
		setDragging(false);
		document.body.classList.remove("panel-resizing");
		try {
			e.currentTarget.releasePointerCapture(e.pointerId);
		} catch {}
	};

	return (
		<>
			<div
				className={`panel-resizer ${side}${dragging ? " dragging" : ""}`}
				role="separator"
				aria-orientation="vertical"
				aria-label={side === "left" ? t("shell.resizer.left") : t("shell.resizer.right")}
				onPointerDown={onPointerDown}
				onPointerMove={onPointerMove}
				onPointerUp={endDrag}
				onPointerCancel={endDrag}
				onDoubleClick={onReset}
			/>
			{dragging && <div className="panel-resize-overlay" />}
		</>
	);
}
