import type { MessageKey } from "./../../i18n";
import type { MagpieModel, ThinkingLevel } from "@app/protocol";
import { acpAgentFromModel, acpModelSpec } from "@app/protocol";
import { Dropdown } from "../Dropdown";
import { Icon } from "../Icon";
import { shortModelName } from "../../format";
import { formatQuotaBadgeLabel, quotaTone, quotaTooltip, useMagpieQuotas } from "../../features/magpie/quota";
import { t } from "../../i18n";

/** Minimal ACP agent shape shown in model selectors (from `/api/acp/agents`). */
export interface ModelSelectAcpAgent {
	id: string;
	name?: string;
	description?: string;
}

interface ThinkingOptionDef { value: ThinkingLevel; labelKey: string; hintKey: string }
const THINKING_OPTION_DEFS: ThinkingOptionDef[] = [
	{ value: "off", labelKey: "shell.model.thinking.off.label", hintKey: "shell.model.thinking.off.hint" },
	{ value: "minimal", labelKey: "shell.model.thinking.minimal.label", hintKey: "shell.model.thinking.minimal.hint" },
	{ value: "low", labelKey: "shell.model.thinking.low.label", hintKey: "shell.model.thinking.low.hint" },
	{ value: "medium", labelKey: "shell.model.thinking.medium.label", hintKey: "shell.model.thinking.medium.hint" },
	{ value: "high", labelKey: "shell.model.thinking.high.label", hintKey: "shell.model.thinking.high.hint" },
	{ value: "xhigh", labelKey: "shell.model.thinking.xhigh.label", hintKey: "shell.model.thinking.xhigh.hint" },
];

function resolveThinkingOptions(): { value: ThinkingLevel; label: string; hint: string }[] {
	return THINKING_OPTION_DEFS.map((o) => ({ value: o.value, label: t((o.labelKey) as MessageKey), hint: t((o.hintKey) as MessageKey) }));
}

export const THINKING_OPTIONS: readonly { value: ThinkingLevel; label: string; hint: string }[] = new Proxy(
	[] as { value: ThinkingLevel; label: string; hint: string }[],
	{
		get(_target, prop, receiver) {
			const list = resolveThinkingOptions();
			const value = Reflect.get(list, prop, receiver);
			return typeof value === "function" ? value.bind(list) : value;
		},
		ownKeys() {
			return Reflect.ownKeys(resolveThinkingOptions());
		},
		getOwnPropertyDescriptor(_target, prop) {
			return Object.getOwnPropertyDescriptor(resolveThinkingOptions(), prop) ?? { enumerable: true, configurable: true };
		},
	},
);

export function thinkingLabel(level: ThinkingLevel | null | undefined): string {
	if (!level) return t("shell.model.default");
	return resolveThinkingOptions().find((opt) => opt.value === level)?.label ?? level;
}

export interface ModelSelectProps {
	models: readonly MagpieModel[];
	/** Selected model id; null = no explicit model (default / placeholder). */
	value: string | null;
	onChange: (modelId: string | null) => void;
	/** When provided, the same dropdown also lets the user pick the thinking level (思考强度). */
	thinking?: ThinkingLevel | null;
	onThinkingChange?: (level: ThinkingLevel | null) => void;
	/** Include a "默认模型（不指定）" option (value null) — for schedules / fallbacks. */
	allowDefault?: boolean;
	defaultLabel?: string;
	/** Include a "默认" thinking option (null) — for schedules where the level can be left unset. */
	allowThinkingDefault?: boolean;
	/** Label shown when no model is selected and `allowDefault` is off. */
	placeholder?: string;
	direction?: "up" | "down";
	/** "chip" (compact composer-style) or "field" (full-width form input look). */
	triggerVariant?: "chip" | "field";
	disabled?: boolean;
	className?: string;
	title?: string;
	/** Optional footer action in the model list (e.g. "前往模型供应商"). */
	onManageModels?: () => void;
	manageLabel?: string;
	/** Optional ACP agents appended as `acp:<id>` choices (auto-mode role models). */
	acpAgents?: readonly ModelSelectAcpAgent[];
}

/**
 * Shared model + thinking-strength selector. Used by the composer (chip variant, opens upward) and by
 * forms such as scheduled tasks (field variant, optional default model / default thinking).
 */
export function ModelSelect({
	models,
	value,
	onChange,
	thinking,
	onThinkingChange,
	allowDefault = false,
	defaultLabel: defaultLabelProp,
	allowThinkingDefault = false,
	placeholder: placeholderProp,
	direction = "up",
	triggerVariant = "chip",
	disabled,
	className,
	title: titleProp,
	onManageModels,
	manageLabel: manageLabelProp,
	acpAgents,
}: ModelSelectProps) {
	const defaultLabel = defaultLabelProp ?? t("shell.model.defaultModel");
	const placeholder = placeholderProp ?? t("shell.model.selectModel");
	const title = titleProp ?? t("shell.model.model");
	const manageLabel = manageLabelProp ?? t("shell.model.manageProviders");
	const acpAgentId = acpAgentFromModel(value);
	const acpAgent = acpAgentId ? acpAgents?.find((agent) => agent.id === acpAgentId) : undefined;
	const { quotas } = useMagpieQuotas();
	const current = value && !acpAgentId ? (models.find((m) => m.id === value) ?? null) : null;
	const modelLabel = value
		? acpAgentId
			? `ACP · ${acpAgent?.name?.trim() || acpAgentId}`
			: (current?.name ?? shortModelName(value))
		: allowDefault
			? defaultLabel
			: placeholder;
	/**
	 * With a thinking selector present the menu stays open after picking a model, so the thinking
	 * strength row right below can be adjusted in the same visit (one popover instead of two).
	 */
	const pickModel = (id: string | null, close: () => void) => {
		onChange(id);
		if (!onThinkingChange) close();
	};
	return (
		<Dropdown
			className={`model-select ${triggerVariant === "field" ? "selector-field" : "selector-compact"}${className ? ` ${className}` : ""}`}
			title={title}
			direction={direction}
			disabled={disabled}
			trigger={
				<span className="selector-trigger">
					<Icon name="cpu" size={12} />
					<span className="selector-label">{modelLabel}</span>
					{onThinkingChange && (
						<>
							<span className="selector-sep">·</span>
							<span className="selector-thinking">{acpAgentId ? "ACP Agent" : thinkingLabel(thinking)}</span>
						</>
					)}
				</span>
			}
		>
			{(close) => (
				<div className="model-menu">
					<div className="model-menu-head">
						<div className="dropdown-label">{t("shell.model.magpieModels", { count: models.length })}</div>
						{/* Explicit close button: on mobile a tap outside lands on the conversation and mis-activates it. */}
						<button
							type="button"
							className="icon-btn sm model-menu-close"
							aria-label={t("common.close")}
							onClick={() => close()}
						>
							<Icon name="x" size={13} optical />
						</button>
					</div>
					<div className="model-menu-list">
						{allowDefault && (
							<button
								type="button"
								className={`dropdown-item${value === null ? " selected" : ""}`}
								onClick={() => pickModel(null, close)}
							>
								<span className="di-main">{t("shell.model.defaultCurrentFirst", { label: defaultLabel })}</span>
								{value === null && (
									<span className="di-check">
										<Icon name="check" size={12} />
									</span>
								)}
							</button>
						)}
						{models.length === 0 && (
							<button
								type="button"
								className="dropdown-item"
								onClick={() => {
									close();
									onManageModels?.();
								}}
							>
								<span className="di-main">{t("shell.model.notConfigured")}{onManageModels ? t("shell.model.goToProviders") : ""}</span>
							</button>
						)}
						{models.map((model) => {
							const quota = quotas.get(model.provider);
							const badgeLabel = formatQuotaBadgeLabel(quota);
							const tone = quota?.badge ? quotaTone(quota.badge.used) : "ok";
							return (
								<button
									key={model.id}
									type="button"
									className={`dropdown-item${model.id === value ? " selected" : ""}`}
									title={model.id}
									onClick={() => pickModel(model.id, close)}
								>
									<span className="di-main">{model.name}</span>
									{model.free && (
										<span className="di-free" title={t("shell.model.freeModel")} aria-label={t("shell.model.freeModel")}>
											<Icon name="zap" size={11} />
										</span>
									)}
									<span className="di-sub">{model.provider}</span>
									{badgeLabel && quota && (
										<span className={`di-quota quota-${tone}`} title={quotaTooltip(quota)}>
											{badgeLabel}
										</span>
									)}
									{model.id === value && (
										<span className="di-check">
											<Icon name="check" size={12} />
										</span>
									)}
								</button>
							);
						})}
						{acpAgents && acpAgents.length > 0 && (
							<>
								<div className="dropdown-divider" />
								<div className="dropdown-label">ACP Agent（{acpAgents.length}）</div>
								{acpAgents.map((agent) => {
									const spec = acpModelSpec(agent.id);
									return (
										<button
											key={spec}
											type="button"
											className={`dropdown-item${value === spec ? " selected" : ""}`}
											title={agent.description || spec}
											onClick={() => pickModel(spec, close)}
										>
											<span className="di-main">
												<Icon name="cpu" size={12} /> {agent.name?.trim() || agent.id}
											</span>
											<span className="di-sub">ACP · {agent.id}</span>
											{value === spec && (
												<span className="di-check">
													<Icon name="check" size={12} />
												</span>
											)}
										</button>
									);
								})}
							</>
						)}
						{onManageModels && models.length > 0 && (
							<>
								<div className="dropdown-divider" />
								<button
									type="button"
									className="dropdown-item"
									onClick={() => {
										close();
										onManageModels();
									}}
								>
									<span className="di-main">
										<Icon name="cpu" size={12} /> {manageLabel}
									</span>
								</button>
							</>
						)}
					</div>
					{onThinkingChange && acpAgentId && (
						<div className="model-menu-thinking">
							<div className="dropdown-divider" />
							<div className="dropdown-label">{t("shell.model.acpManaged")}</div>
						</div>
					)}
					{onThinkingChange && !acpAgentId && (
						<div className="model-menu-thinking">
							<div className="dropdown-divider" />
							<div className="dropdown-label">
								{t("shell.model.thinkingEffort")}
								{current && !current.reasoning ? t("shell.model.thinkingUnsupported") : ""}
							</div>
							<div className="thinking-chips" role="radiogroup" aria-label={t("shell.model.thinkingEffort")}>
								{allowThinkingDefault && (
									<button
										type="button"
										role="radio"
										aria-checked={thinking === null || thinking === undefined}
										className={`thinking-chip${thinking === null || thinking === undefined ? " selected" : ""}`}
										title={t("shell.model.thinkingDefaultTip")}
										onClick={() => {
											onThinkingChange(null);
											close();
										}}
									>
										{t("shell.model.default")}
									</button>
								)}
								{THINKING_OPTIONS.map((opt) => (
									<button
										key={opt.value}
										type="button"
										role="radio"
										aria-checked={thinking === opt.value}
										className={`thinking-chip${thinking === opt.value ? " selected" : ""}`}
										title={`${opt.label} · ${opt.hint}`}
										onClick={() => {
											onThinkingChange(opt.value);
											close();
										}}
									>
										{opt.label}
									</button>
								))}
							</div>
						</div>
					)}
				</div>
			)}
		</Dropdown>
	);
}
