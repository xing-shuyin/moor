import { useEffect, useRef, useState } from "react";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";

/** How far (px) around the pill counts as "near the scroll-to-bottom button" for hover reveal. */
const REVEAL_MARGIN = 16;

export interface ScrollJumpButtonProps {
	onJump: () => void;
	/** Composer = floating above the composer dock; thinking = pinned inside the live thinking scroll box. */
	variant?: "composer" | "thinking";
}

/**
 * Floating "back to bottom" pill anchored just above the composer dock (task strip / question card /
 * input box). Hidden by default; it only appears when the pointer is near its anchor area (or when
 * keyboard-focused), and overlays the transcript edge without reserving layout space.
 */
export function ScrollJumpButton({ onJump, variant = "composer" }: ScrollJumpButtonProps) {
	const { t } = useI18n();
	const revealRef = useRef<HTMLDivElement>(null);
	const [near, setNear] = useState(false);
	const thinking = variant === "thinking";

	useEffect(() => {
		const update = (event: PointerEvent) => {
			const node = revealRef.current;
			if (!node) return;
			const rect = node.getBoundingClientRect();
			const inside =
				event.clientX >= rect.left - REVEAL_MARGIN &&
				event.clientX <= rect.right + REVEAL_MARGIN &&
				event.clientY >= rect.top - REVEAL_MARGIN &&
				event.clientY <= rect.bottom + REVEAL_MARGIN;
			setNear((prev) => (prev === inside ? prev : inside));
		};
		const hide = () => setNear(false);
		window.addEventListener("pointermove", update, { passive: true });
		document.documentElement.addEventListener("pointerleave", hide);
		window.addEventListener("blur", hide);
		return () => {
			window.removeEventListener("pointermove", update);
			document.documentElement.removeEventListener("pointerleave", hide);
			window.removeEventListener("blur", hide);
		};
	}, []);

	return (
		<div
			ref={revealRef}
			className={`chat-jump-reveal${thinking ? " live-tail-reveal" : ""}${near ? " show" : ""}`}
		>
			<button
				type="button"
				className={`chat-jump-btn${thinking ? " live-tail-jump" : ""}`}
				data-tip={t("chat.scrollToBottom")}
				aria-label={t("chat.scrollToBottom")}
				onClick={() => {
					setNear(false);
					onJump();
				}}
			>
				<Icon name="arrow-down" size={thinking ? 11 : 12} /> {t("chat.scrollToBottom")}
			</button>
		</div>
	);
}
