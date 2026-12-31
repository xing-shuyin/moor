import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";

export interface ImageLightboxProps {
	src: string;
	alt?: string;
	className?: string;
}

/**
 * Full-screen zoom view for one image. Portalled to `body` so it escapes the chat scroll container
 * (and its paint containment); Esc / backdrop click / the close button dismiss it.
 */
export function LightboxOverlay({ src, alt, onClose }: { src: string; alt?: string; onClose: () => void }) {
	const { t } = useI18n();
	const resolvedAlt = alt ?? t("attachment.image");
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose]);

	return createPortal(
		<div
			className="image-lightbox-backdrop"
			role="dialog"
			aria-modal="true"
			aria-label={resolvedAlt}
			onMouseDown={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<img className="image-lightbox-img" src={src} alt={resolvedAlt} decoding="async" />
			<button type="button" className="icon-btn sm image-lightbox-close" data-tip={t("attachment.closeAria")} aria-label={t("attachment.closeAria")} onClick={onClose}>
				<Icon name="x" size={14} />
			</button>
		</div>,
		document.body,
	);
}

/** Clickable thumbnail that opens a full-screen image preview (Esc / backdrop / close button). */
export function ImageLightbox({ src, alt, className = "" }: ImageLightboxProps) {
	const { t } = useI18n();
	const resolvedAlt = alt ?? t("attachment.image");
	const [open, setOpen] = useState(false);

	return (
		<>
			<button type="button" className={`image-thumb-btn ${className}`.trim()} data-tip={t("attachment.viewLargeImage")} onClick={() => setOpen(true)}>
				<img src={src} alt={resolvedAlt} loading="lazy" decoding="async" draggable={false} />
			</button>
			{open && <LightboxOverlay src={src} alt={resolvedAlt} onClose={() => setOpen(false)} />}
		</>
	);
}
