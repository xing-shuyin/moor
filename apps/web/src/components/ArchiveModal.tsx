import { useMemo, useState } from "react";
import type { ConversationSummary, SubagentRun, Workspace } from "@app/protocol";
import { formatRelativeTime } from "../format";
import { Icon } from "./Icon";
import { Modal } from "./Modal";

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
	const workspaceName = (id: string) => workspaces.find((w) => w.id === id)?.name ?? "其他";
	const projectConvCount = (id: string) => conversations.filter((c) => c.workspaceId === id).length;
	const parentConversationTitle = (id: string) => conversations.find((c) => c.id === id)?.title ?? "父对话";
	const empty = archivedWorkspaces.length === 0 && archivedConversations.length === 0 && archivedSubagents.length === 0;

	return (
		<Modal
			title="归档"
			meta={
				empty
					? undefined
					: `${archivedWorkspaces.length} 个项目 · ${archivedConversations.length} 个对话${archivedSubagents.length > 0 ? ` · ${archivedSubagents.length} 个子代理` : ""}`
			}
			narrow
			onClose={onClose}
		>
			<div className="archive-body">
				{empty && (
					<div className="archive-empty">
						<Icon name="archive" size={24} />
						<span>还没有归档的项目或对话</span>
						<small>在左侧栏悬浮项目、对话或子代理，点击归档图标；或右键菜单选择「归档」。归档内容不会删除，可随时取消归档或彻底删除。</small>
					</div>
				)}

				{archivedWorkspaces.length > 0 && (
					<section className="archive-section">
						<div className="archive-section-head">
							<Icon name="folder" size={12} />
							<span>已归档项目</span>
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
												<span className="archive-meta">· {projectConvCount(ws.id)} 个对话</span>
												<span className="archive-meta">· 归档于 {formatRelativeTime(ws.archivedAt!)}</span>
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
												取消归档
											</button>
											<button
												type="button"
												className={`btn sm danger archive-del${armed ? " confirm" : ""}`}
												aria-label={armed ? `确认移除项目 ${ws.name}` : `删除项目 ${ws.name}`}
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
												{armed ? "确认移除" : "删除项目"}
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
							<span>已归档子代理</span>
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
												<span className="archive-meta">· 归档于 {formatRelativeTime(run.archivedAt!)}</span>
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
												取消归档
											</button>
											<button
												type="button"
												className={`btn sm danger archive-del${armed ? " confirm" : ""}`}
												aria-label={armed ? `确认彻底删除子代理 ${run.title}` : `彻底删除子代理 ${run.title}`}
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
												{armed ? "确认删除" : "彻底删除"}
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
							<span>已归档对话</span>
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
												{conv.scheduleId && <span className="conv-tag schedule">定时</span>}
											</div>
											<div className="archive-sub">
												<span className="archive-path">{workspaceName(conv.workspaceId)}</span>
												{conv.preview && <span className="archive-preview">· {conv.preview}</span>}
												<span className="archive-meta">· 归档于 {formatRelativeTime(conv.archivedAt!)}</span>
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
												取消归档
											</button>
											<button
												type="button"
												className={`btn sm danger archive-del${armed ? " confirm" : ""}`}
												aria-label={armed ? `确认彻底删除对话 ${conv.title}` : `彻底删除对话 ${conv.title}`}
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
												{armed ? "确认删除" : "彻底删除"}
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
