import type { ApprovalRule } from "@app/protocol";
import { Icon } from "../Icon";
import { isValidRegex, newApprovalRule } from "./shared";
import { useI18n } from "../../i18n";

export interface ApprovalPanelProps {
	enabled: boolean;
	onEnabledChange: (value: boolean) => void;
	rules: ApprovalRule[];
	defaults: ApprovalRule[];
	onRulesChange: (rules: ApprovalRule[]) => void;
	query: string;
}

function normalizeRules(rules: readonly ApprovalRule[]): string {
	return JSON.stringify(
		rules.map((r) => ({
			id: r.id,
			label: r.label,
			pattern: r.pattern,
			reason: r.reason,
			enabled: r.enabled !== false,
			builtin: r.builtin === true,
		})),
	);
}

/**
 * Settings → 工具审批: master switch for tool approval plus the editable rule list (regex matched against
 * bash / bg_task start commands). Changes auto-save and apply to the next turn.
 */
export function ApprovalPanel({ enabled, onEnabledChange, rules, defaults, onRulesChange, query }: ApprovalPanelProps) {
	const { t } = useI18n();
	const q = query.trim().toLowerCase();
	const visible = q
		? rules.filter((rule) => [rule.label, rule.pattern, rule.reason, rule.id].some((text) => text.toLowerCase().includes(q)))
		: rules;
	const customized = normalizeRules(rules) !== normalizeRules(defaults);
	const enabledCount = rules.filter((rule) => rule.enabled !== false).length;

	const patchRule = (id: string, patch: Partial<ApprovalRule>) => {
		onRulesChange(rules.map((rule) => (rule.id === id ? { ...rule, ...patch } : rule)));
	};
	const removeRule = (id: string) => onRulesChange(rules.filter((rule) => rule.id !== id));
	const addRule = () => onRulesChange([...rules, newApprovalRule()]);
	const resetDefaults = () => onRulesChange(defaults.map((rule) => ({ ...rule })));

	return (
		<div className="settings-panel approval-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">{t("settings.approval.title")}</h2>
					<span className="settings-tok">
						{enabled ? t("settings.approval.summaryOn", { enabled: enabledCount, total: rules.length }) : t("settings.approval.summaryOff")}
					</span>
					<span
						className="settings-help"
						data-tip={t("settings.approval.helpTip")}
						tabIndex={0}
					>
						<Icon name="help" size={14} />
					</span>
				</div>
			</header>

			<section className="settings-group">
				<div className="settings-group-head">
					<span className="settings-group-title">{t("settings.approval.masterSwitch")}</span>
					<span className="settings-group-meta">{t("settings.approval.masterMeta")}</span>
				</div>
				<div className="settings-rows">
					<div className="settings-row" data-approval-row="enabled">
						<div className="row-main">
							<div className="row-title-line">
								<span className="row-title">{t("settings.approval.enableApproval")}</span>
								<span className={`badge ${enabled ? "green" : ""}`}>{enabled ? t("settings.approval.enabled") : t("settings.approval.disabled")}</span>
							</div>
							<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
								{t("settings.approval.enableDesc")}
							</div>
						</div>
						<div className="row-side">
							<button
								type="button"
								role="switch"
								aria-checked={enabled}
								aria-label={t("settings.approval.enableApproval")}
								className={`switch${enabled ? " on" : ""}`}
								onClick={() => onEnabledChange(!enabled)}
							/>
						</div>
					</div>
				</div>
			</section>

			<section className="settings-group">
				<div className="settings-group-head">
					<span className="settings-group-title">{t("settings.approval.rulesTitle")}</span>
					<span className="settings-group-meta">
						{t("settings.approval.rulesMeta")}
					</span>
					<span className="spacer" />
					<button type="button" className="btn sm" data-tip={t("settings.approval.addTip")} onClick={addRule}>
						<Icon name="plus" size={12} /> {t("settings.approval.addRule")}
					</button>
					<button
						type="button"
						className="btn sm"
						disabled={!customized}
						data-tip={t("settings.approval.resetTip")}
						onClick={resetDefaults}
					>
						<Icon name="rotate-ccw" size={12} /> {t("settings.approval.resetDefaults")}
					</button>
				</div>
				<div className={`settings-rows approval-rule-list${enabled ? "" : " is-off"}`}>
					{visible.length === 0 && (
						<div className="settings-empty">
							{q ? t("settings.approval.noMatch", { query: query.trim() }) : t("settings.approval.empty")}
						</div>
					)}
					{visible.map((rule) => {
						const pattern = rule.pattern.trim();
						const valid = pattern.length > 0 && isValidRegex(pattern);
						const isOn = rule.enabled !== false;
						return (
							<div
								key={rule.id}
								className={`approval-rule-card${isOn ? "" : " off"}${valid ? "" : " invalid"}`}
								data-approval-rule-id={rule.id}
							>
								<div className="approval-rule-head">
									<button
										type="button"
										className={`row-check as-btn${isOn ? " on" : " off"}`}
										aria-label={isOn ? t("settings.approval.disableRuleAria") : t("settings.approval.enableRuleAria")}
										aria-pressed={isOn}
										data-tip={isOn ? t("settings.approval.disableRuleTip") : t("settings.approval.enableRuleTip")}
										onClick={() => patchRule(rule.id, { enabled: !isOn })}
									>
										<Icon name={isOn ? "check" : "minus"} size={13} />
									</button>
									<input
										className="input approval-rule-label"
										value={rule.label}
										placeholder={t("settings.approval.ruleName")}
										aria-label={t("settings.approval.ruleName")}
										spellCheck={false}
										onChange={(e) => patchRule(rule.id, { label: e.target.value })}
									/>
									{rule.builtin && <span className="badge accent">{t("settings.approval.builtin")}</span>}
									{!isOn && <span className="row-mod off">{t("settings.approval.ruleDisabled")}</span>}
									<span className="spacer" />
									<button
										type="button"
										className="icon-btn sm"
										data-tip={t("settings.approval.deleteRule")}
										data-tip-align="end"
										aria-label={t("settings.approval.deleteRule")}
										onClick={() => removeRule(rule.id)}
									>
										<Icon name="trash" size={12} />
									</button>
								</div>
								<div className="approval-rule-line">
									<span className="approval-rule-key">{t("settings.approval.regex")}</span>
									<input
										className="input mono approval-rule-pattern"
										value={rule.pattern}
										placeholder={t("settings.approval.regexPlaceholder")}
										aria-label={t("settings.approval.regexAria")}
										spellCheck={false}
										onChange={(e) => patchRule(rule.id, { pattern: e.target.value })}
									/>
									<span className={`approval-rule-validity ${valid ? "ok" : "err"}`}>
										{valid ? t("settings.approval.valid") : pattern ? t("settings.approval.invalid") : t("settings.approval.pending")}
									</span>
								</div>
								<div className="approval-rule-line">
									<span className="approval-rule-key">{t("settings.approval.reason")}</span>
									<input
										className="input approval-rule-reason"
										value={rule.reason}
										placeholder={t("settings.approval.reasonPlaceholder")}
										aria-label={t("settings.approval.reasonAria")}
										spellCheck={false}
										onChange={(e) => patchRule(rule.id, { reason: e.target.value })}
									/>
								</div>
							</div>
						);
					})}
				</div>
			</section>
		</div>
	);
}
