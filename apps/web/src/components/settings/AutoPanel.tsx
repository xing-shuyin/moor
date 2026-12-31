import type { MessageKey } from "./../../i18n";
import { useEffect, useState } from "react";
import type { AutoSettings, MagpieModel, NumericAutoSettingKey } from "@app/protocol";
import { AUTO_SETTINGS_RANGES, DEFAULT_AUTO_SETTINGS, normalizeAutoSettings } from "@app/protocol";
import { Icon } from "../Icon";
import { ModelSelect, type ModelSelectAcpAgent } from "../selectors";
import { useI18n } from "../../i18n";

export interface AutoPanelProps {
	settings: AutoSettings;
	models: readonly MagpieModel[];
	onChange: (next: AutoSettings) => void;
	query: string;
}

interface FieldDef {
	key: NumericAutoSettingKey;
	titleKey: string;
	descKey: string;
	unitKey?: string;
}

const BUDGET_FIELDS: FieldDef[] = [
	{
		key: "maxIterationsPerMilestone",
		titleKey: "settings.auto.budget.maxIterationsPerMilestone.title",
		descKey: "settings.auto.budget.maxIterationsPerMilestone.desc",
		unitKey: "settings.auto.unit.iterations",
	},
	{
		key: "maxTotalIterations",
		titleKey: "settings.auto.budget.maxTotalIterations.title",
		descKey: "settings.auto.budget.maxTotalIterations.desc",
		unitKey: "settings.auto.unit.iterations",
	},
	{
		key: "maxTokens",
		titleKey: "settings.auto.budget.maxTokens.title",
		descKey: "settings.auto.budget.maxTokens.desc",
		unitKey: "settings.auto.unit.tokens",
	},
	{
		key: "maxWallClockMin",
		titleKey: "settings.auto.budget.maxWallClockMin.title",
		descKey: "settings.auto.budget.maxWallClockMin.desc",
		unitKey: "settings.auto.unit.minutes",
	},
	{
		key: "maxAuditsPerMilestone",
		titleKey: "settings.auto.budget.maxAuditsPerMilestone.title",
		descKey: "settings.auto.budget.maxAuditsPerMilestone.desc",
		unitKey: "settings.auto.unit.times",
	},
];

const TIMEOUT_FIELDS: FieldDef[] = [
	{
		key: "iterationTimeoutMin",
		titleKey: "settings.auto.timeout.iterationTimeoutMin.title",
		descKey: "settings.auto.timeout.iterationTimeoutMin.desc",
		unitKey: "settings.auto.unit.minutes",
	},
	{
		key: "draftTimeoutMin",
		titleKey: "settings.auto.timeout.draftTimeoutMin.title",
		descKey: "settings.auto.timeout.draftTimeoutMin.desc",
		unitKey: "settings.auto.unit.minutes",
	},
	{
		key: "auditTimeoutMin",
		titleKey: "settings.auto.timeout.auditTimeoutMin.title",
		descKey: "settings.auto.timeout.auditTimeoutMin.desc",
		unitKey: "settings.auto.unit.minutes",
	},
	{
		key: "checkTimeoutSec",
		titleKey: "settings.auto.timeout.checkTimeoutSec.title",
		descKey: "settings.auto.timeout.checkTimeoutSec.desc",
		unitKey: "settings.auto.unit.seconds",
	},
];

/** Settings → 自动任务: default budget, timeouts and role models for auto-mode runs. */
export function AutoPanel({ settings, models, onChange, query }: AutoPanelProps) {
	const { t, locale } = useI18n();
	const q = query.trim().toLowerCase();
	const matches = (...texts: string[]) => !q || texts.some((text) => text.toLowerCase().includes(q));
	const [acpAgents, setAcpAgents] = useState<readonly ModelSelectAcpAgent[]>([]);
	useEffect(() => {
		let cancelled = false;
		fetch("/api/acp/agents")
			.then((res) => (res.ok ? res.json() : null))
			.then((data: unknown) => {
				if (cancelled || !data || typeof data !== "object") return;
				const list = (data as { agents?: unknown }).agents;
				if (!Array.isArray(list)) return;
				const parsed: ModelSelectAcpAgent[] = [];
				for (const item of list) {
					if (!item || typeof item !== "object") continue;
					const raw = item as { id?: unknown; name?: unknown; description?: unknown };
					if (typeof raw.id !== "string" || !raw.id.trim()) continue;
					parsed.push({
						id: raw.id.trim(),
						...(typeof raw.name === "string" ? { name: raw.name } : {}),
						...(typeof raw.description === "string" ? { description: raw.description } : {}),
					});
				}
				setAcpAgents(parsed);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, []);

	const setRoleModel = (role: "draft" | "executor" | "auditor", value: string | null) => {
		onChange(normalizeAutoSettings({ ...settings, models: { ...settings.models, [role]: value } }));
	};
	const roleModelFields = [
		{
			key: "draft",
			title: t("settings.auto.model.draft.title"),
			desc: t("settings.auto.model.draft.desc"),
		},
		{
			key: "executor",
			title: t("settings.auto.model.executor.title"),
			desc: t("settings.auto.model.executor.desc"),
		},
		{
			key: "auditor",
			title: t("settings.auto.model.auditor.title"),
			desc: t("settings.auto.model.auditor.desc"),
		},
	] as const;
	const roleModelRows = roleModelFields
		.map((field) => {
			if (!matches(field.title, field.desc, field.key, t("settings.auto.model.keywordRole"), t("settings.auto.model.keywordModel"), "ACP", "models")) return null;
			const value = settings.models[field.key];
			return (
				<div className="settings-row" key={`model-${field.key}`} data-auto-row={`model-${field.key}`}>
					<div className="row-main">
						<div className="row-title-line">
							<span className="row-title">{field.title}</span>
							<span className={`badge${value ? " green" : ""}`}>
								{value ? (value.startsWith("acp:") ? `ACP · ${value.slice(4)}` : t("settings.auto.badge.specified")) : t("settings.auto.badge.followTask")}
							</span>
						</div>
						<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
							{field.desc}
						</div>
						<div className="faint mono" style={{ fontSize: 11, marginTop: 4 }}>
							{t("settings.auto.model.defaultHint", { count: acpAgents.length })}
						</div>
					</div>
					<div className="row-side" style={{ alignItems: "center" }}>
						<ModelSelect
							models={models}
							acpAgents={acpAgents}
							value={value}
							onChange={(next) => setRoleModel(field.key, next)}
							allowDefault
							defaultLabel={t("settings.auto.badge.followTask")}
							direction="down"
							triggerVariant="field"
							title={field.title}
							placeholder={t("settings.auto.badge.followTask")}
						/>
					</div>
				</div>
			);
		})
		.filter(Boolean);
	const setField = (key: NumericAutoSettingKey, raw: number) => {
		const range = AUTO_SETTINGS_RANGES[key];
		const value = Math.round(Math.min(range.max, Math.max(range.min, raw)));
		onChange(normalizeAutoSettings({ ...settings, [key]: value }));
	};

	const renderField = (field: FieldDef) => {
		const title = t((field.titleKey) as MessageKey);
		const desc = t((field.descKey) as MessageKey);
		if (!matches(title, desc, field.key)) return null;
		const range = AUTO_SETTINGS_RANGES[field.key];
		const value = settings[field.key];
		return (
			<div className="settings-row" key={field.key} data-auto-row={field.key}>
				<div className="row-main">
					<div className="row-title-line">
						<span className="row-title">{title}</span>
						<span className="badge mono">
							{value} {field.unitKey ? t((field.unitKey) as MessageKey) : ""}
						</span>
					</div>
					<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
						{desc}
					</div>
					<div className="faint mono" style={{ fontSize: 11.5, marginTop: 4 }}>
						{t("settings.auto.rangeHint", { min: range.min, max: range.max, defaultValue: DEFAULT_AUTO_SETTINGS[field.key] })}
					</div>
				</div>
				<div className="row-side">
					<div className="collab-depth-control">
						<button
							type="button"
							className="icon-btn sm"
							aria-label={t("settings.auto.aria.decrease", { title })}
							disabled={value <= range.min}
							onClick={() => setField(field.key, value - 1)}
						>
							<Icon name="minus" size={12} />
						</button>
						<input
							className="input collab-depth-input auto-setting-input"
							type="number"
							min={range.min}
							max={range.max}
							step={1}
							value={value}
							aria-label={title}
							onChange={(e) => {
								const next = Number(e.target.value);
								if (Number.isFinite(next)) setField(field.key, next);
							}}
						/>
						<button
							type="button"
							className="icon-btn sm"
							aria-label={t("settings.auto.aria.increase", { title })}
							disabled={value >= range.max}
							onClick={() => setField(field.key, value + 1)}
						>
							<Icon name="plus" size={12} />
						</button>
					</div>
				</div>
			</div>
		);
	};

	const budgetRows = BUDGET_FIELDS.map(renderField).filter(Boolean);
	const timeoutRows = TIMEOUT_FIELDS.map(renderField).filter(Boolean);
	const showAutoConfirm = matches(t("settings.auto.autoConfirm.keyword"), t("settings.auto.autoConfirm.keyword2"), t("settings.auto.autoConfirm.keyword3"), t("settings.auto.autoConfirm.keyword4"), "autoConfirmCharter");
	const autoConfirmRow = showAutoConfirm ? (
		<div className="settings-row" key="autoConfirmCharter" data-auto-row="autoConfirmCharter">
			<div className="row-main">
				<div className="row-title-line">
					<span className="row-title">{t("settings.auto.autoConfirm.title")}</span>
					<span className={`badge ${settings.autoConfirmCharter ? "green" : ""}`}>{settings.autoConfirmCharter ? t("settings.auto.status.on") : t("settings.auto.status.off")}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
					{t("settings.auto.autoConfirm.desc1")}{t("settings.auto.autoConfirm.descBeforeTag")}<code>review: "ask"</code>{t("settings.auto.autoConfirm.descAfterTag")}
				</div>
				<div className="faint mono" style={{ fontSize: 11, marginTop: 4 }}>{t("settings.auto.autoConfirm.hint")}</div>
			</div>
			<div className="row-side">
				<button
					type="button"
					role="switch"
					aria-checked={settings.autoConfirmCharter}
					aria-label={t("settings.auto.autoConfirm.title")}
					className={`switch${settings.autoConfirmCharter ? " on" : ""}`}
					onClick={() => onChange(normalizeAutoSettings({ ...settings, autoConfirmCharter: !settings.autoConfirmCharter }))}
				/>
			</div>
		</div>
	) : null;

	const showAutoApply = matches(t("settings.auto.autoApply.keyword"), t("settings.auto.autoApply.keyword2"), t("settings.auto.group.delivery"), t("settings.auto.autoApply.keyword4"), "autoApply");
	const autoApplyRow = showAutoApply ? (
		<div className="settings-row" key="autoApply" data-auto-row="autoApply">
			<div className="row-main">
				<div className="row-title-line">
					<span className="row-title">{t("settings.auto.autoApply.title")}</span>
					<span className={`badge ${settings.autoApply ? "green" : ""}`}>{settings.autoApply ? t("settings.auto.status.on") : t("settings.auto.status.off")}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
					{t("settings.auto.autoApply.descBeforeBranch")}<code> auto/&lt;id&gt; </code>{t("settings.auto.autoApply.descAfterBranch")}
					{t("settings.auto.autoApply.desc2")}
				</div>
				<div className="faint mono" style={{ fontSize: 11, marginTop: 4 }}>
					{t("settings.auto.autoApply.hint")}
				</div>
			</div>
			<div className="row-side">
				<button
					type="button"
					role="switch"
					aria-checked={settings.autoApply}
					aria-label={t("settings.auto.autoApply.title")}
					className={`switch${settings.autoApply ? " on" : ""}`}
					onClick={() => onChange(normalizeAutoSettings({ ...settings, autoApply: !settings.autoApply }))}
				/>
			</div>
		</div>
	) : null;

	const showAutoNext = matches(t("settings.auto.autoNext.keyword"), t("settings.auto.autoNext.keyword2"), t("settings.auto.autoNext.keyword3"), t("settings.auto.autoNext.keyword4"), "autoNextTask");
	const autoNextRow = showAutoNext ? (
		<div className="settings-row" key="autoNextTask" data-auto-row="autoNextTask">
			<div className="row-main">
				<div className="row-title-line">
					<span className="row-title">{t("settings.auto.autoNext.title")}</span>
					<span className={`badge ${settings.autoNextTask ? "green" : ""}`}>{settings.autoNextTask ? t("settings.auto.status.on") : t("settings.auto.status.off")}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
					{t("settings.auto.autoNext.desc")}
				</div>
				<div className="faint mono" style={{ fontSize: 11, marginTop: 4 }}>
					{t("settings.auto.autoNext.hint")}
				</div>
			</div>
			<div className="row-side">
				<button
					type="button"
					role="switch"
					aria-checked={settings.autoNextTask}
					aria-label={t("settings.auto.autoNext.title")}
					className={`switch${settings.autoNextTask ? " on" : ""}`}
					onClick={() => onChange(normalizeAutoSettings({ ...settings, autoNextTask: !settings.autoNextTask }))}
				/>
			</div>
		</div>
	) : null;
	const showAutoPush = matches(t("settings.auto.autoPush.keyword"), t("settings.auto.autoPush.keyword2"), "PR", "autoPush");
	const autoPushRow = showAutoPush ? (
		<div className="settings-row" key="autoPush" data-auto-row="autoPush">
			<div className="row-main">
				<div className="row-title-line">
					<span className="row-title">{t("settings.auto.autoPush.title")}</span>
					<span className={`badge ${settings.autoPush ? "green" : ""}`}>{settings.autoPush ? t("settings.auto.status.on") : t("settings.auto.status.off")}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
					{t("settings.auto.autoPush.descBeforeBranch")}<code>auto/&lt;id&gt;</code>{t("settings.auto.autoPush.descBeforeRemote")}<code>origin</code>{t("settings.auto.autoPush.descBeforeCli")}<code> gh </code>{t("settings.auto.autoPush.descAfterCli")}
				</div>
				<div className="faint mono" style={{ fontSize: 11, marginTop: 4 }}>
					{t("settings.auto.autoPush.hint")}
				</div>
			</div>
			<div className="row-side">
				<button
					type="button"
					role="switch"
					aria-checked={settings.autoPush}
					aria-label={t("settings.auto.autoPush.title")}
					className={`switch${settings.autoPush ? " on" : ""}`}
					onClick={() => onChange(normalizeAutoSettings({ ...settings, autoPush: !settings.autoPush }))}
				/>
			</div>
		</div>
	) : null;

	const showCleanup = matches(t("settings.auto.cleanup.keyword"), t("settings.auto.cleanup.keyword2"), t("settings.auto.cleanup.keyword3"), "cleanupAfterApply");
	const cleanupRow = showCleanup ? (
		<div className="settings-row" key="cleanupAfterApply" data-auto-row="cleanupAfterApply">
			<div className="row-main">
				<div className="row-title-line">
					<span className="row-title">{t("settings.auto.cleanup.title")}</span>
					<span className={`badge ${settings.cleanupAfterApply ? "green" : ""}`}> {settings.cleanupAfterApply ? t("settings.auto.status.on") : t("settings.auto.status.off")}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
					{t("settings.auto.cleanup.descBeforePath")}<code>data/auto-runs/&lt;id&gt;/work</code>{t("settings.auto.cleanup.descAfterPath")}
				</div>
				<div className="faint mono" style={{ fontSize: 11, marginTop: 4 }}>
					{t("settings.auto.cleanup.hint")}
				</div>
			</div>
			<div className="row-side">
				<button
					type="button"
					role="switch"
					aria-checked={settings.cleanupAfterApply}
					aria-label={t("settings.auto.cleanup.title")}
					className={`switch${settings.cleanupAfterApply ? " on" : ""}`}
					onClick={() => onChange(normalizeAutoSettings({ ...settings, cleanupAfterApply: !settings.cleanupAfterApply }))}
				/>
			</div>
		</div>
	) : null;
	const deliveryRows = [autoConfirmRow, autoApplyRow, autoNextRow, autoPushRow, cleanupRow].filter(Boolean);

	return (
		<div className="settings-panel collab-panel auto-settings-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">{t("settings.auto.title")}</h2>
					<span className="settings-tok">{t("settings.auto.subtitle")}</span>
				</div>
				<button
					type="button"
					className="btn sm"
					title={t("settings.auto.resetTitle")}
					onClick={() => onChange(normalizeAutoSettings(undefined))}
				>
					<Icon name="rotate-ccw" size={12} /> {t("settings.auto.reset")}
				</button>
			</header>

			<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.6, marginBottom: 4 }}>
				{t("settings.auto.intro")}
			</div>

			{roleModelRows.length > 0 ? (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.auto.group.models")}</span>
						<span className="settings-group-meta">models · magpie / ACP</span>
					</div>
					<div className="settings-rows">{roleModelRows}</div>
				</section>
			) : null}

			{deliveryRows.length > 0 ? (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.auto.group.delivery")}</span>
						<span className="settings-group-meta">delivery</span>
					</div>
					<div className="settings-rows">{deliveryRows}</div>
				</section>
			) : null}

			{budgetRows.length > 0 ? (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.auto.group.budget")}</span>
						<span className="settings-group-meta">budget</span>
					</div>
					<div className="settings-rows">{budgetRows}</div>
				</section>
			) : null}

			{timeoutRows.length > 0 ? (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.auto.group.timeouts")}</span>
						<span className="settings-group-meta">timeouts</span>
					</div>
					<div className="settings-rows">{timeoutRows}</div>
				</section>
			) : null}

			{query.trim() && deliveryRows.length === 0 && budgetRows.length === 0 && timeoutRows.length === 0 && roleModelRows.length === 0 ? (
				<div className="settings-empty">{t("settings.auto.empty", { query: query.trim() })}</div>
			) : null}
		</div>
	);
}
