import type { Workspace } from "@app/protocol";
import { Dropdown } from "../Dropdown";
import { Icon } from "../Icon";
import { shortPath } from "../../format";
import { t } from "../../i18n";

export interface ProjectSelectProps {
	workspaces: readonly Workspace[];
	/** Selected workspace id; "" means none (or the optional `emptyOption`). */
	value: string;
	onChange: (workspaceId: string) => void;
	placeholder?: string;
	/** When provided, a first option with value "" is rendered (e.g. "默认项目"). */
	emptyOption?: string;
	direction?: "up" | "down";
	/** "chip" (compact composer-style) or "field" (full-width form input look). */
	triggerVariant?: "chip" | "field";
	disabled?: boolean;
	className?: string;
	tip?: string;
	/** Optional footer action (e.g. open the project dialog). */
	onManage?: () => void;
	manageLabel?: string;
}

/**
 * Shared project (workspace) selector: a dropdown listing every open project (local / remote SSH)
 * with kind badge and path. Use this instead of ad-hoc `<select>` lists for workspaces.
 */
export function ProjectSelect({
	workspaces,
	value,
	onChange,
	placeholder: placeholderProp,
	emptyOption,
	direction = "down",
	triggerVariant = "chip",
	disabled,
	className,
	tip: tipProp,
	onManage,
	manageLabel: manageLabelProp,
}: ProjectSelectProps) {
	const placeholder = placeholderProp ?? t("shell.project.select");
	const tip = tipProp ?? t("shell.project.label");
	const manageLabel = manageLabelProp ?? t("shell.project.open");
	const current = workspaces.find((ws) => ws.id === value) ?? null;
	const label = current ? current.name : placeholder;
	return (
		<Dropdown
			className={`project-select ${triggerVariant === "field" ? "selector-field" : "selector-compact"}${className ? ` ${className}` : ""}`}
			title={tip}
			direction={direction}
			disabled={disabled}
			trigger={
				<span className="selector-trigger">
					<Icon name="folder" size={12} />
					<span className="selector-label">{label}</span>
					{current?.kind === "ssh" && <span className="badge accent">SSH</span>}
				</span>
			}
		>
			{(close) => (
				<>
					<div className="dropdown-label">{t("shell.project.listLabel", { count: workspaces.length })}</div>
					{emptyOption && (
						<button
							type="button"
							className={`dropdown-item${value === "" ? " selected" : ""}`}
							onClick={() => {
								onChange("");
								close();
							}}
						>
							<span className="di-main">{emptyOption}</span>
							{value === "" && (
								<span className="di-check">
									<Icon name="check" size={12} />
								</span>
							)}
						</button>
					)}
					{workspaces.length === 0 && <div className="selector-empty">{t("shell.project.noProjects")}</div>}
					{workspaces.map((ws) => {
						const selected = ws.id === value;
						return (
							<button
								key={ws.id}
								type="button"
								className={`dropdown-item${selected ? " selected" : ""}`}
								title={ws.path}
								onClick={() => {
									onChange(ws.id);
									close();
								}}
							>
								<span className="di-main selector-option-main">
									<span className="selector-option-name">
										<Icon name="folder" size={12} />
										<span className="selector-option-label">{ws.name}</span>
										{ws.kind === "ssh" && <span className="badge accent">SSH</span>}
									</span>
									<span className="di-sub mono">{shortPath(ws.path, 48)}</span>
								</span>
								{selected && (
									<span className="di-check">
										<Icon name="check" size={12} />
									</span>
								)}
							</button>
						);
					})}
					{onManage && (
						<>
							<div className="dropdown-divider" />
							<button
								type="button"
								className="dropdown-item"
								onClick={() => {
									close();
									onManage();
								}}
							>
								<span className="di-main">
									<Icon name="folder-open" size={12} /> {manageLabel}
								</span>
							</button>
						</>
					)}
				</>
			)}
		</Dropdown>
	);
}
