import type { ConversationPermission } from "@app/protocol";
import { Dropdown } from "../Dropdown";
import { Icon } from "../Icon";

export interface PermissionOption {
	readonly value: ConversationPermission;
	readonly label: string;
	readonly hint: string;
	readonly icon: string;
}

export const PERMISSION_OPTIONS: readonly PermissionOption[] = [
	{
		value: "full",
		label: "完全权限",
		hint: "可读写工作区之外的任意路径；危险命令仍受工具审批规则约束",
		icon: "shield",
	},
	{
		value: "workspace",
		label: "工作区权限",
		hint: "仅可访问当前工作区内的文件（默认）",
		icon: "folder",
	},
	{
		value: "readonly",
		label: "只读权限",
		hint: "仅使用只读工具，禁止写入文件与执行命令",
		icon: "eye",
	},
];

export function permissionOption(value: ConversationPermission | null | undefined): PermissionOption {
	return PERMISSION_OPTIONS.find((option) => option.value === value) ?? PERMISSION_OPTIONS[1]!;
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
	title = "对话权限",
}: PermissionSelectProps) {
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
					<div className="dropdown-label permission-menu-head">对话权限</div>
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
