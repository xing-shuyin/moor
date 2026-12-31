import { useState } from "react";
import { api } from "../../api";
import type { SettingsView } from "@app/protocol";
import { Icon } from "../Icon";
import { useI18n } from "../../i18n";

export interface SecurityPanelProps {
	accessTokenSet: boolean;
	onUpdated: (next: SettingsView) => void;
}

export function SecurityPanel({ accessTokenSet, onUpdated }: SecurityPanelProps) {
	const { t } = useI18n();
	const [editing, setEditing] = useState(false);
	const [value, setValue] = useState("");
	const [confirm, setConfirm] = useState("");
	const [showPassword, setShowPassword] = useState(false);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);

	const openForm = () => {
		setEditing(true);
		setMessage(null);
		setError(null);
	};

	const closeForm = () => {
		setEditing(false);
		setValue("");
		setConfirm("");
		setShowPassword(false);
		setError(null);
	};

	const save = async (nextToken: string | null) => {
		setBusy(true);
		setError(null);
		setMessage(null);
		try {
			const updated = await api.patch<SettingsView>("/api/settings", { accessToken: nextToken });
			onUpdated(updated);
			closeForm();
			setMessage(
				nextToken
					? t("settings.security.msgSavedPassword")
					: accessTokenSet
						? t("settings.security.msgDisabled")
						: t("settings.security.msgEnabled"),
			);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	};

	const canSubmit = Boolean(value && value === confirm && !busy);
	const mismatch = Boolean(value && confirm && value !== confirm);
	const showForm = !accessTokenSet || editing;

	return (
		<div className="settings-panel security-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">{t("settings.security.title")}</h2>
					<span className={`badge ${accessTokenSet ? "green" : ""}`}>
						{accessTokenSet ? t("settings.security.protectedOn") : t("settings.security.protectedOff")}
					</span>
					<span
						className="settings-help"
						data-tip={t("settings.security.helpTip")}
						tabIndex={0}
					>
						<Icon name="help" size={14} />
					</span>
				</div>
			</header>

			<section className="settings-group">
				<div className="settings-group-head">
					<span className="settings-group-title">{t("settings.security.accessGroupTitle")}</span>
					<span className="settings-group-meta">{t("settings.security.accessGroupMeta")}</span>
				</div>
				<div className="settings-rows">
					<div className="settings-row">
						<div className="row-main">
							<div className="row-title-line">
								<span className="row-title">{t("settings.security.passwordLabel")}</span>
								<span className={`badge ${accessTokenSet ? "green" : ""}`}>
									{accessTokenSet ? t("settings.security.enabledBadge") : t("settings.security.notEnabledBadge")}
								</span>
							</div>
							<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
								{accessTokenSet
									? t("settings.security.setDesc")
									: t("settings.security.unsetDesc")}
							</div>
						</div>
						<div className="row-side">
							{accessTokenSet ? (
								<div style={{ display: "flex", gap: 6 }}>
									{!editing && (
										<button type="button" className="btn sm" disabled={busy} onClick={openForm}>
											{t("settings.security.changePassword")}
										</button>
									)}
									<button
										type="button"
										className="btn sm"
										disabled={busy}
										onClick={() => void save(null)}
									>
										{t("settings.security.disableProtection")}
										</button>
								</div>
							) : (
								<span className="row-desc" style={{ fontSize: 11.5 }}>
									{t("settings.security.fillHint")}
								</span>
							)}
						</div>
					</div>

					{showForm && (
						<div className="security-form-row">
							<div className="security-form">
								<div className="security-form-field">
									<label className="security-form-label" htmlFor="security-token-input">
										{accessTokenSet ? t("settings.security.newPasswordLabel") : t("settings.security.passwordLabelShort")}
									</label>
									<div className="security-input-wrap">
										<Icon name="lock" size={14} />
										<input
											id="security-token-input"
											type={showPassword ? "text" : "password"}
											className="security-input"
											value={value}
											maxLength={128}
											autoFocus={accessTokenSet}
											autoComplete="new-password"
											placeholder={t("settings.security.passwordPlaceholder")}
											onChange={(e) => setValue(e.target.value)}
										/>
										<button
											type="button"
											className="security-eye-btn"
											tabIndex={-1}
											data-tip={showPassword ? t("settings.security.hidePassword") : t("settings.security.showPassword")}
											onClick={() => setShowPassword((v) => !v)}
										>
											<Icon name={showPassword ? "eye-off" : "eye"} size={14} />
										</button>
									</div>
								</div>

								<div className="security-form-field">
									<label className="security-form-label" htmlFor="security-confirm-input">
										{t("settings.security.confirmLabel")}
									</label>
									<div className={`security-input-wrap${mismatch ? " is-invalid" : ""}`}>
										<Icon name="shield" size={14} />
										<input
											id="security-confirm-input"
											type={showPassword ? "text" : "password"}
											className="security-input"
											value={confirm}
											maxLength={128}
											autoComplete="new-password"
											placeholder={t("settings.security.confirmPlaceholder")}
											onChange={(e) => setConfirm(e.target.value)}
											onKeyDown={(e) => {
												if (e.key === "Enter" && canSubmit) void save(value);
												if (e.key === "Escape" && accessTokenSet) closeForm();
											}}
										/>
										{value && confirm && !mismatch && (
											<span className="security-input-ok">
												<Icon name="check" size={14} />
											</span>
										)}
									</div>
									{mismatch ? (
										<span className="security-field-err">{t("settings.security.mismatchErr")}</span>
									) : (
										<span className="security-field-hint">{t("settings.security.enterHint")}</span>
									)}
								</div>

								<div className="security-form-actions">
									<button
										type="button"
										className="btn primary"
										disabled={!canSubmit}
										onClick={() => void save(value)}
									>
										{busy ? t("common.saving") : accessTokenSet ? t("settings.security.saveNewPassword") : t("settings.security.enableProtection")}
									</button>
									{accessTokenSet && (
										<button type="button" className="btn" disabled={busy} onClick={closeForm}>
											{t("common.cancel")}
										</button>
									)}
								</div>

								{error && <div className="security-form-msg is-error">{error}</div>}
							</div>
						</div>
					)}

					{!showForm && message && <div className="security-banner-ok">{message}</div>}
				</div>
			</section>

			<section className="settings-group">
				<div className="settings-group-head">
					<span className="settings-group-title">{t("settings.security.usageTitle")}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.6, padding: "2px 2px 10px" }}>
					{t("settings.security.usageBefore")}
					<code className="mono">Authorization: Bearer &lt;{t("settings.security.yourToken")}&gt;</code>{t("settings.security.usageAfter")}
				</div>
			</section>
		</div>
	);
}
