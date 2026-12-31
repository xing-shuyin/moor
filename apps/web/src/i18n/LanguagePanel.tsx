import { useEffect, useMemo, useState } from "react";
import { BUILTIN_CATALOGS, BUILTIN_LOCALE_LABELS, isBuiltinLocale, resolveBuiltinLocale } from "@app/i18n";
import { Icon } from "../components/Icon";
import { useI18n, setLocalePreference, refreshPluginLocales } from "./index";

export interface LanguagePanelProps {
	onChanged?: (preference: string) => void;
	compact?: boolean;
	/** Jump to the plugins section to install or manage community language packs. */
	onOpenPlugins?: () => void;
}

/** Native script glyph + secondary English name shown on language cards (proper nouns, not translated). */
const LOCALE_VISUALS: Record<string, { glyph: string; englishName: string; tone: string }> = {
	"zh-CN": { glyph: String.fromCharCode(0x6587), englishName: "Chinese (Simplified)", tone: "jade" },
	en: { glyph: "Aa", englishName: "English", tone: "sky" },
};

function visualOf(locale: string, label: string, index: number) {
	const known = LOCALE_VISUALS[locale];
	if (known) return known;
	const glyph = locale.split("-")[0]?.slice(0, 2).toUpperCase() || label.slice(0, 2).toUpperCase();
	const tones = ["violet", "amber", "rose"];
	return { glyph, englishName: label, tone: tones[index % tones.length]! };
}

/** Format sample strings for a specific target locale using Intl directly (independent of active UI locale). */
function formatSamples(targetLocale: string) {
	const now = new Date();
	try {
		return {
			date: new Intl.DateTimeFormat(targetLocale, { year: "numeric", month: "short", day: "numeric" }).format(now),
			time: new Intl.DateTimeFormat(targetLocale, { hour: "2-digit", minute: "2-digit", hour12: false }).format(now),
			number: new Intl.NumberFormat(targetLocale, { maximumFractionDigits: 2 }).format(1234567.89),
		};
	} catch {
		return { date: "", time: "", number: "1,234,567.89" };
	}
}

export function LanguagePanel({ onChanged, compact, onOpenPlugins }: LanguagePanelProps) {
	const { preference, locale, systemBuiltin, availableLocales, packMissing, t } = useI18n();
	const [saving, setSaving] = useState(false);
	const [hovered, setHovered] = useState<string | null>(null);
	const [justPicked, setJustPicked] = useState<string | null>(null);

	useEffect(() => {
		void refreshPluginLocales();
	}, []);

	const labelOf = (loc: string) => (isBuiltinLocale(loc) ? BUILTIN_LOCALE_LABELS[loc] : loc);

	// Resolve previewed target locale: hovered card wins, else currently selected preference.
	const previewPreference = hovered ?? preference;
	const targetLocale = previewPreference === "system" ? systemBuiltin : previewPreference;
	const targetDir = availableLocales.find((o) => o.locale === targetLocale)?.dir ?? "ltr";
	const targetCatalog = BUILTIN_CATALOGS[resolveBuiltinLocale(targetLocale)];
	const targetLabel = availableLocales.find((o) => o.locale === targetLocale)?.label ?? labelOf(targetLocale);
	const targetVisual = visualOf(targetLocale, targetLabel, 0);
	const samples = useMemo(() => formatSamples(targetLocale), [targetLocale]);

	const builtinOptions = availableLocales.filter((o) => o.source === "builtin");
	const pluginOptions = availableLocales.filter((o) => o.source === "plugin");

	const handleChange = async (value: string) => {
		if (saving) return;
		setSaving(true);
		setJustPicked(value);
		onChanged?.(value);
		try {
			await setLocalePreference(value);
		} finally {
			setSaving(false);
			window.setTimeout(() => setJustPicked((cur) => (cur === value ? null : cur)), 450);
		}
	};

	const renderIndicator = (selected: boolean, popping: boolean) => (
		<span className={`lang-card-radio${selected ? " checked" : ""}${popping ? " pop" : ""}`} aria-hidden="true">
			{selected && <Icon name="check" size={12} />}
		</span>
	);

	return (
		<div className="settings-panel language-studio">
			{/* 1. Hero live preview */}
			<section className="lang-hero" aria-label={t("settings.locale.previewBadge")}>
				<div className="lang-hero-glow" data-tone={targetVisual.tone} />
				<div className="lang-hero-head">
					<span className="lang-hero-badge">
						<span className="lang-pulse-dot" />
						{t("settings.locale.previewBadge")}
					</span>
					<span className="lang-hero-code">{targetLocale}</span>
				</div>
				<div className="lang-hero-body">
					<div className="lang-hero-identity">
						<div className="lang-glyph lang-glyph-lg" data-tone={targetVisual.tone}>
							{targetVisual.glyph}
						</div>
						<div className="lang-hero-names">
							<div className="lang-hero-native" dir={targetDir}>{targetLabel}</div>
							<div className="lang-hero-sub">{targetVisual.englishName} · {locale === targetLocale ? t("settings.locale.currentBadge") : t("settings.locale.selectedBadge")}</div>
						</div>
					</div>
					<div className="lang-preview-chat" dir={targetDir} lang={targetLocale}>
						<div className="lang-bubble user">{targetCatalog["settings.locale.sampleUser"]}</div>
						<div className="lang-bubble assistant">{targetCatalog["settings.locale.sampleReply"]}</div>
						<div className="lang-composer-mock">
							<span>{targetCatalog["settings.locale.sampleGreeting"]}</span>
							<span className="lang-send-pill">{targetCatalog["common.save"]}</span>
						</div>
					</div>
				</div>
				<div className="lang-format-strip" dir="ltr">
					<div className="lang-format-cell">
						<span className="lang-format-k">{t("settings.locale.formatDateLabel")}</span>
						<span className="lang-format-v mono">{samples.date} · {samples.time}</span>
					</div>
					<div className="lang-format-cell">
						<span className="lang-format-k">{t("settings.locale.formatNumberLabel")}</span>
						<span className="lang-format-v mono">{samples.number}</span>
					</div>
					<div className="lang-format-cell">
						<span className="lang-format-k">{t("settings.locale.formatDirLabel")}</span>
						<span className="lang-format-v mono">{targetDir === "rtl" ? t("settings.locale.dirRtl") : "LTR · Auto"}</span>
					</div>
				</div>
				{hovered && hovered !== preference && (
					<div className="lang-hero-hover-note">{t("settings.locale.previewHoverNote")}</div>
				)}
			</section>

			{packMissing && (
				<div className="lang-alert-warn" role="status">
					<Icon name="alert" size={15} />
					<div>
						<strong>{t("settings.locale.packMissingTitle")}</strong>
						<div>{t("settings.locale.packMissingBody", { locale: labelOf(locale) })}</div>
					</div>
				</div>
			)}

			{/* 2. System default option */}
			<div className="lang-group-head">
				<span className="lang-group-title">{t("settings.locale.modeGroup")}</span>
			</div>
			<div role="radiogroup" aria-label={t("settings.locale.label")} className="lang-system-group">
				<button
					type="button"
					role="radio"
					aria-checked={preference === "system"}
					className={`lang-system-card${preference === "system" ? " active" : ""}`}
					disabled={saving}
					onClick={() => void handleChange("system")}
					onMouseEnter={() => setHovered("system")}
					onMouseLeave={() => setHovered(null)}
				>
					<div className="lang-system-icon">
						<Icon name="monitor" size={18} />
					</div>
					<div className="lang-card-copy">
						<div className="lang-card-title">
							{t("settings.locale.system")}
							<span className="lang-code-chip">{BUILTIN_LOCALE_LABELS[systemBuiltin]}</span>
						</div>
						<div className="lang-card-sub">{t("settings.locale.systemHint", { locale: labelOf(systemBuiltin) })}</div>
					</div>
					{renderIndicator(preference === "system", justPicked === "system")}
				</button>
			</div>

			{/* 3. Built-in languages grid */}
			<div className="lang-group-head">
				<span className="lang-group-title">{t("settings.locale.builtinSection")}</span>
				<span className="lang-group-count">{builtinOptions.length}</span>
			</div>
			<div role="radiogroup" aria-label={t("settings.locale.builtinSection")} className="lang-card-grid">
				{builtinOptions.map((opt, idx) => {
					const selected = preference === opt.locale;
					const v = visualOf(opt.locale, opt.label, idx);
					return (
						<button
							key={opt.locale}
							type="button"
							role="radio"
							aria-checked={selected}
							data-locale={opt.locale}
							className={`lang-option-card${selected ? " active" : ""}${hovered === opt.locale ? " hovered" : ""}`}
							disabled={saving}
							onClick={() => void handleChange(opt.locale)}
							onMouseEnter={() => setHovered(opt.locale)}
							onMouseLeave={() => setHovered(null)}
							onFocus={() => setHovered(opt.locale)}
							onBlur={() => setHovered(null)}
						>
							<div className="lang-glyph" data-tone={v.tone}>{v.glyph}</div>
							<div className="lang-card-copy">
								<div className="lang-card-title" dir={opt.dir}>{opt.label}</div>
								<div className="lang-card-sub">{v.englishName}</div>
							</div>
							<div className="lang-card-meta">
								{renderIndicator(selected, justPicked === opt.locale)}
								<span className="lang-code-chip">{opt.locale}</span>
							</div>
						</button>
					);
				})}
			</div>

			{/* 4. Plugin language packs */}
			<div className="lang-group-head">
				<span className="lang-group-title">{t("settings.locale.packsSection")}</span>
				<span className="lang-group-count">{pluginOptions.length}</span>
				{onOpenPlugins && (
					<button type="button" className="lang-manage-btn" onClick={onOpenPlugins}>
						<Icon name="box" size={12} />
						<span>{t("settings.locale.managePacks")}</span>
					</button>
				)}
			</div>
			{pluginOptions.length > 0 ? (
				<div role="radiogroup" aria-label={t("settings.locale.packsSection")} className="lang-card-grid">
					{pluginOptions.map((opt, idx) => {
						const selected = preference === opt.locale;
						const v = visualOf(opt.locale, opt.label, idx);
						const coverage = typeof opt.hostCoverage === "number" ? Math.round(opt.hostCoverage) : null;
						return (
							<button
								key={opt.locale}
								type="button"
								role="radio"
								aria-checked={selected}
								data-locale={opt.locale}
								className={`lang-option-card pack${selected ? " active" : ""}`}
								disabled={saving}
								onClick={() => void handleChange(opt.locale)}
								onMouseEnter={() => setHovered(opt.locale)}
								onMouseLeave={() => setHovered(null)}
							>
								<div className="lang-glyph" data-tone={v.tone}>{v.glyph}</div>
								<div className="lang-card-copy">
									<div className="lang-card-title" dir={opt.dir}>
										{opt.label}
										<span className="lang-pack-tag">{t("settings.locale.pluginLanguageTag")}</span>
									</div>
									<div className="lang-card-sub">
										{coverage !== null
											? t("settings.locale.completion", { percent: coverage })
											: opt.locale}
									</div>
									{coverage !== null && (
										<div className="lang-coverage-bar" aria-hidden="true">
											<div className="lang-coverage-fill" style={{ width: `${Math.min(100, Math.max(0, coverage))}%` }} />
										</div>
									)}
								</div>
								<div className="lang-card-meta">
									{renderIndicator(selected, justPicked === opt.locale)}
									<span className="lang-code-chip">{opt.dir === "rtl" ? "RTL" : opt.locale}</span>
								</div>
							</button>
						);
					})}
				</div>
			) : (
				<div className="lang-packs-empty">
					<div className="lang-packs-empty-icon">
						<Icon name="globe" size={18} />
					</div>
					<div className="lang-packs-empty-copy">
						<div className="lang-card-title">{t("settings.locale.noPacksTitle")}</div>
						<div className="lang-card-sub">{t("settings.locale.bundledNote")}</div>
					</div>
					{onOpenPlugins && (
						<button type="button" className="btn sm" onClick={onOpenPlugins}>
							{t("settings.locale.managePacks")}
						</button>
					)}
				</div>
			)}
		</div>
	);
}
