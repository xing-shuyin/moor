import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../../components/Icon";

export interface ImageLightboxProps {
	src: string;
	alt?: string;
	className?: string;
}

/**
 * Full-screen zoom view for one image. Portalled to `body` so it escapes the chat scroll container
 * (and its paint containment); Esc / backdrop click / the close button dismiss it.
 */
export function LightboxOverlay({ src, alt = "图片", onClose }: { src: string; alt?: string; onClose: () => void }) {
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
			aria-label={alt}
			onMouseDown={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			<img className="image-lightbox-img" src={src} alt={alt} decoding="async" />
			<button type="button" className="icon-btn sm image-lightbox-close" data-tip="关闭" aria-label="关闭" onClick={onClose}>
				<Icon name="x" size={14} />
			</button>
		</div>,
		document.body,
	);
}

/** Clickable thumbnail that opens a full-screen image preview (Esc / backdrop / close button). */
export function ImageLightbox({ src, alt = "图片", className = "" }: ImageLightboxProps) {
	const [open, setOpen] = useState(false);

	return (
		<>
			<button type="button" className={`image-thumb-btn ${className}`.trim()} data-tip="查看大图" onClick={() => setOpen(true)}>
				<img src={src} alt={alt} loading="lazy" decoding="async" draggable={false} />
			</button>
			{open && <LightboxOverlay src={src} alt={alt} onClose={() => setOpen(false)} />}
		</>
	);
}
