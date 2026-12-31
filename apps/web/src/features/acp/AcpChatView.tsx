import { tDynamic } from "./../../i18n";
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import type { AcpTurnsPage } from "@app/protocol";
import {
	ACP_AGENTS_URL,
	ACP_CHANGED_EVENT,
	acpAgentMagpieUrl,
	acpChatApprovalUrl,
	acpChatCancelUrl,
	acpChatConfigUrl,
	acpChatDetailUrl,
	acpChatMagpieModelUrl,
	acpChatTurnsUrl,
	acpErrorText,
	getAcpJson,
	isAcpAbortError,
	notifyAcpChanged,
	postAcpJson,
} from "./acp-client";
import { formatDateTime, formatDuration, normalizePlan, statusLabel, statusTone, usageSummary } from "./acp-format";
import { renderAcpMarkdown } from "./acp-markdown";
import { playSoundEvent } from "../../sound";
import { notifyEvent } from "../../notify";
import { PlanSection, ToolCallCard } from "./AcpTaskDetailPane";
import type {
	AcpAgentListResponse,
	AcpAgentOption,
	AcpChatApproval,
	AcpChatDetailResponse,
	AcpChatTurn,
	AcpMagpieAgentResponse,
} from "./types";
import { AcpIcon, AgentBadge, Fold, StatusPill } from "./acp-ui";
import { AcpModelSelect } from "./AcpModelSelect";
import { useI18n } from "../../i18n";
import "./acp-viewer.css";

const ACTIVE_POLL_MS = 650;
const IDLE_POLL_MS = 2200;
const RETRY_POLL_MS = 2500;

export interface AcpChatViewProps {
	/** Existing independent ACP chat id, or null for a blank new ACP chat. */
	chatId: string | null;
	/** Engine profile chosen from the "新建对话" split menu when chatId is null (chat is created on first send). */
	newAgent?: string;
	/** Working directory used when the new chat is created (normally the active workspace path). */
	defaultCwd?: string;
	/** Host project (workspace) id for the new chat so it appears inside that project group. */
	workspaceId?: string;
	/** Called when the pre-created chat session is ready (switches the main column to that chat). */
	onOpenChat: (chatId: string, replace?: boolean) => void;
	onBack: () => void;
}

const TURN_PAGE_LIMIT = 20;

/**
 * Multi-turn ACP chat component rendered in the main column for `Conversation.kind === "acp"` (or a blank new draft).
 * Turns are loaded by keyset pages from `/api/acp/chats/:id/turns`; polling only refreshes the latest page
 * and merges it into already-loaded earlier pages.
 */
export function AcpChatView({ chatId, newAgent, defaultCwd, workspaceId, onOpenChat, onBack }: AcpChatViewProps) {
	if (chatId === null) {
		return <AcpNewChat key={`new:${newAgent ?? ""}`} agentId={newAgent ?? ""} defaultCwd={defaultCwd} workspaceId={workspaceId} onCreated={onOpenChat} onBack={onBack} />;
	}
	return <AcpChatSession key={chatId} chatId={chatId} initialDraft={initialChatDrafts.get(chatId)} onBack={onBack} />;
}

/** Drafts typed before pre-created session handoff completed, keyed by new chat id. */
const initialChatDrafts = new Map<string, string>();

// ---------------------------------------------------------------------------
// Shared main-column top bar

function ChatMainBar({
	title,
	subtitle,
	icon = "chat",
	live,
	onRefresh,
	refreshing,
	onBack,
}: {
	title: string;
	subtitle: string;
	icon?: "chat" | "spark";
	live?: { text: string; active: boolean } | null;
	onRefresh?: () => void;
	refreshing?: boolean;
	onBack: () => void;
}) {
	const { t } = useI18n();
	return (
		<header className="acpv-main-bar">
			<div className="acpv-main-heading">
				<span className="acpv-main-mark" aria-hidden="true">
					<AcpIcon name={icon} size={15} />
				</span>
				<span className="acpv-main-label">{title}</span>
				<span className="acpv-main-sub">{subtitle}</span>
				{live && (
					<span className={`acpv-main-live${live.active ? " is-active" : ""}`} aria-live="polite">
						<span className="acpv-status-dot" />
						{live.text}
					</span>
				)}
			</div>
			<div className="acpv-main-actions">
				{onRefresh && (
					<button type="button" className="acpv-btn" onClick={onRefresh} disabled={refreshing} title={t("acp.chat.refreshTitle")}>
						<AcpIcon name="refresh" size={14} className={refreshing ? "acpv-spin" : undefined} />
						<span>{t("acp.common.refresh")}</span>
					</button>
				)}
				<button type="button" className="acpv-btn acpv-btn-back" onClick={onBack} title={t("acp.newChat.normalTitle")}>
					<AcpIcon name="chevron" size={13} className="acpv-back-chev" />
					<span>{t("acp.common.backToChat")}</span>
				</button>
			</div>
		</header>
	);
}

function ChatLoadingPane({ label }: { label: string }) {
	return (
		<div className="acpv-empty-pane">
			<AcpIcon name="refresh" size={22} className="acpv-spin" />
			<div className="acpv-empty-title">{label}</div>
		</div>
	);
}

function ChatErrorPane({ title, message, onRetry, onBack }: { title: string; message: string; onRetry: () => void; onBack: () => void }) {
	const { t } = useI18n();
	return (
		<div className="acpv-empty-pane">
			<span className="acpv-empty-ico is-error">
				<AcpIcon name="alert" size={22} />
			</span>
			<div className="acpv-empty-title">{title}</div>
			<div className="acpv-empty-desc">{message}</div>
			<div className="acpv-empty-actions">
				<button type="button" className="acpv-btn" onClick={onRetry}>
					<AcpIcon name="refresh" size={14} />
					<span>{t("acp.common.retry")}</span>
				</button>
				<button type="button" className="acpv-btn" onClick={onBack}>
					<AcpIcon name="chevron" size={13} className="acpv-back-chev" />
					<span>{t("acp.common.backToChat")}</span>
				</button>
			</div>
		</div>
	);
}

function policyLabel(policy: AcpAgentOption["permissionPolicy"], t: (key: string) => string): { text: string; tone: "amber" | "green" | "red" | "gray" } {
	if (policy === "allow") return { text: t("acp.chat.policyAllow"), tone: "green" };
	if (policy === "deny") return { text: t("acp.chat.policyDeny"), tone: "red" };
	if (policy === "ask") return { text: t("acp.chat.policyAsk"), tone: "amber" };
	return { text: t("acp.chat.policyConfig"), tone: "gray" };
}

// ---------------------------------------------------------------------------
// Chat composer (shared visual language for draft + session, own implementation)

interface ChatComposerProps {
	value: string;
	onChange: (value: string) => void;
	onKeyDown: (event: ReactKeyboardEvent<HTMLTextAreaElement>) => void;
	placeholder: string;
	sending?: boolean;
	busy?: boolean;
	cancelling?: boolean;
	disabled?: boolean;
	onSend: () => void;
	onStop?: () => void;
	left: ReactNode;
}

function ChatComposer({
	value,
	onChange,
	onKeyDown,
	placeholder,
	sending = false,
	busy = false,
	cancelling = false,
	disabled = false,
	onSend,
	onStop,
	left,
}: ChatComposerProps) {
	const { t } = useI18n();
	const inputRef = useRef<HTMLTextAreaElement | null>(null);

	useEffect(() => {
		const el = inputRef.current;
		if (!el) return;
		el.style.height = "auto";
		el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
	}, [value]);

	useEffect(() => {
		inputRef.current?.focus({ preventScroll: true });
	}, []);

	return (
		<div className="acpv-chat-composer-wrap">
			<div className={`acpv-chat-composer${busy ? " is-busy" : ""}`}>
				<textarea
					ref={inputRef}
					className="acpv-chat-composer-input"
					value={value}
					onChange={(event) => onChange(event.target.value)}
					onKeyDown={onKeyDown}
					placeholder={placeholder}
					rows={1}
					disabled={disabled || sending}
					aria-label={t("acp.chat.composerAria")}
				/>
				<div className="acpv-chat-composer-tools">
					<div className="acpv-chat-composer-left">{left}</div>
					<div className="acpv-chat-composer-right">
						{busy && onStop ? (
							<button
								type="button"
								className="acpv-chat-send is-stop"
								onClick={onStop}
								disabled={cancelling}
								title={t("acp.chat.stopTurn")}
								aria-label={t("acp.chat.stopTurn")}
							>
								<AcpIcon name={cancelling ? "refresh" : "stop"} size={14} className={cancelling ? "acpv-spin" : undefined} />
							</button>
						) : (
							<button
								type="button"
								className="acpv-chat-send"
								onClick={onSend}
								disabled={disabled || sending || !value.trim()}
								title={sending ? t("acp.chat.sending") : t("acp.chat.send")}
								aria-label={t("acp.chat.send")}
							>
								<AcpIcon name={sending ? "refresh" : "send"} size={15} className={sending ? "acpv-spin" : undefined} />
							</button>
						)}
					</div>
				</div>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// New-chat draft: a pure blank conversation (no form), created on first send

function AcpNewChat({
	agentId,
	defaultCwd,
	workspaceId,
	onCreated,
	onBack,
}: {
	agentId: string;
	defaultCwd?: string;
	workspaceId?: string;
	onCreated: (chatId: string, replace?: boolean) => void;
	onBack: () => void;
}) {
	const { t } = useI18n();
	const [agents, setAgents] = useState<AcpAgentOption[] | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [retryTick, setRetryTick] = useState(0);
	const [prompt, setPrompt] = useState("");
	const [submitting, setSubmitting] = useState(false);
	const [submitError, setSubmitError] = useState<string | null>(null);
	const promptRef = useRef(prompt);
	promptRef.current = prompt;
	useEffect(() => {
		let cancelled = false;
		const controller = new AbortController();
		setError(null);
		getAcpJson<AcpAgentListResponse>(ACP_AGENTS_URL, controller.signal)
			.then((data) => {
				if (cancelled) return;
				setAgents(Array.isArray(data.agents) ? data.agents : []);
			})
			.catch((err) => {
				if (cancelled || isAcpAbortError(err)) return;
				setError(acpErrorText(err));
			});
		return () => {
			cancelled = true;
			controller.abort();
		};
	}, [retryTick]);

	const selected = useMemo(() => agents?.find((agent) => agent.id === agentId) ?? null, [agents, agentId]);
	const prewarmRequestedRef = useRef<string | null>(null);
	useEffect(() => {
		if (!selected || error || prewarmRequestedRef.current === selected.id) return;
		prewarmRequestedRef.current = selected.id;
		let active = true;
		setSubmitting(true);
		setSubmitError(null);
		(async () => {
			try {
				const created = await postAcpJson<AcpChatDetailResponse>("/api/acp/chats", {
					agent: selected.id,
					...(defaultCwd?.trim() ? { cwd: defaultCwd.trim() } : {}),
					...(workspaceId?.trim() ? { workspaceId: workspaceId.trim() } : {}),
				});
				const ready = await postAcpJson<AcpChatDetailResponse>(
					`/api/acp/chats/${encodeURIComponent(created.chat.id)}/prepare`,
				);
				if (!active) return;
				if (promptRef.current.trim()) initialChatDrafts.set(ready.chat.id, promptRef.current);
				notifyAcpChanged();
				onCreated(ready.chat.id, true);
			} catch (err) {
				if (!active) return;
				setSubmitError(acpErrorText(err));
				setSubmitting(false);
				prewarmRequestedRef.current = null;
			}
		})();
		return () => {
			active = false;
		};
	}, [selected, error, defaultCwd, workspaceId, onCreated]);

	const policy = policyLabel(selected?.permissionPolicy, (k: string) => tDynamic(k));
	const loading = agents === null && !error;
	const missing = agents !== null && !selected;

	const onKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
		event.preventDefault();
	};

	const agentName = selected?.name || selected?.id || agentId;

	return (
		<div className="acpv-main acpv-root" role="region" aria-label={selected ? t("acp.chat.newWithAgentAria", { agentName }) : t("acp.newChat.title")}>
			<ChatMainBar
				title={t("acp.common.standaloneTitle")}
				subtitle={selected ? t("acp.chat.directAgentPersistent", { agentName }) : t("acp.chat.directAgent")}
				live={submitting ? { active: true, text: t("acp.chat.creating") } : null}
				onBack={onBack}
			/>

			<div className="acpv-chat-body">
				<div className="acpv-chat-scroll acpv-chat-scroll-empty">
					<div className="acpv-chat-welcome">
						<span className="acpv-chat-welcome-ico" aria-hidden="true">
							<AcpIcon name="chat" size={34} />
						</span>
						{loading ? (
							<>
								<h2>{t("acp.chat.preparingTitle")}</h2>
								<p>{t("acp.chat.preparingDesc")}</p>
							</>
						) : error ? (
							<>
								<h2>{t("acp.chat.cannotReadAgent")}</h2>
								<p>{error}</p>
								<button type="button" className="acpv-btn" onClick={() => setRetryTick((value) => value + 1)}>
									<AcpIcon name="refresh" size={14} />
									<span>{t("acp.common.retry")}</span>
								</button>
							</>
						) : missing ? (
							<>
								<h2>{t("acp.chat.agentNotFound", { namePart: agentId ? t("acp.chat.agentNamePart", { agentId }) : "" })}</h2>
								<p>{t("acp.chat.agentRemovedHint")}</p>
								<button type="button" className="acpv-btn" onClick={onBack}>
									<AcpIcon name="chevron" size={13} className="acpv-back-chev" />
									<span>{t("acp.common.backToChat")}</span>
								</button>
							</>
						) : selected ? (
							<>
								<div className="acpv-chat-welcome-badges">
									<AgentBadge agent={selected.id} />
									<span className={`acpv-pill acpv-tone-${policy.tone}`}>{policy.text}</span>
								</div>
								<h2>{t("acp.chat.startWithAgent", { agentName })}</h2>
								<p>
									{selected.description ? `${selected.description.trim().replace(/[.。!！]+$/, "")}。` : ""}
									{t("acp.chat.connectDesc")}
								</p>
								<div className="acpv-chat-welcome-meta">
									<span title={defaultCwd || t("acp.chat.defaultCwd")}>
										<AcpIcon name="folder" size={12} />
										{defaultCwd || t("acp.chat.defaultCwd")}
									</span>
									<span>{t("acp.chat.notViaMainEngine")}</span>
								</div>
							</>
						) : null}
					</div>
				</div>

				{submitError && (
					<div className="acpv-chat-action-error" role="alert">
						<AcpIcon name="alert" size={13} />
						<span>{t("acp.chat.createFailed", { error: submitError })}</span>
						<button type="button" className="acpv-chat-error-close" onClick={() => setSubmitError(null)} aria-label={t("acp.common.closeError")}>
							<AcpIcon name="close" size={12} />
						</button>
					</div>
				)}

				<ChatComposer
					value={prompt}
					onChange={setPrompt}
					onKeyDown={onKeyDown}
					placeholder={selected ? t("acp.chat.preparingModels", { agentName }) : t("acp.chat.selectEngineToStart")}
					disabled={true}
					sending={submitting}
					onSend={() => undefined}
					left={
						<>
							{agentId && <AgentBadge agent={agentId} />}
							<span className="acpv-chat-composer-note">{selected ? t("acp.chat.agentSessionNote", { agentName }) : t("acp.common.standaloneTitle")}</span>
						</>
					}
				/>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Existing chat session

function AcpChatSession({ chatId, initialDraft, onBack }: { chatId: string; initialDraft?: string; onBack: () => void }) {
	const { t } = useI18n();
	const [page, setPage] = useState<AcpTurnsPage | null>(null);
	const [earlierTurns, setEarlierTurns] = useState<AcpChatTurn[]>([]);
	const [loadingEarlier, setLoadingEarlier] = useState(false);
	const chat = useMemo(() => {
		if (!page) return null;
		const map = new Map<string, AcpChatTurn>();
		for (const t of earlierTurns) map.set(t.id, t);
		for (const t of page.turns) map.set(t.id, t);
		const turns = [...map.values()].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
		const byId = new Map<string, AcpChatApproval>();
		for (const a of page.approvals) byId.set(a.id, a);
		return {
			id: chatId,
			agent: page.meta.agent,
			title: page.meta.title,
			cwd: page.meta.cwd,
			createdAt: 0,
			updatedAt: 0,
			...(page.meta.sessionId ? { sessionId: page.meta.sessionId } : {}),
			...(page.meta.model ? { model: page.meta.model } : {}),
			...(page.meta.configOptions ? { configOptions: page.meta.configOptions } : {}),
			turns,
			approvals: [...byId.values()],
		};
	}, [page, earlierTurns, chatId]);
	const [loaded, setLoaded] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [refreshTick, setRefreshTick] = useState(0);
	const [refreshing, setRefreshing] = useState(false);
	const [draft, setDraft] = useState(initialDraft ?? "");

	useEffect(() => {
		initialChatDrafts.delete(chatId);
	}, [chatId]);
	const [sending, setSending] = useState(false);
	const [cancelling, setCancelling] = useState(false);
	const [respondingApprovalId, setRespondingApprovalId] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [magpieInfo, setMagpieInfo] = useState<AcpMagpieAgentResponse | null>(null);
	const [magpieTick, setMagpieTick] = useState(0);
	const [modelSaving, setModelSaving] = useState(false);
	const [now, setNow] = useState(() => Date.now());
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const stickRef = useRef(true);
	/** True after a fast-poll snapshot saw a running turn / pending approval; used to refresh the sidebar once when it settles. */
	const wasActiveRef = useRef(false);
	/** Previous snapshot used to detect turn-completion / new-approval transitions for notification sounds. */
	const soundStateRef = useRef<{ running: boolean; lastTurnId: string | null; pendingApprovalIds: Set<string> } | null>(null);

	// Play notification sounds when polling/mutations reveal a settled turn or a newly pending approval.
	// The first snapshot is only a baseline, so opening an old chat never replays sounds for past events.
	useEffect(() => {
		if (!chat) return;
		const running = chat.turns.some((turn) => turn.status === "queued" || turn.status === "running");
		const pendingApprovalIds = new Set(
			chat.approvals.filter((approval) => approval.status === "pending").map((approval) => approval.id),
		);
		const lastTurn = chat.turns.length > 0 ? chat.turns[chat.turns.length - 1]! : null;
		const previous = soundStateRef.current;
		if (previous) {
			for (const id of pendingApprovalIds) {
				if (!previous.pendingApprovalIds.has(id)) {
					playSoundEvent("approval");
					void notifyEvent("approval");
					break;
				}
			}
			const terminal = lastTurn?.status === "done" || lastTurn?.status === "error" || lastTurn?.status === "cancelled";
			const endedByRunning = previous.running && !running;
			const endedBeforeObservedRunning = !running && Boolean(lastTurn) && terminal && lastTurn!.id !== previous.lastTurnId;
			if ((endedByRunning || endedBeforeObservedRunning) && lastTurn) {
				const eventId = lastTurn.status === "error" ? "error" : lastTurn.status === "cancelled" ? "aborted" : "done";
				if (eventId === "done") {
					playSoundEvent("turnEnd");
					void notifyEvent("turnEnd");
				} else {
					playSoundEvent(eventId);
					void notifyEvent(eventId);
				}
			}
		}
		soundStateRef.current = { running, lastTurnId: lastTurn?.id ?? null, pendingApprovalIds };
	}, [chat]);

	useEffect(() => {
		const timer = window.setInterval(() => setNow(Date.now()), 30_000);
		return () => window.clearInterval(timer);
	}, []);

	useEffect(() => {
		if (!refreshing) return;
		const timer = window.setTimeout(() => setRefreshing(false), 700);
		return () => window.clearTimeout(timer);
	}, [refreshing, refreshTick]);

	// ACP mutations from anywhere in the feature should refresh this chat quickly.
	useEffect(() => {
		const onChanged = () => setRefreshTick((value) => value + 1);
		window.addEventListener(ACP_CHANGED_EVENT, onChanged);
		return () => window.removeEventListener(ACP_CHANGED_EVENT, onChanged);
	}, []);

	// Load magpie agent model + catalog for the model picker (once per agent / after a switch).
	const agentId = chat?.agent ?? null;
	useEffect(() => {
		if (!agentId) {
			setMagpieInfo(null);
			return;
		}
		let cancelled = false;
		const controller = new AbortController();
		getAcpJson<AcpMagpieAgentResponse>(acpAgentMagpieUrl(agentId), controller.signal)
			.then((data) => {
				if (!cancelled) setMagpieInfo(data);
			})
			.catch(() => {
				if (!cancelled) setMagpieInfo({ supported: false, agent: agentId, currentModel: null, models: [] });
			});
		return () => {
			cancelled = true;
			controller.abort();
		};
	}, [agentId, magpieTick]);

	// Poll only the latest page of turns; earlier pages loaded by the user stay untouched.
	useEffect(() => {
		let cancelled = false;
		let timer: number | undefined;
		let controller: AbortController | null = null;
		const load = async () => {
			const current = new AbortController();
			controller = current;
			let delay = IDLE_POLL_MS;
			try {
				const data = await getAcpJson<AcpTurnsPage>(acpChatTurnsUrl(chatId, { limit: TURN_PAGE_LIMIT }), current.signal);
				if (cancelled) return;
				setPage((prev) => {
					if (!prev) return data;
					// Preserve the pagination cursor of older pages once the user has paged back.
					return {
						...data,
						hasEarlier: prev.hasEarlier ? prev.hasEarlier : data.hasEarlier,
						nextBeforeSeq: prev.hasEarlier && prev.nextBeforeSeq !== null ? prev.nextBeforeSeq : data.nextBeforeSeq,
					};
				});
				setError(null);
				setLoaded(true);
				const active = data.running || data.pendingApprovals.length > 0;
				if (wasActiveRef.current && !active) notifyAcpChanged();
				wasActiveRef.current = active;
				delay = active ? ACTIVE_POLL_MS : IDLE_POLL_MS;
			} catch (err) {
				if (cancelled || isAcpAbortError(err)) return;
				setError(acpErrorText(err));
				setLoaded(true);
				delay = RETRY_POLL_MS;
			}
			if (!cancelled) timer = window.setTimeout(() => void load(), delay);
		};
		void load();
		return () => {
			cancelled = true;
			if (timer !== undefined) window.clearTimeout(timer);
			controller?.abort();
		};
	}, [chatId, refreshTick]);

	const lastTurn = chat && chat.turns.length > 0 ? chat.turns[chat.turns.length - 1]! : null;
	const busy = Boolean(lastTurn && (lastTurn.status === "queued" || lastTurn.status === "running"));

	const onScroll = () => {
		const el = scrollRef.current;
		if (!el) return;
		stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
	};

	// Follow new content while the reader is near the bottom; preserve reading position when scrolled up.
	useEffect(() => {
		const el = scrollRef.current;
		if (!el || !stickRef.current) return;
		el.scrollTop = el.scrollHeight;
	}, [chat?.turns, chat?.approvals]);

	const refresh = useCallback(() => {
		setRefreshing(true);
		setEarlierTurns([]);
		setRefreshTick((value) => value + 1);
	}, []);

	const loadEarlier = useCallback(async () => {
		if (!page?.hasEarlier || page.nextBeforeSeq === null || loadingEarlier) return;
		setLoadingEarlier(true);
		const el = scrollRef.current;
		const prevHeight = el?.scrollHeight ?? 0;
		const prevTop = el?.scrollTop ?? 0;
		try {
			const data = await getAcpJson<AcpTurnsPage>(acpChatTurnsUrl(chatId, { limit: TURN_PAGE_LIMIT, beforeSeq: page.nextBeforeSeq }));
			setEarlierTurns((prev) => {
				const ids = new Set(data.turns.map((t) => t.id));
				return [...data.turns, ...prev.filter((t) => !ids.has(t.id))];
			});
			setPage((prev) => (prev ? { ...prev, hasEarlier: data.hasEarlier, nextBeforeSeq: data.nextBeforeSeq } : prev));
			requestAnimationFrame(() => {
				const cur = scrollRef.current;
				if (cur) cur.scrollTop = prevTop + (cur.scrollHeight - prevHeight);
			});
		} catch (err) {
			setActionError(t("acp.chat.loadEarlierFailed") + acpErrorText(err));
		} finally {
			setLoadingEarlier(false);
		}
	}, [page?.hasEarlier, page?.nextBeforeSeq, loadingEarlier, chatId]);

	const applyMutationChat = useCallback((updated: { turns: AcpChatTurn[]; approvals: AcpChatApproval[]; configOptions?: AcpTurnsPage["meta"]["configOptions"]; model?: string; sessionId?: string; agent: string }) => {
		// Only used to refresh meta quickly; the tick immediately pulls the clean latest page.
		setPage((prev) => (prev ? {
			...prev,
			meta: {
				...prev.meta,
				agent: updated.agent,
				...(updated.sessionId ? { sessionId: updated.sessionId } : {}),
				...(updated.model !== undefined ? { model: updated.model } : {}),
				...(updated.configOptions ? { configOptions: updated.configOptions } : {}),
			},
			approvals: updated.approvals,
		} : prev));
		setRefreshTick((v) => v + 1);
	}, []);

	const send = useCallback(async () => {
		if (!chat || busy || sending) return;
		const value = draft.trim();
		if (!value) return;
		const previous = draft;
		setDraft("");
		setSending(true);
		setActionError(null);
		stickRef.current = true;
		try {
			const data = await postAcpJson<AcpChatDetailResponse>(acpChatTurnsUrl(chat.id), { prompt: draft });
			applyMutationChat(data.chat);
			notifyAcpChanged();
		} catch (err) {
			setDraft(previous);
			setActionError(t("acp.chat.sendFailed", { error: acpErrorText(err) }));
		} finally {
			setSending(false);
		}
	}, [chat, busy, sending, draft, applyMutationChat]);

	const cancel = useCallback(async () => {
		if (!chat || cancelling) return;
		setCancelling(true);
		setActionError(null);
		try {
			const data = await postAcpJson<AcpChatDetailResponse>(acpChatCancelUrl(chat.id), {});
			applyMutationChat(data.chat);
			notifyAcpChanged();
		} catch (err) {
			setActionError(t("acp.chat.stopFailed", { error: acpErrorText(err) }));
		} finally {
			setCancelling(false);
		}
	}, [chat, cancelling, applyMutationChat]);

	const respond = useCallback(
		async (approval: AcpChatApproval, body: { optionId?: string; cancel?: boolean }) => {
			if (!chat || respondingApprovalId) return;
			setRespondingApprovalId(approval.id);
			setActionError(null);
			try {
				const data = await postAcpJson<AcpChatDetailResponse>(acpChatApprovalUrl(chat.id, approval.id), body);
				applyMutationChat(data.chat);
				notifyAcpChanged();
			} catch (err) {
				setActionError(t("acp.chat.approvalSubmitFailed", { error: acpErrorText(err) }));
			} finally {
				setRespondingApprovalId(null);
			}
		},
		[chat, respondingApprovalId, applyMutationChat],
	);

	const setConfigOption = useCallback(
		async (configId: string, value: string) => {
			if (!chat || modelSaving) return;
			setModelSaving(true);
			setActionError(null);
			try {
				const data = await postAcpJson<AcpChatDetailResponse>(acpChatConfigUrl(chat.id), { configId, value });
				applyMutationChat(data.chat);
				notifyAcpChanged();
			} catch (err) {
				setActionError(t("acp.chat.switchModelFailed", { error: acpErrorText(err) }));
			} finally {
				setModelSaving(false);
			}
		},
		[chat, modelSaving, applyMutationChat],
	);

	const setMagpieModel = useCallback(
		async (model: string) => {
			if (!chat || modelSaving) return;
			setModelSaving(true);
			setActionError(null);
			try {
				const data = await postAcpJson<AcpChatDetailResponse>(acpChatMagpieModelUrl(chat.id), { model });
				applyMutationChat(data.chat);
				setMagpieTick((value) => value + 1);
				notifyAcpChanged();
			} catch (err) {
				setActionError(t("acp.chat.switchModelFailed", { error: acpErrorText(err) }));
			} finally {
				setModelSaving(false);
			}
		},
		[chat, modelSaving, applyMutationChat],
	);

	const onComposerKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
		if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
		event.preventDefault();
		if (!busy) void send();
	};

	const live = busy && chat
		? { active: true, text: t("acp.chat.turnRunningLive", { count: chat.turns.length }) }
		: chat && chat.approvals.some((approval) => approval.status === "pending")
			? { active: false, text: t("acp.chat.waitingApproval") }
			: null;

	return (
		<div className="acpv-main acpv-root" role="region" aria-label={t("acp.common.standaloneTitle")}>
			<ChatMainBar
				title={t("acp.common.standaloneTitle")}
				subtitle={t("acp.common.persistentDirect")}
				live={live}
				onRefresh={refresh}
				refreshing={refreshing}
				onBack={onBack}
			/>

			{chat && error && (
				<div className="acpv-inline-error" role="alert">
					<AcpIcon name="alert" size={13} />
					<span>{t("acp.common.refreshFailed", { message: error })}</span>
				</div>
			)}

			<div className="acpv-chat-body">
				{!chat ? (
					error ? (
						<ChatErrorPane title={t("acp.common.cannotLoadChat")} message={error} onRetry={refresh} onBack={onBack} />
					) : !loaded ? (
						<ChatLoadingPane label={t("acp.common.loadingChat")} />
					) : (
						<ChatErrorPane title={t("acp.common.cannotLoadChat")} message={t("acp.common.chatNotFound")} onRetry={refresh} onBack={onBack} />
					)
				) : (
					<>
						<div className="acpv-chat-scroll" ref={scrollRef} onScroll={onScroll}>
							<div className="acpv-chat-flow">
								{page?.hasEarlier && (
									<button type="button" className="acpv-btn" style={{ alignSelf: "center" }} onClick={() => void loadEarlier()} disabled={loadingEarlier}>
										{loadingEarlier ? t("acp.common.loading") : t("acp.chat.loadEarlier")}
									</button>
								)}
								<ChatSessionBar chat={chat} totalTurns={page?.totalTurns} />
								{chat.turns.map((turn, index) => (
									<ChatTurnView
										key={turn.id}
										chat={chat}
										turn={turn}
										turnNumber={index + 1}
										now={now}
										respondingApprovalId={respondingApprovalId}
										onRespond={respond}
									/>
								))}
								{busy && lastTurn && !lastTurn.output && !lastTurn.thinking && lastTurn.tools.length === 0 && (
									<div className="acpv-chat-booting">
										<span className="acpv-typing">
											<i />
											<i />
											<i />
										</span>
										{t("acp.chat.agentBooting")}
									</div>
								)}
							</div>
						</div>

						{actionError && (
							<div className="acpv-chat-action-error" role="alert">
								<AcpIcon name="alert" size={13} />
								<span>{actionError}</span>
								<button type="button" className="acpv-chat-error-close" onClick={() => setActionError(null)} aria-label={t("acp.common.closeError")}>
									<AcpIcon name="close" size={12} />
								</button>
							</div>
						)}

						<ChatComposer
							value={draft}
							onChange={setDraft}
							onKeyDown={onComposerKeyDown}
							placeholder={busy ? t("acp.chat.busyPlaceholder") : t("acp.chat.idlePlaceholder", { agent: chat.agent })}
							disabled={sending}
							sending={sending}
							busy={busy}
							cancelling={cancelling}
							onSend={() => void send()}
							onStop={() => void cancel()}
							left={
								<>
									<AcpModelSelect
										chat={chat}
										magpie={magpieInfo}
										busy={busy}
										saving={modelSaving}
										onSetConfig={(configId, value) => void setConfigOption(configId, value)}
										onSetMagpieModel={(model) => void setMagpieModel(model)}
									/>
									<AgentBadge agent={chat.agent} />
									<span className="acpv-chat-composer-note">
										{busy ? t("acp.chat.turnRunningNote") : t("acp.chat.turnsSessionNote", { count: page?.totalTurns ?? chat.turns.length })}
									</span>
								</>
							}
						/>
					</>
				)}
			</div>
		</div>
	);
}

function shortSession(sessionId: string): string {
	return sessionId.length > 16 ? `${sessionId.slice(0, 8)}…${sessionId.slice(-4)}` : sessionId;
}

function ChatSessionBar({ chat, totalTurns }: { chat: { agent: string; sessionId?: string; cwd: string; turns: AcpChatTurn[] }; totalTurns?: number }) {
	const { t } = useI18n();
	const last = chat.turns[chat.turns.length - 1];
	return (
		<div className="acpv-chat-sessionbar">
			<AgentBadge agent={chat.agent} />
			{last ? (
				<StatusPill status={last.status} />
			) : (
				<span className="acpv-pill acpv-tone-gray">
					<span className="acpv-status-dot" />
					{t("acp.chat.ready")}
				</span>
			)}
			{chat.sessionId && (
				<code className="acpv-chat-session" title={t("acp.chat.sessionTitle", { sessionId: chat.sessionId })}>
					{t("acp.chat.sessionPrefix", { shortId: shortSession(chat.sessionId) })}
				</code>
			)}
			<span className="acpv-chat-sessionbar-meta" title={chat.cwd}>
				<AcpIcon name="folder" size={11} />
				<span>{chat.cwd}</span>
			</span>
			<span className="acpv-spacer" />
			<span className="acpv-chat-sessionbar-meta">{t("acp.chat.turnsCount", { count: totalTurns ?? chat.turns.length })}</span>
		</div>
	);
}

function handleMarkdownClick(event: ReactMouseEvent<HTMLDivElement>) {
	const target = event.target as HTMLElement | null;
	const anchor = target?.closest?.("a[href]") as HTMLAnchorElement | null;
	if (!anchor) return;
	const href = anchor.getAttribute("href") ?? "";
	if (/^https?:\/\//i.test(href)) {
		event.preventDefault();
		window.open(href, "_blank", "noopener,noreferrer");
	} else if (/^(javascript|data|vbscript):/i.test(href)) {
		event.preventDefault();
	}
}

function ChatTurnView({
	chat,
	turn,
	turnNumber,
	now,
	respondingApprovalId,
	onRespond,
}: {
	chat: { agent: string; approvals: AcpChatApproval[] };
	turn: AcpChatTurn;
	turnNumber: number;
	now: number;
	respondingApprovalId: string | null;
	onRespond: (approval: AcpChatApproval, body: { optionId?: string; cancel?: boolean }) => void;
}) {
	const { t } = useI18n();
	const replyText = turn.output || turn.result || "";
	const replyHtml = useMemo(() => renderAcpMarkdown(replyText), [replyText]);
	const planEntries = normalizePlan(turn.plan);
	const approvals = chat.approvals.filter((approval) => approval.turnId === turn.id);
	const pending = approvals.filter((approval) => approval.status === "pending");
	const history = approvals.filter((approval) => approval.status !== "pending");
	const busy = turn.status === "running" || turn.status === "queued";
	const usage = usageSummary(turn.usage);
	const duration = turn.finishedAt !== undefined ? formatDuration(turn.finishedAt - (turn.startedAt ?? turn.createdAt)) : busy ? formatDuration(now - (turn.startedAt ?? turn.createdAt)) : "";

	return (
		<article className="acpv-chat-turn" data-turn-id={turn.id}>
			<div className="acpv-chat-user-row">
				<div className="acpv-chat-user-bubble">
					<div className="acpv-chat-user-meta">
						<span>{t("acp.chat.youTurn", { turnNumber })}</span>
						<span>{formatDateTime(turn.createdAt)}</span>
					</div>
					<pre className="acpv-chat-user-text">{turn.prompt}</pre>
				</div>
			</div>

			<div className="acpv-chat-assistant">
				<div className="acpv-chat-assistant-head">
					<span className="acpv-chat-assistant-role">
						<AgentBadge agent={chat.agent} />
						<span>ACP Agent</span>
					</span>
					<span className="acpv-spacer" />
					<span className={`acpv-chat-turn-state acpv-text-${statusTone(turn.status)}`}>
						{turn.status === "running" && <AcpIcon name="refresh" size={12} className="acpv-spin" />}
						{statusLabel(turn.status)}
					</span>
				</div>

				{turn.thinking.trim().length > 0 && (
					<Fold
						className="acpv-fold-card acpv-fold-thought"
						title={t("acp.common.thinkingProcess")}
						icon={<AcpIcon name="spark" size={14} />}
						meta={t("acp.common.charCount", { count: turn.thinking.length.toLocaleString("en-US") })}
					>
						<pre className="acpv-thinking">{turn.thinking}</pre>
					</Fold>
				)}

				{turn.tools.length > 0 && (
					<section className="acpv-section">
						<div className="acpv-section-title">
							<AcpIcon name="tool" size={14} />
							<span>{t("acp.common.toolCalls")}</span>
							<span className="acpv-count">{turn.tools.length}</span>
						</div>
						<div className="acpv-tool-list">
							{turn.tools.map((tool, index) => (
								<ToolCallCard key={tool.toolCallId || `tool-${index}`} tool={tool} index={index} />
							))}
						</div>
					</section>
				)}

				{planEntries && <PlanSection entries={planEntries} />}

				{pending.map((approval) => (
					<ChatApprovalCard
						key={approval.id}
						approval={approval}
						busy={respondingApprovalId === approval.id}
						disabled={respondingApprovalId !== null}
						onSelect={(optionId) => onRespond(approval, { optionId })}
						onCancel={() => onRespond(approval, { cancel: true })}
					/>
				))}

				<section className={`acpv-chat-reply${replyText ? " has-text" : ""}`}>
					{replyText ? (
						<>
							<div className="acpv-md" onClick={handleMarkdownClick} dangerouslySetInnerHTML={{ __html: replyHtml }} />
							{busy && (
								<div className="acpv-stream-note">
									<span className="acpv-typing">
										<i />
										<i />
										<i />
									</span>
									{t("acp.common.stillGeneratingAuto")}
								</div>
							)}
						</>
					) : busy ? (
						<div className="acpv-waiting">
							<span className="acpv-typing">
								<i />
								<i />
								<i />
							</span>
							{turn.status === "running" ? t("acp.common.agentRunningShort") : t("acp.chat.turnQueued")}
						</div>
					) : turn.status === "cancelled" ? (
						<div className="acpv-muted">{t("acp.chat.turnCancelled")}</div>
					) : turn.status === "error" ? (
						<div className="acpv-error-box">
							<AcpIcon name="alert" size={15} />
							<div>
								<strong>{t("acp.chat.turnFailed")}</strong>
								<span>{turn.error || t("acp.chat.agentErrorNoReply")}</span>
							</div>
						</div>
					) : (
						<div className="acpv-muted">{t("acp.common.noReplyContent")}</div>
					)}
				</section>

				{turn.status === "error" && replyText && (
					<div className="acpv-chat-partial-error">
						<AcpIcon name="alert" size={13} />
						<span>{t("acp.chat.partialFailure", { error: turn.error || t("acp.common.unknownError") })}</span>
					</div>
				)}

				{history.length > 0 && (
					<Fold className="acpv-fold-card acpv-history-fold" title={t("acp.chat.approvalRecords")} icon={<AcpIcon name="shield" size={14} />} meta={t("acp.common.countItems", { count: history.length })}>
						<div className="acpv-history-list">
							{history.map((approval) => (
								<ChatApprovalHistoryRow key={approval.id} approval={approval} />
							))}
						</div>
					</Fold>
				)}

				<div className="acpv-chat-turn-foot">
					{turn.stopReason && <span>stop: {turn.stopReason}</span>}
					{duration && <span>{duration}</span>}
					{usage && <span>{usage}</span>}
				</div>
			</div>
		</article>
	);
}

function ChatApprovalCard({
	approval,
	busy,
	disabled,
	onSelect,
	onCancel,
}: {
	approval: AcpChatApproval;
	busy: boolean;
	disabled: boolean;
	onSelect: (optionId: string) => void;
	onCancel: () => void;
}) {
	const { t } = useI18n();
	return (
		<section className="acpv-approval-card acpv-chat-approval" aria-label={t("acp.common.pendingApprovalLabel", { title: approval.title })}>
			<div className="acpv-approval-head">
				<span className="acpv-approval-ico">
					<AcpIcon name="shield" size={15} />
				</span>
				<div className="acpv-approval-heading">
					<div className="acpv-approval-title">{approval.title}</div>
					<div className="acpv-approval-sub">{t("acp.chat.waitingYourApproval", { time: formatDateTime(approval.createdAt) })}</div>
				</div>
				<span className="acpv-pill acpv-tone-amber">{t("acp.common.pendingApproval")}</span>
			</div>
			{approval.warning && (
				<div className="acpv-warning">
					<AcpIcon name="alert" size={13} />
					<span>{approval.warning}</span>
				</div>
			)}
			<div className="acpv-chat-approval-actions">
				{approval.options.map((option) => {
					const reject = option.kind.startsWith("reject");
					return (
						<button
							type="button"
							key={option.optionId}
							className={`acpv-chat-approval-btn ${reject ? "is-reject" : "is-allow"}`}
							disabled={disabled}
							onClick={() => onSelect(option.optionId)}
							title={`${option.name || option.optionId} (${option.kind || option.optionId})`}
						>
							<AcpIcon name={reject ? "close" : "check"} size={12} />
							<span>{option.name || option.optionId}</span>
						</button>
					);
				})}
				<button type="button" className="acpv-chat-approval-btn is-cancel" disabled={disabled} onClick={onCancel} title={t("acp.chat.cancelPermissionTitle")}>
					<span>{t("acp.common.cancel")}</span>
				</button>
				{busy && (
					<span className="acpv-chat-approval-busy">
						<AcpIcon name="refresh" size={12} className="acpv-spin" />
						{t("acp.chat.submitting")}
					</span>
				)}
			</div>
			<div className="acpv-approval-hint">{t("acp.chat.approvalActionHint")}</div>
		</section>
	);
}

function ChatApprovalHistoryRow({ approval }: { approval: AcpChatApproval }) {
	const { t } = useI18n();
	const meta =
		approval.status === "answered"
			? { label: t("acp.common.approvalAnswered"), tone: "green" as const }
			: approval.status === "timeout"
				? { label: t("acp.common.approvalTimeout"), tone: "amber" as const }
				: approval.status === "cancelled"
					? { label: t("acp.common.approvalCancelled"), tone: "gray" as const }
					: { label: t("acp.common.approvalPending"), tone: "amber" as const };
	const responseText = approval.response
		? approval.response.outcome === "selected"
			? t("acp.common.selectOption", { optionId: approval.response.optionId })
			: t("acp.common.responseCancelled")
		: t("acp.common.noResponseRecord");
	return (
		<div className="acpv-history-row">
			<span className={`acpv-pill acpv-tone-${meta.tone}`}>{meta.label}</span>
			<span className="acpv-history-title">{approval.title}</span>
			<span className="acpv-history-meta">
				{t("acp.common.historyMeta", { response: responseText, time: formatDateTime(approval.createdAt) })}
			</span>
		</div>
	);
}
