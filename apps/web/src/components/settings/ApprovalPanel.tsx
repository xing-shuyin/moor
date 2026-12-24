import type { ApprovalRule } from "@app/protocol";
import { Icon } from "../Icon";
import { isValidRegex, newApprovalRule } from "./shared";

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
					<h2 className="settings-title">工具审批</h2>
					<span className="settings-tok">
						{enabled ? `已开启 · ${enabledCount}/${rules.length} 条规则生效` : "已关闭 · 所有工具直接执行"}
					</span>
					<span
						className="settings-help"
						data-tip="开启后，主对话执行 bash 或 bg_task start 前，会用下面启用的规则依次匹配命令（不区分大小写的正则）；命中则弹出审批卡片等待批准/拒绝。子代理不能询问用户，命中规则会被直接拒绝。关闭后不再审批，所有工具调用直接执行。更改自动保存，下一轮对话生效。"
						tabIndex={0}
					>
						<Icon name="help" size={14} />
					</span>
				</div>
			</header>

			<section className="settings-group">
				<div className="settings-group-head">
					<span className="settings-group-title">总开关</span>
					<span className="settings-group-meta">bash / bg_task 启动命令</span>
				</div>
				<div className="settings-rows">
					<div className="settings-row" data-approval-row="enabled">
						<div className="row-main">
							<div className="row-title-line">
								<span className="row-title">开启工具审批</span>
								<span className={`badge ${enabled ? "green" : ""}`}>{enabled ? "已开启" : "已关闭"}</span>
							</div>
							<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
								开启时，命中下方启用规则的危险命令需要你批准后才会执行；关闭时跳过所有审批规则，模型直接执行命令（子代理同样不再受规则拦截）。
							</div>
						</div>
						<div className="row-side">
							<button
								type="button"
								role="switch"
								aria-checked={enabled}
								aria-label="开启工具审批"
								className={`switch${enabled ? " on" : ""}`}
								onClick={() => onEnabledChange(!enabled)}
							/>
						</div>
					</div>
				</div>
			</section>

			<section className="settings-group">
				<div className="settings-group-head">
					<span className="settings-group-title">审批规则</span>
					<span className="settings-group-meta">
						按顺序用正则匹配命令（不区分大小写）；命中后弹出审批卡片（子代理中直接拒绝）
					</span>
					<span className="spacer" />
					<button type="button" className="btn sm" data-tip="新增一条自定义审批规则" onClick={addRule}>
						<Icon name="plus" size={12} /> 新增规则
					</button>
					<button
						type="button"
						className="btn sm"
						disabled={!customized}
						data-tip="恢复为内置的默认审批规则列表"
						onClick={resetDefaults}
					>
						<Icon name="rotate-ccw" size={12} /> 恢复默认规则
					</button>
				</div>
				<div className={`settings-rows approval-rule-list${enabled ? "" : " is-off"}`}>
					{visible.length === 0 && (
						<div className="settings-empty">
							{q ? `没有匹配「${query.trim()}」的审批规则。` : "还没有审批规则：点击「新增规则」添加一条。"}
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
										aria-label={isOn ? "停用规则" : "启用规则"}
										aria-pressed={isOn}
										data-tip={isOn ? "点击停用这条规则" : "点击启用这条规则"}
										onClick={() => patchRule(rule.id, { enabled: !isOn })}
									>
										<Icon name={isOn ? "check" : "minus"} size={13} />
									</button>
									<input
										className="input approval-rule-label"
										value={rule.label}
										placeholder="规则名称"
										aria-label="规则名称"
										spellCheck={false}
										onChange={(e) => patchRule(rule.id, { label: e.target.value })}
									/>
									{rule.builtin && <span className="badge accent">内置</span>}
									{!isOn && <span className="row-mod off">已停用</span>}
									<span className="spacer" />
									<button
										type="button"
										className="icon-btn sm"
										data-tip="删除规则"
										data-tip-align="end"
										aria-label="删除规则"
										onClick={() => removeRule(rule.id)}
									>
										<Icon name="trash" size={12} />
									</button>
								</div>
								<div className="approval-rule-line">
									<span className="approval-rule-key">正则</span>
									<input
										className="input mono approval-rule-pattern"
										value={rule.pattern}
										placeholder="如 \\brm\\s+-rf\\b"
										aria-label="正则表达式"
										spellCheck={false}
										onChange={(e) => patchRule(rule.id, { pattern: e.target.value })}
									/>
									<span className={`approval-rule-validity ${valid ? "ok" : "err"}`}>
										{valid ? "有效" : pattern ? "正则无效" : "待填写"}
									</span>
								</div>
								<div className="approval-rule-line">
									<span className="approval-rule-key">说明</span>
									<input
										className="input approval-rule-reason"
										value={rule.reason}
										placeholder="命中时显示的拦截原因"
										aria-label="拦截说明"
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
