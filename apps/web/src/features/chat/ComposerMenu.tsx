import { useEffect, useRef } from "react";
import { Icon } from "../../components/Icon";
import { useI18n } from "../../i18n";

export interface ComposerMenuRow {
	key: string;
	label: string;
	icon?: string;
	badge?: string;
	badgeTone?: string;
	description?: string;
	hint?: string;
}

export interface ComposerMenuProps {
	kind: "slash" | "at";
	rows: readonly ComposerMenuRow[];
	index: number;
	loading?: boolean;
	onHover: (index: number) => void;
	onChoose: (index: number) => void;
	onClose: () => void;
}

/** Floating suggestion menu shown above the composer for `/` commands and `@` references. */
export function ComposerMenu({ kind, rows, index, loading, onHover, onChoose, onClose }: ComposerMenuProps) {
	const { t } = useI18n();
	const activeRef = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		activeRef.current?.scrollIntoView({ block: "nearest" });
	}, [index, rows.length]);
	return (
		<div
			className="composer-menu"
			role="listbox"
			aria-label={kind === "slash" ? t("chat.composerMenu.slashAria") : t("chat.composerMenu.refsAria")}
			data-menu-kind={kind}
		>
			<div className="composer-menu-head">
				<span>{kind === "slash" ? t("chat.composerMenu.slashAria") : t("chat.composerMenu.refsTitle")}</span>
				<span className="composer-menu-hint">{t("chat.composerMenu.hint")}</span>
				<button
					type="button"
					className="composer-menu-close"
					aria-label={t("chat.composerMenu.closeAria")}
					onMouseDown={(event) => event.preventDefault()}
					onClick={onClose}
				>
					Esc
				</button>
			</div>
			<div className="composer-menu-list">
				{loading && rows.length === 0 ? <div className="composer-menu-empty">{t("chat.composerMenu.loading")}</div> : null}
				{!loading && rows.length === 0 ? <div className="composer-menu-empty">{t("chat.composerMenu.empty")}</div> : null}
				{rows.map((row, i) => (
					<button
						key={row.key}
						ref={i === index ? activeRef : null}
						type="button"
						role="option"
						aria-selected={i === index}
						className={`composer-menu-item${i === index ? " active" : ""}`}
						onMouseDown={(event) => event.preventDefault()}
						onMouseEnter={() => onHover(i)}
						onClick={() => onChoose(i)}
					>
						{row.icon ? (
							<span className="composer-menu-ico">
								<Icon name={row.icon} size={13} />
							</span>
						) : null}
						<span className="composer-menu-label">{row.label}</span>
						{row.badge ? (
							<span className={`composer-menu-badge tone-${row.badgeTone ?? "builtin"}`}>{row.badge}</span>
						) : null}
						{row.description ? <span className="composer-menu-desc">{row.description}</span> : null}
						{row.hint ? <span className="composer-menu-arg">{row.hint}</span> : null}
					</button>
				))}
			</div>
		</div>
	);
}
