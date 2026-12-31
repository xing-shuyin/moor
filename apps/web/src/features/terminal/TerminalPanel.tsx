import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import type { Workspace } from "@app/protocol";
import { api, errorText } from "../../api";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { RichMessage } from "../../i18n/RichMessage";
import { t as i18nT, useI18n } from "../../i18n";
import { terminalRuntime, type LocalTerminalMeta } from "./terminal-runtime";
import { TerminalSessionView } from "./TerminalSessionView";

interface Props {
	workspace: { id: string } | undefined;
	visible: boolean;
	theme: string;
	/** All known workspaces, used to label cross-project sessions and pick new terminal cwd. */
	workspaces?: Workspace[];
}

interface CommandItem {
	name: string;
	command: string;
	cwd?: string;
	source?: string;
}

interface CommandsResponse {
	cwd: string;
	packageManager: string;
	custom: CommandItem[];
	detected: CommandItem[];
}

interface AgentCliItem {
	id: string;
	name: string;
	command: string;
	bin: string;
	args: string;
	defaultArgs: string;
	resolvedPath: string;
}

interface RestartStatus {
	phase: "idle" | "building" | "restarting" | "restarted" | "error";
	step: string;
	output: string;
	error: string | null;
	startedAt: number | null;
	finishedAt: number | null;
	oldPid: number;
	sea?: boolean;
}

function useTerminalStore() {
	return useSyncExternalStore(terminalRuntime.subscribe, terminalRuntime.getSnapshot);
}

/**
 * Shared terminal surface used by BOTH the right-sidebar tab and the independent
 * floating workbench. Never clears tabs on workspace change; switching projects
 * only affects new terminals and optional project filter.
 */
function TerminalSurface({
	workspace,
	workspaces = [],
	theme,
	visible,
	standalone,
}: Props & { standalone?: boolean }) {
	const workspaceId = workspace?.id ?? null;
	const { t: tr, locale } = useI18n();
	void locale;
	const store = useTerminalStore();
	const [projectFilter, setProjectFilter] = useState<"all" | "current">("all");
	const [newInCurrent, setNewInCurrent] = useState(false);
	const [menuOpen, setMenuOpen] = useState(false);
	const [filter, setFilter] = useState("");
	const [customCommands, setCustomCommands] = useState<CommandItem[]>([]);
	const [detectedCommands, setDetectedCommands] = useState<CommandItem[]>([]);
	const [loadingCmds, setLoadingCmds] = useState(false);
	const [cmdError, setCmdError] = useState<string | null>(null);
	const [actionError, setActionError] = useState<string | null>(null);
	const [editor, setEditor] = useState<{ index: number | null; name: string; command: string; cwd: string } | null>(null);
	const [savingEditor, setSavingEditor] = useState(false);
	const [agentClis, setAgentClis] = useState<AgentCliItem[]>([]);
	const [loadingAgents, setLoadingAgents] = useState(false);
	const [agentArgsEditor, setAgentArgsEditor] = useState<{ bin: string; name: string; args: string; defaultArgs: string; resolvedPath: string } | null>(null);
	const [savingAgentArgs, setSavingAgentArgs] = useState(false);
	const menuRef = useRef<HTMLDivElement | null>(null);
	const menuPanelRef = useRef<HTMLDivElement | null>(null);
	const stripRef = useRef<HTMLDivElement | null>(null);
	const [stripFade, setStripFade] = useState({ left: false, right: false });
	const [restartStatus, setRestartStatus] = useState<RestartStatus | null>(null);
	const [seaMode, setSeaMode] = useState(false);
	const [restartModalOpen, setRestartModalOpen] = useState(false);
	const [confirmRestart, setConfirmRestart] = useState(false);
	const [newServerPid, setNewServerPid] = useState<number | null>(null);

	const targetWorkspaceId = workspaceId || (store.terminals.find((x) => x.id === store.activeId)?.workspaceId ?? null) || null;

	const loadCommands = useCallback(async (targetId: string | null) => {
		if (!targetId) {
			setCustomCommands([]);
			setDetectedCommands([]);
			return;
		}
		setLoadingCmds(true);
		setCmdError(null);
		try {
			const res = await api.get<CommandsResponse>(`/api/workspaces/${encodeURIComponent(targetId)}/terminal-commands`);
			setCustomCommands(res.custom ?? []);
			setDetectedCommands(res.detected ?? []);
		} catch (err) {
			setCmdError(errorText(err));
		} finally {
			setLoadingCmds(false);
		}
	}, []);

	useEffect(() => {
		terminalRuntime.start();
	}, []);

	// Load project commands for the active terminal's project (or current workspace).
	const activeTerm = store.terminals.find((x) => x.id === store.activeId);
	const commandsWorkspaceId = (projectFilter === "current" || newInCurrent) ? workspaceId : (activeTerm?.workspaceId || targetWorkspaceId);

	useEffect(() => {
		if (visible) void loadCommands(commandsWorkspaceId ?? null);
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [commandsWorkspaceId, visible]);

	const loadAgentClis = useCallback(async () => {
		setLoadingAgents(true);
		try {
			const res = await api.get<{ agents: AgentCliItem[] }>("/api/terminal/agent-clis");
			setAgentClis(res.agents ?? []);
		} catch (err) {
			setActionError(errorText(err));
		} finally {
			setLoadingAgents(false);
		}
	}, []);

	useEffect(() => {
		void loadAgentClis();
		api.get<RestartStatus>("/api/system/restart-status").then((st) => setSeaMode(Boolean(st.sea))).catch(() => {});
	}, [loadAgentClis]);

	useEffect(() => {
		if (menuOpen) {
			void loadAgentClis();
			void loadCommands(commandsWorkspaceId ?? null);
		}
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [menuOpen, loadAgentClis]);

	const saveAgentArgs = async () => {
		if (!agentArgsEditor) return;
		setSavingAgentArgs(true);
		setActionError(null);
		try {
			const res = await api.put<{ agents: AgentCliItem[] }>("/api/terminal/agent-clis/args", {
				bin: agentArgsEditor.bin,
				args: agentArgsEditor.args,
			});
			setAgentClis(res.agents ?? []);
			setAgentArgsEditor(null);
		} catch (err) {
			setActionError(errorText(err));
		} finally {
			setSavingAgentArgs(false);
		}
	};

	useEffect(() => {
		if (!menuOpen) return;
		const positionMenu = () => {
			const anchor = menuRef.current?.getBoundingClientRect();
			const panel = menuPanelRef.current;
			if (!anchor || !panel) return;
			const pad = 8;
			const gap = 4;
			const vw = window.innerWidth;
			const vh = window.innerHeight;
			const width = Math.min(340, Math.max(200, vw - pad * 2));
			panel.style.width = `${Math.round(width)}px`;
			const vv = window.visualViewport;
			const viewLeft = vv ? vv.offsetLeft : 0;
			const viewTop = vv ? vv.offsetTop : 0;
			const viewW = vv ? vv.width : vw;
			const viewH = vv ? vv.height : vh;
			const minLeft = viewLeft + pad;
			const maxLeft = Math.max(minLeft, viewLeft + viewW - width - pad);
			const left = Math.min(maxLeft, Math.max(minLeft, anchor.right - width));
			const spaceBelow = viewTop + viewH - anchor.bottom - gap - pad;
			const spaceAbove = anchor.top - viewTop - gap - pad;
			const openUp = spaceBelow < 200 && spaceAbove > spaceBelow;
			const maxH = Math.max(140, openUp ? spaceAbove : spaceBelow);
			const naturalH = panel.scrollHeight;
			const finalH = Math.min(naturalH, maxH);
			const top = openUp ? Math.max(minLeft, anchor.top - gap - finalH) : anchor.bottom + gap;
			panel.style.position = "fixed";
			panel.style.left = `${Math.round(left)}px`;
			panel.style.top = `${Math.round(top)}px`;
			panel.style.right = "auto";
			panel.style.maxHeight = `${Math.round(maxH)}px`;
			panel.style.margin = "0";
		};
		positionMenu();
		const raf = requestAnimationFrame(positionMenu);
		const onDown = (e: MouseEvent) => {
			const target = e.target as Node;
			if (menuRef.current?.contains(target) || menuPanelRef.current?.contains(target)) return;
			setMenuOpen(false);
		};
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setMenuOpen(false);
		};
		const onViewportChange = () => positionMenu();
		window.addEventListener("resize", onViewportChange);
		window.addEventListener("scroll", onViewportChange, true);
		window.visualViewport?.addEventListener("resize", onViewportChange);
		window.visualViewport?.addEventListener("scroll", onViewportChange);
		document.addEventListener("mousedown", onDown);
		document.addEventListener("keydown", onKey);
		const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(positionMenu) : null;
		if (menuPanelRef.current && ro) ro.observe(menuPanelRef.current);
		return () => {
			cancelAnimationFrame(raf);
			window.removeEventListener("resize", onViewportChange);
			window.removeEventListener("scroll", onViewportChange, true);
			window.visualViewport?.removeEventListener("resize", onViewportChange);
			window.visualViewport?.removeEventListener("scroll", onViewportChange);
			document.removeEventListener("mousedown", onDown);
			document.removeEventListener("keydown", onKey);
			ro?.disconnect();
		};
	}, [menuOpen]);

	const syncStripFade = useCallback(() => {
		const el = stripRef.current;
		if (!el) return;
		const left = el.scrollLeft > 1;
		const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
		setStripFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
	}, []);

	useEffect(() => {
		const el = stripRef.current;
		if (!el) return;
		syncStripFade();
		const ro = new ResizeObserver(() => syncStripFade());
		ro.observe(el);
		return () => ro.disconnect();
	}, [syncStripFade]);

	useEffect(() => {
		const el = stripRef.current;
		if (!el) return;
		const onWheel = (e: WheelEvent) => {
			if (el.scrollWidth <= el.clientWidth + 1) return;
			if (Math.abs(e.deltaY) <= Math.abs(e.deltaX)) return;
			el.scrollLeft += e.deltaY;
			e.preventDefault();
		};
		el.addEventListener("wheel", onWheel, { passive: false });
		return () => el.removeEventListener("wheel", onWheel);
	}, []);

	const filteredTabs = projectFilter === "current" && workspaceId
		? store.terminals.filter((t) => t.workspaceId === workspaceId)
		: store.terminals;

	const activeTab = filteredTabs.find((t) => t.id === store.activeId) ?? filteredTabs[filteredTabs.length - 1] ?? null;

	useEffect(() => {
		const strip = stripRef.current;
		if (!strip || !activeTab) return;
		const el = strip.querySelector<HTMLElement>(`[data-tab-id="${activeTab.id}"]`);
		if (!el) return;
		const sr = strip.getBoundingClientRect();
		const er = el.getBoundingClientRect();
		if (er.left < sr.left) strip.scrollLeft -= sr.left - er.left + 8;
		else if (er.right > sr.right) strip.scrollLeft += er.right - sr.right + 8;
		syncStripFade();
	}, [activeTab?.id, filteredTabs.length, syncStripFade]);

	// Poll restart progress while building; after handoff poll /api/health until a new pid answers.
	useEffect(() => {
		if (!restartStatus) return;
		let cancelled = false;
		const isBusy = restartStatus.phase === "building" || restartStatus.phase === "restarting";
		if (!isBusy) return;
		let timer: number;
		const tick = async () => {
			if (cancelled) return;
			try {
				if (restartStatus.phase === "building") {
					const st = await api.get<RestartStatus>("/api/system/restart-status");
					if (!cancelled) {
						setRestartStatus(st);
						if (st.phase === "restarting") await new Promise((r) => setTimeout(r, 5000));
					}
				} else {
					const res = await fetch("/api/health", { cache: "no-store" });
					if (res.ok) {
						const health = (await res.json()) as { ok?: boolean; pid?: number };
						if (!cancelled && health.ok && typeof health.pid === "number" && health.pid !== restartStatus.oldPid) {
							setNewServerPid(health.pid);
							setRestartStatus({ ...restartStatus, phase: "restarted", step: i18nT("terminal.restart.stepRestarted"), finishedAt: Date.now() });
							return;
						}
					}
				}
			} catch {}
			if (!cancelled) timer = window.setTimeout(() => void tick(), restartStatus.phase === "building" ? 1000 : 2000);
		};
		timer = window.setTimeout(() => void tick(), 800);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [restartStatus]);

	useEffect(() => {
		if (!restartStatus || restartStatus.phase !== "restarted") return;
		const t = window.setTimeout(() => window.location.reload(), 1800);
		return () => window.clearTimeout(t);
	}, [restartStatus]);

	const startRestart = async () => {
		try {
			const st = await api.post<RestartStatus>("/api/system/restart", {});
			setRestartStatus(st);
			setConfirmRestart(false);
			setNewServerPid(null);
			setRestartModalOpen(true);
			setMenuOpen(false);
		} catch (err) {
			setActionError(errorText(err));
		}
	};

	const workspaceName = useCallback((id: string) => workspaces.find((w) => w.id === id)?.name || id, [workspaces]);

	const newTargetWorkspace = () => {
		if (newInCurrent && workspaceId) return workspaceId;
		return activeTab?.workspaceId || workspaceId || null;
	};

	const addShellTab = () => {
		const wsId = newTargetWorkspace();
		if (!wsId) return;
		terminalRuntime.addShell(wsId);
	};

	const runCommand = (item: CommandItem) => {
		const wsId = activeTab?.workspaceId && projectFilter === "all" && !newInCurrent ? (item.source === "agent-cli" && workspaceId ? workspaceId : activeTab.workspaceId) : (workspaceId || activeTab?.workspaceId);
		const targetWs = workspaceId && (!activeTab || newInCurrent || item.source === "agent-cli") ? workspaceId : (wsId || workspaceId);
		if (!targetWs) return;
		terminalRuntime.runCommand(targetWs, item);
		setMenuOpen(false);
	};

	const openEditEditor = (item: CommandItem) => {
		const index = customCommands.findIndex((c) => c.name === item.name && c.command === item.command);
		setEditor({ index: index >= 0 ? index : null, name: item.name, command: item.command, cwd: item.cwd ?? "" });
	};

	const saveEditor = async () => {
		if (!editor) return;
		const name = editor.name.trim();
		const command = editor.command.trim();
		if (!name || !command) {
			setActionError(tr("terminal.validation.missingFields"));
			return;
		}
		setSavingEditor(true);
		setActionError(null);
		try {
			const body = { name, command, ...(editor.cwd.trim() ? { cwd: editor.cwd.trim() } : {}) };
			const res =
				editor.index === null
					? await api.post<{ custom: CommandItem[] }>("/api/terminal-commands", body)
					: await api.put<{ custom: CommandItem[] }>(`/api/terminal-commands/${editor.index}`, body);
			setCustomCommands(res.custom ?? []);
			setEditor(null);
		} catch (err) {
			setActionError(errorText(err));
		} finally {
			setSavingEditor(false);
		}
	};

	const deleteCustom = async (item: CommandItem) => {
		const index = customCommands.findIndex((c) => c.name === item.name && c.command === item.command);
		if (index < 0) return;
		try {
			const res = await api.del<{ custom: CommandItem[] }>(`/api/terminal-commands/${index}`);
			setCustomCommands(res.custom ?? []);
		} catch (err) {
			setActionError(errorText(err));
		}
	};

	const q = filter.trim().toLowerCase();
	const match = (item: CommandItem) =>
		!q || item.name.toLowerCase().includes(q) || item.command.toLowerCase().includes(q) || (item.cwd ?? "").toLowerCase().includes(q);
	const filteredCustom = customCommands.filter(match);
	const filteredDetected = detectedCommands.filter(match);
	const filteredAgents = agentClis.filter(match);

	return (
		<div className="terminal-dock" style={{ display: visible ? undefined : "none" }}>
			<div className="terminal-tabs">
				<span className="terminal-title" title={tr("terminal.panel.title")}>{tr("terminal.panel.title")}</span>
				{workspaceId && (
					<button
						type="button"
						className={`terminal-filter-btn ${projectFilter === "current" ? "active" : ""}`}
						title={projectFilter === "current" ? tr("terminal.filter.allTip") : tr("terminal.filter.currentTip")}
						onClick={() => setProjectFilter((v) => (v === "all" ? "current" : "all"))}
					>
						{projectFilter === "current" ? tr("terminal.filter.current") : tr("terminal.filter.all")}
					</button>
				)}
				<div
					className={`terminal-tab-strip${stripFade.left ? " fade-left" : ""}${stripFade.right ? " fade-right" : ""}`}
					ref={stripRef}
					onScroll={syncStripFade}
				>
					{filteredTabs.map((t: LocalTerminalMeta) => (
						<span key={t.id} data-tab-id={t.id} className={`terminal-tab ${activeTab?.id === t.id ? "active" : ""}`} title={workspaceName(t.workspaceId)}>
							<button
								type="button"
								className="terminal-tab-label"
								title={t.command ? tr("terminal.tab.titleWithCwd", { command: t.command, cwd: workspaceName(t.workspaceId) }) : workspaceName(t.workspaceId)}
								onClick={() => terminalRuntime.setActive(t.id)}
							>
								{t.command && <Icon name="zap" size={10} style={{ marginRight: 4, verticalAlign: "-1px" }} />}
								{t.title}
								{t.exited && <span className="terminal-exited-dot">{tr("terminal.tab.exited")}</span>}
							</button>
							{t.command && !t.exited && (
								<button type="button" className="terminal-tab-action" title={tr("terminal.tab.interrupt")} onClick={() => terminalRuntime.interrupt(t.id)}>
									<Icon name="stop" size={9} />
								</button>
							)}
							{t.command && t.exited && (
								<button type="button" className="terminal-tab-action" title={tr("terminal.tab.rerun")} onClick={() => terminalRuntime.rerun(t.id)}>
									<Icon name="refresh" size={10} />
								</button>
							)}
							<button type="button" className="terminal-tab-close" title={tr("terminal.tab.closeConfirmTip")} onClick={() => terminalRuntime.close(t.id)}>
								<Icon name="x" size={11} />
							</button>
						</span>
					))}
				</div>
				<button type="button" className="icon-btn sm" data-tip={tr("terminal.tab.newTerminalTip")} onClick={addShellTab}>
					<Icon name="plus" size={13} />
				</button>
				{!standalone && (
					<button
						type="button"
						className="icon-btn sm"
						data-tip={tr("terminal.workbench.openTip")}
						aria-label={tr("terminal.workbench.open")}
						onClick={() => terminalRuntime.setDockMode("floating")}
					>
						<Icon name="maximize" size={12} />
					</button>
				)}
				<div className="terminal-cmd-anchor" ref={menuRef}>
					<button
						type="button"
						className={`terminal-cmd-btn ${menuOpen ? "active" : ""}`}
						onClick={() => setMenuOpen((v) => !v)}
						title={tr("terminal.menu.runCommandsTip")}
					>
						<Icon name="zap" size={11} />
						<span>{tr("terminal.menu.commands")}</span>
						<Icon name="chevron-down" size={11} />
					</button>
					{menuOpen &&
						typeof document !== "undefined" &&
						createPortal(
							<div className="terminal-cmd-menu terminal-cmd-menu-portal" ref={menuPanelRef} role="menu">
							<div className="terminal-cmd-search">
								<Icon name="search" size={12} />
								<input
									autoFocus
									value={filter}
									onChange={(e) => setFilter(e.target.value)}
									placeholder={tr("terminal.menu.searchPlaceholder")}
								/>
								<button type="button" className="icon-btn sm" title={tr("terminal.menu.refreshCommands")} onClick={() => { void loadCommands(commandsWorkspaceId ?? null); void loadAgentClis(); }}>
									<Icon name="refresh" size={12} />
								</button>
							</div>
							{cmdError && <div className="terminal-cmd-error">{cmdError}</div>}
<div className="terminal-cmd-list">
								{( !q || `${tr("terminal.restart.globalService")} ${tr("terminal.restart.menuLineBuild")} ${tr("terminal.restart.menuLineSea")} restart rebuild`.toLowerCase().includes(q) ) && (
									<div className="terminal-cmd-item terminal-cmd-system">
										<button
											type="button"
											className="terminal-cmd-item-main"
											onClick={() => {
												setMenuOpen(false);
												setConfirmRestart(true);
												setRestartModalOpen(true);
											}}
											title={seaMode ? tr("terminal.restart.menuTipSea") : tr("terminal.restart.menuTipBuild")}
										>
											<span className="terminal-cmd-name">{tr("terminal.restart.globalService")}</span>
											<span className="terminal-cmd-line">{seaMode ? tr("terminal.restart.menuLineSea") : tr("terminal.restart.menuLineBuild")}</span>
										</button>
										<Icon name="refresh" size={12} />
									</div>
								)}
								<div className="terminal-cmd-section-head">
									<span>{tr("terminal.menu.customCommands")}</span>
									<button
										type="button"
										className="terminal-cmd-mini-btn"
										onClick={() => setEditor({ index: null, name: "", command: "", cwd: "" })}
									>
										<Icon name="plus" size={11} />
										<span>{tr("terminal.common.new")}</span>
									</button>
								</div>
								{filteredCustom.length === 0 ? (
									<div className="terminal-cmd-empty">
										{customCommands.length === 0 ? tr("terminal.menu.emptyCustom") : tr("terminal.menu.noMatchCustom")}
									</div>
								) : (
									filteredCustom.map((item) => (
										<div key={`custom-${item.name}`} className="terminal-cmd-item">
											<button
												type="button"
												className="terminal-cmd-item-main"
												onClick={() => runCommand(item)}
												title={item.cwd ? tr("terminal.menu.runCommandCwd", { command: item.command, cwd: item.cwd }) : tr("terminal.menu.runCommand", { command: item.command })}
											>
												<span className="terminal-cmd-name">{item.name}</span>
												<span className="terminal-cmd-line code">
													{item.cwd ? `[${item.cwd}] ` : ""}
													{item.command}
												</span>
											</button>
											<button type="button" className="icon-btn sm" title={tr("terminal.common.edit")} onClick={() => openEditEditor(item)}>
												<Icon name="edit" size={11} />
											</button>
											<button
												type="button"
												className="icon-btn sm danger"
												title={tr("terminal.common.delete")}
												onClick={() => void deleteCustom(item)}
											>
												<Icon name="trash" size={11} />
											</button>
										</div>
									))
								)}

								<div className="terminal-cmd-section-head">
									<span>{tr("terminal.menu.localAgentCli")}{agentClis.length > 0 ? ` (${agentClis.length})` : ""}</span>
									{loadingAgents && <span className="terminal-cmd-hint">{tr("terminal.menu.detecting")}</span>}
								</div>
								{filteredAgents.length === 0 ? (
									<div className="terminal-cmd-empty">
										{loadingAgents ? tr("terminal.menu.detectingAgents") : agentClis.length === 0 ? tr("terminal.menu.noAgentsInPath") : tr("terminal.menu.noMatchAgents")}
									</div>
								) : (
									filteredAgents.map((item) => (
										<div key={item.id} className="terminal-cmd-item">
											<button
												type="button"
												className="terminal-cmd-item-main"
												onClick={() => runCommand({ name: item.name, command: item.command, source: "agent-cli" } as CommandItem)}
												title={tr("terminal.menu.agentRunTitle", { command: item.command, path: item.resolvedPath })}
											>
												<span className="terminal-cmd-name">{item.name}</span>
												<span className="terminal-cmd-line code">{item.command}</span>
											</button>
											<button
												type="button"
												className="icon-btn sm"
												title={tr("terminal.menu.editLaunchArgs")}
												onClick={() => {
													setActionError(null);
													setAgentArgsEditor({ bin: item.bin, name: item.name, args: item.args, defaultArgs: item.defaultArgs, resolvedPath: item.resolvedPath });
												}}
											>
												<Icon name="edit" size={11} />
											</button>
										</div>
									))
								)}

								<div className="terminal-cmd-section-head">
									<span>{tr("terminal.menu.projectCommands")}{detectedCommands.length > 0 ? ` (${detectedCommands.length})` : ""}</span>
									{loadingCmds && <span className="terminal-cmd-hint">{tr("terminal.menu.loading")}</span>}
								</div>
								{filteredDetected.length === 0 ? (
									<div className="terminal-cmd-empty">
										{detectedCommands.length === 0
											? tr("terminal.menu.noDetectedCommands")
											: tr("terminal.menu.noMatchProject")}
									</div>
								) : (
									filteredDetected.map((item) => (
										<div key={`det-${item.command}`} className="terminal-cmd-item">
											<button
												type="button"
												className="terminal-cmd-item-main"
												onClick={() => runCommand(item)}
												title={tr("terminal.menu.runCommand", { command: item.command })}
											>
												<span className="terminal-cmd-name">{item.name}</span>
												<span className="terminal-cmd-line code">{item.command}</span>
											</button>
											{item.source && <span className="terminal-cmd-source">{item.source}</span>}
										</div>
									))
								)}
							</div>
							
							</div>,
							document.body,
						)}
				</div>
				{filteredTabs.length > 0 && (
					<span className="terminal-ctx" title={tr("terminal.ctx.perTabTip")}>
						{tr("terminal.ctx.sessionCount", { count: filteredTabs.length })}
					</span>
				)}
			</div>
			<div className="terminal-body">
				{!activeTab && (
					<div className="terminal-welcome">
						<div>{workspaceId || targetWorkspaceId ? tr("terminal.welcome.hint") : tr("terminal.empty.selectProject")}</div>
						<div className="terminal-welcome-actions">
							<button type="button" className="btn sm primary" disabled={!newTargetWorkspace()} onClick={addShellTab}>
								{tr("terminal.welcome.newTerminal")}
							</button>
							<button
								type="button"
								className="btn sm"
								onClick={() => {
									setMenuOpen(true);
									setFilter("");
								}}
							>
								{tr("terminal.welcome.browseCommands")}
							</button>
						</div>
						{detectedCommands.length > 0 && (
							<div className="terminal-quick-cmds">
								{detectedCommands.slice(0, 8).map((c) => (
									<button key={c.command} type="button" className="terminal-quick-chip" onClick={() => runCommand(c)}>
										{c.name}
									</button>
								))}
							</div>
						)}
					</div>
				)}
				{activeTab && (
					<TerminalSessionView
						terminalId={activeTab.id}
						theme={theme}
						visible={visible}
					/>
				)}
			</div>
			{editor && (
				<Modal
					narrow
					title={editor.index === null ? tr("terminal.editor.newTitle") : tr("terminal.editor.editTitle")}
					onClose={() => setEditor(null)}
					footer={
						<>
							<button type="button" className="btn" onClick={() => setEditor(null)}>
								{tr("terminal.common.cancel")}
							</button>
							<button type="button" className="btn primary" disabled={savingEditor} onClick={() => void saveEditor()}>
								{savingEditor ? tr("terminal.common.saving") : tr("terminal.common.save")}
							</button>
						</>
					}
				>
					<div className="terminal-cmd-form">
						{actionError && <div className="terminal-cmd-error">{actionError}</div>}
						<div className="field">
							<label>{tr("terminal.editor.nameLabel")}</label>
							<input
								className="input"
								value={editor.name}
								onChange={(e) => setEditor({ ...editor, name: e.target.value })}
								placeholder={tr("terminal.editor.namePlaceholder")}
								autoFocus
							/>
						</div>
						<div className="field">
							<label>{tr("terminal.editor.commandLabel")}</label>
							<textarea
								className="input code"
								rows={3}
								value={editor.command}
								onChange={(e) => setEditor({ ...editor, command: e.target.value })}
								placeholder={tr("terminal.editor.commandPlaceholder")}
							/>
							<div className="terminal-cmd-tip">{tr("terminal.editor.pwdTip", { placeholder: "${pwd}" })}</div>
						</div>
						<div className="field">
							<label>{tr("terminal.editor.cwdLabel")}</label>
							<input
								className="input code"
								value={editor.cwd}
								onChange={(e) => setEditor({ ...editor, cwd: e.target.value })}
								placeholder={tr("terminal.editor.cwdPlaceholder")}
							/>
						</div>
					</div>
				</Modal>
			)}
			{agentArgsEditor && (
				<Modal
					narrow
					title={tr("terminal.agentArgs.title", { name: agentArgsEditor.name })}
					onClose={() => setAgentArgsEditor(null)}
					footer={
						<>
							<button type="button" className="btn" onClick={() => setAgentArgsEditor(null)}>
								{tr("terminal.common.cancel")}
							</button>
							<button type="button" className="btn primary" disabled={savingAgentArgs} onClick={() => void saveAgentArgs()}>
								{savingAgentArgs ? tr("terminal.common.saving") : tr("terminal.common.save")}
							</button>
						</>
					}
				>
					<div className="terminal-cmd-form">
						{actionError && <div className="terminal-cmd-error">{actionError}</div>}
						<div className="field">
							<label>{tr("terminal.agentArgs.binLabel")}</label>
							<input className="input code" value={agentArgsEditor.bin} readOnly />
							<div className="terminal-cmd-tip">{tr("terminal.agentArgs.pathLabel", { path: agentArgsEditor.resolvedPath })}</div>
						</div>
						<div className="field">
							<label>{tr("terminal.agentArgs.argsLabel")}</label>
							<input
								className="input code"
								value={agentArgsEditor.args}
								onChange={(e) => setAgentArgsEditor({ ...agentArgsEditor, args: e.target.value })}
								placeholder={tr("terminal.agentArgs.argsPlaceholder")}
								autoFocus
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										void saveAgentArgs();
									}
								}}
							/>
							<div className="terminal-cmd-tip">
								{tr("terminal.agentArgs.preview", { command: [agentArgsEditor.bin, agentArgsEditor.args.trim()].filter(Boolean).join(" ") })}
							</div>
						</div>
						{agentArgsEditor.args !== agentArgsEditor.defaultArgs && (
							<button
								type="button"
								className="terminal-cmd-mini-btn"
								onClick={() => setAgentArgsEditor({ ...agentArgsEditor, args: agentArgsEditor.defaultArgs })}
							>
								{tr("terminal.agentArgs.resetDefault")}
							</button>
						)}
					</div>
				</Modal>
			)}
			{restartModalOpen && (confirmRestart || restartStatus) && (
				<Modal
					narrow
					title={confirmRestart ? tr("terminal.restart.globalService") : tr("terminal.restart.modalTitleStatus")}
					onClose={() => {
						// Allow dismissing once build failed or service already restarted.
						if (restartStatus?.phase === "building") return;
						setRestartModalOpen(false);
						setConfirmRestart(false);
					}}
					footer={
						confirmRestart ? (
							<>
								<button type="button" className="btn" onClick={() => { setConfirmRestart(false); setRestartModalOpen(false); }}>
									{tr("terminal.common.cancel")}
								</button>
								<button type="button" className="btn primary" onClick={() => void startRestart()}>
									{seaMode ? tr("terminal.restart.restartNow") : tr("terminal.restart.buildAndRestart")}
								</button>
							</>
						) : (
							<>
								{restartStatus?.phase === "error" && (
									<button type="button" className="btn" onClick={() => void startRestart()}>
										{tr("terminal.restart.retryBuildAndRestart")}
									</button>
								)}
								<button
									type="button"
									className="btn"
									disabled={restartStatus?.phase === "building"}
									onClick={() => {
										if (restartStatus?.phase === "restarted") window.location.reload();
										setRestartModalOpen(false);
									}}
								>
									{restartStatus?.phase === "restarted" ? tr("terminal.restart.reloadNow") : tr("terminal.common.close")}
								</button>
							</>
						)
					}
				>
					<div className="terminal-cmd-form">
						{confirmRestart && !restartStatus && (
							<div style={{ fontSize: 12.5, color: "var(--text-dim)", lineHeight: 1.7 }}>
								{seaMode ? (
									<RichMessage id="terminal.restart.confirmSea" tags={{ b: (chunks) => <b>{chunks}</b> }} />
								) : (
									<RichMessage id="terminal.restart.confirmBuild" tags={{ b: (chunks) => <b>{chunks}</b> }} />
								)}
							</div>
						)}
						{!confirmRestart && restartStatus && (
							<>
								<div className="terminal-restart-status">
									{restartStatus.phase === "building" && (
										<span>{tr("terminal.restart.buildingNow", { step: restartStatus.step })}</span>
									)}
									{restartStatus.phase === "restarting" && (
										<span>{restartStatus.sea ? tr("terminal.restart.restartingSea") : tr("terminal.restart.restartingBuild")}</span>
									)}
									{restartStatus.phase === "restarted" && (
										<span>
											{newServerPid ? tr("terminal.restart.restartedPid", { pid: newServerPid }) : tr("terminal.restart.restartedNoPid")}
										</span>
									)}
									{restartStatus.phase === "error" && (
										<span className="terminal-cmd-error">{tr("terminal.restart.cancelledError", { error: restartStatus.error ?? "" })}</span>
									)}
								</div>
								{restartStatus.output && (
									<pre className="terminal-restart-log">{restartStatus.output.slice(-6000)}</pre>
								)}
							</>
						)}
					</div>
				</Modal>
			)}
		</div>
	);
}

export function TerminalPanel(props: Props) {
	const mode = useSyncExternalStore(terminalRuntime.subscribeDock, terminalRuntime.getDockMode);
	// While the standalone workbench is visible, IT owns the xterm DOM host; sidebar shows a live-status card.
	// Closing the workbench returns the DOM host right back here with zero process interruption.
	if (mode !== "closed") {
		return (
			<div className="terminal-dock terminal-dock-detached" style={{ display: props.visible ? undefined : "none" }}>
				<div className="terminal-detached-card">
					<Icon name="terminal" size={22} />
					<p className="terminal-detached-msg"><DetachedMsg /></p>
					<div className="terminal-welcome-actions">
						<button type="button" className="btn sm primary" onClick={() => terminalRuntime.setDockMode("closed")}>
							<DetachedLabel />
						</button>
						<button type="button" className="btn sm" onClick={() => terminalRuntime.setDockMode("floating")}>
							<DetachedFloatLabel />
						</button>
					</div>
				</div>
			</div>
		);
	}
	return <TerminalSurface {...props} />;
}

function DetachedMsg() {
	const { t } = useI18n();
	return <>{t("terminal.workbench.detachedMsg")}</>;
}
function DetachedLabel() {
	const { t } = useI18n();
	return <>{t("terminal.workbench.dockBack")}</>;
}
function DetachedFloatLabel() {
	const { t } = useI18n();
	return <>{t("terminal.workbench.showFloating")}</>;
}

const WORKBENCH_POS_KEY = "moor.terminalWorkbench.pos";

export function TerminalWorkbench({
	theme,
	workspaces,
	currentWorkspaceId,
}: {
	theme: string;
	workspaces: Workspace[];
	currentWorkspaceId?: string;
}) {
	const { t } = useI18n();
	const mode = useSyncExternalStore(terminalRuntime.subscribeDock, terminalRuntime.getDockMode);
	const store = useTerminalStore();
	const [pos, setPos] = useState<{ x: number; y: number; w: number; h: number }>(() => {
		try {
			const raw = JSON.parse(localStorage.getItem(WORKBENCH_POS_KEY) || "null") as { x: number; y: number; w: number; h: number } | null;
			if (raw && typeof raw.w === "number") return raw;
		} catch {}
		return { x: Math.max(24, window.innerWidth - 940), y: Math.max(48, window.innerHeight - 540), w: 880, h: 500 };
	});
	const dragRef = useRef<{ startX: number; startY: number; origX: number; origY: number } | null>(null);
	const resizeRef = useRef<{ startX: number; startY: number; origW: number; origH: number } | null>(null);

	useEffect(() => {
		terminalRuntime.start();
	}, []);

	useEffect(() => {
		try {
			localStorage.setItem(WORKBENCH_POS_KEY, JSON.stringify(pos));
		} catch {}
	}, [pos]);

	useEffect(() => {
		if (mode === "closed") return;
		const move = (e: MouseEvent) => {
			if (dragRef.current) {
				const d = dragRef.current;
				setPos((p) => ({ ...p, x: Math.min(window.innerWidth - 120, Math.max(-p.w + 160, d.origX + e.clientX - d.startX)), y: Math.min(window.innerHeight - 40, Math.max(0, d.origY + e.clientY - d.startY)) }));
			} else if (resizeRef.current) {
				const r = resizeRef.current;
				setPos((p) => ({ ...p, w: Math.min(window.innerWidth - 16, Math.max(420, r.origW + e.clientX - r.startX)), h: Math.min(window.innerHeight - 16, Math.max(240, r.origH + e.clientY - r.startY)) }));
			}
		};
		const up = () => {
			dragRef.current = null;
			resizeRef.current = null;
			document.body.style.userSelect = "";
		};
		window.addEventListener("mousemove", move);
		window.addEventListener("mouseup", up);
		return () => {
			window.removeEventListener("mousemove", move);
			window.removeEventListener("mouseup", up);
		};
	}, [mode]);


	if (mode === "closed") return null;



	// Floating collapsed pill: render via a tiny helper component below instead.
	return createPortal(
		<div
			className={`terminal-workbench terminal-workbench-${mode}`}
			style={
				mode === "maximized"
					? undefined
					: {
							left: Math.min(window.innerWidth - 200, pos.x),
							top: Math.min(window.innerHeight - 60, pos.y),
							width: Math.min(window.innerWidth - 16, pos.w),
							height: Math.min(window.innerHeight - 16, pos.h),
						}
			}
		>
			<div
				className="terminal-workbench-bar"
				onMouseDown={(e) => {
					if (mode !== "floating") return;
					if ((e.target as HTMLElement).closest("button")) return;
					dragRef.current = { startX: e.clientX, startY: e.clientY, origX: pos.x, origY: pos.y };
					document.body.style.userSelect = "none";
				}}
			>
				<Icon name="terminal" size={14} />
				<strong>{t("terminal.workbench.title")}</strong>
				<span className="terminal-workbench-sub">{t("terminal.workbench.subtitle", { count: store.terminals.length })}</span>
				<span className="spacer" />
				{mode === "floating" ? (
					<button type="button" className="icon-btn sm" title={t("terminal.workbench.maximize")} onClick={() => terminalRuntime.setDockMode("maximized")}>
						<Icon name="maximize" size={13} />
					</button>
				) : (
					<button type="button" className="icon-btn sm" title={t("terminal.workbench.restore")} onClick={() => terminalRuntime.setDockMode("floating")}>
						<Icon name="minimize" size={13} />
					</button>
				)}
				<button type="button" className="icon-btn sm" title={t("terminal.workbench.dockBack")} onClick={() => terminalRuntime.setDockMode("closed")}>
					<Icon name="x" size={14} />
				</button>
			</div>
			<div className="terminal-workbench-body">
				<TerminalSurface workspace={currentWorkspaceId ? { id: currentWorkspaceId } : undefined} workspaces={workspaces} theme={theme} visible standalone />
			</div>
			{mode === "floating" && (
				<div
					className="terminal-workbench-resize"
					onMouseDown={(e) => {
						e.preventDefault();
						e.stopPropagation();
						resizeRef.current = { startX: e.clientX, startY: e.clientY, origW: pos.w, origH: pos.h };
						document.body.style.userSelect = "none";
					}}
				/>
			)}
		</div>,
		document.body,
	);
}
