import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";
import { statusLabel, statusTone, agentTone } from "./acp-format";
import { useI18n } from "../../i18n";

export type AcpIconName =
	| "close"
	| "refresh"
	| "search"
	| "copy"
	| "check"
	| "chevron"
	| "chat"
	| "spark"
	| "tool"
	| "user"
	| "bot"
	| "folder"
	| "alert"
	| "clock"
	| "data"
	| "activity"
	| "shield"
	| "list"
	| "plus"
	| "send"
	| "stop"
	| "cpu";

const ICON_PATHS: Record<AcpIconName, ReactNode> = {
	close: <path d="M6 6l12 12M18 6L6 18" />,
	refresh: (
		<>
			<path d="M20 11a8 8 0 0 0-14.3-4.9L4 8" />
			<path d="M4 4v4h4" />
			<path d="M4 13a8 8 0 0 0 14.3 4.9L20 16" />
			<path d="M20 20v-4h-4" />
		</>
	),
	search: (
		<>
			<circle cx="11" cy="11" r="6.5" />
			<path d="M16 16l4.5 4.5" />
		</>
	),
	copy: (
		<>
			<rect x="8" y="8" width="11" height="12" rx="2" />
			<path d="M5 16V6a2 2 0 0 1 2-2h9" />
		</>
	),
	check: <path d="M5 12.5l4.5 4.5L19 7" />,
	chevron: <path d="M9 6l6 6-6 6" />,
	chat: <path d="M4 5h16v11H9l-5 4z" />,
	spark: (
		<>
			<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8z" />
			<path d="M19 16l.7 2.3L22 19l-2.3.7L19 22l-.7-2.3L16 19l2.3-.7z" />
		</>
	),
	tool: <path d="M14.5 6.5a4 4 0 0 0-5.2 5.2L4 17l3 3 5.3-5.3a4 4 0 0 0 5.2-5.2l-2.4 2.4-2.3-2.3z" />,
	user: (
		<>
			<circle cx="12" cy="8" r="3.5" />
			<path d="M5 20a7 7 0 0 1 14 0" />
		</>
	),
	bot: (
		<>
			<rect x="4" y="8" width="16" height="11" rx="3" />
			<path d="M12 8V4" />
			<path d="M9 13h.01M15 13h.01M9.5 16h5" />
		</>
	),
	folder: <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5H9l2 2.5h8.5A1.5 1.5 0 0 1 21 9v9a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18z" />,
	alert: (
		<>
			<path d="M12 3.5l9.5 16.5h-19z" />
			<path d="M12 9v5M12 17h.01" />
		</>
	),
	clock: (
		<>
			<circle cx="12" cy="12" r="8.5" />
			<path d="M12 7.5V12l3 2" />
		</>
	),
	data: <path d="M8 6L3 12l5 6M16 6l5 6-5 6M13.5 4l-3 16" />,
	activity: <path d="M3 12h4l3 7 4-14 3 7h4" />,
	shield: (
		<>
			<path d="M12 3l7 3v6c0 4.2-2.8 7.4-7 9-4.2-1.6-7-4.8-7-9V6z" />
			<path d="M9 12l2 2 4-4" />
		</>
	),
	list: <path d="M8 6h12M8 12h12M8 18h12M4 6h.01M4 12h.01M4 18h.01" />,
	plus: <path d="M12 5v14M5 12h14" />,
	send: <path d="M12 19V5M6 11l6-6 6 6" />,
	stop: <rect x="6" y="6" width="12" height="12" rx="2" fill="currentColor" stroke="none" />,
	cpu: (
		<>
			<rect x="7" y="7" width="10" height="10" rx="2" />
			<path d="M9 3v4M15 3v4M9 17v4M15 17v4M3 9h4M3 15h4M17 9h4M17 15h4" />
		</>
	),
};

export function AcpIcon({ name, size = 14, className }: { name: AcpIconName; size?: number; className?: string }) {
	return (
		<svg
			className={className}
			width={size}
			height={size}
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth={1.8}
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
			focusable="false"
		>
			{ICON_PATHS[name]}
		</svg>
	);
}

async function copyToClipboard(text: string): Promise<boolean> {
	try {
		if (navigator.clipboard?.writeText) {
			await navigator.clipboard.writeText(text);
			return true;
		}
	} catch {
		// Fall through to the textarea fallback (permissions / insecure contexts).
	}
	try {
		const area = document.createElement("textarea");
		area.value = text;
		area.setAttribute("readonly", "");
		area.style.position = "fixed";
		area.style.top = "0";
		area.style.left = "0";
		area.style.opacity = "0";
		document.body.appendChild(area);
		area.focus();
		area.select();
		const ok = document.execCommand("copy");
		document.body.removeChild(area);
		return ok;
	} catch {
		return false;
	}
}

export function CopyButton({
	text,
	label,
	title,
	className = "",
	iconOnly = false,
}: {
	text: string;
	label?: string;
	title?: string;
	className?: string;
	iconOnly?: boolean;
}) {
	const { t } = useI18n();
	const resolvedLabel = label ?? t("acp.common.copy");
	const [copied, setCopied] = useState(false);
	const timer = useRef<number | null>(null);
	useEffect(
		() => () => {
			if (timer.current !== null) window.clearTimeout(timer.current);
		},
		[],
	);
	const onClick = async (event: ReactMouseEvent<HTMLButtonElement>) => {
		event.stopPropagation();
		const ok = await copyToClipboard(text);
		if (!ok) return;
		setCopied(true);
		if (timer.current !== null) window.clearTimeout(timer.current);
		timer.current = window.setTimeout(() => setCopied(false), 1400);
	};
	const accessible = title ?? resolvedLabel;
	return (
		<button type="button" className={`acpv-copy${className ? ` ${className}` : ""}`} title={accessible} aria-label={accessible} onClick={(event) => void onClick(event)}>
			<AcpIcon name={copied ? "check" : "copy"} size={12} />
			{!iconOnly && <span>{copied ? t("acp.common.copied") : resolvedLabel}</span>}
		</button>
	);
}

export function Fold({
	title,
	icon,
	meta,
	defaultOpen = false,
	className = "",
	headExtra,
	children,
}: {
	title: ReactNode;
	icon?: ReactNode;
	meta?: ReactNode;
	defaultOpen?: boolean;
	className?: string;
	headExtra?: ReactNode;
	children: ReactNode;
}) {
	const [open, setOpen] = useState(defaultOpen);
	return (
		<div className={`acpv-fold${open ? " open" : ""}${className ? ` ${className}` : ""}`}>
			<div className="acpv-fold-head">
				<button type="button" className="acpv-fold-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
					<AcpIcon name="chevron" size={13} className="acpv-fold-chev" />
					{icon}
					<span className="acpv-fold-title">{title}</span>
					{meta !== undefined && meta !== null && <span className="acpv-fold-meta">{meta}</span>}
				</button>
				{headExtra}
			</div>
			{open && <div className="acpv-fold-body">{children}</div>}
		</div>
	);
}

export function StatusPill({ status }: { status: string }) {
	const tone = statusTone(status);
	return (
		<span className={`acpv-pill acpv-tone-${tone}${status === "running" ? " is-running" : ""}`}>
			<span className="acpv-status-dot" />
			{statusLabel(status)}
		</span>
	);
}

export function AgentBadge({ agent }: { agent: string }) {
	return <span className={`acpv-agent acpv-agent-${agentTone(agent)}`}>{agent || "agent"}</span>;
}
