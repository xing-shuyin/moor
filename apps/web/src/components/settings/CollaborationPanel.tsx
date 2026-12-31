import { Icon } from "../Icon";
import { useI18n, t } from "../../i18n";

export interface CollaborationPanelProps {
	subagentMaxDepth: number;
	subagentMaxSteps: number;
	onSubagentMaxStepsChange: (next: number) => void;
	onSubagentMaxDepthChange: (value: number) => void;
	subagentAutoContinue: boolean;
	onSubagentAutoContinueChange: (value: boolean) => void;
	linkCrossWorkspace: boolean;
	onLinkCrossWorkspaceChange: (value: boolean) => void;
	linkAutoContinue: boolean;
	onLinkAutoContinueChange: (value: boolean) => void;
	linkReplyAutoContinue: boolean;
	onLinkReplyAutoContinueChange: (value: boolean) => void;
	linkInterrupt: boolean;
	onLinkInterruptChange: (value: boolean) => void;
	linkProgress: boolean;
	onLinkProgressChange: (value: boolean) => void;
	query: string;
}

const MAX_DEPTH = 6;

/** Settings → 协作: subagent nesting depth, auto-continue for background agents, cross-workspace conversation links. */
export function CollaborationPanel(props: CollaborationPanelProps) {
	const { t } = useI18n();
	const {
		subagentMaxDepth,
		subagentMaxSteps,
		onSubagentMaxStepsChange,
		onSubagentMaxDepthChange,
		subagentAutoContinue,
		onSubagentAutoContinueChange,
		linkCrossWorkspace,
		onLinkCrossWorkspaceChange,
		linkAutoContinue,
		onLinkAutoContinueChange,
		linkReplyAutoContinue,
		onLinkReplyAutoContinueChange,
		linkInterrupt,
		onLinkInterruptChange,
		linkProgress,
		onLinkProgressChange,
		query,
	} = props;
	const q = query.trim().toLowerCase();
	const matches = (...texts: string[]) => !q || texts.some((text) => text.toLowerCase().includes(q));

	const clampDepth = (value: number) => Math.max(0, Math.min(MAX_DEPTH, Math.round(value || 0)));
	const depthChain =
		subagentMaxDepth === 0
			? t("settings.collab.depthForbidden")
			: `${t("settings.collab.depthChainRoot")} → ${Array.from({ length: subagentMaxDepth }, (_, i) => t("settings.collab.depthChainChild", { index: i + 1 })).join(" → ")}`;

	const toggleRow = (
		id: string,
		title: string,
		desc: string,
		checked: boolean,
		onChange: (value: boolean) => void,
	) => (
		<div className="settings-row" key={id} data-collab-row={id}>
			<div className="row-main">
				<div className="row-title-line">
					<span className="row-title">{title}</span>
					<span className={`badge ${checked ? "green" : ""}`}>{checked ? t("settings.collab.enabledBadge") : t("settings.collab.disabledBadge")}</span>
				</div>
				<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
					{desc}
				</div>
			</div>
			<div className="row-side">
				<button
					type="button"
					role="switch"
					aria-checked={checked}
					aria-label={title}
					className={`switch${checked ? " on" : ""}`}
					onClick={() => onChange(!checked)}
				/>
			</div>
		</div>
	);

	return (
		<div className="settings-panel collab-panel">
			<header className="settings-main-head">
				<div className="settings-title-wrap">
					<h2 className="settings-title">{t("settings.collab.title")}</h2>
					<span className="settings-tok">{t("settings.collab.subtitle")}</span>
				</div>
			</header>

			{depthSectionVisible(subagentMaxDepth, query, matches) && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.collab.subagentGroup")}</span>
						<span className="settings-group-meta">spawn_subagent / cancel_subagent / list_subagents / wait_subagent</span>
					</div>
					<div className="settings-rows">
						<div className="settings-row" data-collab-row="subagent-depth">
							<div className="row-main">
								<div className="row-title-line">
									<span className="row-title">{t("settings.collab.depthTitle")}</span>
									<span className="badge accent">{t("settings.collab.depthBadge", { depth: subagentMaxDepth })}</span>
								</div>
								<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
									{t("settings.collab.depthDesc")}
								</div>
								<div className="faint mono" style={{ fontSize: 11.5, marginTop: 4 }}>
									{depthChain}
								</div>
							</div>
							<div className="row-side">
								<div className="collab-depth-control">
									<button
										type="button"
										className="icon-btn sm"
										aria-label={t("settings.collab.ariaDecreaseDepth")}
										disabled={subagentMaxDepth <= 0}
										onClick={() => onSubagentMaxDepthChange(clampDepth(subagentMaxDepth - 1))}
									>
										<Icon name="minus" size={12} />
									</button>
									<input
										className="input collab-depth-input"
										type="number"
										min={0}
										max={MAX_DEPTH}
										step={1}
										value={subagentMaxDepth}
										aria-label={t("settings.collab.depthTitle")}
										onChange={(e) => onSubagentMaxDepthChange(clampDepth(Number(e.target.value)))}
									/>
									<button
										type="button"
										className="icon-btn sm"
										aria-label={t("settings.collab.ariaIncreaseDepth")}
										disabled={subagentMaxDepth >= MAX_DEPTH}
										onClick={() => onSubagentMaxDepthChange(clampDepth(subagentMaxDepth + 1))}
									>
										<Icon name="plus" size={12} />
									</button>
								</div>
							</div>
						</div>
						{matches(...t("settings.searchKw.collabMaxSteps").split(","), "maxSteps", "subagentMaxSteps") && (
						<div className="settings-row" data-collab-row="subagent-max-steps">
							<div className="row-main">
								<div className="row-title">
									<span>{t("settings.collab.maxStepsTitle")}</span>
									<span className="badge accent">{subagentMaxSteps === 0 ? t("settings.collab.unlimited") : subagentMaxSteps}</span>
								</div>
								<div className="row-desc" style={{ whiteSpace: "normal", lineHeight: 1.55 }}>
									{t("settings.collab.maxStepsDesc")}
								</div>
							</div>
							<div className="row-side">
								<input
									type="number"
									min={0}
									max={10000}
									step={1}
									className="input"
									style={{ width: 110 }}
									value={subagentMaxSteps}
									aria-label={t("settings.collab.maxStepsTitle")}
									onChange={(e) => {
										const n = Math.round(Number(e.target.value));
										onSubagentMaxStepsChange(Number.isFinite(n) ? Math.max(0, Math.min(10000, n)) : 0);
									}}
								/>
							</div>
						</div>
					)}
					{matches(...t("settings.searchKw.collabAuto").split(","), "subagent", "background", "auto") &&
							toggleRow(
								"subagent-auto",
								t("settings.collab.autoContinueTitle"),
								t("settings.collab.autoContinueDesc"),
								subagentAutoContinue,
								onSubagentAutoContinueChange,
							)}
					</div>
				</section>
			)}

			{matches(...t("settings.searchKw.collabLinks").split(","), "link", "conversation", "workspace") && (
				<section className="settings-group">
					<div className="settings-group-head">
						<span className="settings-group-title">{t("settings.collab.linkGroupTitle")}</span>
						<span className="settings-group-meta">list_conversations / read_conversation / send_to_conversation / start_conversation / reply_to_conversation</span>
					</div>
					<div className="settings-rows">
						{toggleRow(
							"link-cross",
							t("settings.collab.linkCrossTitle"),
							t("settings.collab.linkCrossDesc"),
							linkCrossWorkspace,
							onLinkCrossWorkspaceChange,
						)}
						{toggleRow(
							"link-auto",
							t("settings.collab.linkAutoTitle"),
							t("settings.collab.linkAutoDesc"),
							linkAutoContinue,
							onLinkAutoContinueChange,
						)}
						{toggleRow(
							"link-reply-auto",
							t("settings.collab.linkReplyAutoTitle"),
							t("settings.collab.linkReplyAutoDesc"),
							linkReplyAutoContinue,
							onLinkReplyAutoContinueChange,
						)}
						{toggleRow(
							"link-interrupt",
							t("settings.collab.linkInterruptTitle"),
							t("settings.collab.linkInterruptDesc"),
							linkInterrupt,
							onLinkInterruptChange,
						)}
						{toggleRow(
							"link-progress",
							t("settings.collab.linkProgressTitle"),
							t("settings.collab.linkProgressDesc"),
							linkProgress,
							onLinkProgressChange,
						)}
					</div>
				</section>
			)}
		</div>
	);
}

function depthSectionVisible(maxDepth: number, query: string, matches: (...texts: string[]) => boolean): boolean {
	return (
		maxDepth >= 0 &&
		(matches(...t("settings.searchKw.collabDepth").split(","), "subagent", "depth", "spawn", "maxSteps") || query.trim().length === 0)
	);
}
