import type { MessageKey } from "./../../i18n";
import { useEffect, useState, type CSSProperties } from "react";
import { errorText } from "../../api";
import type { NotificationSettings, QuestionPopupMode, SoundEventId, SoundPresetId, SoundSettings } from "@app/protocol";
import { normalizeNotificationSettings, normalizeSoundSettings } from "@app/protocol";
import { playSoundPreset } from "../../sound";
import {
	notificationBlockReason,
	notificationPermission,
	requestNotificationPermission,
	sendTestNotification,
} from "../../notify";
import { Dropdown } from "../Dropdown";
import { Icon } from "../Icon";
import { t as translate, useI18n } from "../../i18n";

export interface SoundNotificationPanelProps {
	sounds: SoundSettings;
	onSoundsChange: (next: SoundSettings) => void;
	notifications: NotificationSettings;
	onNotificationsChange: (next: NotificationSettings) => void;
	/** How pending questions/approvals surface: inline card in their conversation, or a global popup. */
	questionPopup: QuestionPopupMode;
	onQuestionPopupChange: (next: QuestionPopupMode) => void;
	query: string;
}


const PRESET_OPTIONS: readonly { id: SoundPresetId; labelKey: MessageKey; hintKey: MessageKey }[] = [
	{ id: "chime", labelKey: "settings.sound.presetChimeLabel", hintKey: "settings.sound.presetChimeHint" },
	{ id: "ding", labelKey: "settings.sound.presetDingLabel", hintKey: "settings.sound.presetDingHint" },
	{ id: "rise", labelKey: "settings.sound.presetRiseLabel", hintKey: "settings.sound.presetRiseHint" },
	{ id: "pulse", labelKey: "settings.sound.presetPulseLabel", hintKey: "settings.sound.presetPulseHint" },
	{ id: "alert", labelKey: "settings.sound.presetAlertLabel", hintKey: "settings.sound.presetAlertHint" },
	{ id: "drop", labelKey: "settings.sound.presetDropLabel", hintKey: "settings.sound.presetDropHint" },
];


const EVENT_OPTIONS: readonly { id: SoundEventId; labelKey: string; whenKey: string; icon: string }[] = [
	{ id: "turnEnd", labelKey: "settings.sound.eventTurnEndLabel", whenKey: "settings.sound.eventTurnEndWhen", icon: "chat" },
	{ id: "question", labelKey: "settings.sound.eventQuestionLabel", whenKey: "settings.sound.eventQuestionWhen", icon: "help" },
	{ id: "approval", labelKey: "settings.sound.eventApprovalLabel", whenKey: "settings.sound.eventApprovalWhen", icon: "shield" },
	{ id: "error", labelKey: "settings.sound.eventErrorLabel", whenKey: "settings.sound.eventErrorWhen", icon: "x" },
	{ id: "aborted", labelKey: "settings.sound.eventAbortedLabel", whenKey: "settings.sound.eventAbortedWhen", icon: "stop" },
];

function presetLabel(id: SoundPresetId): string {
	const found = PRESET_OPTIONS.find((option) => option.id === id);
	return found ? translate(found.labelKey) : id;
}

const DEFAULT_SOUNDS = normalizeSoundSettings(undefined);
const DEFAULT_NOTIFICATIONS = normalizeNotificationSettings(undefined);

type BadgeTone = "" | "green" | "amber" | "red" | "accent";

/**
 * Settings → 声音与通知: notification sounds (master switch, volume, per-event preset + preview) and browser
 * system notifications (master switch with permission request, permission/test row, per-event notification
 * switches). Changes auto-save with the rest of settings and apply immediately.
 */
export function SoundNotificationPanel({
	sounds,
	onSoundsChange,
	notifications,
	onNotificationsChange,
	questionPopup,
	onQuestionPopupChange,
	query,
}: SoundNotificationPanelProps) {
	const { t } = useI18n();
	const q = query.trim().toLowerCase();
	const matches = (...texts: string[]) => !q || texts.some((text) => text.toLowerCase().includes(q));

	const [permission, setPermission] = useState<NotificationPermission>(() => notificationPermission());
	const [blocked, setBlocked] = useState<"insecure" | "unsupported" | null>(() => notificationBlockReason());
	const [busy, setBusy] = useState<"toggle" | "test" | null>(null);
	const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);

	useEffect(() => {
		const sync = () => {
			setPermission(notificationPermission());
			setBlocked(notificationBlockReason());
		};
		window.addEventListener("focus", sync);
		document.addEventListener("visibilitychange", sync);
		return () => {
			window.removeEventListener("focus", sync);
			document.removeEventListener("visibilitychange", sync);
		};
	}, []);

	const volumePercent = Math.round(sounds.volume * 100);
	const showQuestionPopup = matches(...t("settings.searchKw.soundQuestionPopup").split(","), "question", "popup", "modal", "inline");
	const showMaster = matches(...t("settings.searchKw.soundMaster").split(","), "sound", "master", "enabled");
	const showVolume = matches(...t("settings.searchKw.soundVolume").split(","), "sound", "volume");
	const visibleEvents = EVENT_OPTIONS.filter((event) =>
		matches(t((event.labelKey) as MessageKey), t((event.whenKey) as MessageKey), event.id, ...t("settings.searchKw.soundEvent").split(","), "sound", "event"),
	);
	const showNotifyMaster = matches(...t("settings.searchKw.notifyMaster").split(","), "notify", "notification", "system", "master");
	const showNotifyPermission = matches(...t("settings.searchKw.notifyPermission").split(","), "notify", "notification", "permission", "test");
	const visibleNotifyEvents = EVENT_OPTIONS.filter((event) =>
		matches(t((event.labelKey) as MessageKey), t((event.whenKey) as MessageKey), event.id, ...t("settings.searchKw.notifyEvent").split(","), "notify", "notification", "event"),
	);

	const isSoundsDefault = JSON.stringify(sounds) === JSON.stringify(DEFAULT_SOUNDS);
	const isNotificationsDefault = JSON.stringify(notifications) === JSON.stringify(DEFAULT_NOTIFICATIONS);
	const notifyEffective = !blocked && notifications.enabled && permission === "granted";

	const headerToken = `${sounds.enabled ? t("settings.sound.headerSoundOn", { percent: volumePercent }) : t("settings.sound.headerSoundOff")} · ${
		blocked
			? t("settings.sound.headerNotifyUnavailable")
			: notifyEffective
				? t("settings.sound.headerNotifyOn")
				: notifications.enabled
					? t("settings.sound.headerNotifyPending")
					: t("settings.sound.headerNotifyOff")
	}`;

	const updateEvent = (id: SoundEventId, patch: Partial<SoundSettings["events"][SoundEventId]>) => {
		onSoundsChange({ ...sounds, events: { ...sounds.events, [id]: { ...sounds.events[id], ...patch } } });
	};

	const updateNotifyEvent = (id: SoundEventId, enabled: boolean) => {
		onNotificationsChange({ ...notifications, events: { ...notifications.events, [id]: enabled } });
	};

	const toggleNotifications = async (next: boolean) => {
		if (busy || blocked) return;
		if (!next) {
			setFeedback(null);
			onNotificationsChange({ ...notifications, enabled: false });
			return;
		}
		setBusy("toggle");
		setFeedback(null);
		try {
			if (notificationPermission() === "default") await requestNotificationPermission();
			const current = notificationPermission();
			setPermission(current);
			if (current === "granted") {
				onNotificationsChange({ ...notifications, enabled: true });
			} else {
				onNotificationsChange({ ...notifications, enabled: false });
				setFeedback({
					ok: false,
					text:
						current === "denied"
							? t("settings.sound.feedbackDenied")
							: t("settings.sound.feedbackNotGranted"),
				});
			}
		} finally {
			setPermission(notificationPermission());
			setBusy(null);
		}
	};

	const runTest = async () => {
		if (busy || blocked) return;
		setBusy("test");
		setFeedback(null);
		try {
			const result = await sendTestNotification();
			setPermission(notificationPermission());
			setFeedback(
				result.ok
					? { ok: true, text: t("settings.sound.feedbackTestOk") }
					: { ok: false, text: t("settings.sound.feedbackFailed", { error: result.error ?? t("common.unknownError") }) },
			);
		} catch (error) {
			setFeedback({ ok: false, text: t("settings.sound.feedbackFailed", { error: errorText(error) }) });
		} finally {
			setPermission(notificationPermission());
			setBusy(null);
		}
	};

	const notifyBadge: { text: string; tone: BadgeTone } = blocked
		? { text: t("settings.sound.badgeUnavailable"), tone: "" }
		: !notifications.enabled
			? { text: t("settings.sound.badgeOff"), tone: "" }
			: permission === "granted"
				? { text: t("settings.sound.badgeOn"), tone: "green" }
				: permission === "denied"
					? { text: t("settings.sound.badgeDenied"), tone: "red" }
					: { text: t("settings.sound.badgeWaiting"), tone: "amber" };

	const permissionBadge: { text: string; tone: BadgeTone } = blocked
		? { text: blocked === "insecure" ? t("settings.sound.permNeedsSecure") : t("settings.sound.permUnsupported"), tone: "amber" }
		: permission === "granted"
			? { text: t("settings.sound.permGranted"), tone: "green" }
			: permission === "denied"
				? { text: t("settings.sound.permDenied"), tone: "red" }
				: { text: t("settings.sound.permDefault"), tone: "amber" };

	const anyVisible =
		showQuestionPopup ||
		showMaster ||
		showVolume ||
		visibleEvents.length > 0 ||
		showNotifyMaster ||
		showNotifyPermission ||
		visibleNotifyEvents.length > 0;

	return (
		<div className="settings-panel sound-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">{t("settings.sound.title")}</h2>
					<span className="settings-tok">{headerToken}</span>
					<span
						className="settings-help"
						data-tip={t("settings.sound.helpTip")}
						tabIndex={0}
					>
						<Icon name="help" size={14} />
					</span>
				</div>
			</header>

			{showQuestionPopup && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.sound.popupGroupTitle")}</span>
						<span className="settings-group-meta">{t("settings.sound.popupGroupMeta")}</span>
					</div>
					<div className="settings-rows">
						<div className="settings-row" data-question-popup-row="mode">
							<div className="row-main">
								<div className="row-title-line">
									<span className="row-title">{t("settings.sound.popupModeTitle")}</span>
									<span className={`badge ${questionPopup === "global" ? "accent" : ""}`}>
										{questionPopup === "global" ? t("settings.sound.popupModeGlobalBadge") : t("settings.sound.popupModeInlineBadge")}
									</span>
								</div>
								<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
									{t("settings.sound.popupModeDesc")}
								</div>
								<div style={{ display: "flex", flexWrap: "wrap", gap: 14, marginTop: 6 }}>
									<label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
										<input
											type="radio"
											name="question-popup-mode"
											checked={questionPopup === "inline"}
											onChange={() => onQuestionPopupChange("inline")}
										/>
										{t("settings.sound.popupRadioInline")}
									</label>
									<label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
										<input
											type="radio"
											name="question-popup-mode"
											checked={questionPopup === "global"}
											onChange={() => onQuestionPopupChange("global")}
										/>
										{t("settings.sound.popupRadioGlobal")}
									</label>
								</div>
							</div>
						</div>
					</div>
				</section>
			)}

			{(showMaster || showVolume) && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.sound.soundGroupTitle")}</span>
						<span className="settings-group-meta">{t("settings.sound.soundGroupMeta")}</span>
					</div>
					<div className="settings-rows">
						{showMaster && (
							<div className="settings-row sound-master-row" data-sound-row="master">
								<div className="row-main">
									<div className="row-title-line">
										<span className="row-title">{t("settings.sound.masterEnableTitle")}</span>
										<span className={`badge ${sounds.enabled ? "green" : ""}`}>{sounds.enabled ? t("settings.sound.badgeOn") : t("settings.sound.badgeOff")}</span>
									</div>
									<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
										{t("settings.sound.masterSoundDesc")}
									</div>
								</div>
								<div className="row-side">
									<button
										type="button"
										role="switch"
										aria-checked={sounds.enabled}
										aria-label={t("settings.sound.masterEnableTitle")}
										className={`switch${sounds.enabled ? " on" : ""}`}
										onClick={() => onSoundsChange({ ...sounds, enabled: !sounds.enabled })}
									/>
								</div>
							</div>
						)}

						{showVolume && (
							<div className="settings-row sound-volume-row" data-sound-row="volume">
								<div className="row-main">
									<div className="row-title-line">
										<span className="row-title">{t("settings.sound.volumeTitle")}</span>
										<span className="badge accent">{volumePercent}%</span>
									</div>
									<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
										{t("settings.sound.volumeDesc")}
									</div>
								</div>
								<div className="row-side">
									<div className="sound-volume-control">
										<Icon name={sounds.volume <= 0 ? "volume-off" : "volume"} size={14} />
										<input
											className="sound-volume-slider"
											type="range"
											min={0}
											max={100}
											step={1}
											value={volumePercent}
											aria-label={t("settings.sound.ariaVolume")}
											style={{ "--sound-volume": `${volumePercent}%` } as CSSProperties}
											onChange={(event) => {
												const next = Math.max(0, Math.min(100, Math.round(Number(event.target.value) || 0)));
												onSoundsChange({ ...sounds, volume: next / 100 });
											}}
										/>
										<span className="sound-volume-value">{volumePercent}%</span>
										<button
											type="button"
											className="btn sm sound-preview-btn"
											data-tip={t("settings.sound.tipPreviewVolume")}
											disabled={sounds.volume <= 0}
											onClick={() => playSoundPreset(sounds.events.turnEnd.preset, sounds.volume)}
										>
											<Icon name="play" size={11} /> {t("settings.sound.preview")}
										</button>
									</div>
								</div>
							</div>
						)}
					</div>
				</section>
			)}

			{visibleEvents.length > 0 && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.sound.soundEventsTitle")}</span>
						<span className="settings-group-meta">{t("settings.sound.soundEventsMeta")}</span>
						<span className="spacer" />
						<button
							type="button"
							className="btn sm"
							disabled={isSoundsDefault}
							data-tip={t("settings.sound.tipResetSound")}
							onClick={() => onSoundsChange(normalizeSoundSettings(undefined))}
						>
							<Icon name="rotate-ccw" size={12} /> {t("settings.sound.resetDefault")}
						</button>
					</div>
					<div className="settings-rows sound-event-list">
						{visibleEvents.map((event, index) => {
							const config = sounds.events[event.id];
							const rowOff = !sounds.enabled || !config.enabled;
							return (
								<div
									key={event.id}
									className={`settings-row sound-event-row${rowOff ? " off" : ""}`}
									data-sound-event={event.id}
								>
									<div className="row-main">
										<div className="row-title-line">
											<span className="sound-event-heading">
												<span className="sound-event-ico">
													<Icon name={event.icon} size={13} />
												</span>
												<span className="row-title">{t((event.labelKey) as MessageKey)}</span>
											</span>
											<span className={`badge ${!sounds.enabled ? "" : config.enabled ? "green" : ""}`}>
												{!sounds.enabled ? t("settings.sound.masterOffBadge") : config.enabled ? t("settings.sound.badgeOn") : t("settings.sound.badgeOff")}
											</span>
										</div>
										<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
											{t("settings.sound.eventSoundDesc", { when: t((event.whenKey) as MessageKey) })}
										</div>
									</div>
									<div className="row-side sound-event-side">
										<Dropdown
											className="sound-preset-dropdown"
											align="right"
											direction={index < 2 ? "down" : "up"}
											title={t("settings.sound.dropdownTitle", { label: presetLabel(config.preset) })}
											trigger={
												<span className="sound-preset-trigger">
													<Icon name="volume" size={11} />
													<span>{presetLabel(config.preset)}</span>
												</span>
											}
										>
											{(close) => (
												<>
													<div className="dropdown-label">{t("settings.sound.choosePreset")}</div>
													{PRESET_OPTIONS.map((option) => {
														const active = option.id === config.preset;
														return (
															<button
																key={option.id}
																type="button"
																className={`dropdown-item${active ? " selected" : ""}`}
																onClick={() => {
																	updateEvent(event.id, { preset: option.id });
																	playSoundPreset(option.id, sounds.volume);
																	close();
																}}
															>
																<span
																	className="di-main"
																	style={{
																		display: "flex",
																		flexDirection: "column",
																		alignItems: "flex-start",
																		gap: 1,
																		whiteSpace: "normal",
																	}}
																>
																	<span>{t((option.labelKey) as MessageKey)}</span>
																	<span className="faint" style={{ fontSize: 10.5 }}>
																		{t((option.hintKey) as MessageKey)}
																	</span>
																</span>
																{active && (
																	<span className="di-check">
																		<Icon name="check" size={12} />
																	</span>
																)}
															</button>
														);
													})}
												</>
											)}
										</Dropdown>
										<button
											type="button"
											className="icon-btn sm sound-preview-icon"
											data-tip={t("settings.sound.preview")}
											aria-label={t("settings.sound.ariaPreviewEvent", { label: t((event.labelKey) as MessageKey) })}
											disabled={sounds.volume <= 0}
											onClick={() => playSoundPreset(config.preset, sounds.volume)}
										>
											<Icon name="play" size={12} />
										</button>
										<button
											type="button"
											role="switch"
											aria-checked={config.enabled}
											aria-label={t("settings.sound.ariaSoundSwitch", { label: t((event.labelKey) as MessageKey) })}
											className={`switch${config.enabled ? " on" : ""}`}
											onClick={() => updateEvent(event.id, { enabled: !config.enabled })}
										/>
									</div>
								</div>
							);
						})}
					</div>
				</section>
			)}

			{(showNotifyMaster || showNotifyPermission) && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.sound.notifyGroupTitle")}</span>
						<span className="settings-group-meta">{t("settings.sound.notifyGroupMeta")}</span>
					</div>
					<div className="settings-rows">
						{showNotifyMaster && (
							<div className="settings-row sound-master-row" data-notify-row="master">
								<div className="row-main">
									<div className="row-title-line">
										<span className="row-title">{t("settings.sound.notifyEnableTitle")}</span>
										<span className={`badge ${notifyBadge.tone}`}>{notifyBadge.text}</span>
									</div>
									<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
										{t("settings.sound.notifyMasterDesc")}
									</div>
								</div>
								<div className="row-side">
									<button
										type="button"
										role="switch"
										aria-checked={notifications.enabled && !blocked}
										aria-label={t("settings.sound.notifyEnableTitle")}
										className={`switch${notifications.enabled && !blocked ? " on" : ""}`}
										disabled={Boolean(blocked) || busy !== null}
										onClick={() => void toggleNotifications(!notifications.enabled)}
									/>
								</div>
							</div>
						)}

						{showNotifyPermission && (
							<div className="settings-row sound-notify-permission-row" data-notify-row="permission">
								<div className="row-main">
									<div className="row-title-line">
										<span className="row-title">{t("settings.sound.browserPermTitle")}</span>
										<span className={`badge ${permissionBadge.tone}`}>{permissionBadge.text}</span>
									</div>
									<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
										{t("settings.sound.browserPermDesc")}
									</div>
								</div>
								<div className="row-side">
									<button
										type="button"
										className="btn sm sound-test-btn"
										data-tip={t("settings.sound.tipSendTest")}
										disabled={Boolean(blocked) || busy !== null}
										onClick={() => void runTest()}
									>
										<Icon name="bell" size={12} /> {busy === "test" ? t("settings.sound.sending") : t("settings.sound.sendTest")}
									</button>
								</div>
							</div>
						)}
					</div>

					{blocked && (
						<div className="settings-banner error sound-notify-banner" role="status">
							<Icon name="x" size={13} />
							<span>
								{blocked === "insecure"
									? t("settings.sound.bannerInsecure")
									: t("settings.sound.bannerUnsupported")}
							</span>
						</div>
					)}
					{!blocked && permission === "denied" && (
						<div className="settings-banner error sound-notify-banner" role="status">
							<Icon name="x" size={13} />
							<span>
								{t("settings.sound.bannerDenied")}
							</span>
						</div>
					)}
					{!blocked && permission === "default" && (
						<div className="settings-banner sound-notify-banner" role="status">
							<Icon name="bell" size={13} />
							<span>{t("settings.sound.bannerDefault")}</span>
						</div>
					)}
					{feedback && (
						<div className={`settings-banner sound-test-result ${feedback.ok ? "ok" : "error"}`} role="status">
							<Icon name={feedback.ok ? "check" : "x"} size={13} />
							<span>{feedback.text}</span>
						</div>
					)}
				</section>
			)}

			{visibleNotifyEvents.length > 0 && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.sound.notifyEventsTitle")}</span>
						<span className="settings-group-meta">{t("settings.sound.notifyEventsMeta")}</span>
						<span className="spacer" />
						<button
							type="button"
							className="btn sm"
							disabled={isNotificationsDefault}
							data-tip={t("settings.sound.tipResetNotify")}
							onClick={() => onNotificationsChange(normalizeNotificationSettings(undefined))}
						>
							<Icon name="rotate-ccw" size={12} /> {t("settings.sound.resetDefault")}
						</button>
					</div>
					<div className="settings-rows sound-event-list">
						{visibleNotifyEvents.map((event) => {
							const on = notifications.events[event.id];
							const onLabel = t("settings.sound.badgeOn");
								const badge: { text: string; tone: BadgeTone } = blocked
									? { text: t("settings.sound.badgeUnavailable"), tone: "" }
									: !notifications.enabled
										? { text: t("settings.sound.masterOffBadge"), tone: "" }
										: permission !== "granted"
											? { text: permission === "denied" ? t("settings.sound.badgeDenied") : t("settings.sound.badgeWaiting"), tone: permission === "denied" ? "red" : "amber" }
											: on
												? { text: onLabel, tone: "green" }
												: { text: t("settings.sound.badgeOff"), tone: "" };
								const rowOff = badge.text !== onLabel;
							return (
								<div
									key={event.id}
									className={`settings-row sound-event-row${rowOff ? " off" : ""}`}
									data-notify-event={event.id}
								>
									<div className="row-main">
										<div className="row-title-line">
											<span className="sound-event-heading">
												<span className="sound-event-ico">
													<Icon name={event.icon} size={13} />
												</span>
												<span className="row-title">{t((event.labelKey) as MessageKey)}</span>
											</span>
											<span className={`badge ${badge.tone}`}>{badge.text}</span>
										</div>
										<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
											{t("settings.sound.eventNotifyDesc", { when: t((event.whenKey) as MessageKey) })}
										</div>
									</div>
									<div className="row-side sound-event-side">
										<button
											type="button"
											role="switch"
											aria-checked={on}
											aria-label={t("settings.sound.ariaNotifyEvent", { label: t((event.labelKey) as MessageKey) })}
											className={`switch${on ? " on" : ""}`}
											onClick={() => updateNotifyEvent(event.id, !on)}
										/>
									</div>
								</div>
							);
						})}
					</div>
				</section>
			)}

			{!anyVisible && (
				<div className="settings-empty">{t("settings.sound.noMatch", { query: query.trim() })}</div>
			)}
		</div>
	);
}
