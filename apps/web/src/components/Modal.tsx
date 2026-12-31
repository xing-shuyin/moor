import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./Icon";
import { Slot } from "../slots";
import { useI18n } from "../i18n";

export interface ModalProps {
	title: ReactNode;
	meta?: ReactNode;
	onClose: () => void;
	children: ReactNode;
	footer?: ReactNode;
	narrow?: boolean;
	/** Large feature-dialog sizes. */
	size?: "lg" | "xl";
	flushBody?: boolean;
	headExtra?: ReactNode;
	/** Extra class on the dialog element (used by feature-specific skins such as the settings modal). */
	className?: string;
	/**
	 * Keep the dialog and everything inside it mounted (so xterm instances, sockets and component state survive)
	 * while hiding it. Escape / backdrop-clicks are ignored until it is shown again.
	 */
	hidden?: boolean;
}

let nextModalDepth = 0;

export function Modal({ title, meta, onClose, children, footer, narrow, size, flushBody, headExtra, className, hidden }: ModalProps) {
	const { t } = useI18n();
	// Track mount order so a modal opened from another modal stacks above it (--modal-depth).
	const [depth] = useState(() => nextModalDepth++);
	useEffect(() => {
		if (hidden) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape" && !event.defaultPrevented) onClose();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose, hidden]);

	// Portal to <body> so offscreen message bodies with `content-visibility: auto` (paint containment)
	// can never clip a dialog opened from inside a message.
	return createPortal(
		<div
			className="modal-backdrop"
			style={{ ...(hidden ? { display: "none" } : {}), "--modal-depth": depth } as CSSProperties}
			aria-hidden={hidden || undefined}
			onMouseDown={(e) => e.target === e.currentTarget && onClose()}
		>
			<div className={`modal ${narrow ? "narrow" : ""} ${size ?? ""} ${className ?? ""}`} role="dialog" aria-modal="true"
					aria-label={typeof title === "string" ? title : undefined}>
				<div className="modal-head">
					<span className="title">{title}</span>
					{meta && <span className="meta">{meta}</span>}
					{headExtra}
					<button type="button" className="icon-btn sm modal-close" data-tip={t("common.close")} data-tip-align="end" aria-label={t("common.close")} onClick={onClose}>
						<Icon name="x" size={13} />
					</button>
				</div>
				<Slot slot="modal.overlay" />
				<div className={`modal-body ${flushBody ? "flush" : ""}`}>{children}</div>
				{footer && <div className="modal-foot">{footer}</div>}
			</div>
		</div>,
		document.body,
	);
}
