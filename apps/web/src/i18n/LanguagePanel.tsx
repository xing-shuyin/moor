import { useEffect, useState } from "react";
import { BUILTIN_LOCALE_LABELS, isBuiltinLocale } from "@app/i18n";
import { useI18n, setLocalePreference, refreshPluginLocales } from "./index";

export interface LanguagePanelProps {
	onChanged?: (preference: string) => void;
	compact?: boolean;
}

export function LanguagePanel({ onChanged, compact }: LanguagePanelProps) {
	const { preference, locale, systemBuiltin, availableLocales, packMissing, t } = useI18n();
	const [saving, setSaving] = useState(false);

	useEffect(() => {
		void refreshPluginLocales();
	}, []);

	const handleChange = async (value: string) => {
		setSaving(true);
		onChanged?.(value);
		try {
			await setLocalePreference(value);
		} finally {
			setSaving(false);
		}
	};

	const labelOf = (loc: string) => (isBuiltinLocale(loc) ? BUILTIN_LOCALE_LABELS[loc] : loc);

	return (
		<div className="settings-panel language-panel">
			<div className="settings-row settings-row-stack">
				<div className="settings-row-info">
					<div className="settings-row-label">{t("settings.locale.label")}</div>
					<div className="settings-row-desc">{t("settings.locale.description")}</div>
				</div>
				<div className="language-options">
					<label className={`language-option${preference === "system" ? " active" : ""}`}>
						<input type="radio" name="ui-locale" value="system" checked={preference === "system"} disabled={saving} onChange={() => void handleChange("system")} />
						<div>
							<div className="language-option-title">{t("settings.locale.system")}</div>
							<div className="language-option-sub">{t("settings.locale.systemHint", { locale: labelOf(systemBuiltin) })}</div>
						</div>
					</label>
					{availableLocales.map((opt) => (
						<label key={opt.locale} className={`language-option${preference === opt.locale ? " active" : ""}`}>
							<input type="radio" name="ui-locale" value={opt.locale} checked={preference === opt.locale} disabled={saving} onChange={() => void handleChange(opt.locale)} />
							<div style={{ flex: 1 }}>
								<div className="language-option-title">
									{opt.label}
									{opt.source === "plugin" && <span className="language-pack-badge">{t("settings.locale.pluginLanguageTag")}</span>}
								</div>
								{opt.source === "plugin" && typeof opt.hostCoverage === "number" && (
									<div className="language-option-sub">{t("settings.locale.completion", { percent: opt.hostCoverage })}</div>
								)}
							</div>
						</label>
					))}
				</div>
				{packMissing && (
					<div className="language-pack-warning" role="status">
						<strong>{t("settings.locale.packMissingTitle")}</strong>
						<div>{t("settings.locale.packMissingBody", { locale: labelOf(locale) })}</div>
					</div>
				)}
				{!compact && <div className="settings-row-desc language-bundled-note">{t("settings.locale.bundledNote")}</div>}
			</div>
		</div>
	);
}
