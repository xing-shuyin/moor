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

interface PresetOption {
	id: SoundPresetId;
	label: string;
	hint: string;
}

const PRESET_OPTIONS: readonly PresetOption[] = [
	{ id: "chime", label: "清脆铃音", hint: "轻快的双音“叮咚”" },
	{ id: "ding", label: "清亮单音", hint: "简短的一声提示" },
	{ id: "rise", label: "上扬提示", hint: "上行双音，提醒需要关注" },
	{ id: "pulse", label: "双音提醒", hint: "连续两次同音，适合等待确认" },
	{ id: "alert", label: "警示音", hint: "三连短音，提示出现问题" },
	{ id: "drop", label: "低沉收尾", hint: "下行低音，提示已经停止" },
];

interface SoundEventOption {
	id: SoundEventId;
	label: string;
	/** Shared trigger description; sound rows append “播放提示音”, notification rows append the system-notify text. */
	when: string;
	icon: string;
}

const EVENT_OPTIONS: readonly SoundEventOption[] = [
	{ id: "turnEnd", label: "对话/任务完成", when: "一轮对话正常完成，或自动任务完成时", icon: "chat" },
	{
		id: "question",
		label: "提问/待处理",
		when: "模型发起结构化提问、等待你回答，或自动任务待确认章程、需要你回答/处理（问题卡、预算或停滞暂停等）时",
		icon: "help",
	},
	{ id: "approval", label: "审批", when: "工具审批卡片出现（含 ACP 对话的原生审批）时", icon: "shield" },
	{
		id: "error",
		label: "出现错误",
		when: "本轮对话以错误结束、ACP 对话执行失败，或自动任务失败、自动应用失败时",
		icon: "x",
	},
	{ id: "aborted", label: "停止", when: "本轮对话被停止 / 取消，或自动任务被停止 / 取消时", icon: "stop" },
];

function presetLabel(id: SoundPresetId): string {
	return PRESET_OPTIONS.find((option) => option.id === id)?.label ?? id;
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
	const showQuestionPopup = matches("问卷", "提问", "弹窗", "审批", "全局", "内联", "question", "popup", "modal", "inline");
	const showMaster = matches("提示音", "声音", "总开关", "启用", "静音", "sound", "master", "enabled");
	const showVolume = matches("提示音", "声音", "音量", "响度", "试听", "sound", "volume");
	const visibleEvents = EVENT_OPTIONS.filter((event) =>
		matches(event.label, event.when, event.id, "提示音", "声音", "事件", "sound", "event"),
	);
	const showNotifyMaster = matches("系统通知", "通知", "桌面通知", "通知权限", "测试通知", "权限", "授权", "notify", "notification", "system", "master");
	const showNotifyPermission = matches("系统通知", "通知", "权限", "授权", "测试", "notify", "notification", "permission", "test");
	const visibleNotifyEvents = EVENT_OPTIONS.filter((event) =>
		matches(event.label, event.when, event.id, "系统通知", "通知", "事件", "notify", "notification", "event"),
	);

	const isSoundsDefault = JSON.stringify(sounds) === JSON.stringify(DEFAULT_SOUNDS);
	const isNotificationsDefault = JSON.stringify(notifications) === JSON.stringify(DEFAULT_NOTIFICATIONS);
	const notifyEffective = !blocked && notifications.enabled && permission === "granted";

	const headerToken = `${sounds.enabled ? `提示音 ${volumePercent}%` : "提示音已关闭"} · ${
		blocked
			? "系统通知不可用"
			: notifyEffective
				? "系统通知已开启"
				: notifications.enabled
					? "系统通知待授权"
					: "系统通知已关闭"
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
							? "通知权限已被拒绝，系统通知保持关闭。请在浏览器站点设置中允许通知后重试。"
							: "未获得通知权限，系统通知保持关闭。",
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
					? { ok: true, text: "测试通知已发送，请检查系统通知中心。" }
					: { ok: false, text: `发送失败：${result.error ?? "未知错误"}` },
			);
		} catch (error) {
			setFeedback({ ok: false, text: `发送失败：${errorText(error)}` });
		} finally {
			setPermission(notificationPermission());
			setBusy(null);
		}
	};

	const notifyBadge: { text: string; tone: BadgeTone } = blocked
		? { text: "不可用", tone: "" }
		: !notifications.enabled
			? { text: "已关闭", tone: "" }
			: permission === "granted"
				? { text: "已开启", tone: "green" }
				: permission === "denied"
					? { text: "权限被拒", tone: "red" }
					: { text: "等待授权", tone: "amber" };

	const permissionBadge: { text: string; tone: BadgeTone } = blocked
		? { text: blocked === "insecure" ? "需要安全上下文" : "不支持", tone: "amber" }
		: permission === "granted"
			? { text: "已授权", tone: "green" }
			: permission === "denied"
				? { text: "已被拒绝", tone: "red" }
				: { text: "未授权", tone: "amber" };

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
					<h2 className="settings-title">声音与通知</h2>
					<span className="settings-tok">{headerToken}</span>
					<span
						className="settings-help"
						data-tip="为对话结束、问卷、审批、错误、停止等事件分别设置提示音和系统通知。提示音由浏览器本地合成，不请求或上传任何音频文件；系统通知使用浏览器 Notification API，仅在本页面不在眼前（切到其他应用、最小化或后台标签页）时提醒。更改自动保存并立即生效。"
						tabIndex={0}
					>
						<Icon name="help" size={14} />
					</span>
				</div>
			</header>

			{showQuestionPopup && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">问卷弹窗</span>
						<span className="settings-group-meta">待回答的问卷 / 审批在哪里显示 · 所有设备共用</span>
					</div>
					<div className="settings-rows">
						<div className="settings-row" data-question-popup-row="mode">
							<div className="row-main">
								<div className="row-title-line">
									<span className="row-title">显示方式</span>
									<span className={`badge ${questionPopup === "global" ? "accent" : ""}`}>
										{questionPopup === "global" ? "全局弹窗" : "当前对话内"}
									</span>
								</div>
								<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
									全局弹窗会把任何对话的待回答问卷弹在当前窗口：显示来源对话和跳转按钮，不用跳过去也能直接回答；任一端回答后，其余端的弹窗自动消失并提示。当前正在看的对话仍用输入框上方的卡片。
								</div>
								<div style={{ display: "flex", flexWrap: "wrap", gap: 14, marginTop: 6 }}>
									<label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
										<input
											type="radio"
											name="question-popup-mode"
											checked={questionPopup === "inline"}
											onChange={() => onQuestionPopupChange("inline")}
										/>
										只在所属对话内显示（默认）
									</label>
									<label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
										<input
											type="radio"
											name="question-popup-mode"
											checked={questionPopup === "global"}
											onChange={() => onQuestionPopupChange("global")}
										/>
										全局弹窗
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
						<span className="settings-group-title">提示音</span>
						<span className="settings-group-meta">总开关 · 音量</span>
					</div>
					<div className="settings-rows">
						{showMaster && (
							<div className="settings-row sound-master-row" data-sound-row="master">
								<div className="row-main">
									<div className="row-title-line">
										<span className="row-title">启用提示音</span>
										<span className={`badge ${sounds.enabled ? "green" : ""}`}>{sounds.enabled ? "已开启" : "已关闭"}</span>
									</div>
									<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
										关闭后所有事件都不播放提示音；下面每个事件的声音选择仍会保留。对话结束、问卷、审批、错误、停止等事件触发时由当前浏览器播放提示音。
									</div>
								</div>
								<div className="row-side">
									<button
										type="button"
										role="switch"
										aria-checked={sounds.enabled}
										aria-label="启用提示音"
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
										<span className="row-title">音量</span>
										<span className="badge accent">{volumePercent}%</span>
									</div>
									<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
										控制所有事件提示音与试听的响度。若浏览器拦截自动播放，先在页面上点击或按键一次即可解锁声音。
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
											aria-label="提示音音量"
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
											data-tip="试听当前音量"
											disabled={sounds.volume <= 0}
											onClick={() => playSoundPreset(sounds.events.turnEnd.preset, sounds.volume)}
										>
											<Icon name="play" size={11} /> 试听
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
						<span className="settings-group-title">提示音事件</span>
						<span className="settings-group-meta">每种事件可单独开关、选择提示音并试听</span>
						<span className="spacer" />
						<button
							type="button"
							className="btn sm"
							disabled={isSoundsDefault}
							data-tip="恢复为默认的提示音开关、音量与预设"
							onClick={() => onSoundsChange(normalizeSoundSettings(undefined))}
						>
							<Icon name="rotate-ccw" size={12} /> 恢复默认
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
												<span className="row-title">{event.label}</span>
											</span>
											<span className={`badge ${!sounds.enabled ? "" : config.enabled ? "green" : ""}`}>
												{!sounds.enabled ? "总开关关闭" : config.enabled ? "已开启" : "已关闭"}
											</span>
										</div>
										<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
											{event.when}播放提示音。
										</div>
									</div>
									<div className="row-side sound-event-side">
										<Dropdown
											className="sound-preset-dropdown"
											align="right"
											direction={index < 2 ? "down" : "up"}
											title={`提示音：${presetLabel(config.preset)}`}
											trigger={
												<span className="sound-preset-trigger">
													<Icon name="volume" size={11} />
													<span>{presetLabel(config.preset)}</span>
												</span>
											}
										>
											{(close) => (
												<>
													<div className="dropdown-label">选择提示音</div>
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
																	<span>{option.label}</span>
																	<span className="faint" style={{ fontSize: 10.5 }}>
																		{option.hint}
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
											data-tip="试听"
											aria-label={`试听${event.label}提示音`}
											disabled={sounds.volume <= 0}
											onClick={() => playSoundPreset(config.preset, sounds.volume)}
										>
											<Icon name="play" size={12} />
										</button>
										<button
											type="button"
											role="switch"
											aria-checked={config.enabled}
											aria-label={`${event.label}提示音`}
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
						<span className="settings-group-title">系统通知</span>
						<span className="settings-group-meta">浏览器通知 · 仅当页面不在眼前时提醒</span>
					</div>
					<div className="settings-rows">
						{showNotifyMaster && (
							<div className="settings-row sound-master-row" data-notify-row="master">
								<div className="row-main">
									<div className="row-title-line">
										<span className="row-title">启用系统通知</span>
										<span className={`badge ${notifyBadge.tone}`}>{notifyBadge.text}</span>
									</div>
									<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
										开启后，下面启用的通知事件会在页面不在眼前时发送浏览器系统通知（操作系统桌面通知）。首次开启需要授予浏览器通知权限；提示音与系统通知互不影响，可分别开关。
									</div>
								</div>
								<div className="row-side">
									<button
										type="button"
										role="switch"
										aria-checked={notifications.enabled && !blocked}
										aria-label="启用系统通知"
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
										<span className="row-title">浏览器通知权限</span>
										<span className={`badge ${permissionBadge.tone}`}>{permissionBadge.text}</span>
									</div>
									<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
										仅当页面不在眼前（切到其他应用、最小化窗口或后台标签页）时提醒；Windows 上窗口最小化后系统状态信号可能不准，超过 2 分钟未操作页面也会照常提醒，同时需在系统「通知」设置中允许浏览器通知并关闭专注助手。可发送测试通知验证是否可达。
									</div>
								</div>
								<div className="row-side">
									<button
										type="button"
										className="btn sm sound-test-btn"
										data-tip="请求权限并发送一条测试系统通知"
										disabled={Boolean(blocked) || busy !== null}
										onClick={() => void runTest()}
									>
										<Icon name="bell" size={12} /> {busy === "test" ? "发送中…" : "发送测试通知"}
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
									? "当前页面不是安全上下文（非 localhost 的 http 访问），浏览器不提供系统通知。请改用 127.0.0.1 或 HTTPS 打开。"
									: "当前浏览器不支持系统通知。"}
							</span>
						</div>
					)}
					{!blocked && permission === "denied" && (
						<div className="settings-banner error sound-notify-banner" role="status">
							<Icon name="x" size={13} />
							<span>
								通知权限已被拒绝：请在浏览器站点设置中为本站点允许通知；Windows 还需在系统「设置 → 系统 → 通知」中允许浏览器通知并关闭专注助手。
							</span>
						</div>
					)}
					{!blocked && permission === "default" && (
						<div className="settings-banner sound-notify-banner" role="status">
							<Icon name="bell" size={13} />
							<span>尚未授予浏览器通知权限：开启系统通知或点击「发送测试通知」时会请求权限。</span>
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
						<span className="settings-group-title">通知事件</span>
						<span className="settings-group-meta">每种事件可单独开关系统通知，独立于提示音开关</span>
						<span className="spacer" />
						<button
							type="button"
							className="btn sm"
							disabled={isNotificationsDefault}
							data-tip="恢复为默认的系统通知开关"
							onClick={() => onNotificationsChange(normalizeNotificationSettings(undefined))}
						>
							<Icon name="rotate-ccw" size={12} /> 恢复默认
						</button>
					</div>
					<div className="settings-rows sound-event-list">
						{visibleNotifyEvents.map((event) => {
							const on = notifications.events[event.id];
							const badge: { text: string; tone: BadgeTone } = blocked
								? { text: "不可用", tone: "" }
								: !notifications.enabled
									? { text: "总开关关闭", tone: "" }
									: permission !== "granted"
										? { text: permission === "denied" ? "权限被拒" : "等待授权", tone: permission === "denied" ? "red" : "amber" }
										: on
											? { text: "已开启", tone: "green" }
											: { text: "已关闭", tone: "" };
							const rowOff = badge.text !== "已开启";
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
												<span className="row-title">{event.label}</span>
											</span>
											<span className={`badge ${badge.tone}`}>{badge.text}</span>
										</div>
										<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
											{event.when}发送系统通知（仅当页面不在眼前时）。
										</div>
									</div>
									<div className="row-side sound-event-side">
										<button
											type="button"
											role="switch"
											aria-checked={on}
											aria-label={`${event.label}系统通知`}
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
				<div className="settings-empty">没有匹配「{query.trim()}」的声音与通知设置。</div>
			)}
		</div>
	);
}
