import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "../../components/Icon";

export interface ImageLightboxProps {
	src: string;
	alt?: string;
	className?: string;
}

/** Clickable thumbnail that opens a full-screen image preview (Esc / backdrop / close button). */
export function ImageLightbox({ src, alt = "图片", className = "" }: ImageLightboxProps) {
	const [open, setOpen] = useState(false);

	useEffect(() => {
		if (!open) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setOpen(false);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [open]);

	return (
		<>
			<button type="button" className={`image-thumb-btn ${className}`.trim()} data-tip="查看大图" onClick={() => setOpen(true)}>
				<img src={src} alt={alt} loading="lazy" decoding="async" draggable={false} />
			</button>
			{open &&
				createPortal(
					<div
						className="image-lightbox-backdrop"
						role="dialog"
						aria-modal="true"
						aria-label={alt}
						onMouseDown={(event) => {
							if (event.target === event.currentTarget) setOpen(false);
						}}
					>
						<img className="image-lightbox-img" src={src} alt={alt} decoding="async" />
						<button
							type="button"
							className="icon-btn sm image-lightbox-close"
							data-tip="关闭"
							aria-label="关闭"
							onClick={() => setOpen(false)}
						>
							<Icon name="x" size={14} />
						</button>
					</div>,
					document.body,
				)}
		</>
	);
}
