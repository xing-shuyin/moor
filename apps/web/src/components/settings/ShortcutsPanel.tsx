import type { MessageKey } from "./../../i18n";
import { useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import type { ShortcutActionId, ShortcutSettings } from "@app/protocol";
import { DEFAULT_SHORTCUT_SETTINGS, normalizeShortcutSettings } from "@app/protocol";
import {
	SHORTCUT_ACTIONS,
	isShortcutModifierKey,
	shortcutActionLabel,
	shortcutChordFromEvent,
	shortcutChordProblem,
	shortcutChordTokens,
	type ShortcutActionDefinition,
} from "../../shortcuts";
import { Icon } from "../Icon";
import { useI18n } from "../../i18n";

export interface ShortcutsPanelProps {
	shortcuts: ShortcutSettings;
	onChange: (next: ShortcutSettings) => void;
	query: string;
}

type ShortcutGroup = ShortcutActionDefinition["group"];

const GROUP_INFO: Record<ShortcutGroup, { titleKey: string; metaKey: string }> = {
	conversation: {
		titleKey: "settings.shortcuts.groupConversationTitle",
		metaKey: "settings.shortcuts.groupConversationMeta",
	},
};

const GROUP_ORDER: readonly ShortcutGroup[] = ["conversation"];
const DEFAULT_SHORTCUTS = normalizeShortcutSettings(DEFAULT_SHORTCUT_SETTINGS);

function isDefaultShortcuts(shortcuts: ShortcutSettings): boolean {
	return (
		shortcuts.bindings["conversation.previousRunning"] === DEFAULT_SHORTCUTS.bindings["conversation.previousRunning"] &&
		shortcuts.bindings["conversation.nextRunning"] === DEFAULT_SHORTCUTS.bindings["conversation.nextRunning"]
	);
}

function Keycaps({ chord }: { chord: string }) {
	return (
		<span className="shortcut-keys">
			{shortcutChordTokens(chord).map((token, index) => (
				<kbd className="shortcut-key" key={`${token}-${index}`}>
					{token}
				</kbd>
			))}
		</span>
	);
}

/**
 * Settings → 快捷键: records global shortcut bindings on click (press a chord to save, Esc to cancel),
 * validates missing modifiers / conflicts / browser-reserved combos, and supports clear + restore defaults.
 * Changes auto-save with the rest of settings and take effect immediately.
 */
export function ShortcutsPanel({ shortcuts, onChange, query }: ShortcutsPanelProps) {
	const { t } = useI18n();
	const actionLabel = (id: ShortcutActionId, fallback: string) => {
		if (id === "conversation.previousRunning") return t("settings.shortcuts.actionPreviousLabel");
		if (id === "conversation.nextRunning") return t("settings.shortcuts.actionNextLabel");
		return fallback;
	};
	const actionDesc = (id: ShortcutActionId, fallback: string) => {
		if (id === "conversation.previousRunning") return t("settings.shortcuts.actionPreviousDesc");
		if (id === "conversation.nextRunning") return t("settings.shortcuts.actionNextDesc");
		return fallback;
	};
	const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
	const [recordError, setRecordError] = useState<{ id: ShortcutActionId; text: string } | null>(null);

	const q = query.trim().toLowerCase();
	const matches = (...texts: string[]) => !q || texts.some((text) => text.toLowerCase().includes(q));

	const boundCount = SHORTCUT_ACTIONS.filter((action) => Boolean(shortcuts.bindings[action.id])).length;
	const isDefault = isDefaultShortcuts(shortcuts);

	const visibleActions = SHORTCUT_ACTIONS.filter((action) => {
		const binding = shortcuts.bindings[action.id];
		return matches(
			actionLabel(action.id, action.label),
			actionDesc(action.id, action.description),
			action.id,
			binding ?? t("settings.shortcuts.unbound"),
			...shortcutChordTokens(binding),
			...t("settings.searchKw.shortcuts").split(","),
		);
	});

	const showNotes = matches("使用说明", "说明", "提示", "注意", "help", "notes", "快捷键");

	const stopRecording = () => {
		setRecordingId(null);
		setRecordError(null);
	};

	const setBinding = (id: ShortcutActionId, value: string | null) => {
		stopRecording();
		if (shortcuts.bindings[id] === value) return;
		onChange(normalizeShortcutSettings({ bindings: { ...shortcuts.bindings, [id]: value } }));
	};

	const startRecording = (action: ShortcutActionDefinition) => {
		if (recordingId === action.id) {
			stopRecording();
			return;
		}
		setRecordingId(action.id);
		setRecordError(null);
	};

	const handleRecorderKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, action: ShortcutActionDefinition) => {
		if (recordingId !== action.id) return;
		event.preventDefault();
		event.stopPropagation();
		if (event.repeat) return;
		if (event.key === "Escape") {
			stopRecording();
			return;
		}
		if (isShortcutModifierKey(event.key)) return;
		const chord = shortcutChordFromEvent(event);
		if (!chord) {
			setRecordError({ id: action.id, text: t("settings.shortcuts.errNeedModifier") });
			return;
		}
		const problem = shortcutChordProblem(chord);
		if (problem) {
			setRecordError({ id: action.id, text: t("settings.shortcuts.errProblem", { problem }) });
			return;
		}
		const conflictId = SHORTCUT_ACTIONS.find((other) => other.id !== action.id && shortcuts.bindings[other.id] === chord)?.id;
		if (conflictId) {
			setRecordError({ id: action.id, text: t("settings.shortcuts.errConflict", { label: actionLabel(conflictId, shortcutActionLabel(conflictId)) }) });
			return;
		}
		onChange({ bindings: { ...shortcuts.bindings, [action.id]: chord } });
		stopRecording();
	};

	const renderAction = (action: ShortcutActionDefinition) => {
		const binding = shortcuts.bindings[action.id];
		const defaultBinding = DEFAULT_SHORTCUTS.bindings[action.id];
		const recording = recordingId === action.id;
		const error = recordError?.id === action.id ? recordError.text : null;
		const custom = binding !== defaultBinding;
		const unbound = binding === null;
		const tokens = binding ? shortcutChordTokens(binding) : [];
		return (
			<div
				key={action.id}
				className={`settings-row shortcut-row${recording ? " recording" : ""}${unbound ? " off" : ""}`}
				data-shortcut={action.id}
			>
				<div className="row-main">
					<div className="row-title-line">
						<span className="shortcut-heading">
							<span className="shortcut-ico">
								<Icon name={action.icon} size={13} />
							</span>
							<span className="row-title">{actionLabel(action.id, action.label)}</span>
						</span>
						{recording ? (
							<span className="badge accent">{t("settings.shortcuts.recordingBadge")}</span>
						) : unbound ? (
							<span className="badge">{t("settings.shortcuts.unbound")}</span>
						) : custom ? (
							<span className="badge accent">{t("settings.shortcuts.customBadge")}</span>
						) : null}
					</div>
					<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
						{actionDesc(action.id, action.description)}
					</div>
					{recording && (
						<div className={`shortcut-record-msg${error ? " error" : " tip"}`} role={error ? "alert" : "status"}>
							{error ?? t("settings.shortcuts.recordHint")}
						</div>
					)}
				</div>
				<div className="row-side shortcut-side">
					<button
						type="button"
						className={`shortcut-recorder${recording ? " recording" : ""}${error ? " invalid" : ""}`}
						data-tip={recording ? undefined : binding ? t("settings.shortcuts.tipEdit") : t("settings.shortcuts.tipRecord")}
						aria-label={
								recording
									? t("settings.shortcuts.ariaRecording", { label: actionLabel(action.id, action.label) })
									: t("settings.shortcuts.ariaModify", { label: actionLabel(action.id, action.label), current: binding ? tokens.join(" + ") : t("settings.shortcuts.unbound") })
							}
						onClick={() => startRecording(action)}
						onBlur={() => {
							if (recording) stopRecording();
						}}
						onKeyDown={(event) => handleRecorderKeyDown(event, action)}
					>
						{recording ? (
							<span className="shortcut-recording-text">{error ? t("settings.shortcuts.invalidKey") : t("settings.shortcuts.pressNewKey")}</span>
						) : tokens.length > 0 ? (
							<Keycaps chord={binding!} />
						) : (
							<span className="shortcut-unbound">{t("settings.shortcuts.unbound")}</span>
						)}
					</button>
					<button
						type="button"
						className="icon-btn sm shortcut-clear-btn"
						data-tip={unbound ? t("settings.shortcuts.unbound") : t("settings.shortcuts.tipClear")}
						data-tip-align="end"
						aria-label={t("settings.shortcuts.ariaClear", { label: actionLabel(action.id, action.label) })}
						disabled={unbound}
						onClick={() => setBinding(action.id, null)}
					>
						<Icon name="x" size={12} />
					</button>
					<button
						type="button"
						className="icon-btn sm shortcut-reset-btn"
						data-tip={custom ? t("settings.shortcuts.tipResetDefault") : t("settings.shortcuts.tipAlreadyDefault")}
						data-tip-align="end"
						aria-label={t("settings.shortcuts.ariaResetDefault", { label: actionLabel(action.id, action.label) })}
						disabled={!custom}
						onClick={() => setBinding(action.id, defaultBinding)}
					>
						<Icon name="rotate-ccw" size={12} />
					</button>
				</div>
			</div>
		);
	};

	return (
		<div className="settings-panel shortcuts-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">{t("settings.shortcuts.title")}</h2>
					<span className="settings-tok">
						{t("settings.shortcuts.enabledCount", { count: boundCount, total: SHORTCUT_ACTIONS.length })}
					</span>
					<span
						className="settings-help"
						data-tip={t("settings.shortcuts.helpTip")}
						tabIndex={0}
					>
						<Icon name="help" size={14} />
					</span>
				</div>
			</header>

			{GROUP_ORDER.map((group) => {
				const actions = visibleActions.filter((action) => action.group === group);
				if (actions.length === 0) return null;
				const info = GROUP_INFO[group];
				return (
					<section className="settings-group" key={group}>
						<div className="settings-group-head">
							<span className="settings-group-title">{t((info.titleKey) as MessageKey)}</span>
							<span className="settings-group-meta">{t((info.metaKey) as MessageKey)}</span>
							<span className="spacer" />
							<button
								type="button"
								className="btn sm"
								disabled={isDefault}
								data-tip={t("settings.shortcuts.tipRestoreAll")}
								onClick={() => {
									stopRecording();
									onChange(normalizeShortcutSettings(undefined));
								}}
							>
								<Icon name="rotate-ccw" size={12} /> {t("settings.shortcuts.resetDefault")}
							</button>
						</div>
						<div className="settings-rows shortcut-list">{actions.map(renderAction)}</div>
					</section>
				);
			})}

			{showNotes && (
				<section className="shortcut-notes" aria-label={t("settings.shortcuts.notesAria")}>
					<div className="shortcut-notes-title">
						<Icon name="help" size={12} /> {t("settings.shortcuts.notesTitle")}
					</div>
					<ul>
						<li>{t("settings.shortcuts.note1")}</li>
						<li>{t("settings.shortcuts.note2")}</li>
						<li>{t("settings.shortcuts.note3")}</li>
						<li>{t("settings.shortcuts.note4")}</li>
						<li>{t("settings.shortcuts.note5")}</li>
					</ul>
				</section>
			)}

			{visibleActions.length === 0 && !showNotes && (
				<div className="settings-empty">{t("settings.shortcuts.noMatch", { query: query.trim() })}</div>
			)}
		</div>
	);
}
