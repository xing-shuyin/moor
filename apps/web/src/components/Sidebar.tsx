import type { MessageKey } from "./../i18n";
import { storageKey } from "../app-identity";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import type { ConversationSummary, SubagentRun, Workspace } from "@app/protocol";
import { Icon } from "./Icon";
import { formatRelativeTime } from "../format";
import { ContextMenu, type ContextMenuItem, type ContextMenuState } from "../context-menu";
import { Slot } from "../slots";
import { SubagentTree } from "./SubagentTree";
import { AcpNewChatControl } from "../features/acp/AcpNewChatControl";
import { AgentLogo } from "../features/acp/AgentLogo";
import { useI18n } from "../i18n";


export /** Long-press (>=480ms, no >10px move) triggers the context menu on touch screens. */
function longPressHandlers(open: (x: number, y: number) => void) {
	let timer: number | null = null;
	let sx = 0;
	let sy = 0;
	const clear = () => { if (timer !== null) { window.clearTimeout(timer); timer = null; } };
	return {
		onTouchStart: (e: React.TouchEvent) => {
			const t = e.touches[0];
			if (!t) return;
			sx = t.clientX; sy = t.clientY;
			clear();
			timer = window.setTimeout(() => { timer = null; navigator.vibrate?.(12); open(sx, sy); }, 480);
		},
		onTouchMove: (e: React.TouchEvent) => {
			const t = e.touches[0];
			if (t && (Math.abs(t.clientX - sx) > 10 || Math.abs(t.clientY - sy) > 10)) clear();
		},
		onTouchEnd: clear,
		onTouchCancel: clear,
	};
}

interface SidebarProps {
	workspaces: Workspace[];
	activeWorkspaceId: string;
	conversations: ConversationSummary[];
	/** Projects whose conversations have been loaded (lazy-loaded on expand). */
	loadedWorkspaces?: ReadonlySet<string>;
	/** Load (fresh) conversations for one project when it is expanded. */
	onLoadWorkspaceConversations?: (workspaceId: string) => void;
	hasMoreConversations?: Record<string, boolean>;
	loadingMoreWorkspaceId?: string | null;
	onLoadMoreConversations?: (workspaceId: string) => void;
	activeId: string | null;
	onSelectConversation: (id: string) => void;
	onSelectWorkspace: (id: string) => void;
	onNew: () => void;
	/** Quick "new conversation in this project" from the plus button on each project row. */
	onNewInWorkspace: (workspaceId: string) => void;
	onRename: (id: string, title: string) => void;
	/** Rename a project (workspace display name) from the project context menu. */
	onRenameWorkspace: (id: string, name: string) => void;
	/** Remove a project from the sidebar (files on disk and its conversations are preserved). */
	onDeleteWorkspace: (id: string) => void;
	/** Archive a project (hidden from the active sidebar, shown in the archive panel). */
	onArchiveWorkspace: (id: string) => void;
	/** Permanently delete a conversation (including its subagents/transcripts). */
	onDelete: (id: string) => void;
	/** Archive a conversation (hidden from its project list, shown in the archive panel). */
	onArchive: (id: string) => void;
	onFork: (id: string) => void;
	/** Reference this conversation into the chat composer ("引用"). */
	onReferenceConversation?: (id: string) => void;
	onOpenWorkspaces: () => void;
	onOpenImport: () => void;
	onOpenSchedules: () => void;
	schedulesOpen: boolean;
	/** Open the auto-tasks view (goal charter + handover iterations + milestone audits). */
	onOpenAuto?: () => void;
	autoOpen?: boolean;
	onOpenArchive: () => void;
	archiveOpen: boolean;
	/** Open a blank ACP chat for one engine profile from the "新建对话" split menu (creates in current workspace). */
	onNewAcpChat?: (agentId: string) => void;
	onOpenSettings: () => void;
	settingsOpen: boolean;
	onToggleTheme: () => void;
	theme: string;
	collapsed: boolean;
	/** Undelivered agent-notification inbox counts per conversation (small unread dot). */
	unreadCounts?: Record<string, number>;
	/** All subagent runs (any conversation) shown as a nested tree under each conversation. */
	subagents?: readonly SubagentRun[];
	/** Click a subagent node in the sidebar tree → show it as a conversation in the main area. */
	onOpenSubagent?: (run: SubagentRun) => void;
	onCancelSubagent?: (run: SubagentRun) => void;
	onRenameSubagent?: (id: string, title: string) => void;
	onForkSubagent?: (run: SubagentRun) => void;
	onArchiveSubagent?: (run: SubagentRun) => void;
	onDeleteSubagent?: (run: SubagentRun) => void;
	/** Delete every subagent run belonging to a parent conversation. */
	onDeleteSubagents?: (conversationId: string) => void;
	/** Subagent currently displayed in the main area (highlighted in the tree). */
	activeSubagentId?: string | null;
	/** The active conversation is streaming right now (shown as the right-side status indicator). */
	activeStreaming?: boolean;
	/** Conversations whose turn just finished: show a green check button until they are opened. */
	recentDoneIds?: ReadonlySet<string>;
}

type ProjectFilter = "all" | "local" | "ssh";

const FILTERS: { id: ProjectFilter; labelKey: string }[] = [
	{ id: "all", labelKey: "sidebar.filter.all" },
	{ id: "local", labelKey: "sidebar.filter.local" },
	{ id: "ssh", labelKey: "sidebar.filter.ssh" },
];

interface ProjectGroup {
	key: string;
	workspace: Workspace | null;
	conversations: ConversationSummary[];
}

/** Scheduled-task runs carry a "定时任务" tag; the legacy `[定时] ` title prefix is hidden. */
function conversationDisplay(conv: ConversationSummary): { title: string; scheduled: boolean } {
	const scheduled = Boolean(conv.scheduleId) || conv.title.startsWith("[定时] ");
	if (!scheduled) return { title: conv.title, scheduled: false };
	const stripped = conv.title.replace(/^\[定时\]\s*/, "").trim();
	return { title: stripped || conv.title, scheduled: true };
}

/**
 * Left sidebar: project filter tabs + EVERY open project (local / remote SSH) with its own conversations
 * listed underneath. Clicking a conversation switches the active project automatically.
 */
export function Sidebar({
	workspaces,
	activeWorkspaceId,
	conversations,
	loadedWorkspaces,
	onLoadWorkspaceConversations,
	hasMoreConversations,
	loadingMoreWorkspaceId,
	onLoadMoreConversations,
	activeId,
	onSelectConversation,
	onSelectWorkspace,
	onNew,
	onNewInWorkspace,
	onRename,
	onRenameWorkspace,
	onDeleteWorkspace,
	onArchiveWorkspace,
	onDelete,
	onArchive,
	onFork,
	onReferenceConversation,
	onOpenWorkspaces,
	onOpenImport,
	onOpenSchedules,
	schedulesOpen,
	onOpenAuto,
	autoOpen,
	onOpenArchive,
	archiveOpen,
	onNewAcpChat,
	onOpenSettings,
	settingsOpen,
	onToggleTheme,
	theme,
	collapsed,
	unreadCounts,
	subagents,
	onOpenSubagent,
	onCancelSubagent,
	onRenameSubagent,
	onForkSubagent,
	onArchiveSubagent,
	onDeleteSubagent,
	onDeleteSubagents,
	activeSubagentId,
	activeStreaming,
	recentDoneIds,
}: SidebarProps) {
	const { t } = useI18n();
	const [filter, setFilter] = useState<ProjectFilter>("all");
	/** Projects whose conversation list is collapsed (click the project row to toggle; persisted). */
	const [collapsedProjects, setCollapsedProjects] = useState<Set<string>>(() => {
		try {
			const raw = localStorage.getItem(storageKey("collapsedProjects"));
			const parsed: unknown = raw ? JSON.parse(raw) : [];
			return new Set(Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : []);
		} catch {
			return new Set();
		}
	});
	/** Projects explicitly expanded this session before their first page finishes loading. */
	const [expandedProjects, setExpandedProjects] = useState<Set<string>>(() => new Set());
	const isProjectCollapsed = (id: string) =>
		collapsedProjects.has(id) || (id !== activeWorkspaceId && !loadedWorkspaces?.has(id) && !expandedProjects.has(id));
	const toggleProject = (id: string) => {
		const isCollapsed = isProjectCollapsed(id);
		// Expanding a project loads its conversations; collapsing loads nothing.
		if (isCollapsed) onLoadWorkspaceConversations?.(id);
		setExpandedProjects((prev) => {
			const next = new Set(prev);
			if (isCollapsed) next.add(id);
			else next.delete(id);
			return next;
		});
		setCollapsedProjects((prev) => {
			const next = new Set(prev);
			if (isCollapsed) next.delete(id);
			else next.add(id);
			try {
				localStorage.setItem(storageKey("collapsedProjects"), JSON.stringify([...next]));
			} catch {}
			return next;
		});
	};
	/** Conversations whose subagent tree is collapsed (toggled by the count badge on the right of the row). */
	const [collapsedSubagentTrees, setCollapsedSubagentTrees] = useState<Set<string>>(new Set());
	const toggleSubagentTree = (id: string) =>
		setCollapsedSubagentTrees((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});
	const [searchOpen, setSearchOpen] = useState(false);
	const [query, setQuery] = useState("");
	const [editingId, setEditingId] = useState<string | null>(null);
	const [editingTitle, setEditingTitle] = useState("");
	/** Project (workspace) / conversation context menus + inline rename state. */
	const [projectMenu, setProjectMenu] = useState<ContextMenuState | null>(null);
	const [conversationMenu, setConversationMenu] = useState<ContextMenuState | null>(null);
	const [renamingWorkspaceId, setRenamingWorkspaceId] = useState<string | null>(null);
	const [workspaceNameDraft, setWorkspaceNameDraft] = useState("");
	/** Inline two-step delete (like the original project): key `conv:<id>` / `proj:<id>` armed after the first click. */
	const [confirmDel, setConfirmDel] = useState<string | null>(null);
	const searchRef = useRef<HTMLInputElement>(null);

	useEffect(() => {
		if (!confirmDel) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setConfirmDel(null);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [confirmDel]);

	const archivedCount = useMemo(
		() =>
			workspaces.filter((w) => w.archivedAt).length +
			conversations.filter((c) => c.archivedAt).length +
			(subagents ?? []).filter((run) => run.archivedAt !== undefined).length,
		[workspaces, conversations, subagents],
	);

	const activeConversations = useMemo(() => conversations.filter((c) => !c.archivedAt), [conversations]);
	const activeSubagents = useMemo(() => (subagents ?? []).filter((run) => run.archivedAt === undefined), [subagents]);

	const filteredConversations = useMemo(() => {
		const q = query.trim().toLowerCase();
		if (!q) return activeConversations;
		return activeConversations.filter((c) => c.title.toLowerCase().includes(q) || c.preview.toLowerCase().includes(q));
	}, [activeConversations, query]);

	const groups = useMemo<ProjectGroup[]>(() => {
		const visible = workspaces.filter((w) => !w.archivedAt && (filter === "all" || w.kind === filter));
		const list: ProjectGroup[] = visible.map((ws) => ({
			key: ws.id,
			workspace: ws,
			conversations: filteredConversations.filter((c) => c.workspaceId === ws.id),
		}));
		// Archived projects still "own" their conversations: don't let those leak into the orphan group.
		const known = new Set(workspaces.map((w) => w.id));
		const orphans = filteredConversations.filter((c) => !known.has(c.workspaceId));
		if (orphans.length > 0) list.push({ key: "__other__", workspace: null, conversations: orphans });
		return list;
	}, [workspaces, filter, filteredConversations]);

	const startRename = (conv: ConversationSummary) => {
		setConfirmDel(null);
		setEditingId(conv.id);
		setEditingTitle(conversationDisplay(conv).title);
	};

	const commitRename = () => {
		const id = editingId;
		if (!id) return;
		const title = editingTitle.trim();
		setEditingId(null);
		if (title) onRename(id, title);
	};

	/** Right-click menu for a conversation; danger items arm in place and confirm on the second click. */
	const openConversationMenu = (
		conv: ConversationSummary,
		x: number,
		y: number,
		armedAction: "delete" | "delete-subagents" | null = null,
	) => {
		const hasWorkspace = workspaces.some((w) => w.id === conv.workspaceId);
		const isAcp = conv.kind === "acp";
		const hasAnySubagents = !isAcp && (subagents ?? []).some((run) => run.parentConversationId === conv.id);
		const items: ContextMenuItem[] = [
			{
				id: "new-chat",
				label: t("sidebar.newChat"),
				icon: "plus",
				onClick: () => (hasWorkspace ? onNewInWorkspace(conv.workspaceId) : onNew()),
			},
			{
				id: "rename-conversation",
				label: t("sidebar.rename"),
				icon: "edit",
				onClick: () => startRename(conv),
			},
			...(!isAcp
				? [
						{
							id: "reference-conversation",
							label: t("sidebar.reference"),
							icon: "message-quote",
							onClick: () => onReferenceConversation?.(conv.id),
						},
						{
							id: "fork-conversation",
							label: t("sidebar.branch"),
							icon: "link",
							onClick: () => onFork(conv.id),
						},
					]
				: []),
			{
				id: "archive-conversation",
				label: t("sidebar.archive"),
				icon: "archive",
				onClick: () => onArchive(conv.id),
			},
		];
		if (hasAnySubagents && onDeleteSubagents) {
			items.push({
				id: "delete-all-subagents",
				label: armedAction === "delete-subagents" ? t("sidebar.confirmDeleteAllSubagents") : t("sidebar.deleteAllSubagents"),
				icon: armedAction === "delete-subagents" ? "check" : "layers",
				danger: true,
				onClick: () => {
					if (armedAction === "delete-subagents") {
						setConfirmDel(null);
						onDeleteSubagents(conv.id);
					} else {
						setConfirmDel(null);
						openConversationMenu(conv, x, y, "delete-subagents");
					}
				},
			});
		}
		items.push(
			{ id: "sep-conversation", separator: true },
			{
				id: "delete-conversation",
				label: armedAction === "delete" ? t("sidebar.confirmDeleteRetry") : t("sidebar.delete"),
				icon: armedAction === "delete" ? "check" : "trash",
				danger: true,
				onClick: () => {
					if (armedAction === "delete") {
						onDelete(conv.id);
					} else {
						setConfirmDel(null);
						openConversationMenu(conv, x, y, "delete");
					}
				},
			},
		);
		setConversationMenu({ x, y, title: conversationDisplay(conv).title, items });
	};

	/** Right-click menu for a project; the delete item arms in place and confirms on the second click. */
	const openProjectMenu = (
		ws: Workspace,
		collapsed: boolean,
		isActive: boolean,
		x: number,
		y: number,
		armed = false,
	) => {
		const items: ContextMenuItem[] = [
			{
				id: "new-chat-workspace",
				label: t("sidebar.newChat"),
				icon: "plus",
				onClick: () => onNewInWorkspace(ws.id),
			},
			{
				id: "toggle-project",
				label: collapsed ? t("sidebar.expandChats") : t("sidebar.collapseChats"),
				icon: collapsed ? "chevron-right" : "chevron-down",
				onClick: () => toggleProject(ws.id),
			},
			{ id: "sep-project-1", separator: true },
		];
		if (!isActive) {
			items.push({
				id: "select-workspace",
				label: t("sidebar.setCurrentProject"),
				icon: "folder-open",
				onClick: () => onSelectWorkspace(ws.id),
			});
		}
		items.push({
			id: "rename-workspace",
			label: t("sidebar.rename"),
			icon: "edit",
			onClick: () => startWorkspaceRename(ws),
		});
		items.push({
			id: "archive-workspace",
			label: t("sidebar.archiveProject"),
			icon: "archive",
			onClick: () => onArchiveWorkspace(ws.id),
		});
		items.push({ id: "sep-project-2", separator: true });
		items.push({
			id: "delete-workspace",
			label: armed ? t("sidebar.confirmRemoveRetry") : t("sidebar.deleteProject"),
			icon: armed ? "check" : "trash",
			danger: true,
			onClick: () => {
				if (armed) {
					onDeleteWorkspace(ws.id);
				} else {
					setConfirmDel(null);
					openProjectMenu(ws, collapsed, isActive, x, y, true);
				}
			},
		});
		setProjectMenu({ x, y, title: ws.name, items });
	};

	const startWorkspaceRename = (ws: Workspace) => {
		setConfirmDel(null);
		setRenamingWorkspaceId(ws.id);
		setWorkspaceNameDraft(ws.name);
	};

	const commitWorkspaceRename = () => {
		const id = renamingWorkspaceId;
		if (!id) return;
		const name = workspaceNameDraft.trim();
		setRenamingWorkspaceId(null);
		setWorkspaceNameDraft("");
		const current = workspaces.find((w) => w.id === id);
		if (name && name !== current?.name) onRenameWorkspace(id, name);
	};

	const cancelWorkspaceRename = () => {
		setRenamingWorkspaceId(null);
		setWorkspaceNameDraft("");
	};

	const searching = query.trim().length > 0;

	const renderConversation = (conv: ConversationSummary) => {
		const active = conv.id === activeId;
		const display = conversationDisplay(conv);
		const displayTitle = display.title;
		const convKey = `conv:${conv.id}`;
		const deleteArmed = confirmDel === convKey;
		// ACP conversations carry their engine profile id → show that provider's logo.
		const rowIcon =
			conv.kind === "acp" && conv.agent ? (
				<AgentLogo agent={conv.agent} size={14} className="conv-ico" />
			) : (
				<Icon name="chat" size={14} className="conv-ico" />
			);
		if (editingId === conv.id) {
			return (
				<div key={conv.id} className={`conv-row ${active ? "active" : ""}`}>
					<span className="sidebar-ico-slot">{rowIcon}</span>
					<input
						className="conv-edit-input"
						value={editingTitle}
						autoFocus
						onChange={(e) => setEditingTitle(e.target.value)}
						onBlur={commitRename}
						onKeyDown={(e) => {
							if (e.key === "Enter") commitRename();
							if (e.key === "Escape") setEditingId(null);
						}}
						onClick={(e) => e.stopPropagation()}
					/>
				</div>
			);
		}
		const runs = activeSubagents.filter((run) => run.parentConversationId === conv.id);
		const hasSubagents = runs.length > 0;
		const treeCollapsed = collapsedSubagentTrees.has(conv.id);
		const subRunning = runs.some((run) => run.status === "running");
		const subError = runs.some((run) => run.status === "error");
		const running = Boolean(conv.running) || (active && Boolean(activeStreaming));
		const justDone = !active && !running && Boolean(recentDoneIds?.has(conv.id));
		const unread = unreadCounts?.[conv.id] ?? 0;
		return (
			<Fragment key={conv.id}>
				<div
					className={`conv-row ${active ? "active" : ""}${running ? " is-running" : ""}${deleteArmed ? " deleting" : ""}`}
					onClick={() => {
						setConfirmDel(null);
						onSelectConversation(conv.id);
					}}
					onMouseLeave={() => setConfirmDel((key) => (key === convKey ? null : key))}
					onContextMenu={(e) => {
						e.preventDefault();
						e.stopPropagation();
						setConfirmDel(null);
						openConversationMenu(conv, e.clientX, e.clientY);
					}}
					title={conv.preview ? `${displayTitle}\n${conv.preview}` : displayTitle}
				>
					{hasSubagents ? (
						<button
							type="button"
							className="sidebar-ico-btn conv-ico-btn"
							data-tip={treeCollapsed ? t("sidebar.expandSubagents") : t("sidebar.collapseSubagents")}
							data-tip-align="end"
							aria-label={t("sidebar.convSubagentsAria", { action: treeCollapsed ? t("sidebar.expand") : t("sidebar.collapse"), title: displayTitle })}
							aria-expanded={!treeCollapsed}
							onClick={(e) => {
								e.stopPropagation();
								toggleSubagentTree(conv.id);
							}}
						>
							<Icon name="chat" size={14} className="conv-ico ico-default" />
							<Icon
								name={treeCollapsed ? "chevron-right" : "chevron-down"}
								size={14}
								className="conv-ico ico-action"
							/>
						</button>
					) : (
						<span className="sidebar-ico-slot">{rowIcon}</span>
					)}
					<span className="conv-title">{displayTitle}</span>
					{conv.kind === "acp" && conv.agent && <span className="conv-tag acp" title={`ACP · ${conv.agent}`}>{conv.agent}</span>}
					{display.scheduled && <span className="conv-tag schedule">{t("sidebar.scheduledTag")}</span>}
					<span className="conv-meta">
						{hasSubagents && (
							<span
								className={`conv-sub-count${subRunning ? " running" : subError ? " error" : ""}${treeCollapsed ? " collapsed" : ""}`}
								data-tip={t("sidebar.subagentCountTip", { count: runs.length, collapsed: treeCollapsed ? t("sidebar.subagentCollapsedPart") : "" })}
								data-tip-align="end"
							>
								{subRunning ? <span className="conv-sub-dot" /> : subError ? <span className="conv-sub-dot err" /> : null}
								<span>{runs.length}</span>
							</span>
						)}
						{unread > 0 && !running && (
							<span className="conv-unread" title={t("sidebar.unreadNotice")} aria-label={t("sidebar.unreadNotice")} />
						)}
						{running ? (
							<span className="conv-running" title={t("sidebar.generatingReply")} aria-label={t("sidebar.generatingReply")}>
								<Icon name="spinner" size={12} className="spin" />
							</span>
						) : justDone ? (
							<button
								type="button"
								className="conv-done"
								data-tip={t("sidebar.justDoneTip")}
								data-tip-align="end"
								aria-label={t("sidebar.convJustDoneAria", { title: displayTitle })}
								onClick={(e) => {
									e.stopPropagation();
									setConfirmDel(null);
									onSelectConversation(conv.id);
								}}
							>
								<Icon name="check" size={12} />
							</button>
						) : (
							<span className="conv-time">{formatRelativeTime(conv.updatedAt)}</span>
						)}
						<span className="conv-actions">
							<button
								type="button"
								className={`icon-btn sm conv-del-btn${deleteArmed ? " confirm" : ""}`}
								data-tip={deleteArmed ? t("sidebar.confirmDelete") : t("sidebar.delete")}
								aria-label={deleteArmed ? t("sidebar.confirmDeleteConvAria", { title: displayTitle }) : t("sidebar.deleteConvAria", { title: displayTitle })}
								onClick={(e) => {
									e.stopPropagation();
									if (deleteArmed) {
										setConfirmDel(null);
										onDelete(conv.id);
									} else {
										setConfirmDel(convKey);
									}
								}}
							>
								<Icon name={deleteArmed ? "check" : "trash"} size={12} />
							</button>
						</span>
					</span>
				</div>
				{hasSubagents && !treeCollapsed && (
					<SubagentTree
						conversationId={conv.id}
						subagents={activeSubagents}
						onOpen={onOpenSubagent}
						onCancel={onCancelSubagent}
						{...(onRenameSubagent ? { onRename: (run: SubagentRun, title: string) => onRenameSubagent(run.id, title) } : {})}
						{...(onForkSubagent ? { onFork: onForkSubagent } : {})}
						{...(onArchiveSubagent ? { onArchive: onArchiveSubagent } : {})}
						{...(onDeleteSubagent ? { onDelete: onDeleteSubagent } : {})}
						onNewChat={(run) => {
							const parent = conversations.find((item) => item.id === run.parentConversationId);
							if (parent && workspaces.some((item) => item.id === parent.workspaceId)) onNewInWorkspace(parent.workspaceId);
							else onNew();
						}}
						activeId={activeSubagentId}
					/>
				)}
			</Fragment>
		);
	};

	return (
		<aside className={`left-panel ${collapsed ? "collapsed" : ""}`}>
			<Slot slot="sidebar.header" />
			<Slot slot="leftpanel.sections" />
			<div className="new-chat-row">
				{onNewAcpChat ? (
					<AcpNewChatControl onNewChat={onNew} onNewAcpChat={onNewAcpChat} />
				) : (
					<button type="button" className="new-chat-btn" onClick={onNew} data-tip={t("sidebar.newChat")}>
						<span className="row" style={{ gap: 5 }}>
							<Icon name="plus" size={13} />
							{t("sidebar.newChat")}
						</span>
						<span className="kbd">⌘</span>
					</button>
				)}
				<button
					type="button"
					className={`icon-btn sm ${searchOpen ? "active" : ""}`}
					data-tip={t("sidebar.search")}
					onClick={() => {
						setSearchOpen((v) => !v);
						if (!searchOpen) window.setTimeout(() => searchRef.current?.focus(), 0);
					}}
				>
					<Icon name="search" size={13} />
				</button>
				<button type="button" className="icon-btn sm" data-tip={t("sidebar.openProject")} onClick={onOpenWorkspaces}>
					<Icon name="folder" size={13} />
				</button>
				<button type="button" className="icon-btn sm" data-tip={t("sidebar.importChat")} aria-label={t("sidebar.importChat")} onClick={onOpenImport}>
					<Icon name="download" size={13} />
				</button>
			</div>

			{searchOpen && (
				<input
					ref={searchRef}
					className="input"
					style={{ padding: "5px 8px", fontSize: 12 }}
					placeholder={t("sidebar.searchPlaceholder")}
					value={query}
					data-search-input
					onChange={(e) => setQuery(e.target.value)}
					onKeyDown={(e) => {
						if (e.key === "Escape") {
							setQuery("");
							setSearchOpen(false);
						}
					}}
				/>
			)}

			<div className="filter-tabs" role="tablist" aria-label={t("sidebar.filterByKind")}>
				{FILTERS.map((f) => (
					<button
						key={f.id}
						type="button"
						role="tab"
						aria-selected={filter === f.id}
						className={`filter-tab${filter === f.id ? " active" : ""}`}
						onClick={() => setFilter(f.id)}
					>
						{t((f.labelKey) as MessageKey)}
					</button>
				))}
			</div>

			<div className="project-list">
				{groups.length === 0 && (
					<div className="sidebar-empty">
						{filter === "all" ? t("sidebar.noProjectsOpen") : filter === "ssh" ? t("sidebar.noSshProjectsOpen") : t("sidebar.noLocalProjectsOpen")}
					</div>
				)}
				{groups.map((group) => {
					const ws = group.workspace;
					const isActive = ws !== null && ws.id === activeWorkspaceId;
					const isRenaming = ws !== null && renamingWorkspaceId === ws.id;
					// While searching, keep matches visible even if the project was collapsed.
					const collapsed = ws !== null && !searching && isProjectCollapsed(ws.id);
					const projectIcon = collapsed ? "folder" : "folder-open";
					const projectKey = ws ? `proj:${ws.id}` : null;
					const deleteArmed = projectKey !== null && confirmDel === projectKey;
					return (
						<div key={group.key} className={`project-group${isActive ? " active" : ""}${collapsed ? " collapsed" : ""}`} data-workspace-id={ws?.id ?? ""}>
							<div
								className={`project-head${deleteArmed ? " deleting" : ""}`}
								title={ws ? t("sidebar.projectTitleKind", { name: ws.name, kind: ws.kind === "ssh" ? t("sidebar.kindSshProject") : t("sidebar.kindLocalProject"), path: ws.path, action: collapsed ? t("sidebar.expandAction") : t("sidebar.collapseAction") }) : t("sidebar.removedProjectConvs")}
								onMouseLeave={() => setConfirmDel((key) => (key === projectKey ? null : key))}
								onContextMenu={(e) => {
									if (!ws) return;
									e.preventDefault();
									e.stopPropagation();
									setConfirmDel(null);
									openProjectMenu(ws, collapsed, isActive, e.clientX, e.clientY);
								}}
								{...(ws ? longPressHandlers((x, y) => {
									setConfirmDel(null);
									openProjectMenu(ws, collapsed, isActive, x, y);
								}) : {})}
							>
								{ws ? (
									<button
										type="button"
										className="sidebar-ico-btn proj-ico-btn"
										data-tip={collapsed ? t("sidebar.expandChats") : t("sidebar.collapseChats")}
										data-tip-align="end"
										aria-label={t("sidebar.projectConvAria", { action: collapsed ? t("sidebar.expand") : t("sidebar.collapse"), name: ws.name })}
										aria-expanded={!collapsed}
										onClick={(e) => {
											e.stopPropagation();
											toggleProject(ws.id);
										}}
									>
										<Icon name={projectIcon} size={14} className="proj-ico ico-default" />
										<Icon
											name={collapsed ? "chevron-right" : "chevron-down"}
											size={14}
											className="proj-ico ico-action"
										/>
									</button>
								) : (
									<span className="sidebar-ico-slot">
										<Icon name={projectIcon} size={14} className="proj-ico" />
									</span>
								)}
								{isRenaming && ws ? (
									<input
										className="proj-rename-input"
										value={workspaceNameDraft}
										autoFocus
										aria-label={t("sidebar.renameProject")}
										onChange={(e) => setWorkspaceNameDraft(e.target.value)}
										onBlur={commitWorkspaceRename}
										onClick={(e) => e.stopPropagation()}
										onKeyDown={(e) => {
											if (e.key === "Enter") {
												e.preventDefault();
												commitWorkspaceRename();
											} else if (e.key === "Escape") {
												e.preventDefault();
												cancelWorkspaceRename();
											}
										}}
									/>
								) : (
									<>
										{ws ? (
											<button
												type="button"
												className="proj-name proj-name-btn"
												title={collapsed ? t("sidebar.expandChats") : t("sidebar.collapseChats")}
												aria-expanded={!collapsed}
												onClick={(e) => {
													e.stopPropagation();
													toggleProject(ws.id);
												}}
												onDoubleClick={(e) => {
													e.preventDefault();
													e.stopPropagation();
												}}
											>
												{ws.name}
											</button>
										) : (
											<span className="proj-name">{t("sidebar.other")}</span>
										)}
										{ws?.kind === "ssh" && <span className="badge accent">SSH</span>}
										{collapsed && group.conversations.length > 0 && <span className="proj-count">{group.conversations.length}</span>}
									</>
								)}
								{ws && !isRenaming && (
									<span className="proj-actions">
											<button
												type="button"
												className="icon-btn sm proj-new-btn"
												data-tip={t("sidebar.newChat")}
												data-tip-align="end"
												aria-label={t("sidebar.newChatInProject", { name: ws.name })}
												onClick={(e) => {
													e.stopPropagation();
													setConfirmDel(null);
													onNewInWorkspace(ws.id);
												}}
											>
												<Icon name="plus" size={12} />
											</button>
											<button
												type="button"
												className={`icon-btn sm proj-del-btn${deleteArmed ? " confirm" : ""}`}
												data-tip={deleteArmed ? t("sidebar.confirmRemove") : t("sidebar.deleteProject")}
												data-tip-align="end"
												aria-label={deleteArmed ? t("sidebar.confirmRemoveProjectAria", { name: ws.name }) : t("sidebar.deleteProjectAria", { name: ws.name })}
												onClick={(e) => {
													e.stopPropagation();
													if (deleteArmed) {
														setConfirmDel(null);
														onDeleteWorkspace(ws.id);
													} else {
														setConfirmDel(projectKey);
													}
												}}
											>
												<Icon name={deleteArmed ? "check" : "trash"} size={12} />
											</button>
										</span>
								)}
							</div>
							{!collapsed && (
								<div className="proj-convs">
									{group.conversations.length === 0 && (
										<div className="sidebar-empty small">{searching ? t("sidebar.noMatchingChats") : t("sidebar.noHistoryChats")}</div>
									)}
									{group.conversations.map(renderConversation)}
									{ws && !searching && group.conversations.length > 0 && hasMoreConversations?.[ws.id] !== false && onLoadMoreConversations && (
										<button
											type="button"
											className="conversation-load-more"
											disabled={loadingMoreWorkspaceId === ws.id}
											onClick={(e) => {
												e.stopPropagation();
												onLoadMoreConversations(ws.id);
											}}
										>
											<Icon name="chevron-down" size={12} />
											<span>{loadingMoreWorkspaceId === ws.id ? t("sidebar.loadingMore") : t("sidebar.loadMore")}</span>
										</button>
									)}
								</div>
							)}
						</div>
					);
				})}
			</div>

			<div className="sidebar-footer">
				<div className="foot-tools">
					<button
						type="button"
						className={`icon-btn sm${schedulesOpen ? " active" : ""}`}
						data-tip={t("sidebar.scheduledTasks")}
						aria-label={t("sidebar.scheduledTasks")}
						onClick={onOpenSchedules}
					>
						<Icon name="clock" size={14} />
					</button>
					{onOpenAuto ? (
						<button
							type="button"
							className={`icon-btn sm${autoOpen ? " active" : ""}`}
							data-tip={t("sidebar.autoTasks")}
							aria-label={t("sidebar.autoTasks")}
							onClick={onOpenAuto}
						>
							<Icon name="workflow" size={14} />
						</button>
					) : null}
					<button
						type="button"
						className={`icon-btn sm archive-btn${archiveOpen ? " active" : ""}`}
						data-tip={t("sidebar.archive")}
						aria-label={t("sidebar.archive")}
						onClick={onOpenArchive}
					>
						<Icon name="archive" size={14} />
						{archivedCount > 0 && <span className="archive-badge">{archivedCount}</span>}
					</button>
					<button
						type="button"
						className={`icon-btn sm${settingsOpen ? " active" : ""}`}
						data-tip={t("sidebar.settings")}
						aria-label={t("sidebar.settings")}
						onClick={onOpenSettings}
					>
						<Icon name="settings" size={14} />
					</button>
					<button type="button" className="icon-btn sm" data-tip={t("sidebar.theme")} aria-label={t("sidebar.theme")} onClick={onToggleTheme}>
						<Icon name={theme === "silk-dark" ? "sun" : "moon"} size={14} />
					</button>
				</div>
			</div>
			<ContextMenu state={projectMenu} onClose={() => setProjectMenu(null)} />
			<ContextMenu state={conversationMenu} onClose={() => setConversationMenu(null)} />
			<Slot slot="sidebar.footer" />
		</aside>
	);
}
