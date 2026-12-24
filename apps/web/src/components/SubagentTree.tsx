import { useEffect, useMemo, useState } from "react";
import type { SubagentRun } from "@app/protocol";
import { Icon } from "./Icon";
import { ContextMenu, type ContextMenuState } from "../context-menu";
import { formatDuration } from "../format";
import { buildSubagentForest, type SubagentTreeNode } from "./subagent-tree";

function nodeStatus(run: SubagentRun): { icon: string; label: string; spin?: boolean } {
	switch (run.status) {
		case "running":
			return { icon: "spinner", label: "运行中", spin: true };
		case "done":
			return { icon: "check", label: "已完成" };
		case "cancelled":
			return { icon: "minus", label: "已取消" };
		default:
			return { icon: "x", label: "失败" };
	}
}

export interface SubagentTreeProps {
	conversationId: string;
	/** All runs (any conversation); the tree filters to `conversationId` and nests by `parentSubagentId`. */
	subagents: readonly SubagentRun[];
	/** Open the subagent as a conversation in the main area. */
	onOpen?: (run: SubagentRun) => void;
	onCancel?: (run: SubagentRun) => void;
	onRename?: (run: SubagentRun, title: string) => void;
	onFork?: (run: SubagentRun) => void;
	onArchive?: (run: SubagentRun) => void;
	onDelete?: (run: SubagentRun) => void;
	/** Context-menu "新建对话": opens a new conversation in the subagent's parent project. */
	onNewChat?: (run: SubagentRun) => void;
	/** Subagent currently shown in the main area (highlighted node). */
	activeId?: string | null;
}

/**
 * Left-sidebar subagent tree for one conversation: top-level rows are indented one level under the
 * conversation, and nested children (parentSubagentId) indent one more level per depth, each level
 * carrying a subtle vertical guide rail. Hover on a subagent row only shows the delete button; the
 * right-click menu carries new chat / rename / fork / archive / delete (same as conversation rows).
 */
export function SubagentTree({
	conversationId,
	subagents,
	onOpen,
	onCancel,
	onRename,
	onFork,
	onArchive,
	onDelete,
	onNewChat,
	activeId,
}: SubagentTreeProps) {
	const forest = useMemo(() => buildSubagentForest(subagents, conversationId), [subagents, conversationId]);
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
	const [editing, setEditing] = useState<{ run: SubagentRun; title: string } | null>(null);
	const [confirmDelId, setConfirmDelId] = useState<string | null>(null);
	const [menu, setMenu] = useState<ContextMenuState | null>(null);

	useEffect(() => {
		if (!confirmDelId) return;
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") setConfirmDelId(null);
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [confirmDelId]);

	if (forest.length === 0) return null;

	const toggle = (id: string) =>
		setCollapsed((prev) => {
			const next = new Set(prev);
			if (next.has(id)) next.delete(id);
			else next.add(id);
			return next;
		});

	const startRename = (run: SubagentRun) => {
		setConfirmDelId(null);
		setMenu(null);
		setEditing({ run, title: run.title });
	};

	const commitRename = () => {
		const current = editing;
		setEditing(null);
		if (!current) return;
		const title = current.title.trim();
		if (title && title !== current.run.title) onRename?.(current.run, title);
	};

	const cancelRename = () => setEditing(null);

	const openMenu = (run: SubagentRun, x: number, y: number, armed = false) => {
		setMenu({
			x,
			y,
			title: run.title,
			items: [
				...(onNewChat
					? [
							{
								id: "new-chat-subagent",
								label: "新建对话",
								icon: "plus",
								onClick: () => onNewChat(run),
							},
						]
					: []),
				...(onRename
					? [
							{
								id: "rename-subagent",
								label: "重命名",
								icon: "edit",
								onClick: () => startRename(run),
							},
						]
					: []),
				...(onFork
					? [
							{
								id: "fork-subagent",
								label: "分支",
								icon: "link",
								onClick: () => onFork(run),
							},
						]
					: []),
				...(onArchive
					? [
							{
								id: "archive-subagent",
								label: "归档",
								icon: "archive",
								onClick: () => onArchive(run),
							},
						]
					: []),
				...(onDelete
					? [
							{ id: "sep-subagent", separator: true },
							{
								id: "delete-subagent",
								label: armed ? "确认删除？再点一次" : "删除",
								icon: armed ? "check" : "trash",
								danger: true,
								onClick: () => {
									if (armed) {
										onDelete(run);
									} else {
										setConfirmDelId(null);
										openMenu(run, x, y, true);
									}
								},
							},
						]
					: []),
			],
		});
	};

	const renderNode = (node: SubagentTreeNode, depth: number) => {
		const { run, children } = node;
		const hasChildren = children.length > 0;
		const isCollapsed = collapsed.has(run.id);
		const status = nodeStatus(run);
		const tip = `${run.title} · ${status.label} · 深度 ${run.depth} · ${run.model}${run.readOnly ? " · 只读" : ""}${run.background ? " · 后台" : ""}`;
		const duration = run.durationMs !== undefined ? formatDuration(run.durationMs) : "";
		const deleteArmed = confirmDelId === run.id;
		const isEditing = editing?.run.id === run.id;
		return (
			<div key={run.id} className="subagent-tree-branch">
				<div
					className={`subagent-node ${run.status}${activeId === run.id ? " active" : ""}${deleteArmed ? " deleting" : ""}`}
					data-subagent-id={run.id}
					data-depth={depth}
					onMouseLeave={() => setConfirmDelId((cur) => (cur === run.id ? null : cur))}
					onContextMenu={(event) => {
						event.preventDefault();
						event.stopPropagation();
						setConfirmDelId(null);
						openMenu(run, event.clientX, event.clientY);
					}}
				>
					<div className="subagent-node-main">
						{hasChildren ? (
							<button
								type="button"
								className="sidebar-ico-btn subagent-ico-btn"
								data-tip={isCollapsed ? "展开子代理" : "折叠子代理"}
								data-tip-align="end"
								aria-label={`${isCollapsed ? "展开" : "折叠"}「${run.title}」的下级子代理`}
								aria-expanded={!isCollapsed}
								onClick={(event) => {
									event.stopPropagation();
									toggle(run.id);
								}}
							>
								<Icon name="layers" size={14} className="subagent-node-ico ico-default" />
								<Icon
									name={isCollapsed ? "chevron-right" : "chevron-down"}
									size={14}
									className="subagent-node-ico ico-action"
								/>
							</button>
						) : (
							<span className="sidebar-ico-slot">
								<Icon name="layers" size={14} className="subagent-node-ico" />
							</span>
						)}
						{isEditing ? (
							<input
								className="conv-edit-input subagent-node-edit"
								value={editing.title}
								autoFocus
								aria-label="重命名子代理"
								onChange={(event) => setEditing((cur) => (cur ? { ...cur, title: event.target.value } : cur))}
								onBlur={commitRename}
								onClick={(event) => event.stopPropagation()}
								onKeyDown={(event) => {
									if (event.key === "Enter") commitRename();
									if (event.key === "Escape") cancelRename();
								}}
							/>
						) : (
							<button type="button" className="subagent-node-open" title={tip} onClick={() => onOpen?.(run)}>
								<span className="subagent-node-title">{run.title}</span>
							</button>
						)}
					</div>
					<span className="subagent-node-right">
						<span className={`subagent-node-status ${run.status}`} title={status.label} aria-label={status.label}>
							<Icon name={status.icon} size={11} className={status.spin ? "spin" : undefined} />
						</span>
						{duration && <span className="subagent-node-meta">{duration}</span>}
						{run.status === "running" && onCancel && (
							<button
								type="button"
								className="subagent-node-cancel"
								data-tip="取消"
								data-tip-align="end"
								aria-label="取消子代理"
								onClick={(event) => {
									event.stopPropagation();
									onCancel(run);
								}}
							>
								<Icon name="stop" size={9} />
							</button>
						)}
						<span className="subagent-node-actions">
							{onDelete && (
								<button
									type="button"
									className={`icon-btn sm conv-del-btn${deleteArmed ? " confirm" : ""}`}
									data-tip={deleteArmed ? "确认删除" : "删除"}
									data-tip-align="end"
									aria-label={deleteArmed ? `确认删除子代理 ${run.title}` : `删除子代理 ${run.title}`}
									onClick={(event) => {
										event.stopPropagation();
										if (deleteArmed) {
											setConfirmDelId(null);
											onDelete(run);
										} else {
											setConfirmDelId(run.id);
										}
									}}
								>
									<Icon name={deleteArmed ? "check" : "trash"} size={12} />
								</button>
							)}
						</span>
					</span>
				</div>
				{hasChildren && !isCollapsed && (
					<div className="subagent-tree-children">{children.map((child) => renderNode(child, depth + 1))}</div>
				)}
			</div>
		);
	};

	return (
		<>
			<div className="subagent-tree" role="tree" aria-label="子代理">
				{forest.map((node) => renderNode(node, 1))}
			</div>
			<ContextMenu state={menu} onClose={() => setMenu(null)} />
		</>
	);
}
