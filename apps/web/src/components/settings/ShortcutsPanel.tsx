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

export interface ShortcutsPanelProps {
	shortcuts: ShortcutSettings;
	onChange: (next: ShortcutSettings) => void;
	query: string;
}

type ShortcutGroup = ShortcutActionDefinition["group"];

const GROUP_INFO: Record<ShortcutGroup, { title: string; meta: string }> = {
	conversation: {
		title: "对话切换",
		meta: "在正在运行的对话之间循环切换（含独立 ACP 对话）",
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
	const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
	const [recordError, setRecordError] = useState<{ id: ShortcutActionId; text: string } | null>(null);

	const q = query.trim().toLowerCase();
	const matches = (...texts: string[]) => !q || texts.some((text) => text.toLowerCase().includes(q));

	const boundCount = SHORTCUT_ACTIONS.filter((action) => Boolean(shortcuts.bindings[action.id])).length;
	const isDefault = isDefaultShortcuts(shortcuts);

	const visibleActions = SHORTCUT_ACTIONS.filter((action) => {
		const binding = shortcuts.bindings[action.id];
		return matches(
			action.label,
			action.description,
			action.id,
			binding ?? "未绑定",
			...shortcutChordTokens(binding),
			"快捷键",
			"键盘",
			"shortcut",
			"keyboard",
			"对话",
			"运行",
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
			setRecordError({ id: action.id, text: "快捷键需要至少包含 Ctrl、Alt 或 Meta 修饰键（F1–F12 可单独使用）。" });
			return;
		}
		const problem = shortcutChordProblem(chord);
		if (problem) {
			setRecordError({ id: action.id, text: `${problem}。` });
			return;
		}
		const conflictId = SHORTCUT_ACTIONS.find((other) => other.id !== action.id && shortcuts.bindings[other.id] === chord)?.id;
		if (conflictId) {
			setRecordError({ id: action.id, text: `与「${shortcutActionLabel(conflictId)}」冲突，请先修改或清除另一项。` });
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
							<span className="row-title">{action.label}</span>
						</span>
						{recording ? (
							<span className="badge accent">录制中</span>
						) : unbound ? (
							<span className="badge">未绑定</span>
						) : custom ? (
							<span className="badge accent">已自定义</span>
						) : null}
					</div>
					<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
						{action.description}
					</div>
					{recording && (
						<div className={`shortcut-record-msg${error ? " error" : " tip"}`} role={error ? "alert" : "status"}>
							{error ?? "同时按下修饰键与目标键；按 Esc 取消。"}
						</div>
					)}
				</div>
				<div className="row-side shortcut-side">
					<button
						type="button"
						className={`shortcut-recorder${recording ? " recording" : ""}${error ? " invalid" : ""}`}
						data-tip={recording ? undefined : binding ? "点击修改快捷键" : "点击录制快捷键"}
						aria-label={
							recording
								? `正在录制「${action.label}」快捷键，按 Esc 取消`
								: `修改「${action.label}」快捷键，当前为${binding ? tokens.join(" + ") : "未绑定"}`
						}
						onClick={() => startRecording(action)}
						onBlur={() => {
							if (recording) stopRecording();
						}}
						onKeyDown={(event) => handleRecorderKeyDown(event, action)}
					>
						{recording ? (
							<span className="shortcut-recording-text">{error ? "按键无效" : "请按下新的快捷键…"}</span>
						) : tokens.length > 0 ? (
							<Keycaps chord={binding!} />
						) : (
							<span className="shortcut-unbound">未绑定</span>
						)}
					</button>
					<button
						type="button"
						className="icon-btn sm shortcut-clear-btn"
						data-tip={unbound ? "未绑定" : "清除快捷键"}
						data-tip-align="end"
						aria-label={`清除「${action.label}」的快捷键`}
						disabled={unbound}
						onClick={() => setBinding(action.id, null)}
					>
						<Icon name="x" size={12} />
					</button>
					<button
						type="button"
						className="icon-btn sm shortcut-reset-btn"
						data-tip={custom ? "恢复默认快捷键" : "已是默认快捷键"}
						data-tip-align="end"
						aria-label={`恢复「${action.label}」的默认快捷键`}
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
					<h2 className="settings-title">快捷键</h2>
					<span className="settings-tok">
						{boundCount} / {SHORTCUT_ACTIONS.length} 个已启用
					</span>
					<span
						className="settings-help"
						data-tip="管理全局快捷键。点击快捷键后按下新的组合键即可修改（Esc 取消）；修改会立即生效并自动保存到服务端设置。快捷键在主界面与对话输入框中生效，打开弹窗、菜单或焦点在终端与其它输入框时不会触发。"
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
							<span className="settings-group-title">{info.title}</span>
							<span className="settings-group-meta">{info.meta}</span>
							<span className="spacer" />
							<button
								type="button"
								className="btn sm"
								disabled={isDefault}
								data-tip="恢复所有快捷键为默认绑定"
								onClick={() => {
									stopRecording();
									onChange(normalizeShortcutSettings(undefined));
								}}
							>
								<Icon name="rotate-ccw" size={12} /> 恢复默认
							</button>
						</div>
						<div className="settings-rows shortcut-list">{actions.map(renderAction)}</div>
					</section>
				);
			})}

			{showNotes && (
				<section className="shortcut-notes" aria-label="快捷键使用说明">
					<div className="shortcut-notes-title">
						<Icon name="help" size={12} /> 使用说明
					</div>
					<ul>
						<li>快捷键保存在服务端设置中，修改后立即生效，刷新页面或换浏览器仍会保留。</li>
						<li>在主对话、ACP 对话与子代理追问输入框中同样可用，未发送的内容不会丢失。</li>
						<li>打开设置/其它弹窗、下拉菜单、右键菜单，或焦点在终端与其它输入框时不会抢占按键。</li>
						<li>当前对话是唯一运行中的对话、或没有运行中的对话时，按键不会被拦截，保持原有行为。</li>
						<li>录制时至少需要一个 Ctrl、Alt 或 Meta 修饰键（F1–F12 可单独使用）；浏览器保留组合会被拒绝。</li>
					</ul>
				</section>
			)}

			{visibleActions.length === 0 && !showNotes && (
				<div className="settings-empty">没有匹配「{query.trim()}」的快捷键设置。</div>
			)}
		</div>
	);
}
