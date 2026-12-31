import { useEffect, useRef, useState } from "react";
import { ACP_AGENTS_URL, acpErrorText, getAcpJson, isAcpAbortError } from "./acp-client";
import { agentTone } from "./acp-format";
import type { AcpAgentListResponse, AcpAgentOption } from "./types";
import { AcpIcon } from "./acp-ui";
import { AgentLogo } from "./AgentLogo";
import { useI18n, tDynamic } from "../../i18n";

type PolicyTone = "amber" | "green" | "red" | "gray";

function shortPolicy(policy: AcpAgentOption["permissionPolicy"], t: (key: string) => string): { text: string; tone: PolicyTone } {
	if (policy === "allow") return { text: t("acp.policy.allowShort"), tone: "green" };
	if (policy === "deny") return { text: t("acp.policy.denyShort"), tone: "red" };
	if (policy === "ask") return { text: t("acp.policy.askShort"), tone: "amber" };
	return { text: t("acp.policy.configShort"), tone: "gray" };
}

export interface AcpNewChatControlProps {
	/** Start a normal main-engine conversation. */
	onNewChat: () => void;
	/** Open a blank independent ACP chat for the chosen engine profile. */
	onNewAcpChat: (agentId: string) => void;
}

/**
 * Split "新建对话" control at the top of the left sidebar:
 * - primary button starts a normal App conversation (existing behavior);
 * - the small caret opens a menu of ACP engines; choosing one immediately opens a blank,
 *   pure ACP conversation pane (no agent/cwd/first-message form).
 *
 * Engine profiles are loaded lazily from `/api/acp/agents`; this widget stays self-contained
 * in features/acp and only reports choices upward.
 */
export function AcpNewChatControl({ onNewChat, onNewAcpChat }: AcpNewChatControlProps) {
	const { t } = useI18n();
	const [open, setOpen] = useState(false);
	const [agents, setAgents] = useState<AcpAgentOption[] | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [reloadTick, setReloadTick] = useState(0);
	const rootRef = useRef<HTMLDivElement | null>(null);
	const caretRef = useRef<HTMLButtonElement | null>(null);

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		const controller = new AbortController();
		setLoading(true);
		setError(null);
		getAcpJson<AcpAgentListResponse>(ACP_AGENTS_URL, controller.signal)
			.then((data) => {
				if (cancelled) return;
				setAgents(Array.isArray(data.agents) ? data.agents : []);
			})
			.catch((err) => {
				if (cancelled || isAcpAbortError(err)) return;
				setError(acpErrorText(err));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
			controller.abort();
		};
	}, [open, reloadTick]);

	useEffect(() => {
		if (!open) return;
		const onDown = (event: MouseEvent) => {
			if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			setOpen(false);
			caretRef.current?.focus({ preventScroll: true });
		};
		document.addEventListener("mousedown", onDown);
		document.addEventListener("keydown", onKey);
		return () => {
			document.removeEventListener("mousedown", onDown);
			document.removeEventListener("keydown", onKey);
		};
	}, [open]);

	const startEngine = (agentId: string) => {
		setOpen(false);
		onNewAcpChat(agentId);
	};

	return (
		<div className="acpv-newchat-split acpv-root" ref={rootRef}>
			<button
				type="button"
				className="acpv-newchat-main"
				title={t("acp.newChat.normalTitle")}
				onClick={() => {
					setOpen(false);
					onNewChat();
				}}
			>
				<span className="acpv-newchat-main-label">
					<AcpIcon name="plus" size={13} />
					<span>{t("acp.newChat.button")}</span>
				</span>
				<span className="acpv-newchat-kbd">⌘</span>
			</button>
			<button
				type="button"
				ref={caretRef}
				className={`acpv-newchat-caret${open ? " open" : ""}`}
				aria-haspopup="menu"
				aria-expanded={open}
				aria-label={t("acp.newChat.acpAria")}
				title={t("acp.newChat.acpTitle")}
				onClick={() => setOpen((value) => !value)}
			>
				<AcpIcon name="chevron" size={12} className="acpv-newchat-chev" />
			</button>

			{open && (
				<div className="acpv-newchat-menu" role="menu" aria-label={t("acp.newChat.menuAria")}>
					<div className="acpv-newchat-menu-head">
						<span>{t("acp.newChat.title")}</span>
						<small>{t("acp.newChat.subtitle")}</small>
					</div>

					<div className="acpv-newchat-menu-body">
						{error ? (
							<div className="acpv-newchat-state is-error" role="alert">
								<AcpIcon name="alert" size={15} />
								<div>
									<strong>{t("acp.newChat.loadFailed")}</strong>
									<span>{error}</span>
								</div>
								<button type="button" className="acpv-newchat-retry" onClick={() => setReloadTick((value) => value + 1)}>
									{t("acp.common.retry")}
								</button>
							</div>
						) : !agents ? (
							<div className="acpv-newchat-state">
								<AcpIcon name="refresh" size={14} className={loading ? "acpv-spin" : undefined} />
								<span>{t("acp.newChat.loadingEngines")}</span>
							</div>
						) : agents.length === 0 ? (
							<div className="acpv-newchat-state">
								<span>{t("acp.newChat.noEngines")}</span>
							</div>
						) : (
							agents.map((agent) => {
								const tone = agentTone(agent.id);
								const policy = shortPolicy(agent.permissionPolicy, (k: string) => tDynamic(k));
								return (
									<button
										type="button"
										role="menuitem"
										key={agent.id}
										className="acpv-newchat-item"
										title={agent.description || agent.id}
										onClick={() => startEngine(agent.id)}
									>
										<span className={`acpv-newchat-glyph acpv-agent-${tone}`}>
											<AgentLogo agent={agent.id} size={16} />
										</span>
										<span className="acpv-newchat-item-body">
											<span className="acpv-newchat-item-top">
												<span className="acpv-newchat-item-name">{agent.name || agent.id}</span>
												<code>{agent.id}</code>
												<span className={`acpv-newchat-policy acpv-pill acpv-tone-${policy.tone}`}>{policy.text}</span>
											</span>
											<span className="acpv-newchat-item-desc">{agent.description || "ACP Agent"}</span>
										</span>
										<AcpIcon name="chevron" size={12} className="acpv-newchat-item-go" />
									</button>
								);
							})
						)}
					</div>

					<div className="acpv-newchat-menu-foot">{t("acp.newChat.footer")}</div>
				</div>
			)}
		</div>
	);
}
