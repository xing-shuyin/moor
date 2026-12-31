import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { MessageEntryRef } from "../../quiet";
import { plainTextOfMessage } from "../../quiet";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";

const PINNED_KEY = "moor.chat.stickyLastPrompt";

export function loadStickyLastPrompt(): boolean {
	try {
		return localStorage.getItem(PINNED_KEY) !== "false";
	} catch {
		return true;
	}
}

function saveStickyLastPrompt(enabled: boolean) {
	try {
		localStorage.setItem(PINNED_KEY, enabled ? "true" : "false");
	} catch {
		// ignore storage failures
	}
}

export interface UserPromptItem {
	entry: MessageEntryRef;
	/** Index among all non-empty user prompts (0-based, chronological). */
	ordinal: number;
	text: string;
}

export function collectUserPrompts(entries: readonly MessageEntryRef[]): UserPromptItem[] {
	const out: UserPromptItem[] = [];
	for (const entry of entries) {
		if (entry.message.role !== "user") continue;
		const text = plainTextOfMessage(entry.message).replace(/\s+/g, " ").trim();
		if (!text) continue;
		out.push({ entry, ordinal: out.length, text });
	}
	return out;
}

function findPromptElement(scrollEl: HTMLElement, entryId: string): HTMLElement | null {
	const nodes = scrollEl.querySelectorAll<HTMLElement>("[data-entry-id]");
	for (const node of nodes) {
		if (node.dataset.entryId === entryId) return node;
	}
	return null;
}

/**
 * Find the user prompt heading the turn currently visible near the top of the scroll viewport.
 */
export function findActivePromptIndex(prompts: readonly UserPromptItem[], scrollEl: HTMLElement | null): number {
	if (prompts.length === 0) return -1;
	if (!scrollEl) return prompts.length - 1;
	const top = scrollEl.getBoundingClientRect().top + 80;
	let active = 0;
	for (let i = 0; i < prompts.length; i++) {
		const el = findPromptElement(scrollEl, prompts[i].entry.id);
		if (!el) continue;
		if (el.getBoundingClientRect().top <= top) active = i;
		else break;
	}
	return active;
}

export function UserPromptNav({
	entries,
	scrollRef,
	hasEarlier,
	loadingEarlier,
	onLoadEarlier,
}: {
	entries: readonly MessageEntryRef[];
	scrollRef: RefObject<HTMLDivElement | null>;
	hasEarlier?: boolean;
	loadingEarlier?: boolean;
	onLoadEarlier?: () => Promise<unknown> | void;
}) {
	const { t } = useI18n();
	const [pinned, setPinned] = useState(loadStickyLastPrompt);
	const [activeIndex, setActiveIndex] = useState(-1);
	const [listOpen, setListOpen] = useState(false);
	// Reset active prompt when switching conversations.
	const firstEntryId = entries[0]?.id;
	const prevFirstRef = useRef(firstEntryId);
	if (prevFirstRef.current !== firstEntryId) {
		prevFirstRef.current = firstEntryId;
		if (activeIndex !== -1) setActiveIndex(-1);
	}
	const rootRef = useRef<HTMLDivElement>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const highlightTimer = useRef<number | null>(null);

	const prompts = useMemo(() => collectUserPrompts(entries), [entries]);

	useEffect(() => {
		saveStickyLastPrompt(pinned);
	}, [pinned]);

	useEffect(() => {
		const scroller = scrollRef.current;
		if (!scroller) return;
		let raf = 0;
		const update = () => {
			raf = 0;
			setActiveIndex(findActivePromptIndex(prompts, scroller));
		};
		const onScroll = () => {
			if (!raf) raf = requestAnimationFrame(update);
		};
		update();
		scroller.addEventListener("scroll", onScroll, { passive: true });
		window.addEventListener("resize", onScroll);
		return () => {
			if (raf) cancelAnimationFrame(raf);
			scroller.removeEventListener("scroll", onScroll);
			window.removeEventListener("resize", onScroll);
		};
	}, [prompts, scrollRef]);

	useEffect(() => {
		if (!listOpen) return;
		const onPointerDown = (e: MouseEvent) => {
			if (rootRef.current && !rootRef.current.contains(e.target as Node)) setListOpen(false);
		};
		const onKeyDown = (e: KeyboardEvent) => {
			if (e.key === "Escape") setListOpen(false);
		};
		document.addEventListener("pointerdown", onPointerDown);
		document.addEventListener("keydown", onKeyDown);
		return () => {
			document.removeEventListener("pointerdown", onPointerDown);
			document.removeEventListener("keydown", onKeyDown);
		};
	}, [listOpen]);

	useEffect(() => {
		return () => {
			if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
		};
	}, []);

	const highlight = (entryId: string) => {
		const scroller = scrollRef.current;
		if (!scroller) return;
		const el = findPromptElement(scroller, entryId);
		if (!el) return;
		el.classList.add("msg-prompt-flash");
		if (highlightTimer.current !== null) window.clearTimeout(highlightTimer.current);
		highlightTimer.current = window.setTimeout(() => {
			el.classList.remove("msg-prompt-flash");
			highlightTimer.current = null;
		}, 1400);
	};

	const jump = (item: UserPromptItem | undefined) => {
		const scroller = scrollRef.current;
		if (!scroller || !item) return;
		const target = findPromptElement(scroller, item.entry.id);
		if (!target) return;
		const top = target.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop - 14;
		scroller.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
		highlight(item.entry.id);
		setActiveIndex(item.ordinal);
	};

	const current =
		prompts.length > 0 ? prompts[Math.min(Math.max(activeIndex, 0), prompts.length - 1)] : undefined;
	const canPrev = Boolean(current && (current.ordinal > 0 || hasEarlier));
	const canNext = Boolean(current && current.ordinal < prompts.length - 1);

	const goPrev = async () => {
		const scroller = scrollRef.current;
		if (!scroller || !current) return;
		if (current.ordinal > 0) {
			jump(prompts[current.ordinal - 1]);
			return;
		}
		if (hasEarlier && onLoadEarlier && !loadingEarlier) {
			const firstId = prompts[0]?.entry.id;
			await onLoadEarlier();
			requestAnimationFrame(() => {
				// Prefer the last rendered user message that precedes the previously earliest visible prompt.
				const nodes = Array.from(scroller.querySelectorAll<HTMLElement>(".msg-user[data-entry-id]"));
				const idx = nodes.findIndex((n) => n.dataset.entryId === firstId);
				const target = idx > 0 ? nodes[idx - 1] : nodes[0];
				const entryId = target?.dataset.entryId;
				const match = entryId ? prompts.find((p) => p.entry.id === entryId) : undefined;
				if (match) {
					jump(match);
					return;
				}
				if (target && entryId) {
					const top =
						target.getBoundingClientRect().top -
						scroller.getBoundingClientRect().top +
						scroller.scrollTop -
						14;
					scroller.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
					highlight(entryId);
				} else {
					scroller.scrollTo({ top: 0, behavior: "smooth" });
				}
			});
		}
	};

	const toggleList = () => {
		const next = !listOpen;
		setListOpen(next);
		if (next && current) {
			requestAnimationFrame(() => {
				const active = listRef.current?.querySelector<HTMLElement>(`[data-ordinal="${current.ordinal}"]`);
				active?.scrollIntoView({ block: "nearest" });
			});
		}
	};

	const listButton = (
		<div className="chat-prompt-menu-anchor">
			<button
				type="button"
				className={`chat-prompt-list-btn${listOpen ? " active" : ""}`}
				onClick={toggleList}
				title={t("chat.promptNav.expandTip")}
				aria-haspopup="listbox"
				aria-expanded={listOpen}
			>
				<Icon name="list" size={14} />
				<span className="chat-prompt-list-label">{t("chat.promptNav.labelCount", { count: prompts.length > 0 ? ` ${prompts.length}` : "" })}</span>
				<Icon name="chevron-down" size={11} />
			</button>
			{listOpen && (
				<div className="chat-prompt-menu" role="listbox" aria-label={t("chat.promptNav.aria")} ref={listRef}>
					<div className="chat-prompt-menu-head">
						<span>{t("chat.promptNav.headerCount", { count: prompts.length > 0 ? t("chat.promptNav.countSuffix", { count: prompts.length }) : "" })}</span>
						<label className="chat-prompt-pin-toggle">
							<input type="checkbox" checked={pinned} onChange={(e) => setPinned(e.target.checked)} />
							{t("chat.promptNav.stickyToggle")}
						</label>
					</div>
					{prompts.length === 0 ? (
						<div className="chat-prompt-empty">{t("chat.promptNav.empty")}</div>
					) : (
						[...prompts].reverse().map((item) => (
							<button
								key={item.entry.id}
								type="button"
								role="option"
								aria-selected={item.ordinal === current?.ordinal}
								data-ordinal={item.ordinal}
								className={`chat-prompt-menu-item${item.ordinal === current?.ordinal ? " active" : ""}`}
								onClick={() => {
									jump(item);
									setListOpen(false);
								}}
								title={item.text}
							>
								<span className="chat-prompt-menu-idx">#{item.ordinal + 1}</span>
								<span className="chat-prompt-menu-text">{item.text}</span>
							</button>
						))
					)}
				</div>
			)}
		</div>
	);

	if (!pinned) {
		return (
			<div className="chat-prompt-float" ref={rootRef}>
				{listButton}
			</div>
		);
	}

	return (
		<div className="chat-sticky-prompt" ref={rootRef} role="region" aria-label={t("chat.promptNav.currentAria")}>
			<div className="chat-sticky-prompt-main">
				<button
					type="button"
					className="chat-prompt-step"
					onClick={() => void goPrev()}
					disabled={!canPrev || Boolean(loadingEarlier)}
					title={current?.ordinal === 0 && hasEarlier ? t("chat.promptNav.prevLoadTitle") : t("chat.promptNav.prevTitle")}
					aria-label={t("chat.promptNav.prevTitle")}
				>
					<Icon name="chevron-up" size={14} />
				</button>
				{current ? (
					<button
						type="button"
						className="chat-sticky-prompt-body"
						onClick={() => jump(current)}
						title={t("chat.promptNav.jumpTip", { text: current.text })}
					>
						<span className="chat-sticky-prompt-badge">#{current.ordinal + 1}</span>
						<span className="chat-sticky-prompt-text">{current.text}</span>
					</button>
				) : (
					<div className="chat-sticky-prompt-body placeholder">
						<span className="chat-sticky-prompt-text">{t("chat.promptNav.none")}</span>
					</div>
				)}
				<button
					type="button"
					className="chat-prompt-step"
					onClick={() => jump(prompts[(current?.ordinal ?? -1) + 1])}
					disabled={!canNext}
					title={t("chat.promptNav.nextTitle")}
					aria-label={t("chat.promptNav.nextTitle")}
				>
					<Icon name="chevron-down" size={14} />
				</button>
			</div>
			{listButton}
		</div>
	);
}
