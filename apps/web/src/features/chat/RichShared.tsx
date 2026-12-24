import { useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { Icon } from "../../components/Icon";
import { copyText } from "../../clipboard";
import type { ThemeId } from "../../theme";

/**
 * Defer expensive rich previews (mermaid render, echarts init, sandboxed iframes) until the block is near
 * the viewport. Once activated it stays mounted so scrolling back doesn't reload / re-render it.
 */
export function useNearViewport<T extends HTMLElement>(rootMargin = "600px 0px"): [RefObject<T | null>, boolean] {
	const ref = useRef<T>(null);
	const [near, setNear] = useState(() => typeof IntersectionObserver === "undefined");
	useEffect(() => {
		if (near) return;
		const el = ref.current;
		if (!el) return;
		if (typeof IntersectionObserver === "undefined") {
			setNear(true);
			return;
		}
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) {
					setNear(true);
					observer.disconnect();
				}
			},
			{ rootMargin },
		);
		observer.observe(el);
		return () => observer.disconnect();
	}, [near, rootMargin]);
	return [ref, near];
}

/* ------------------------------------------------------------------ theme palette */

export interface RichPalette {
	readonly dark: boolean;
	readonly text: string;
	readonly strong: string;
	readonly dim: string;
	readonly faint: string;
	readonly bg: string;
	readonly elev: string;
	readonly elev2: string;
	readonly accent: string;
	readonly accentSoft: string;
	readonly border: string;
	readonly borderSoft: string;
	readonly red: string;
	readonly amber: string;
	readonly blue: string;
	readonly green: string;
	readonly purple: string;
	readonly codeBg: string;
	readonly shadowColor: string;
	readonly sans: string;
	readonly mono: string;
}

/** Read the live CSS design tokens from `:root` so sandboxed previews and charts match the active theme. */
export function readPalette(theme: ThemeId): RichPalette {
	const dark = theme === "silk-dark";
	const cs = typeof document !== "undefined" ? getComputedStyle(document.documentElement) : null;
	const read = (name: string, fallback: string) => {
		const value = cs?.getPropertyValue(name).trim();
		return value ? value.replace(/\s+/g, " ") : fallback;
	};
	return {
		dark,
		text: read("--text", dark ? "#f3f4f6" : "#111827"),
		strong: read("--md-strong", dark ? "#ffffff" : "#0b1220"),
		dim: read("--text-dim", dark ? "#b6bdc8" : "#3f4a5a"),
		faint: read("--text-faint", dark ? "#9ba3b0" : "#5c6878"),
		bg: read("--bg", dark ? "#15171c" : "#fafafa"),
		elev: read("--bg-elev", dark ? "#1d2027" : "#ffffff"),
		elev2: read("--bg-elev2", dark ? "#242830" : "#f4f4f5"),
		accent: read("--accent", dark ? "#34d399" : "#059669"),
		accentSoft: read("--accent-soft", dark ? "rgba(52,211,153,0.14)" : "rgba(5,150,105,0.1)"),
		border: read("--border", dark ? "rgba(255,255,255,0.08)" : "rgba(17,24,39,0.08)"),
		borderSoft: read("--border-soft", dark ? "rgba(255,255,255,0.045)" : "rgba(17,24,39,0.045)"),
		red: read("--red", dark ? "#f87171" : "#dc2626"),
		amber: read("--amber", dark ? "#fbbf24" : "#b45309"),
		blue: read("--blue", dark ? "#60a5fa" : "#1d4ed8"),
		green: read("--green", dark ? "#34d399" : "#047857"),
		purple: read("--plugin-purple", dark ? "#c084fc" : "#6d28d9"),
		codeBg: read("--code-bg", dark ? "#101216" : "#f1f2f4"),
		shadowColor: read("--shadow-color", dark ? "rgba(0,0,0,0.5)" : "rgba(15,23,42,0.18)"),
		sans: read("--sans", 'system-ui, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif'),
		mono: read("--mono", 'ui-monospace, "SF Mono", Consolas, monospace'),
	};
}

/* ------------------------------------------------------------------ shared UI bits */

export function useCopy(source: string) {
	const [copied, setCopied] = useState(false);
	const timerRef = useRef(0);
	useEffect(() => () => window.clearTimeout(timerRef.current), []);
	const copy = async () => {
		if (!(await copyText(source))) return;
		setCopied(true);
		window.clearTimeout(timerRef.current);
		timerRef.current = window.setTimeout(() => setCopied(false), 1500);
	};
	return { copied, copy };
}

export function RichHeader({ icon, title, tag, children }: { icon: string; title: string; tag?: string; children?: ReactNode }) {
	return (
		<div className="md-rich-head">
			<span className="md-rich-title">
				<Icon name={icon} size={13} />
				<span>{title}</span>
				{tag && <span className="md-rich-tag">{tag}</span>}
			</span>
			<span className="md-rich-actions">{children}</span>
		</div>
	);
}

export function ViewTabs({
	value,
	onChange,
	first,
	second,
}: {
	value: "preview" | "source";
	onChange: (next: "preview" | "source") => void;
	first: string;
	second: string;
}) {
	return (
		<span className="md-rich-tabs" role="tablist">
			<button
				type="button"
				role="tab"
				aria-selected={value === "preview"}
				className={`md-rich-tab${value === "preview" ? " active" : ""}`}
				onClick={() => onChange("preview")}
			>
				{first}
			</button>
			<button
				type="button"
				role="tab"
				aria-selected={value === "source"}
				className={`md-rich-tab${value === "source" ? " active" : ""}`}
				onClick={() => onChange("source")}
			>
				{second}
			</button>
		</span>
	);
}
