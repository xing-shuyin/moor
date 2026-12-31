import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { ExtraPrompt, PromptContextStrategy, PromptPreview, PromptProfile, SkillInfo, ToolInfo, Workspace } from "@app/protocol";
import { copyTextDetailed } from "../../clipboard";
import { Icon } from "../Icon";
import { estimateTokens, formatNumber, newPrompt } from "./shared";
import { useI18n } from "../../i18n";
import type { t as translate } from "../../i18n";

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

function contextSummary(ctx: PromptContextStrategy, t: typeof translate): string {
	const onOff = (v: boolean) => (v ? t("settings.prompts.on") : t("settings.prompts.off"));
	const ctxFileMax = ctx.contextFilesMaxChars.toLocaleString("en-US");
	return [
		t("settings.prompts.ctxAutoCompact", { status: ctx.autoCompact ? t("settings.prompts.ctxAutoCompactDetail", { percent: Math.round(ctx.compactThreshold * 100) }) : onOff(false) }),
		t("settings.prompts.ctxModelCompact", { status: ctx.autoCompact && ctx.modelCompaction ? t("settings.prompts.ctxModelCompactDetail", { nudge: Math.round(ctx.compactNudgeThreshold * 100), threshold: Math.round(ctx.compactThreshold * 100) }) : onOff(false) }),
		t("settings.prompts.ctxKeepRecent", { count: ctx.keepRecentMessages }),
		t("settings.prompts.ctxMicrocompact", { status: ctx.microcompact ? t("settings.prompts.ctxMicrocompactDetail", { count: ctx.keepRecentToolResults }) : onOff(false) }),
		t("settings.prompts.ctxToolMax", { value: ctx.toolResultMaxChars > 0 ? t("settings.prompts.ctxChars", { count: ctx.toolResultMaxChars.toLocaleString("en-US") }) : t("settings.prompts.ctxUnlimited") }),
		t("settings.prompts.ctxContextFiles", { status: ctx.includeContextFiles ? (ctx.contextFilesMaxChars > 0 ? t("settings.prompts.ctxContextFilesLimitDetail", { count: ctxFileMax }) : t("settings.prompts.ctxContextFilesNoLimitDetail")) : t("settings.prompts.switchOff") }),
		t("settings.prompts.ctxMemory", { status: ctx.includeMemory ? t("settings.prompts.switchOn") : t("settings.prompts.switchOff") }),
		t("settings.prompts.ctxSkills", { tag: "<available_skills>", status: ctx.includeSkills ? t("settings.prompts.switchOn") : t("settings.prompts.switchOff") }),
		t("settings.prompts.ctxCompactInstructions", { instructions: ctx.compactInstructions.trim() || t("settings.prompts.ctxDefaultCompactInstructions") }),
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
	const { t, locale } = useI18n();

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
	const extrasText = enabledExtras.map((p) => `## ${p.name.trim() || t("settings.prompts.extraInstructionFallback")}\n${p.content.trim()}`).join("\n\n");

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
			name: t("settings.prompts.profileCopySuffix", { name: activeProfile.name }).slice(0, 80),
			description: t("settings.prompts.profileDefaultDesc"),
			builtin: false,
			context: { ...activeProfile.context },
		};
		onPromptProfilesChange([...promptProfiles, copy]);
		onActivePromptProfileChange(id);
		setEditingSystem(false);
	};

	const deleteProfile = () => {
		if (!activeProfile || activeProfile.builtin) return;
		if (!window.confirm(t("settings.prompts.confirmDeleteProfile", { name: activeProfile.name }))) return;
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
				<div className="settings-empty">{t("settings.prompts.loadingProfiles")}</div>
			</div>
		);
	}

	const rows: PromptRowModel[] = [
		{
			id: "system",
			title: t("settings.prompts.rowSystemTitle"),
			desc: t("settings.prompts.rowSystemDesc", { name: activeProfile.name }),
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
			editTip: editingSystem ? t("settings.prompts.finishEditing") : t("settings.prompts.editSystemPrompt"),
			editActive: editingSystem,
		},
		{
			id: "context-strategy",
			title: t("settings.prompts.rowContextTitle"),
			desc: t("settings.prompts.rowContextDesc"),
			present: true,
			tokens: estimateTokens(activeContext.compactInstructions),
			content: contextSummary(activeContext, t),
			modified: contextModified,
			...(contextModified && builtinDefault
				? { onRevert: () => updateActiveProfile({ context: { ...builtinDefault.context } }) }
				: {}),
			onEdit: () => setSubTab("context"),
			editTip: t("settings.prompts.editContextStrategy"),
			editActive: subTab === "context",
		},
		{
			id: "workspace",
			title: t("settings.prompts.rowWorkspaceTitle"),
			desc: remote
				? t("settings.prompts.rowWorkspaceRemoteDesc", { username: workspace?.ssh?.username ?? "", host: workspace?.ssh?.host ?? "", port: workspace?.ssh?.port ?? 22, path: workspace?.path ?? "" })
				: t("settings.prompts.rowWorkspaceLocalDesc"),
			present: Boolean(workspace),
			tokens: workspaceContent ? estimateTokens(workspaceContent) : 0,
			content: workspaceContent,
			emptyText: t("settings.prompts.rowWorkspaceEmpty"),
		},
		{
			id: "file-cards",
			title: t("settings.prompts.rowFileTitle"),
			desc: t("settings.prompts.rowFileDesc"),
			present: true,
			tokens: fileCardsSection?.content ? estimateTokens(fileCardsSection.content) : 0,
			content: fileCardsSection?.content ?? null,
			emptyText: t("settings.prompts.rowFileEmpty"),
		},
		{
			id: "rich-blocks",
			title: t("settings.prompts.rowRichTitle"),
			desc: t("settings.prompts.rowRichDesc"),
			present: true,
			tokens: richBlocksSection?.content ? estimateTokens(richBlocksSection.content) : 0,
			content: richBlocksSection?.content ?? null,
			emptyText: t("settings.prompts.rowRichEmpty"),
		},
		{
			id: "project-context",
			title: t("settings.prompts.rowProjectTitle"),
			desc: includeContextFiles
				? t("settings.prompts.rowProjectDescOn")
				: t("settings.prompts.injectionOffDesc"),
			present: Boolean(contextSection) && includeContextFiles,
			tokens: contextSection && includeContextFiles ? estimateTokens(contextSection.content) : 0,
			content: includeContextFiles ? (contextSection?.content ?? null) : null,
			emptyText: includeContextFiles
				? t("settings.prompts.rowProjectEmptyOn")
				: t("settings.prompts.rowProjectEmptyOff"),
		},
		{
			id: "guidelines",
			title: t("settings.prompts.rowGuidelinesTitle"),
			desc: t("settings.prompts.rowGuidelinesDesc"),
			present: guidelineTools.length > 0,
			tokens: estimateTokens(guidelineText),
			content: guidelineTools.length > 0 ? guidelineText : null,
			emptyText: t("settings.prompts.rowGuidelinesEmpty"),
		},
		{
			id: "skills",
			title: t("settings.prompts.rowSkillsTitle"),
			desc: includeSkills
				? t("settings.prompts.rowSkillsDescOn", { tag: "<available_skills>", enabled: enabledSkills.length, total: skills.length })
				: t("settings.prompts.injectionOffDesc"),
			present: includeSkills && enabledSkills.length > 0,
			tokens: includeSkills ? estimateTokens(skillsText) : 0,
			content: includeSkills && enabledSkills.length > 0 ? skillsText : null,
			emptyText: includeSkills
				? t("settings.prompts.rowSkillsEmptyOn")
				: t("settings.prompts.rowSkillsEmptyOff"),
		},
		{
			id: "extra",
			title: t("settings.prompts.rowExtraTitle"),
			desc: t("settings.prompts.rowExtraDesc"),
			present: enabledExtras.length > 0,
			tokens: estimateTokens(extrasText),
			content: enabledExtras.length > 0 ? extrasText : null,
			emptyText: t("settings.prompts.rowExtraEmpty"),
			onEdit: () => setSubTab("extra"),
			editTip: t("settings.prompts.editExtraPrompts"),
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
			setCopyError(t("settings.prompts.copyFailed", { error: result.error ?? t("settings.prompts.clipboardDenied") }));
			window.setTimeout(() => setCopyError(""), 5000);
		}
	};

	const hasOverrides = extraPrompts.length > 0 || profileModified;
	const resetDefaults = () => {
		if (!hasOverrides) return;
		if (!window.confirm(builtinDefault ? t("settings.prompts.confirmResetBuiltin") : t("settings.prompts.confirmClearExtra"))) return;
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
					<h2 className="settings-title">{t("settings.prompts.title")}</h2>
					<span className="settings-tok" data-tip={t("settings.prompts.tokenEstimateTip")}>
						{t("settings.prompts.tokenEstimate", { chars: formatNumber(totalChars), tokens: formatNumber(totalTokens) })}
					</span>
					<span className="settings-help" data-tip={t("settings.prompts.assemblyHelpTip")} tabIndex={0}>
						<Icon name="help" size={14} />
					</span>
				</div>
				<div className="settings-head-actions">
					<button type="button" className="icon-btn sm" data-tip={previewLoading ? t("settings.prompts.generatingPreview") : t("settings.prompts.refreshFullPreview")} data-tip-align="end" disabled={!workspaceId || previewLoading} onClick={onRefreshPreview}>
						<Icon name="refresh" size={14} />
					</button>
					{copyError && <span className="settings-note" role="alert" style={{ color: "var(--red, #e5484d)" }}>{copyError}</span>}
					<button type="button" className="icon-btn sm" data-tip={copied ? t("settings.prompts.copied") : copyError || t("settings.prompts.copyFullPrompt")} data-tip-align="end" disabled={!fullPrompt} onClick={() => void copyFull()}>
						<Icon name={copied ? "check" : "copy"} size={14} />
					</button>
					<button type="button" className={`icon-btn sm${subTab === "full" ? " active" : ""}`} data-tip={t("settings.prompts.viewFullPrompt")} data-tip-align="end" onClick={() => setSubTab("full")}>
						<Icon name="code" size={14} />
					</button>
				</div>
			</header>

			<div className="prompt-profile-bar">
				<div className="prompt-profile-bar-head">
					<span className="prompt-profile-label">{t("settings.prompts.profileLabel")}</span>
					<span className="settings-note">{t("settings.prompts.profileBarHint")}</span>
					<span className="spacer" />
					<button type="button" className="btn sm" onClick={duplicateProfile}>
						<Icon name="copy" size={12} /> {t("settings.prompts.duplicateProfile")}
					</button>
					{activeProfile.builtin ? (
						profileModified && (
							<button type="button" className="btn sm" onClick={resetActiveProfile}>
								<Icon name="rotate-ccw" size={12} /> {t("settings.prompts.restoreBuiltinDefault")}
							</button>
						)
					) : (
						<button type="button" className="btn sm danger" onClick={deleteProfile}>
							<Icon name="trash" size={12} /> {t("settings.prompts.deleteProfile")}
						</button>
					)}
				</div>
				<div data-anchor="prompt-profiles" className="prompt-profile-chips" role="tablist" aria-label={t("settings.prompts.profileAria")}>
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
								<span className={`prompt-profile-tag${profile.builtin ? "" : " custom"}`}>{profile.builtin ? t("settings.prompts.builtin") : t("settings.prompts.custom")}</span>
								{modified && <span className="prompt-profile-dot" title={t("settings.prompts.modifiedTitle")} />}
							</button>
						);
					})}
				</div>
				{!activeProfile.builtin && (
					<div className="prompt-profile-rename-row">
						<span className="settings-note">{t("settings.prompts.profileName")}</span>
						<input
							className="input"
							style={{ maxWidth: 280 }}
							value={activeProfile.name}
							placeholder={t("settings.prompts.profileName")}
							aria-label={t("settings.prompts.profileName")}
							onChange={(e) => updateActiveProfile({ name: e.target.value })}
						/>
					</div>
				)}
				<div className="prompt-profile-desc">{activeProfile.description || t("settings.prompts.profileDefaultDesc")}</div>
			</div>

			<div className="settings-tabs" role="tablist">
				<button type="button" role="tab" aria-selected={subTab === "main"} className={`settings-tab${subTab === "main" ? " active" : ""}`} onClick={() => setSubTab("main")}>
					{t("settings.prompts.tabMain")}
				</button>
				<button type="button" role="tab" aria-selected={subTab === "context"} className={`settings-tab${subTab === "context" ? " active" : ""}`} onClick={() => setSubTab("context")}>
					{t("settings.prompts.tabContext")}
				</button>
				<button type="button" role="tab" aria-selected={subTab === "extra"} className={`settings-tab${subTab === "extra" ? " active" : ""}`} onClick={() => setSubTab("extra")}>
					{t("settings.prompts.tabExtra")}{extraPrompts.length > 0 ? ` (${extraPrompts.length})` : ""}
				</button>
				<button type="button" role="tab" aria-selected={subTab === "full"} className={`settings-tab${subTab === "full" ? " active" : ""}`} onClick={() => setSubTab("full")}>
					{t("settings.prompts.tabFull")}
				</button>
			</div>

			{!workspaceId && subTab !== "extra" && subTab !== "context" && (
				<div className="settings-banner">
					<Icon name="folder" size={13} /> {t("settings.prompts.noWorkspaceBanner")}
				</div>
			)}

			{subTab === "main" && (
				<>
					<div className="settings-rows">
						{visibleRows.length === 0 && <div className="settings-empty">{t("settings.prompts.noMatchingRows", { query: query.trim() })}</div>}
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
													placeholder={t("settings.prompts.systemDraftPlaceholder", { prompt: builtinDefault?.systemPrompt || defaultPrompt })}
													onChange={(e) => {
														const value = e.target.value;
														setSystemDraft(value);
														updateActiveProfile({ systemPrompt: value });
													}}
												/>
												<div className="row-editor-foot">
													<span className="faint">{t("settings.prompts.editAutoSaveHint", { name: activeProfile.name })}</span>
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
															{t("settings.prompts.restoreBuiltinDefault")}
														</button>
													)}
													<button type="button" className="btn sm primary" onClick={() => setEditingSystem(false)}>
														{t("settings.prompts.done")}
													</button>
												</div>
											</div>
										)}

										{isExpanded && (
											<div className="row-expand">
												{row.content ? (
													<pre className="row-content">{row.content}</pre>
												) : (
													<span className="faint">{row.emptyText ?? t("settings.prompts.noContent")}</span>
												)}
											</div>
										)}
									</div>
									<div className="row-side">
										{row.modified && <span className="row-mod">{t("settings.prompts.modifiedBadge")}</span>}
										<span className="row-count">{row.present ? `${formatNumber(row.tokens)} tok` : "—"}</span>
										{row.onRevert && (
											<button type="button" className="icon-btn sm" data-tip={t("settings.prompts.restoreDefault")} data-tip-align="end" onClick={row.onRevert}>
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
											data-tip={isExpanded ? t("settings.prompts.collapseContent") : t("settings.prompts.viewContent")}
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
							{builtinDefault ? t("settings.prompts.resetRowBuiltin") : t("settings.prompts.resetRowClearExtra")}
						</button>
					</div>
				</>
			)}

			{subTab === "context" && (
				<>
					<div className="settings-extra-head">
						<span className="settings-note">
							{t("settings.prompts.contextStrategyIntro", { name: activeProfile.name })}
						</span>
					</div>
					<div className="context-strategy-card">
						<div className="context-group-title">{t("settings.prompts.ctxGroupCompression")}</div>
						<div className="context-strategy-grid">
							<label className="checkbox context-check context-check-wide" data-anchor="ctx-autoCompact">
								<input
									type="checkbox"
									checked={activeContext.autoCompact}
									onChange={(e) => updateActiveContext({ autoCompact: e.target.checked })}
								/>
								<span>
									<strong>{t("settings.prompts.autoCompactTitle")}</strong>
									<span className="faint">{t("settings.prompts.autoCompactDesc")}</span>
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
									<strong>{t("settings.prompts.modelCompactTitle")}</strong>
									<span className="faint">{t("settings.prompts.modelCompactDesc")}</span>
								</span>
							</label>
							<label className="field context-field" data-anchor="ctx-compactNudgeThreshold">
								<span className="field-label">{t("settings.prompts.nudgeThresholdLabel")}</span>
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
								<span className="field-label">{t("settings.prompts.hardThresholdLabel")}</span>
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
								<span className="field-label">{t("settings.prompts.keepRecentLabel")}</span>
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

						<div className="context-group-title">{t("settings.prompts.ctxGroupTools")}</div>
						<div className="context-strategy-grid">
							<label className="checkbox context-check context-check-wide" data-anchor="ctx-microcompact">
								<input
									type="checkbox"
									checked={activeContext.microcompact}
									onChange={(e) => updateActiveContext({ microcompact: e.target.checked })}
								/>
								<span>
									<strong>{t("settings.prompts.microcompactTitle")}</strong>
									<span className="faint">{t("settings.prompts.microcompactDesc")}</span>
								</span>
							</label>
							<label className="field context-field" data-anchor="ctx-keepRecentToolResults">
								<span className="field-label">{t("settings.prompts.keepRecentToolsLabel")}</span>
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
								<span className="field-label">{t("settings.prompts.toolMaxLabel")}</span>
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

						<div className="context-group-title">{t("settings.prompts.ctxGroupInjection")}</div>
						<div className="context-strategy-grid">
							<label className="checkbox context-check" data-anchor="ctx-includeContextFiles">
								<input
									type="checkbox"
									checked={activeContext.includeContextFiles}
									onChange={(e) => updateActiveContext({ includeContextFiles: e.target.checked })}
								/>
								<span>
									{t("settings.prompts.injectContextFiles")}
									<span className="faint">{t("settings.prompts.injectContextFilesMeta")}</span>
								</span>
							</label>
							<label className="field context-field" data-anchor="ctx-contextFilesMaxChars">
								<span className="field-label">{t("settings.prompts.contextFilesMaxLabel")}</span>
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
									{t("settings.prompts.injectMemory")}
									<span className="faint">{t("settings.prompts.injectMemoryMeta")}</span>
								</span>
							</label>
							<label className="checkbox context-check" data-anchor="ctx-includeSkills">
								<input
									type="checkbox"
									checked={activeContext.includeSkills}
									onChange={(e) => updateActiveContext({ includeSkills: e.target.checked })}
								/>
								<span>
									{t("settings.prompts.injectSkills")}
									<span className="faint">{t("settings.prompts.injectSkillsMeta", { tag: "<available_skills>" })}</span>
								</span>
							</label>
						</div>

						<div className="context-group-title">{t("settings.prompts.ctxGroupInstructions")}</div>
						<label className="field context-instructions" data-anchor="ctx-compactInstructions">
							<textarea
								className="input mono"
								style={{ minHeight: 120, fontSize: 12 }}
								value={activeContext.compactInstructions}
								spellCheck={false}
								placeholder={t("settings.prompts.compactInstructionsPlaceholder")}
								onChange={(e) => updateActiveContext({ compactInstructions: e.target.value })}
							/>
						</label>
						<div className="context-strategy-foot">
							<span className="faint">
								{t("settings.prompts.contextFootHint", { tokens: formatNumber(estimateTokens(activeContext.compactInstructions)) })}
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
								<Icon name="rotate-ccw" size={12} /> {t("settings.prompts.restoreDefaultStrategy")}
							</button>
						</div>
					</div>
				</>
			)}

			{subTab === "extra" && (
				<>
					<div className="settings-extra-head">
						<span className="settings-note">
							{t("settings.prompts.extraHeadNote")}
						</span>
						<span className="spacer" />
						<button type="button" className="btn sm primary" onClick={addPrompt}>
							<Icon name="plus" size={12} /> {t("settings.prompts.addExtraPrompt")}
						</button>
					</div>

					{extraPrompts.length === 0 && (
						<div className="settings-empty">
							{t("settings.prompts.extraEmpty")}
						</div>
					)}
					{extraPrompts.length > 0 && visibleExtras.length === 0 && <div className="settings-empty">{t("settings.prompts.noMatchingExtra", { query: query.trim() })}</div>}

					<div className="settings-rows">
						{visibleExtras.map((prompt) => {
							const index = extraPrompts.findIndex((p) => p.id === prompt.id);
							return (
								<div className={`extra-prompt-row${prompt.enabled ? "" : " off"}`} key={prompt.id} data-extra-prompt-id={prompt.id}>
									<div className="extra-prompt-top">
										<button
											type="button"
											className={`row-check as-btn${prompt.enabled ? " on" : " off"}`}
											data-tip={prompt.enabled ? t("settings.prompts.clickDisable") : t("settings.prompts.clickEnable")}
											onClick={() => updatePrompt(prompt.id, { enabled: !prompt.enabled })}
										>
											<Icon name={prompt.enabled ? "check" : "minus"} size={13} />
										</button>
										<span className="row-index">#{index + 1}</span>
										<input
											className="settings-inline-input"
											placeholder={t("settings.prompts.extraNamePlaceholder")}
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
											data-tip={t("settings.prompts.deleteExtraTip")}
											data-tip-align="end"
											onClick={() => removePrompt(prompt.id)}
										>
											<Icon name="trash" size={13} />
										</button>
									</div>
									<textarea
										className="input mono extra-prompt-text"
										placeholder={t("settings.prompts.extraContentPlaceholder")}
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
								<span className={`badge ${preview.remote ? "amber" : "accent"}`}>{preview.remote ? t("settings.modal.remoteSsh") : t("settings.modal.local")}</span>
								<span className="faint">{t("settings.prompts.autoSaveHintSaved")}</span>
							</>
						) : (
							<span className="faint">{previewLoading ? t("settings.prompts.previewGenerating") : t("settings.prompts.noPreview")}</span>
						)}
						<span className="spacer" />
						<button type="button" className="btn sm" disabled={!workspaceId || previewLoading} onClick={onRefreshPreview}>
							<Icon name="refresh" size={12} /> {previewLoading ? t("settings.prompts.generating") : t("settings.prompts.refresh")}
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
								{t("settings.prompts.fullPreviewNote")}
							</div>
						</>
					)}
					{workspaceId && !preview && !previewLoading && <div className="settings-empty">{t("settings.prompts.noPreviewHint")}</div>}
				</>
			)}
		</div>
	);
}

/** Small helper so panels can render a consistent empty / hint row. */
export function SettingsHint({ children }: { children: ReactNode }) {
	return <div className="settings-note">{children}</div>;
}
