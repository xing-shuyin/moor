import { useMemo, useState } from "react";
import type { ConversationSummary, SubagentRun, Workspace } from "@app/protocol";
import { formatRelativeTime } from "../format";
import { Icon } from "./Icon";
import { Modal } from "./Modal";
import { useI18n } from "../i18n";

export interface ArchiveModalProps {
	workspaces: Workspace[];
	conversations: ConversationSummary[];
	subagents?: SubagentRun[];
	onClose: () => void;
	onUnarchiveWorkspace: (id: string) => void;
	onDeleteWorkspace: (id: string) => void;
	onUnarchiveConversation: (id: string) => void;
	onDeleteConversation: (id: string) => void;
	onUnarchiveSubagent?: (id: string) => void;
	onDeleteSubagent?: (id: string) => void;
}

/**
 * Archive panel: archived projects + archived conversations. Items can be unarchived (restored to the
 * sidebar) or removed permanently. Delete uses the same in-place two-step confirmation as the sidebar.
 */
export function ArchiveModal({
	workspaces,
	conversations,
	subagents = [],
	onClose,
	onUnarchiveWorkspace,
	onDeleteWorkspace,
	onUnarchiveConversation,
	onDeleteConversation,
	onUnarchiveSubagent,
	onDeleteSubagent,
}: ArchiveModalProps) {
	const { t, locale } = useI18n();
	const [confirmDel, setConfirmDel] = useState<string | null>(null);

	const archivedWorkspaces = useMemo(
		() =>
			workspaces
				.filter((w) => w.archivedAt !== undefined)
				.sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0)),
		[workspaces],
	);
	const archivedConversations = useMemo(
		() =>
			conversations
				.filter((c) => c.archivedAt !== undefined)
				.sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0)),
		[conversations],
	);
	const archivedSubagents = useMemo(
		() =>
			subagents
				.filter((run) => run.archivedAt !== undefined)
				.sort((a, b) => (b.archivedAt ?? 0) - (a.archivedAt ?? 0)),
		[subagents],
	);
	const workspaceName = (id: string) => workspaces.find((w) => w.id === id)?.name ?? t("settings.archive.otherWorkspace");
	const projectConvCount = (id: string) => conversations.filter((c) => c.workspaceId === id).length;
	const parentConversationTitle = (id: string) => conversations.find((c) => c.id === id)?.title ?? t("settings.archive.parentConversation");
	const empty = archivedWorkspaces.length === 0 && archivedConversations.length === 0 && archivedSubagents.length === 0;

	return (
		<Modal
			title={t("settings.archive.title")}
			meta={
				empty
					? undefined
					: t("settings.archive.metaSummary", { workspaces: archivedWorkspaces.length, conversations: archivedConversations.length, subagentsPart: archivedSubagents.length > 0 ? t("settings.archive.metaSubagents", { count: archivedSubagents.length }) : "" })
			}
			narrow
			onClose={onClose}
		>
			<div className="archive-body">
				{empty && (
					<div className="archive-empty">
						<Icon name="archive" size={24} />
						<span>{t("settings.archive.emptyTitle")}</span>
						<small>{t("settings.archive.emptyHint")}</small>
					</div>
				)}

				{archivedWorkspaces.length > 0 && (
					<section className="archive-section">
						<div className="archive-section-head">
							<Icon name="folder" size={12} />
							<span>{t("settings.archive.archivedProjects")}</span>
							<span className="archive-count">{archivedWorkspaces.length}</span>
						</div>
						<div className="archive-list">
							{archivedWorkspaces.map((ws) => {
								const key = `proj:${ws.id}`;
								const armed = confirmDel === key;
								return (
									<div
										key={ws.id}
										className="archive-row"
										onMouseLeave={() => setConfirmDel((cur) => (cur === key ? null : cur))}
									>
										<span className="archive-ico">
											<Icon name="folder" size={14} />
										</span>
										<div className="archive-main">
											<div className="archive-title-line">
												<span className="archive-title">{ws.name}</span>
												{ws.kind === "ssh" && <span className="badge accent">SSH</span>}
											</div>
											<div className="archive-sub">
												<span className="archive-path">{ws.path}</span>
												<span className="archive-meta">{t("settings.archive.convCount", { count: projectConvCount(ws.id) })}</span>
												<span className="archive-meta">{t("settings.archive.archivedAt", { time: formatRelativeTime(ws.archivedAt!) })}</span>
											</div>
										</div>
										<div className="archive-actions">
											<button
												type="button"
												className="btn sm"
												onClick={() => {
													setConfirmDel(null);
													onUnarchiveWorkspace(ws.id);
												}}
											>
												{t("settings.archive.unarchive")}
											</button>
											<button
												type="button"
												className={`btn sm danger archive-del${armed ? " confirm" : ""}`}
												aria-label={armed ? t("settings.archive.confirmRemoveProjectAria", { name: ws.name }) : t("settings.archive.removeProjectAria", { name: ws.name })}
												onClick={() => {
													if (armed) {
														setConfirmDel(null);
														onDeleteWorkspace(ws.id);
													} else {
														setConfirmDel(key);
													}
												}}
											>
												<Icon name={armed ? "check" : "trash"} size={12} />
												{armed ? t("settings.archive.confirmRemove") : t("settings.archive.deleteProject")}
											</button>
										</div>
									</div>
								);
							})}
						</div>
					</section>
				)}

				{archivedSubagents.length > 0 && (
					<section className="archive-section">
						<div className="archive-section-head">
							<Icon name="layers" size={12} />
							<span>{t("settings.archive.archivedSubagents")}</span>
							<span className="archive-count">{archivedSubagents.length}</span>
						</div>
						<div className="archive-list">
							{archivedSubagents.map((run) => {
								const key = `sub:${run.id}`;
								const armed = confirmDel === key;
								return (
									<div
										key={run.id}
										className="archive-row"
										onMouseLeave={() => setConfirmDel((cur) => (cur === key ? null : cur))}
									>
										<span className="archive-ico">
											<Icon name="layers" size={14} />
										</span>
										<div className="archive-main">
											<div className="archive-title-line">
												<span className="archive-title">{run.title}</span>
											</div>
											<div className="archive-sub">
												<span className="archive-path">{parentConversationTitle(run.parentConversationId)}</span>
												<span className="archive-meta">{t("settings.archive.archivedAt", { time: formatRelativeTime(run.archivedAt!) })}</span>
											</div>
										</div>
										<div className="archive-actions">
											<button
												type="button"
												className="btn sm"
												onClick={() => {
													setConfirmDel(null);
													onUnarchiveSubagent?.(run.id);
												}}
											>
												{t("settings.archive.unarchive")}
											</button>
											<button
												type="button"
												className={`btn sm danger archive-del${armed ? " confirm" : ""}`}
												aria-label={armed ? t("settings.archive.confirmDeleteSubagentAria", { title: run.title }) : t("settings.archive.deleteSubagentAria", { title: run.title })}
												onClick={() => {
													if (armed) {
														setConfirmDel(null);
														onDeleteSubagent?.(run.id);
													} else {
														setConfirmDel(key);
													}
												}}
											>
												<Icon name={armed ? "check" : "trash"} size={12} />
												{armed ? t("settings.archive.confirmDelete") : t("settings.archive.deletePermanently")}
											</button>
										</div>
									</div>
								);
							})}
						</div>
					</section>
				)}

				{archivedConversations.length > 0 && (
					<section className="archive-section">
						<div className="archive-section-head">
							<Icon name="chat" size={12} />
							<span>{t("settings.archive.archivedConversations")}</span>
							<span className="archive-count">{archivedConversations.length}</span>
						</div>
						<div className="archive-list">
							{archivedConversations.map((conv) => {
								const key = `conv:${conv.id}`;
								const armed = confirmDel === key;
								return (
									<div
										key={conv.id}
										className="archive-row"
										onMouseLeave={() => setConfirmDel((cur) => (cur === key ? null : cur))}
									>
										<span className="archive-ico">
											<Icon name="chat" size={14} />
										</span>
										<div className="archive-main">
											<div className="archive-title-line">
												<span className="archive-title">{conv.title}</span>
												{conv.scheduleId && <span className="conv-tag schedule">{t("settings.archive.scheduledTag")}</span>}
											</div>
											<div className="archive-sub">
												<span className="archive-path">{workspaceName(conv.workspaceId)}</span>
												{conv.preview && <span className="archive-preview">· {conv.preview}</span>}
												<span className="archive-meta">{t("settings.archive.archivedAt", { time: formatRelativeTime(conv.archivedAt!) })}</span>
											</div>
										</div>
										<div className="archive-actions">
											<button
												type="button"
												className="btn sm"
												onClick={() => {
													setConfirmDel(null);
													onUnarchiveConversation(conv.id);
												}}
											>
												{t("settings.archive.unarchive")}
											</button>
											<button
												type="button"
												className={`btn sm danger archive-del${armed ? " confirm" : ""}`}
												aria-label={armed ? t("settings.archive.confirmDeleteConvAria", { title: conv.title }) : t("settings.archive.deleteConvAria", { title: conv.title })}
												onClick={() => {
													if (armed) {
														setConfirmDel(null);
														onDeleteConversation(conv.id);
													} else {
														setConfirmDel(key);
													}
												}}
											>
												<Icon name={armed ? "check" : "trash"} size={12} />
												{armed ? t("settings.archive.confirmDelete") : t("settings.archive.deletePermanently")}
											</button>
										</div>
									</div>
								);
							})}
						</div>
					</section>
				)}
			</div>
		</Modal>
	);
}
