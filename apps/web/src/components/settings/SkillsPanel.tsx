import { useState, type ReactNode } from "react";
import type { SkillInfo } from "@app/protocol";
import { APP_DIR_NAME } from "../../app-identity";
import { api, errorText } from "../../api";
import { Icon } from "../Icon";
import { estimateTokens, formatNumber, stripFrontmatter } from "./shared";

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
			setEditorError("Skill 名称不能为空");
			return;
		}
		if (!editor.content.trim()) {
			setEditorError("Skill 内容不能为空");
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
			notify("Skill 已保存", "ok");
			await onReload();
		} catch (err) {
			setEditorError(errorText(err));
		} finally {
			setBusy(false);
		}
	};

	const deleteSkill = async (skill: SkillInfo) => {
		if (!workspaceId) return;
		if (!window.confirm(`删除 Skill「${skill.name}」？将删除其 SKILL.md 所在目录，操作不可恢复。`)) return;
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
			notify(`已删除 Skill「${skill.name}」`, "ok");
			await onReload();
		} catch (err) {
			setEditorError(errorText(err));
		} finally {
			setBusy(false);
		}
	};

	let content: ReactNode;

	if (!workspaceId) {
		content = <div className="settings-empty">请先打开一个工作区（本地或远程 SSH）以管理该工作区的 Skills。</div>;
	} else if (editor) {
		content = (
			<div className="settings-editor">
				<div className="settings-editor-head">
					<span className="settings-editor-title">
						<Icon name={editor.isNew ? "plus" : editor.editable ? "edit" : "eye"} size={14} />
						{editor.isNew ? "新建 Skill" : editor.editable ? `编辑 Skill · ${editor.originalName}` : `查看 Skill · ${editor.originalName}（只读）`}
					</span>
					<span className="settings-editor-hint">
						{editor.editable ? "保存到工作区 .pi/skills/<名称>/SKILL.md" : "全局 / 只读 Skill，不能在当前工作区修改"}
					</span>
				</div>
				<div className="settings-editor-body">
					<div className="form-grid">
						<div className="field">
							<label>名称</label>
							<input
								className="input"
								value={editor.name}
								disabled={!editor.editable}
								placeholder="例如：code-review"
								onChange={(e) => setEditor({ ...editor, name: e.target.value })}
							/>
						</div>
						<div className="field">
							<label>描述（写入 frontmatter，并展示在提示词的 available_skills 中）</label>
							<input
								className="input"
								value={editor.description}
								disabled={!editor.editable}
								placeholder="一句话说明这个 Skill 做什么、何时使用"
								onChange={(e) => setEditor({ ...editor, description: e.target.value })}
							/>
						</div>
						<div className="field span-2">
							<label>内容（SKILL.md 正文，不含 frontmatter）</label>
							<textarea
								className="input mono"
								style={{ minHeight: 220, fontSize: 12 }}
								value={editor.content}
								readOnly={!editor.editable}
								placeholder="# 使用说明&#10;&#10;..."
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
							{editor.editable ? "Skill 文件写入工作区（SSH 项目写入远端工作区），立即生效。" : "全局 Skill 位于用户主目录，仅可查看。"}
						</span>
						<span className="spacer" />
						<button type="button" className="btn sm" onClick={() => setEditor(null)}>
							{editor.editable ? "取消" : "关闭"}
						</button>
						{editor.editable && (
							<button type="button" className="btn sm primary" disabled={busy} onClick={() => void saveSkill()}>
								<Icon name="save" size={13} /> {busy ? "保存中…" : "保存 Skill"}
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
					<h2 className="settings-title">技能</h2>
					<span className="settings-tok">
						{enabledCount}/{skills.length} 个启用
					</span>
					<span
						className="settings-help"
						data-tip="停用的 Skill 只是不进入提示词的 <available_skills>；`skill` 工具和 /技能名 斜杠命令仍可调用它。工作区内的 Skill 可在此新建、编辑、删除，全局 Skill 只读。"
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
								data-tip="停用所有 Skill"
								disabled={enabledCount === 0}
								onClick={() => onChangeDisabled(skills.map((s) => s.name))}
							>
								全部关闭
							</button>
							<button
								type="button"
								className="btn sm"
								data-tip="启用所有 Skill"
								disabled={enabledCount === skills.length}
								onClick={() => onChangeDisabled([])}
							>
								全部开启
							</button>
						</>
					)}
					<button type="button" className="icon-btn sm" data-tip="重新发现工作区与全局 Skill" data-tip-align="end" onClick={() => void onReload()}>
						<Icon name="refresh" size={14} />
					</button>
					<button type="button" className="btn sm primary" disabled={!workspaceId} onClick={openNewSkill}>
						<Icon name="plus" size={12} /> 新建 Skill
					</button>
				</div>
			</header>

			{content}

			{editor && <div className="settings-group-head" style={{ marginTop: 6 }}>
				<span className="settings-group-title">已发现的 Skills</span>
				<span className="settings-group-meta">{skills.length} 个 · {enabledCount} 个启用</span>
			</div>}

			{editorError && !editor && (
				<div className="settings-banner error">
					<Icon name="x" size={13} /> {editorError}
				</div>
			)}

			{workspaceId && visibleSkills.length === 0 && !editor && skills.length > 0 && (
				<div className="settings-empty">没有匹配「{query.trim()}」的 Skill。</div>
			)}

			{workspaceId && skills.length === 0 && !editor && (
				<div className="settings-empty">
					当前工作区还没有 Skill。点击「新建 Skill」会在 <span className="mono">.pi/skills/&lt;名称&gt;/SKILL.md</span> 创建一个。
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
									data-tip={enabled ? "点击停用该 Skill" : "点击启用该 Skill"}
									onClick={() => toggleSkill(skill.name)}
								>
									<Icon name={enabled ? "check" : "minus"} size={13} />
								</button>
								<div className="row-main">
									<div className="row-title-line">
										<span className="row-title">{skill.name}</span>
										<span className={`badge ${skill.source === "global" ? "blue" : "accent"}`}>
											{skill.source === "global" ? "全局" : skill.source === "remote" ? "远程项目" : "项目"}
										</span>
										{skill.editable && <span className="badge green">可编辑</span>}
										{!enabled && <span className="row-mod off">已停用</span>}
										<span className="row-desc">{skill.description || "（无描述）"}</span>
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
										data-tip={skill.editable ? "查看 / 编辑 SKILL.md" : "查看 SKILL.md（只读）"}
										data-tip-align="end"
										onClick={() => openSkillEditor(skill)}
									>
										<Icon name={skill.editable ? "edit" : "eye"} size={13} />
									</button>
									{skill.editable && (
										<button
											type="button"
											className="icon-btn sm"
											data-tip="删除该 Skill"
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
				发现位置：项目内 <span className="mono">.pi/skills</span>、<span className="mono">.agents/skills</span>、<span className="mono">.claude/skills</span>、
				<span className="mono">.cursor/skills</span>、<span className="mono">{APP_DIR_NAME}/skills</span>；全局 <span className="mono">~/.pi/agent/skills</span>、
				<span className="mono">~/{APP_DIR_NAME}/skills</span>、<span className="mono">~/.claude/skills</span>。远程 SSH 项目直接读取远端工作区里的技能目录。
			</div>
		</div>
	);
}
