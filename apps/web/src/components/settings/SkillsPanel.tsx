import { useState, type ReactNode } from "react";
import type { SkillInfo } from "@app/protocol";
import { APP_DIR_NAME } from "../../app-identity";
import { api, errorText } from "../../api";
import { Icon } from "../Icon";
import { estimateTokens, formatNumber, stripFrontmatter } from "./shared";
import { useI18n } from "../../i18n";

interface SkillEditorState {
	originalName?: string;
	name: string;
	description: string;
	content: string;
	editable: boolean;
	isNew: boolean;
}

export interface SkillsPanelProps {
	workspaceId: string;
	skills: SkillInfo[];
	disabledSkills: string[];
	onChangeDisabled: (next: string[]) => void;
	/** Flush any pending auto-save before mutating skills on disk. */
	onPersist: () => Promise<void>;
	/** Reload settings, prompt preview and tools after a skill file changed. */
	onReload: () => Promise<void>;
	notify: (text: string, kind?: "ok" | "error" | "info") => void;
	query: string;
}

/** Settings → 技能: discover / enable / disable / view / edit / create / delete workspace skills. */
export function SkillsPanel(props: SkillsPanelProps) {
	const { t } = useI18n();
	const { workspaceId, skills, disabledSkills, onChangeDisabled, onPersist, onReload, notify, query } = props;
	const [editor, setEditor] = useState<SkillEditorState | null>(null);
	const [busy, setBusy] = useState(false);
	const [editorError, setEditorError] = useState<string | null>(null);

	const q = query.trim().toLowerCase();
	const visibleSkills = q
		? skills.filter((skill) =>
				[skill.name, skill.description, skill.filePath, skill.source].some((text) => text.toLowerCase().includes(q)),
			)
		: skills;
	const enabledCount = skills.filter((s) => !disabledSkills.includes(s.name)).length;

	const toggleSkill = (name: string) => {
		onChangeDisabled(disabledSkills.includes(name) ? disabledSkills.filter((n) => n !== name) : [...disabledSkills, name]);
	};

	const openSkillEditor = (skill: SkillInfo) => {
		setEditorError(null);
		setEditor({
			originalName: skill.name,
			name: skill.name,
			description: skill.description,
			content: stripFrontmatter(skill.content),
			editable: skill.editable,
			isNew: false,
		});
	};

	const openNewSkill = () => {
		setEditorError(null);
		setEditor({ name: "", description: "", content: "", editable: true, isNew: true });
	};

	const saveSkill = async () => {
		if (!editor || !workspaceId) return;
		if (!editor.name.trim()) {
			setEditorError(t("settings.skills.errNameRequired"));
			return;
		}
		if (!editor.content.trim()) {
			setEditorError(t("settings.skills.errContentRequired"));
			return;
		}
		setBusy(true);
		setEditorError(null);
		try {
			await onPersist();
			await api.put("/api/settings/skills", {
				workspaceId,
				name: editor.name.trim(),
				description: editor.description.trim(),
				content: editor.content,
				...(editor.originalName ? { originalName: editor.originalName } : {}),
			});
			setEditor(null);
			notify(t("settings.skills.notifySaved"), "ok");
			await onReload();
		} catch (err) {
			setEditorError(errorText(err));
		} finally {
			setBusy(false);
		}
	};

	const deleteSkill = async (skill: SkillInfo) => {
		if (!workspaceId) return;
		if (!window.confirm(t("settings.skills.confirmDelete", { name: skill.name }))) return;
		setBusy(true);
		setEditorError(null);
		try {
			await onPersist();
			await api.post("/api/settings/skills/delete", { workspaceId, name: skill.name });
			if (editor?.originalName === skill.name) setEditor(null);
			if (disabledSkills.includes(skill.name)) {
				const next = disabledSkills.filter((n) => n !== skill.name);
				await api.patch("/api/settings", { disabledSkills: next });
				onChangeDisabled(next);
			}
			notify(t("settings.skills.notifyDeleted", { name: skill.name }), "ok");
			await onReload();
		} catch (err) {
			setEditorError(errorText(err));
		} finally {
			setBusy(false);
		}
	};

	let content: ReactNode;

	if (!workspaceId) {
		content = <div className="settings-empty">{t("settings.skills.needWorkspace")}</div>;
	} else if (editor) {
		content = (
			<div className="settings-editor">
				<div className="settings-editor-head">
					<span className="settings-editor-title">
						<Icon name={editor.isNew ? "plus" : editor.editable ? "edit" : "eye"} size={14} />
						{editor.isNew ? t("settings.skills.editorNew") : editor.editable ? t("settings.skills.editorEdit", { name: editor.originalName }) : t("settings.skills.editorView", { name: editor.originalName })}
					</span>
					<span className="settings-editor-hint">
						{editor.editable ? t("settings.skills.editorHintWorkspace") : t("settings.skills.editorHintReadonly")}
					</span>
				</div>
				<div className="settings-editor-body">
					<div className="form-grid">
						<div className="field">
							<label>{t("settings.skills.labelName")}</label>
							<input
								className="input"
								value={editor.name}
								disabled={!editor.editable}
								placeholder={t("settings.skills.placeholderName")}
								onChange={(e) => setEditor({ ...editor, name: e.target.value })}
							/>
						</div>
						<div className="field">
							<label>{t("settings.skills.labelDesc")}</label>
							<input
								className="input"
								value={editor.description}
								disabled={!editor.editable}
								placeholder={t("settings.skills.placeholderDesc")}
								onChange={(e) => setEditor({ ...editor, description: e.target.value })}
							/>
						</div>
						<div className="field span-2">
							<label>{t("settings.skills.labelContent")}</label>
							<textarea
								className="input mono"
								style={{ minHeight: 220, fontSize: 12 }}
								value={editor.content}
								readOnly={!editor.editable}
								placeholder={t("settings.skills.placeholderContent")}
								spellCheck={false}
								onChange={(e) => setEditor({ ...editor, content: e.target.value })}
							/>
						</div>
					</div>
					{editorError && (
						<div className="settings-banner error">
							<Icon name="x" size={13} /> {editorError}
						</div>
					)}
					<div className="row" style={{ gap: 8 }}>
						<span className="faint" style={{ fontSize: 11.5 }}>
							{editor.editable ? t("settings.skills.editorFootnoteEditable") : t("settings.skills.editorFootnoteReadonly")}
						</span>
						<span className="spacer" />
						<button type="button" className="btn sm" onClick={() => setEditor(null)}>
							{editor.editable ? t("common.cancel") : t("common.close")}
						</button>
						{editor.editable && (
							<button type="button" className="btn sm primary" disabled={busy} onClick={() => void saveSkill()}>
								<Icon name="save" size={13} /> {busy ? t("common.saving") : t("settings.skills.saveSkill")}
							</button>
						)}
					</div>
				</div>
			</div>
		);
	}

	return (
		<div className="settings-panel skills-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">{t("settings.skills.title")}</h2>
					<span className="settings-tok">
						{t("settings.skills.enabledCount", { enabled: enabledCount, total: skills.length })}
					</span>
					<span
						className="settings-help"
						data-tip={t("settings.skills.helpTip")}
						tabIndex={0}
					>
						<Icon name="help" size={14} />
					</span>
				</div>
				<div className="settings-head-actions">
					{!editor && skills.length > 0 && (
						<>
							<button
								type="button"
								className="btn sm"
								data-tip={t("settings.skills.tipDisableAll")}
								disabled={enabledCount === 0}
								onClick={() => onChangeDisabled(skills.map((s) => s.name))}
							>
								{t("settings.skills.disableAll")}
								</button>
							<button
								type="button"
								className="btn sm"
								data-tip={t("settings.skills.tipEnableAll")}
								disabled={enabledCount === skills.length}
								onClick={() => onChangeDisabled([])}
							>
								{t("settings.skills.enableAll")}
								</button>
						</>
					)}
					<button type="button" className="icon-btn sm" data-tip={t("settings.skills.tipReload")} data-tip-align="end" onClick={() => void onReload()}>
						<Icon name="refresh" size={14} />
					</button>
					<button type="button" className="btn sm primary" disabled={!workspaceId} onClick={openNewSkill}>
						<Icon name="plus" size={12} /> {t("settings.skills.editorNew")}
					</button>
				</div>
			</header>

			{content}

			{editor && <div className="settings-group-head" style={{ marginTop: 6 }}>
				<span className="settings-group-title">{t("settings.skills.discoveredTitle")}</span>
				<span className="settings-group-meta">{t("settings.skills.discoveredMeta", { total: skills.length, enabled: enabledCount })}</span>
			</div>}

			{editorError && !editor && (
				<div className="settings-banner error">
					<Icon name="x" size={13} /> {editorError}
				</div>
			)}

			{workspaceId && visibleSkills.length === 0 && !editor && skills.length > 0 && (
				<div className="settings-empty">{t("settings.skills.noMatch", { query: query.trim() })}</div>
			)}

			{workspaceId && skills.length === 0 && !editor && (
				<div className="settings-empty">
					{t("settings.skills.emptyBefore")}<span className="mono">{t("settings.skills.skillFilePathTemplate")}</span>{t("settings.skills.emptyAfter")}
				</div>
			)}

			{workspaceId && visibleSkills.length > 0 && (
				<div className="settings-rows">
					{visibleSkills.map((skill) => {
						const enabled = !disabledSkills.includes(skill.name);
						return (
							<div className={`settings-row skill-item${enabled ? "" : " off"}`} key={skill.name} data-skill-name={skill.name}>
								<button
									type="button"
									className={`row-check as-btn${enabled ? " on" : " off"}`}
									data-tip={enabled ? t("settings.skills.tipDisableSkill") : t("settings.skills.tipEnableSkill")}
									onClick={() => toggleSkill(skill.name)}
								>
									<Icon name={enabled ? "check" : "minus"} size={13} />
								</button>
								<div className="row-main">
									<div className="row-title-line">
										<span className="row-title">{skill.name}</span>
										<span className={`badge ${skill.source === "global" ? "blue" : "accent"}`}>
											{skill.source === "global" ? t("settings.skills.sourceGlobal") : skill.source === "remote" ? t("settings.skills.sourceRemote") : t("settings.skills.sourceProject")}
										</span>
										{skill.editable && <span className="badge green">{t("settings.skills.editableBadge")}</span>}
										{!enabled && <span className="row-mod off">{t("settings.tools.disabled")}</span>}
										<span className="row-desc">{skill.description || t("settings.skills.noDesc")}</span>
									</div>
									<div className="row-sub mono" data-tip={skill.filePath}>
										{skill.filePath}
									</div>
								</div>
								<div className="row-side">
									<span className="row-count">{formatNumber(estimateTokens(skill.content))} tok</span>
									<button
										type="button"
										className="icon-btn sm"
										data-tip={skill.editable ? t("settings.skills.tipEdit") : t("settings.skills.tipViewReadonly")}
										data-tip-align="end"
										onClick={() => openSkillEditor(skill)}
									>
										<Icon name={skill.editable ? "edit" : "eye"} size={13} />
									</button>
									{skill.editable && (
										<button
											type="button"
											className="icon-btn sm"
											data-tip={t("settings.skills.tipDelete")}
											data-tip-align="end"
											disabled={busy}
											onClick={() => void deleteSkill(skill)}
										>
											<Icon name="trash" size={13} />
										</button>
									)}
								</div>
							</div>
						);
					})}
				</div>
			)}

			<div className="settings-note">
				{t("settings.skills.noteIntro")}<span className="mono">.pi/skills</span>{t("settings.skills.noteSep")}<span className="mono">.agents/skills</span>{t("settings.skills.noteSep")}<span className="mono">.claude/skills</span>{t("settings.skills.noteSep")}
				<span className="mono">.cursor/skills</span>{t("settings.skills.noteSep")}<span className="mono">{APP_DIR_NAME}/skills</span>{t("settings.skills.noteGlobal")}<span className="mono">~/.pi/agent/skills</span>{t("settings.skills.noteSep")}
				<span className="mono">~/{APP_DIR_NAME}/skills</span>{t("settings.skills.noteSep")}<span className="mono">~/.claude/skills</span>{t("settings.skills.noteOutro")}
			</div>
		</div>
	);
}
