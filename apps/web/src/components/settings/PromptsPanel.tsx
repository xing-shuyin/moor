import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ExtraPrompt, PromptContextStrategy, PromptPreview, PromptProfile, SkillInfo, ToolInfo, Workspace } from "@app/protocol";
import { copyTextDetailed } from "../../clipboard";
import { Icon } from "../Icon";
import { estimateTokens, formatNumber, newPrompt } from "./shared";

export type PromptSubTab = "main" | "context" | "extra" | "full";

export interface PromptsPanelProps {
	workspace: Workspace | undefined;
	workspaceId: string;
	promptProfiles: PromptProfile[];
	defaultPromptProfiles: PromptProfile[];
	activePromptProfileId: string;
	defaultPrompt: string;
	onPromptProfilesChange: (next: PromptProfile[]) => void;
	onActivePromptProfileChange: (id: string) => void;
	extraPrompts: ExtraPrompt[];
	onExtraPromptsChange: (next: ExtraPrompt[]) => void;
	preview: PromptPreview | null;
	previewLoading: boolean;
	onRefreshPreview: () => void;
	tools: ToolInfo[];
	disabledTools: string[];
	skills: SkillInfo[];
	disabledSkills: string[];
	query: string;
	initialSubTab?: PromptSubTab | null;
	initialTabSeq?: number;
	anchor?: string;
}

interface PromptRowModel {
	id: string;
	title: string;
	desc: string;
	present: boolean;
	tokens: number;
	content: string | null;
	emptyText?: string;
	modified?: boolean;
	onRevert?: () => void;
	onEdit?: () => void;
	editTip?: string;
	editActive?: boolean;
}

function profileSignature(profile: PromptProfile): string {
	return JSON.stringify({ systemPrompt: profile.systemPrompt, context: profile.context });
}

function contextSummary(ctx: PromptContextStrategy): string {
	return [
		`自动压缩：${ctx.autoCompact ? `开启（强制兜底阈值 ${Math.round(ctx.compactThreshold * 100)}%）` : "关闭"}`,
		`模型自主压缩：${ctx.autoCompact && ctx.modelCompaction ? `开启（约 ${Math.round(ctx.compactNudgeThreshold * 100)}% 时提醒模型调用 compact_context，硬阈值 ${Math.round(ctx.compactThreshold * 100)}% 自动兜底）` : "关闭"}`,
		`压缩后保留最近消息：${ctx.keepRecentMessages} 条`,
		`微压缩旧工具结果（Microcompact）：${ctx.microcompact ? `开启（保留最近 ${ctx.keepRecentToolResults} 条，错误结果始终保留）` : "关闭"}`,
		`单条工具结果注入上限：${ctx.toolResultMaxChars > 0 ? `${ctx.toolResultMaxChars.toLocaleString("en-US")} 字符` : "不限制"}`,
		`注入项目上下文文件（AGENTS.md / CLAUDE.md / .pi）：${ctx.includeContextFiles ? `开${ctx.contextFilesMaxChars > 0 ? `（总上限 ${ctx.contextFilesMaxChars.toLocaleString("en-US")} 字符）` : "（不限制总长度）"}` : "关"}`,
		`注入长期记忆（全局 / 当前项目）：${ctx.includeMemory ? "开" : "关"}`,
		`注入可用技能清单（<available_skills>）：${ctx.includeSkills ? "开" : "关"}`,
		`压缩摘要指令：\n${ctx.compactInstructions.trim() || "（使用引擎默认的压缩摘要要求）"}`,
	].join("\n");
}

/** Settings → 系统提示词: switchable prompt profiles, context strategy, extra prompts editor and full preview. */
export function PromptsPanel(props: PromptsPanelProps) {
	const {
		initialSubTab,
		initialTabSeq,
		anchor,
		workspace,
		workspaceId,
		promptProfiles,
		defaultPromptProfiles,
		activePromptProfileId,
		defaultPrompt,
		onPromptProfilesChange,
		onActivePromptProfileChange,
		extraPrompts,
		onExtraPromptsChange,
		preview,
		previewLoading,
		onRefreshPreview,
		tools,
		disabledTools,
		skills,
		disabledSkills,
		query,
	} = props;

	const [subTab, setSubTab] = useState<PromptSubTab>("main");
	useEffect(() => {
		if (initialSubTab) setSubTab(initialSubTab);
	}, [initialSubTab, initialTabSeq]);
	useEffect(() => {
		if (!anchor || !anchor.startsWith("prompt:")) return;
		const id = anchor.slice("prompt:".length);
		setSubTab("main");
		setExpanded((prev) => ({ ...prev, [id]: true }));
	}, [anchor, initialTabSeq]);
	const [expanded, setExpanded] = useState<Record<string, boolean>>({});
	const [editingSystem, setEditingSystem] = useState(false);
	const [systemDraft, setSystemDraft] = useState("");
	const [copied, setCopied] = useState(false);
	const [copyError, setCopyError] = useState("");

	const q = query.trim().toLowerCase();
	const sections = preview?.sections ?? [];
	const sectionById = useMemo(() => new Map(sections.map((s) => [s.id, s])), [sections]);

	const activeProfile =
		promptProfiles.find((p) => p.id === activePromptProfileId) ?? promptProfiles[0];
	const builtinDefault = activeProfile?.builtin
		? defaultPromptProfiles.find((p) => p.id === activeProfile.id)
		: undefined;
	const activeContext = activeProfile?.context;
	const defaultContext = defaultPromptProfiles[0]?.context;
	const profileModified = Boolean(
		activeProfile && builtinDefault && profileSignature(activeProfile) !== profileSignature(builtinDefault),
	);
	const systemModified = Boolean(
		activeProfile &&
			builtinDefault &&
			activeProfile.systemPrompt.trim() !== builtinDefault.systemPrompt.trim(),
	);
	const contextModified = Boolean(
		activeProfile &&
			builtinDefault &&
			JSON.stringify(activeProfile.context) !== JSON.stringify(builtinDefault.context),
	);

	const systemContent = activeProfile
		? activeProfile.systemPrompt.trim() || builtinDefault?.systemPrompt || defaultPrompt
		: defaultPrompt;
	const remote = workspace?.kind === "ssh";
	const fileCardsSection = sectionById.get("file-cards");
	const richBlocksSection = sectionById.get("rich-blocks");
	const workspaceSection = sectionById.get("workspace");
	const workspaceContent =
		workspaceSection?.content ??
		(workspace
			? remote && workspace.ssh
				? `## Remote SSH workspace (IMPORTANT)\n${workspace.ssh.username}@${workspace.ssh.host}:${workspace.ssh.port} -> ${workspace.path}`
				: `## Workspace\n- Local workspace "${workspace.name}" at: ${workspace.path}`
			: null);

	const enabledTools = tools.filter((t) => !disabledTools.includes(t.name));
	const enabledSkills = skills.filter((s) => !disabledSkills.includes(s.name));
	const includeContextFiles = activeContext?.includeContextFiles !== false;
	const includeSkills = activeContext?.includeSkills !== false;
	const enabledExtras = extraPrompts.filter((p) => p.enabled && p.content.trim());
	const contextSection = sectionById.get("project-context");
	const skillsSection = sectionById.get("skills");

	const guidelineTools = enabledTools.filter((t) => t.promptGuideline?.trim());
	const guidelineText = guidelineTools.map((t) => `${t.name}: ${t.promptGuideline!.trim()}`).join("\n\n");
	const skillsText =
		skillsSection?.content ??
		(includeSkills && enabledSkills.length
			? enabledSkills.map((s) => `${s.name}: ${s.description || "(no description)"} (${s.filePath})`).join("\n")
			: "");
	const extrasText = enabledExtras.map((p) => `## ${p.name.trim() || "额外指令"}\n${p.content.trim()}`).join("\n\n");

	const updateActiveProfile = (patch: Partial<PromptProfile>) => {
		if (!activeProfile) return;
		onPromptProfilesChange(promptProfiles.map((p) => (p.id === activeProfile.id ? { ...p, ...patch } : p)));
	};
	const updateActiveContext = (patch: Partial<PromptContextStrategy>) => {
		if (!activeContext) return;
		updateActiveProfile({ context: { ...activeContext, ...patch } });
	};

	const duplicateProfile = () => {
		if (!activeProfile) return;
		const id = `pf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
		const copy: PromptProfile = {
			...activeProfile,
			id,
			name: `${activeProfile.name} 副本`.slice(0, 80),
			description: "自定义提示词配置",
			builtin: false,
			context: { ...activeProfile.context },
		};
		onPromptProfilesChange([...promptProfiles, copy]);
		onActivePromptProfileChange(id);
		setEditingSystem(false);
	};

	const deleteProfile = () => {
		if (!activeProfile || activeProfile.builtin) return;
		if (!window.confirm(`删除提示词配置「${activeProfile.name}」？`)) return;
		const next = promptProfiles.filter((p) => p.id !== activeProfile.id);
		onPromptProfilesChange(next);
		onActivePromptProfileChange(next[0]?.id ?? "");
		setEditingSystem(false);
	};

	const resetActiveProfile = () => {
		if (!builtinDefault) return;
		updateActiveProfile({
			systemPrompt: builtinDefault.systemPrompt,
			context: { ...builtinDefault.context },
			description: builtinDefault.description,
		});
		setEditingSystem(false);
		setSystemDraft("");
	};

	const toggleEditSystem = () => {
		if (editingSystem) {
			setEditingSystem(false);
			return;
		}
		setSystemDraft(activeProfile?.systemPrompt ?? "");
		setEditingSystem(true);
	};

	if (!activeProfile || !activeContext) {
		return (
			<div className="settings-panel prompts-panel">
				<div className="settings-empty">正在读取提示词配置…</div>
			</div>
		);
	}

	const rows: PromptRowModel[] = [
		{
			id: "system",
			title: "系统提示词",
			desc: `当前配置「${activeProfile.name}」的基础提示词 — AI 的角色定位与行为准则`,
			present: true,
			tokens: estimateTokens(systemContent),
			content: systemContent,
			modified: systemModified,
			...(systemModified && builtinDefault
				? {
						onRevert: () => {
							updateActiveProfile({ systemPrompt: builtinDefault.systemPrompt });
							setEditingSystem(false);
							setSystemDraft("");
						},
					}
				: {}),
			onEdit: toggleEditSystem,
			editTip: editingSystem ? "完成编辑" : "编辑系统提示词",
			editActive: editingSystem,
		},
		{
			id: "context-strategy",
			title: "上下文策略",
			desc: "自动压缩阈值、保留消息数、压缩摘要指令，以及上下文文件 / 长期记忆 / 技能清单的注入开关",
			present: true,
			tokens: estimateTokens(activeContext.compactInstructions),
			content: contextSummary(activeContext),
			modified: contextModified,
			...(contextModified && builtinDefault
				? { onRevert: () => updateActiveProfile({ context: { ...builtinDefault.context } }) }
				: {}),
			onEdit: () => setSubTab("context"),
			editTip: "编辑上下文策略",
			editActive: subTab === "context",
		},
		{
			id: "workspace",
			title: "工作目录行",
			desc: remote
				? `远程 SSH persona：${workspace?.ssh?.username ?? ""}@${workspace?.ssh?.host ?? ""}:${workspace?.ssh?.port ?? 22} → ${workspace?.path ?? ""}`
				: "本地工作区声明（目录、路径边界与本地工具说明）",
			present: Boolean(workspace),
			tokens: workspaceContent ? estimateTokens(workspaceContent) : 0,
			content: workspaceContent,
			emptyText: "请先打开一个工作区，工作区声明（本地或远程 SSH persona）会自动生成。",
		},
		{
			id: "file-cards",
			title: "文件展示块（file）",
			desc: "固定输出格式：只有要展示可预览文件时才用 ```file 代码块（每行一个路径），普通文件名保持行内代码",
			present: true,
			tokens: fileCardsSection?.content ? estimateTokens(fileCardsSection.content) : 0,
			content: fileCardsSection?.content ?? null,
			emptyText: "正在读取文件展示块格式说明…",
		},
		{
			id: "rich-blocks",
			title: "富媒体展示块（mermaid / html / svg / echarts）",
			desc: "固定输出格式：需要时用 ```mermaid 画流程图、```html 展示可交互片段、```svg 展示矢量图、```echarts 画数据图表",
			present: true,
			tokens: richBlocksSection?.content ? estimateTokens(richBlocksSection.content) : 0,
			content: richBlocksSection?.content ?? null,
			emptyText: "正在读取富媒体展示块格式说明…",
		},
		{
			id: "project-context",
			title: "项目上下文",
			desc: includeContextFiles
				? "AGENTS.md / CLAUDE.md / .pi 等项目说明（自动发现）"
				: "已在当前配置的「上下文策略」中关闭注入",
			present: Boolean(contextSection) && includeContextFiles,
			tokens: contextSection && includeContextFiles ? estimateTokens(contextSection.content) : 0,
			content: includeContextFiles ? (contextSection?.content ?? null) : null,
			emptyText: includeContextFiles
				? "当前工作区未发现 AGENTS.md / CLAUDE.md / .pi 上下文文件。"
				: "上下文策略已关闭项目上下文文件注入；可在「上下文策略」中重新开启。",
		},
		{
			id: "guidelines",
			title: "工具准则",
			desc: "工具附带的调用准则（由引擎在请求时附加）",
			present: guidelineTools.length > 0,
			tokens: estimateTokens(guidelineText),
			content: guidelineTools.length > 0 ? guidelineText : null,
			emptyText: "当前启用的工具都没有附带 promptGuideline。",
		},
		{
			id: "skills",
			title: "技能段",
			desc: includeSkills
				? `可用技能清单 <available_skills>（${enabledSkills.length}/${skills.length} 个启用）`
				: "已在当前配置的「上下文策略」中关闭注入",
			present: includeSkills && enabledSkills.length > 0,
			tokens: includeSkills ? estimateTokens(skillsText) : 0,
			content: includeSkills && enabledSkills.length > 0 ? skillsText : null,
			emptyText: includeSkills
				? "当前没有启用的技能。在左侧「技能」中启用或新建。"
				: "上下文策略已关闭技能清单注入；可在「上下文策略」中重新开启。",
		},
		{
			id: "extra",
			title: "追加段",
			desc: "你自己的补充要求，按顺序排在系统提示词之后（所有配置共用）",
			present: enabledExtras.length > 0,
			tokens: estimateTokens(extrasText),
			content: enabledExtras.length > 0 ? extrasText : null,
			emptyText: "还没有启用的额外提示词。切换到「额外提示词」标签添加自己的补充要求。",
			onEdit: () => setSubTab("extra"),
			editTip: "编辑额外提示词",
		},
	];

	const visibleRows = q
		? rows.filter((row) =>
				[row.title, row.desc, row.content ?? "", row.emptyText ?? ""].some((text) => text.toLowerCase().includes(q)),
			)
		: rows;

	const visibleExtras = q
		? extraPrompts.filter((p) => `${p.name}\n${p.content}`.toLowerCase().includes(q))
		: extraPrompts;

	const fullPrompt = preview?.fullPrompt ?? "";
	const totalChars = fullPrompt.length;
	const totalTokens = estimateTokens(fullPrompt);

	const copyFull = async () => {
		if (!fullPrompt) return;
		const result = await copyTextDetailed(fullPrompt);
		if (result.ok) {
			setCopied(true);
			setCopyError("");
			window.setTimeout(() => setCopied(false), 1600);
		} else {
			setCopied(false);
			setCopyError(`复制失败：${result.error ?? "浏览器拒绝访问剪贴板"}`);
			window.setTimeout(() => setCopyError(""), 5000);
		}
	};

	const hasOverrides = extraPrompts.length > 0 || profileModified;
	const resetDefaults = () => {
		if (!hasOverrides) return;
		if (!window.confirm(builtinDefault ? "恢复当前内置配置的默认提示词与上下文策略，并清空所有额外提示词？" : "清空所有额外提示词？")) return;
		if (builtinDefault) resetActiveProfile();
		onExtraPromptsChange([]);
		setEditingSystem(false);
		setSystemDraft("");
	};

	const addPrompt = () => onExtraPromptsChange([...extraPrompts, newPrompt()]);
	const updatePrompt = (id: string, patch: Partial<ExtraPrompt>) =>
		onExtraPromptsChange(extraPrompts.map((p) => (p.id === id ? { ...p, ...patch } : p)));
	const removePrompt = (id: string) => onExtraPromptsChange(extraPrompts.filter((p) => p.id !== id));

	return (
		<div className="settings-panel prompts-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">系统提示词</h2>
					<span className="settings-tok" data-tip="按当前已保存设置估算（CJK 字符 ≈ 1 token，其余 ≈ 4 字符 / token）">
						{formatNumber(totalChars)} 字 · ~{formatNumber(totalTokens)} tok
					</span>
					<span className="settings-help" data-tip="提示词由结构化槽位组装：系统提示词 → 文件展示块格式 → 工作目录行 → 额外提示词 → 项目上下文 → 长期记忆 → 技能段；工具清单（JSON schema）与工具准则由引擎在每轮请求时自动附加，不在这里编辑（工具清单见「工具」页）。" tabIndex={0}>
						<Icon name="help" size={14} />
					</span>
				</div>
				<div className="settings-head-actions">
					<button type="button" className="icon-btn sm" data-tip={previewLoading ? "正在生成预览…" : "刷新完整提示词预览"} data-tip-align="end" disabled={!workspaceId || previewLoading} onClick={onRefreshPreview}>
						<Icon name="refresh" size={14} />
					</button>
					{copyError && <span className="settings-note" role="alert" style={{ color: "var(--red, #e5484d)" }}>{copyError}</span>}
					<button type="button" className="icon-btn sm" data-tip={copied ? "已复制" : copyError || "复制完整提示词"} data-tip-align="end" disabled={!fullPrompt} onClick={() => void copyFull()}>
						<Icon name={copied ? "check" : "copy"} size={14} />
					</button>
					<button type="button" className={`icon-btn sm${subTab === "full" ? " active" : ""}`} data-tip="查看完整提示词" data-tip-align="end" onClick={() => setSubTab("full")}>
						<Icon name="code" size={14} />
					</button>
				</div>
			</header>

			<div className="prompt-profile-bar">
				<div className="prompt-profile-bar-head">
					<span className="prompt-profile-label">提示词配置</span>
					<span className="settings-note">点击切换配置，自动保存并在下一轮对话生效</span>
					<span className="spacer" />
					<button type="button" className="btn sm" onClick={duplicateProfile}>
						<Icon name="copy" size={12} /> 复制为新配置
					</button>
					{activeProfile.builtin ? (
						profileModified && (
							<button type="button" className="btn sm" onClick={resetActiveProfile}>
								<Icon name="rotate-ccw" size={12} /> 恢复内置默认
							</button>
						)
					) : (
						<button type="button" className="btn sm danger" onClick={deleteProfile}>
							<Icon name="trash" size={12} /> 删除配置
						</button>
					)}
				</div>
				<div data-anchor="prompt-profiles" className="prompt-profile-chips" role="tablist" aria-label="提示词配置">
					{promptProfiles.map((profile) => {
						const active = profile.id === activeProfile.id;
						const def = profile.builtin ? defaultPromptProfiles.find((p) => p.id === profile.id) : undefined;
						const modified = Boolean(def && profileSignature(profile) !== profileSignature(def));
						return (
							<button
								key={profile.id}
								type="button"
								role="tab"
								aria-selected={active}
								className={`prompt-profile-chip${active ? " active" : ""}`}
								onClick={() => {
									setEditingSystem(false);
									onActivePromptProfileChange(profile.id);
								}}
							>
								<span className="prompt-profile-chip-name">{profile.name}</span>
								<span className={`prompt-profile-tag${profile.builtin ? "" : " custom"}`}>{profile.builtin ? "内置" : "自定义"}</span>
								{modified && <span className="prompt-profile-dot" title="已修改" />}
							</button>
						);
					})}
				</div>
				{!activeProfile.builtin && (
					<div className="prompt-profile-rename-row">
						<span className="settings-note">配置名称</span>
						<input
							className="input"
							style={{ maxWidth: 280 }}
							value={activeProfile.name}
							placeholder="配置名称"
							aria-label="配置名称"
							onChange={(e) => updateActiveProfile({ name: e.target.value })}
						/>
					</div>
				)}
				<div className="prompt-profile-desc">{activeProfile.description || "自定义提示词配置"}</div>
			</div>

			<div className="settings-tabs" role="tablist">
				<button type="button" role="tab" aria-selected={subTab === "main"} className={`settings-tab${subTab === "main" ? " active" : ""}`} onClick={() => setSubTab("main")}>
					主要
				</button>
				<button type="button" role="tab" aria-selected={subTab === "context"} className={`settings-tab${subTab === "context" ? " active" : ""}`} onClick={() => setSubTab("context")}>
					上下文策略
				</button>
				<button type="button" role="tab" aria-selected={subTab === "extra"} className={`settings-tab${subTab === "extra" ? " active" : ""}`} onClick={() => setSubTab("extra")}>
					额外提示词{extraPrompts.length > 0 ? ` (${extraPrompts.length})` : ""}
				</button>
				<button type="button" role="tab" aria-selected={subTab === "full"} className={`settings-tab${subTab === "full" ? " active" : ""}`} onClick={() => setSubTab("full")}>
					完整预览
				</button>
			</div>

			{!workspaceId && subTab !== "extra" && subTab !== "context" && (
				<div className="settings-banner">
					<Icon name="folder" size={13} /> 未打开工作区：提示词配置、上下文策略与额外提示词仍然生效；工作区声明、项目上下文、技能与完整预览需要先选择一个项目。
				</div>
			)}

			{subTab === "main" && (
				<>
					<div className="settings-rows">
						{visibleRows.length === 0 && <div className="settings-empty">没有匹配「{query.trim()}」的提示词分区。</div>}
						{visibleRows.map((row) => {
							const isExpanded = Boolean(expanded[row.id]) && !(row.id === "system" && editingSystem);
							return (
								<div className={`settings-row prompt-row${row.present ? "" : " off"}`} key={row.id} data-prompt-row={row.id}>
									<span className={`row-check${row.present ? " on" : " off"}`} aria-hidden="true">
										<Icon name={row.present ? "check" : "minus"} size={13} />
									</span>
									<div className="row-main">
										<div className="row-title-line">
											<span className="row-title">{row.title}</span>
											<span className="row-desc">{row.desc}</span>
										</div>

										{row.id === "system" && editingSystem && (
											<div className="row-editor">
												<textarea
													className="input mono"
													style={{ minHeight: 260, fontSize: 12 }}
													value={systemDraft}
													spellCheck={false}
													placeholder={`留空使用默认系统提示词：\n${builtinDefault?.systemPrompt || defaultPrompt}`}
													onChange={(e) => {
														const value = e.target.value;
														setSystemDraft(value);
														updateActiveProfile({ systemPrompt: value });
													}}
												/>
												<div className="row-editor-foot">
													<span className="faint">修改会自动保存到当前配置「{activeProfile.name}」；留空时使用默认系统提示词。</span>
													<span className="spacer" />
													{builtinDefault && (
														<button
															type="button"
															className="btn sm"
															onClick={() => {
																setSystemDraft(builtinDefault.systemPrompt);
																updateActiveProfile({ systemPrompt: builtinDefault.systemPrompt });
															}}
														>
															恢复内置默认
														</button>
													)}
													<button type="button" className="btn sm primary" onClick={() => setEditingSystem(false)}>
														完成
													</button>
												</div>
											</div>
										)}

										{isExpanded && (
											<div className="row-expand">
												{row.content ? (
													<pre className="row-content">{row.content}</pre>
												) : (
													<span className="faint">{row.emptyText ?? "暂无内容"}</span>
												)}
											</div>
										)}
									</div>
									<div className="row-side">
										{row.modified && <span className="row-mod">已改</span>}
										<span className="row-count">{row.present ? `${formatNumber(row.tokens)} tok` : "—"}</span>
										{row.onRevert && (
											<button type="button" className="icon-btn sm" data-tip="恢复默认" data-tip-align="end" onClick={row.onRevert}>
												<Icon name="rotate-ccw" size={13} />
											</button>
										)}
										{row.onEdit && (
											<button
												type="button"
												className={`icon-btn sm${row.editActive ? " active" : ""}`}
												data-tip={row.editTip}
												data-tip-align="end"
												onClick={row.onEdit}
											>
												<Icon name={row.editActive ? "check" : "edit"} size={13} />
											</button>
										)}
										<button
											type="button"
											className="icon-btn sm"
											data-tip={isExpanded ? "收起内容" : "查看内容"}
											data-tip-align="end"
											onClick={() => setExpanded((prev) => ({ ...prev, [row.id]: !prev[row.id] }))}
										>
											<Icon name={isExpanded ? "eye-off" : "eye"} size={13} />
										</button>
									</div>
								</div>
							);
						})}
					</div>

					<div className="settings-reset-row">
						<button type="button" className="settings-link-btn" disabled={!hasOverrides} onClick={resetDefaults}>
							{builtinDefault ? "恢复当前内置配置默认并清空额外提示词" : "清空所有额外提示词"}
						</button>
					</div>
				</>
			)}

			{subTab === "context" && (
				<>
					<div className="settings-extra-head">
						<span className="settings-note">
							当前配置「{activeProfile.name}」的上下文策略（参考 Claude Code）：模型可在换任务、阶段收尾等自然断点通过 compact_context 自主压缩，接近提醒阈值时系统会提示它；达到强制阈值仍未压缩时由系统自动兜底。可控制注入哪些项目上下文、长期记忆与技能清单。修改自动保存，下一轮对话生效。
						</span>
					</div>
					<div className="context-strategy-card">
						<div className="context-group-title">上下文压缩（模型自主 + 自动兜底）</div>
						<div className="context-strategy-grid">
							<label className="checkbox context-check context-check-wide" data-anchor="ctx-autoCompact">
								<input
									type="checkbox"
									checked={activeContext.autoCompact}
									onChange={(e) => updateActiveContext({ autoCompact: e.target.checked })}
								/>
								<span>
									<strong>自动压缩上下文</strong>
									<span className="faint"> — 总开关：开启后包含模型自主压缩、提醒与强制兜底；关闭后不会自动压缩，仅在模型返回上下文溢出错误时压缩重试。</span>
								</span>
							</label>
							<label className="checkbox context-check context-check-wide" data-anchor="ctx-modelCompaction">
								<input
									type="checkbox"
									checked={activeContext.modelCompaction}
									disabled={!activeContext.autoCompact}
									onChange={(e) => updateActiveContext({ modelCompaction: e.target.checked })}
								/>
								<span>
									<strong>模型自主压缩（compact_context 工具）</strong>
									<span className="faint"> — 向模型提供 compact_context 工具并在提醒阈值注入预算提示；模型自行决定保留多少近期消息、要保住的要点与交接说明。关闭后退回纯阈值自动压缩。</span>
								</span>
							</label>
							<label className="field context-field" data-anchor="ctx-compactNudgeThreshold">
								<span className="field-label">提醒阈值（上下文窗口占比 %）</span>
								<input
									className="input"
									type="number"
									min={10}
									max={90}
									step={5}
									disabled={!activeContext.autoCompact || !activeContext.modelCompaction}
									value={Math.round(activeContext.compactNudgeThreshold * 100)}
									onChange={(e) => {
										const value = Number(e.target.value);
										if (Number.isFinite(value)) {
											const maxNudge = Math.max(10, Math.round(activeContext.compactThreshold * 100) - 5);
											updateActiveContext({
												compactNudgeThreshold: Math.min(maxNudge, Math.max(10, Math.round(value))) / 100,
											});
										}
									}}
								/>
							</label>
							<label className="field context-field" data-anchor="ctx-compactThreshold">
								<span className="field-label">强制压缩阈值（兜底，上下文窗口占比 %）</span>
								<input
									className="input"
									type="number"
									min={10}
									max={95}
									step={5}
									disabled={!activeContext.autoCompact}
									value={Math.round(activeContext.compactThreshold * 100)}
									onChange={(e) => {
										const value = Number(e.target.value);
										if (Number.isFinite(value)) {
											const nextHard = Math.min(0.95, Math.max(0.1, value / 100));
											const maxNudge = Math.max(0.1, Math.round((nextHard - 0.05) * 100) / 100);
											updateActiveContext({
												compactThreshold: nextHard,
												compactNudgeThreshold: Math.min(activeContext.compactNudgeThreshold, maxNudge),
											});
										}
									}}
								/>
							</label>
							<label className="field context-field" data-anchor="ctx-keepRecentMessages">
								<span className="field-label">压缩后保留最近消息条数</span>
								<input
									className="input"
									type="number"
									min={0}
									max={50}
									step={1}
									value={activeContext.keepRecentMessages}
									onChange={(e) => {
										const value = Number(e.target.value);
										if (Number.isFinite(value)) {
											updateActiveContext({ keepRecentMessages: Math.min(50, Math.max(0, Math.round(value))) });
										}
									}}
								/>
							</label>
						</div>

						<div className="context-group-title">工具输出与微压缩（Microcompact）</div>
						<div className="context-strategy-grid">
							<label className="checkbox context-check context-check-wide" data-anchor="ctx-microcompact">
								<input
									type="checkbox"
									checked={activeContext.microcompact}
									onChange={(e) => updateActiveContext({ microcompact: e.target.checked })}
								/>
								<span>
									<strong>清理旧工具结果</strong>
									<span className="faint"> — 参考 Claude Code 的 Microcompact：只向模型发送最近若干条工具结果原文，更早的非错误结果替换为占位提示（转录仍保留原文，不丢历史）。</span>
								</span>
							</label>
							<label className="field context-field" data-anchor="ctx-keepRecentToolResults">
								<span className="field-label">保留最近工具结果条数</span>
								<input
									className="input"
									type="number"
									min={0}
									max={50}
									step={1}
									disabled={!activeContext.microcompact}
									value={activeContext.keepRecentToolResults}
									onChange={(e) => {
										const value = Number(e.target.value);
										if (Number.isFinite(value)) {
											updateActiveContext({ keepRecentToolResults: Math.min(50, Math.max(0, Math.round(value))) });
										}
									}}
								/>
							</label>
							<label className="field context-field" data-anchor="ctx-toolResultMaxChars">
								<span className="field-label">单条工具结果注入上限（字符，0 = 不限制）</span>
								<input
									className="input"
									type="number"
									min={0}
									max={500000}
									step={1000}
									value={activeContext.toolResultMaxChars}
									onChange={(e) => {
										const value = Number(e.target.value);
										if (Number.isFinite(value)) {
											updateActiveContext({ toolResultMaxChars: Math.min(500000, Math.max(0, Math.round(value))) });
										}
									}}
								/>
							</label>
						</div>

						<div className="context-group-title">上下文注入</div>
						<div className="context-strategy-grid">
							<label className="checkbox context-check" data-anchor="ctx-includeContextFiles">
								<input
									type="checkbox"
									checked={activeContext.includeContextFiles}
									onChange={(e) => updateActiveContext({ includeContextFiles: e.target.checked })}
								/>
								<span>
									注入项目上下文文件
									<span className="faint">（AGENTS.md / CLAUDE.md / .pi 等）</span>
								</span>
							</label>
							<label className="field context-field" data-anchor="ctx-contextFilesMaxChars">
								<span className="field-label">上下文文件总字符上限（0 = 不限制）</span>
								<input
									className="input"
									type="number"
									min={0}
									max={1000000}
									step={4000}
									disabled={!activeContext.includeContextFiles}
									value={activeContext.contextFilesMaxChars}
									onChange={(e) => {
										const value = Number(e.target.value);
										if (Number.isFinite(value)) {
											updateActiveContext({ contextFilesMaxChars: Math.min(1000000, Math.max(0, Math.round(value))) });
										}
									}}
								/>
							</label>
							<label className="checkbox context-check" data-anchor="ctx-includeMemory">
								<input
									type="checkbox"
									checked={activeContext.includeMemory}
									onChange={(e) => updateActiveContext({ includeMemory: e.target.checked })}
								/>
								<span>
									注入长期记忆
									<span className="faint">（全局与当前项目）</span>
								</span>
							</label>
							<label className="checkbox context-check" data-anchor="ctx-includeSkills">
								<input
									type="checkbox"
									checked={activeContext.includeSkills}
									onChange={(e) => updateActiveContext({ includeSkills: e.target.checked })}
								/>
								<span>
									注入可用技能清单
									<span className="faint">（&lt;available_skills&gt;）</span>
								</span>
							</label>
						</div>

						<div className="context-group-title">压缩摘要指令（Compaction instructions）</div>
						<label className="field context-instructions" data-anchor="ctx-compactInstructions">
							<textarea
								className="input mono"
								style={{ minHeight: 120, fontSize: 12 }}
								value={activeContext.compactInstructions}
								spellCheck={false}
								placeholder="例如：保留已修改的文件路径、关键决策与理由、未解决问题与下一步、关键报错与验证结果；省略寒暄与重复输出。"
								onChange={(e) => updateActiveContext({ compactInstructions: e.target.value })}
							/>
						</label>
						<div className="context-strategy-foot">
							<span className="faint">
								参考 Claude Code 上下文策略：提醒阈值建议 60% 左右、强制兜底阈值 80% 左右，保留最近 0–8 条消息较合适；提醒与微压缩只影响发给模型的请求，不修改转录原文，摘要仍通过 compaction 节点落盘。当前压缩指令约 {formatNumber(estimateTokens(activeContext.compactInstructions))} tok，留空时使用引擎默认摘要要求。
							</span>
							<span className="spacer" />
							<button
								type="button"
								className="btn sm"
								onClick={() => {
									const fallback = builtinDefault?.context ?? defaultContext;
									if (fallback) updateActiveProfile({ context: { ...fallback } });
								}}
							>
								<Icon name="rotate-ccw" size={12} /> 恢复默认策略
							</button>
						</div>
					</div>
				</>
			)}

			{subTab === "extra" && (
				<>
					<div className="settings-extra-head">
						<span className="settings-note">
							额外提示词按顺序追加在系统提示词与工作目录行之后、项目上下文之前，所有提示词配置共用。可以为回答风格、代码规范或特定任务添加附加指令。
						</span>
						<span className="spacer" />
						<button type="button" className="btn sm primary" onClick={addPrompt}>
							<Icon name="plus" size={12} /> 添加额外提示词
						</button>
					</div>

					{extraPrompts.length === 0 && (
						<div className="settings-empty">
							还没有额外提示词。点击「添加额外提示词」为项目规范、回答风格或特定任务添加补充指令。
						</div>
					)}
					{extraPrompts.length > 0 && visibleExtras.length === 0 && <div className="settings-empty">没有匹配「{query.trim()}」的额外提示词。</div>}

					<div className="settings-rows">
						{visibleExtras.map((prompt) => {
							const index = extraPrompts.findIndex((p) => p.id === prompt.id);
							return (
								<div className={`extra-prompt-row${prompt.enabled ? "" : " off"}`} key={prompt.id} data-extra-prompt-id={prompt.id}>
									<div className="extra-prompt-top">
										<button
											type="button"
											className={`row-check as-btn${prompt.enabled ? " on" : " off"}`}
											data-tip={prompt.enabled ? "点击停用" : "点击启用"}
											onClick={() => updatePrompt(prompt.id, { enabled: !prompt.enabled })}
										>
											<Icon name={prompt.enabled ? "check" : "minus"} size={13} />
										</button>
										<span className="row-index">#{index + 1}</span>
										<input
											className="settings-inline-input"
											placeholder="提示词名称（例如：回答风格 / 代码规范）"
											value={prompt.name}
											onChange={(e) => updatePrompt(prompt.id, { name: e.target.value })}
										/>
										<span className="row-count">
											{prompt.content.trim()
												? `${formatNumber(estimateTokens(`## ${prompt.name}\n${prompt.content}`))} tok`
												: "—"}
										</span>
										<button
											type="button"
											className="icon-btn sm"
											data-tip="删除这条提示词"
											data-tip-align="end"
											onClick={() => removePrompt(prompt.id)}
										>
											<Icon name="trash" size={13} />
										</button>
									</div>
									<textarea
										className="input mono extra-prompt-text"
										placeholder="额外提示词内容（Markdown）"
										value={prompt.content}
										spellCheck={false}
										onChange={(e) => updatePrompt(prompt.id, { content: e.target.value })}
									/>
								</div>
							);
						})}
					</div>
				</>
			)}

			{subTab === "full" && (
				<>
					<div className="settings-full-head">
						{preview ? (
							<>
								{preview.profileName && (
									<span className="settings-chip">
										<Icon name="file-text" size={12} /> {preview.profileName}
									</span>
								)}
								<span className="settings-chip">
									<Icon name={preview.remote ? "globe" : "folder"} size={12} /> {preview.workspaceName}
								</span>
								<span className={`badge ${preview.remote ? "amber" : "accent"}`}>{preview.remote ? "远程 SSH" : "本地"}</span>
								<span className="faint">基于已保存设置 · 下一轮对话生效</span>
							</>
						) : (
							<span className="faint">{previewLoading ? "正在生成完整提示词…" : "暂无预览"}</span>
						)}
						<span className="spacer" />
						<button type="button" className="btn sm" disabled={!workspaceId || previewLoading} onClick={onRefreshPreview}>
							<Icon name="refresh" size={12} /> {previewLoading ? "生成中…" : "刷新"}
						</button>
					</div>

					{workspaceId && preview && (
						<>
							<div className="row wrap" style={{ gap: 6 }}>
								{preview.sections.map((s) => (
									<span className="settings-chip" key={s.id} data-tip={s.content}>
										{s.title} · {formatNumber(estimateTokens(s.content))} tok
									</span>
								))}
							</div>
							<pre className="prompt-preview">{preview.fullPrompt}</pre>
							<div className="settings-note">
								这是实际发送给模型的系统消息（当前配置的系统提示词、文件展示块格式、工作区声明、额外提示词、项目上下文、长期记忆、技能段，以及引擎按当前启用工具附加的「工具准则」；若上下文策略关闭了某项注入则不会出现）。不包含会话消息和 tools 参数里的工具 JSON Schema；各工具的启用状态、Schema 与 token 占用请在「工具」页查看。
							</div>
						</>
					)}
					{workspaceId && !preview && !previewLoading && <div className="settings-empty">暂无预览，点击「刷新」重新生成。</div>}
				</>
			)}
		</div>
	);
}

/** Small helper so panels can render a consistent empty / hint row. */
export function SettingsHint({ children }: { children: ReactNode }) {
	return <div className="settings-note">{children}</div>;
}
