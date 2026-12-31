import type { MessageKey } from "./../../i18n";
import type { ConversationPermission } from "@app/protocol";
import { Dropdown } from "../Dropdown";
import { Icon } from "../Icon";
import { t } from "../../i18n";

export interface PermissionOption {
	readonly value: ConversationPermission;
	readonly label: string;
	readonly hint: string;
	readonly icon: string;
}

const PERMISSION_OPTION_DEFS: readonly { value: ConversationPermission; labelKey: string; hintKey: string; icon: string }[] = [
	{ value: "full", labelKey: "shell.perm.full.label", hintKey: "shell.perm.full.hint", icon: "shield" },
	{ value: "workspace", labelKey: "shell.perm.workspace.label", hintKey: "shell.perm.workspace.hint", icon: "folder" },
	{ value: "readonly", labelKey: "shell.perm.readonly.label", hintKey: "shell.perm.readonly.hint", icon: "eye" },
];

function resolvePermissionOptions(): PermissionOption[] {
	return PERMISSION_OPTION_DEFS.map((o) => ({ value: o.value, label: t((o.labelKey) as MessageKey), hint: t((o.hintKey) as MessageKey), icon: o.icon }));
}

export const PERMISSION_OPTIONS: readonly PermissionOption[] = new Proxy([] as PermissionOption[], {
	get(_target, prop, receiver) {
		const list = resolvePermissionOptions();
		const value = Reflect.get(list, prop, receiver);
		return typeof value === "function" ? value.bind(list) : value;
	},
	ownKeys() {
		return Reflect.ownKeys(resolvePermissionOptions());
	},
	getOwnPropertyDescriptor(_target, prop) {
		return Object.getOwnPropertyDescriptor(resolvePermissionOptions(), prop) ?? { enumerable: true, configurable: true };
	},
});

export function permissionOption(value: ConversationPermission | null | undefined): PermissionOption {
	const list = resolvePermissionOptions();
	return list.find((option) => option.value === value) ?? list[1]!;
}

export function permissionLabel(value: ConversationPermission | null | undefined): string {
	return permissionOption(value).label;
}

export interface PermissionSelectProps {
	value: ConversationPermission;
	onChange: (permission: ConversationPermission) => void;
	direction?: "up" | "down";
	disabled?: boolean;
	className?: string;
	title?: string;
}

/** Composer selector for the conversation's permission mode (full / workspace / read-only). */
export function PermissionSelect({
	value,
	onChange,
	direction = "up",
	disabled,
	className,
	title: titleProp,
}: PermissionSelectProps) {
	const title = titleProp ?? t("shell.perm.title");
	const current = permissionOption(value);
	return (
		<Dropdown
			className={`permission-select selector-compact${className ? ` ${className}` : ""}`}
			title={title}
			direction={direction}
			disabled={disabled}
			trigger={
				<span className="selector-trigger">
					<Icon name={current.icon} size={12} />
					<span className="selector-label">{current.label}</span>
				</span>
			}
		>
			{(close) => (
				<div className="permission-menu">
					<div className="dropdown-label permission-menu-head">{t("shell.perm.title")}</div>
					{PERMISSION_OPTIONS.map((option) => (
						<button
							key={option.value}
							type="button"
							className={`dropdown-item${option.value === value ? " selected" : ""}`}
							onClick={() => {
								onChange(option.value);
								close();
							}}
						>
							<span className="permission-option-icon">
								<Icon name={option.icon} size={13} />
							</span>
							<span className="di-main permission-option-main">
								<span>{option.label}</span>
								<span className="permission-option-hint">{option.hint}</span>
							</span>
							{option.value === value && (
								<span className="di-check">
									<Icon name="check" size={12} />
								</span>
							)}
						</button>
					))}
				</div>
			)}
		</Dropdown>
	);
}
