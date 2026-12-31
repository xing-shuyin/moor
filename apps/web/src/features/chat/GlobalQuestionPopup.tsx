import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ConversationSummary, InteractionRespondInput, InteractionView, QuestionPopupMode } from "@app/protocol";
import { api, errorText } from "../../api";
import { socket } from "../../ws";
import { Modal } from "../../components/Modal";
import { Icon } from "../../components/Icon";
import { notifyEvent } from "../../notify";
import { playSoundEvent } from "../../sound";
import { ApprovalCard, QuestionCard } from "./QuestionCard";
import { isLocalInteractionAnswer, markLocalInteractionAnswer, resolvedElsewhereNotice } from "./interaction-origin";
import { useI18n } from "../../i18n";

export interface GlobalQuestionPopupProps {
	/** `global` = pop pending questions/approvals from other conversations as a modal in this window. */
	mode: QuestionPopupMode;
	/**
	 * Conversation whose inline card is currently on screen (in `ChatView` above the composer), or `null` when no
	 * conversation is being shown (subagent / ACP / auto views) — those interactions belong to the popup instead.
	 */
	inlineConversationId: string | null;
	/**
	 * Conversation `ChatView` is bound to, visible or not. `ChatView` owns the sound / system notification and the
	 * "answered elsewhere" toast for its own conversation, so the popup stays silent for it and only covers the rest.
	 */
	chatConversationId?: string | null;
	/** Sidebar conversation summaries; used to label the source conversation of a pending interaction. */
	conversations: readonly ConversationSummary[];
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	/** Jump to the conversation that owns the interaction. */
	onJump: (conversationId: string) => void;
}

interface PendingState {
	/** Every pending interaction known to this window, oldest first. */
	items: InteractionView[];
	/** Interaction ids whose popup the user closed (still pending — answerable from the conversation or the chip). */
	dismissed: ReadonlySet<string>;
}

const EMPTY_STATE: PendingState = { items: [], dismissed: new Set() };

function upsert(items: readonly InteractionView[], view: InteractionView): InteractionView[] {
	const rest = items.filter((item) => item.id !== view.id);
	return [...rest, view].sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * Global popup host for pending `question` / approval interactions (Settings → 声音与通知 → 问卷弹窗).
 *
 * `interaction` events are broadcast to every client, so a question raised in a background conversation becomes
 * visible here. The popup shows where the question came from (conversation name + jump button), can be answered
 * without leaving the current view, vanishes as soon as any device answers it, and stays in sync through
 * `GET /api/interactions/pending` after a reload / reconnect. The active conversation keeps its inline card, so
 * the same question is never shown twice at once.
 */
export function GlobalQuestionPopup({ mode, inlineConversationId, chatConversationId, conversations, notify, onJump }: GlobalQuestionPopupProps) {

	const { t, locale } = useI18n();
	const [state, setState] = useState<PendingState>(EMPTY_STATE);
	const [titles, setTitles] = useState<Record<string, string>>({});
	const [busyId, setBusyId] = useState<string | null>(null);

	// Latest props for the long-lived socket handler (re-subscribing on every change would drop events).
	const modeRef = useRef(mode);
	modeRef.current = mode;
	const inlineRef = useRef(inlineConversationId);
	inlineRef.current = inlineConversationId;
	const chatRef = useRef(chatConversationId ?? null);
	chatRef.current = chatConversationId ?? null;
	const notifyRef = useRef(notify);
	notifyRef.current = notify;
	/** Interactions this window already announced (sound + system notification), so replayed events stay quiet. */
	const announcedRef = useRef<Set<string>>(new Set());
	/** Bumped on every interaction event, so a snapshot fetched mid-flight (and therefore stale) is refetched. */
	const eventSeqRef = useRef(0);

	const refresh = useCallback(async () => {
		for (let attempt = 0; attempt < 3; attempt++) {
			const seq = eventSeqRef.current;
			let list: InteractionView[];
			try {
				list = await api.get<InteractionView[]>("/api/interactions/pending");
			} catch {
				return; // Non-critical: the next interaction event or reconnect will retry.
			}
			// An event landed while the request was in flight: this snapshot may predate it, so ask again.
			if (eventSeqRef.current !== seq) continue;
			const items = Array.isArray(list) ? [...list].sort((a, b) => a.createdAt - b.createdAt) : [];
			setState((prev) => {
				// Drop dismissals for interactions that are gone (answered / cancelled) so ids do not pile up.
				const live = new Set(items.map((item) => item.id));
				const dismissed = new Set([...prev.dismissed].filter((id) => live.has(id)));
				return { items, dismissed };
			});
			return;
		}
	}, []);

	// Catch up on mount and after every WebSocket (re)connect — onStatus fires immediately with the current state.
	useEffect(() => {
		const off = socket.onStatus((connected) => {
			if (connected) void refresh();
		});
		return off;
	}, [refresh]);

	useEffect(() => {
		return socket.onEvent((event) => {
			if (event.channel !== "interaction") return;
			eventSeqRef.current += 1;
			const view = event.interaction;
			if (view.status === "pending") {
				setState((prev) => ({ ...prev, items: upsert(prev.items, view) }));
				const willPopup = modeRef.current === "global" && view.conversationId !== inlineRef.current;
				// ChatView already plays the sound for its own conversation, even while hidden behind another view.
				const muted = view.conversationId === chatRef.current;
				if (!willPopup || muted || announcedRef.current.has(view.id)) return;
				announcedRef.current.add(view.id);
				const eventId = view.kind === "approval" ? "approval" : "question";
				playSoundEvent(eventId);
				void notifyEvent(eventId);
				return;
			}
			setState((prev) => ({ ...prev, items: prev.items.filter((item) => item.id !== view.id) }));
			// Another device (or an aborted turn / server shutdown) settled it while we were looking at the popup.
			// ChatView toasts the same thing for its own conversation, so stay quiet there.
			if (!isLocalInteractionAnswer(view.id) && view.conversationId !== chatRef.current) {
				notifyRef.current(resolvedElsewhereNotice(view), "info");
			}
		});
	}, []);

	/** Pending interactions with no inline card on screen — popup candidates. */
	const popupCandidates = useMemo(
		() => state.items.filter((item) => item.conversationId !== inlineConversationId),
		[state.items, inlineConversationId],
	);
	const open = popupCandidates.find((item) => !state.dismissed.has(item.id)) ?? null;
	const hiddenCount = popupCandidates.length - (open ? 1 : 0);
	const current = mode === "global" ? open : null;

	const currentConversationId = current?.conversationId ?? null;
	const sourceTitle =
		(currentConversationId
			? (conversations.find((c) => c.id === currentConversationId)?.title ?? titles[currentConversationId])
			: undefined) ?? "";

	// The source conversation may live outside the loaded sidebar pages (archived / deep history): fetch its title.
	useEffect(() => {
		if (!currentConversationId || sourceTitle) return;
		let cancelled = false;
		void api
			.get<ConversationSummary>(`/api/conversations/${encodeURIComponent(currentConversationId)}`)
			.then((meta) => {
				if (cancelled || !meta?.title) return;
				setTitles((prev) => ({ ...prev, [currentConversationId]: meta.title }));
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [currentConversationId, sourceTitle]);

	const dismiss = useCallback((id: string) => {
		setState((prev) => ({ ...prev, dismissed: new Set([...prev.dismissed, id]) }));
	}, []);

	const respond = useCallback(
		async (interaction: InteractionView, input: InteractionRespondInput) => {
			if (busyId) return;
			// Mark before posting: the server publishes the resolved view while handling the POST.
			markLocalInteractionAnswer(interaction.id);
			setBusyId(interaction.id);
			try {
				await api.post(`/api/interactions/${interaction.id}/respond`, input);
				setState((prev) => ({ ...prev, items: prev.items.filter((item) => item.id !== interaction.id) }));
			} catch (err) {
				notify(t("chat.qpopup.submitFailed", { detail: errorText(err) }), "error");
				// Could be a 404 (another device answered first): re-read the truth from the server.
				void refresh();
			} finally {
				setBusyId(null);
			}
		},
		[busyId, notify, refresh, locale],
	);

	if (!current) {
		// Earlier popups were closed: keep a way back instead of losing them silently.
		if (mode !== "global" || hiddenCount <= 0) return null;
		return (
			<button
				type="button"
				className="q-global-chip"
				aria-label={t("chat.qpopup.hiddenChipAria", { count: hiddenCount })}
				onClick={() => setState((prev) => ({ ...prev, dismissed: new Set() }))}
			>
				<Icon name="help" size={12} />
				<span>{t("chat.qpopup.hiddenChipText", { count: hiddenCount })}</span>
			</button>
		);
	}

	const submitting = busyId === current.id;
	return (
		<Modal
			title={current.kind === "approval" ? t("chat.qpopup.approvalTitle") : t("chat.qpopup.questionTitle")}
			meta={sourceTitle ? <span className="q-global-meta" data-tip={sourceTitle}>{sourceTitle}</span> : undefined}
			narrow
			onClose={() => dismiss(current.id)}
		>
			<div className="q-global-body">
				<div className="q-global-source">
					<Icon name="chat" size={12} />
					<span className="q-global-source-label">{t("chat.qpopup.fromConversation")}</span>
					<span className="q-global-source-title" data-tip={sourceTitle || undefined}>
						{sourceTitle || t("chat.qpopup.loadingTitle")}
					</span>
					<button
						type="button"
						className="btn sm q-global-jump"
						onClick={() => {
							dismiss(current.id);
							onJump(current.conversationId);
						}}
					>
						<Icon name="arrow-right" size={11} /> {t("chat.qpopup.goToConversation")}
					</button>
				</div>
				{current.kind === "approval" ? (
					<ApprovalCard
						interaction={current}
						submitting={submitting}
						onDecide={(approve) => void respond(current, { approve })}
					/>
				) : (
					<QuestionCard
						embedded
						interaction={current}
						submitting={submitting}
						onSubmit={(answers) => void respond(current, { answers })}
						onSkip={() => void respond(current, { cancel: true })}
					/>
				)}
				<div className="q-global-hint hint">
					{t("chat.qpopup.hint")}
				</div>
			</div>
		</Modal>
	);
}
