import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import type { TerminalServerMessage } from "@app/protocol";
import { api, errorText } from "../../api";
import { socket } from "../../ws";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";

interface Props {
	workspace: { id: string } | undefined;
	visible: boolean;
	theme: string;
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

function readTermBackground(el: HTMLElement | null): string {
	if (el) {
		const bgColor = getComputedStyle(el).backgroundColor;
		if (bgColor && bgColor !== "rgba(0, 0, 0, 0)" && bgColor !== "transparent") return bgColor;
	}
	return "#15171c";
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

interface TabItem {
	id: string;
	title: string;
	command?: string;
	cwd?: string;
	commandKey?: string;
	/** Bumped to re-spawn the xterm session (restart after exit). */
	runSeq: number;
	/** Bumped to send SIGINT to the running session without respawning. */
	interruptSeq: number;
	exited: boolean;
}

function sendRaw(payload: unknown): void {
	socket.sendRaw(payload);
}

function TerminalPane({
	workspaceId,
	theme,
	active,
	visible,
	tab,
	onExit,
}: {
	workspaceId: string;
	theme: string;
	active: boolean;
	visible: boolean;
	tab: TabItem;
	onExit: () => void;
}) {
	const hostRef = useRef<HTMLDivElement | null>(null);
	const termRef = useRef<Terminal | null>(null);
	const fitRef = useRef<FitAddon | null>(null);
	const readyRef = useRef(false);
	const idRef = useRef<string | null>(null);
	const onExitRef = useRef(onExit);
	onExitRef.current = onExit;

	useEffect(() => {
		const el = hostRef.current;
		if (!el) return;
		const terminalId = `web-${Math.random().toString(36).slice(2, 10)}-${tab.runSeq}`;
		idRef.current = terminalId;
		readyRef.current = false;
		const early: string[] = [];

		const term = new Terminal({
			cursorBlink: true,
			fontSize: 12,
			convertEol: true,
			fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
			theme: theme === "light"
				? { background: readTermBackground(el), foreground: "#1f2328", cursor: "#1f2328" }
				: { background: readTermBackground(el), foreground: "#d4d4d4", cursor: "#d4d4d4" },
		});
		const fit = new FitAddon();
		term.loadAddon(fit);
		term.open(el);
		termRef.current = term;
		fitRef.current = fit;
		try {
			fit.fit();
		} catch {}

		const off = socket.onTerminal((msg: TerminalServerMessage) => {
			if (msg.terminalId !== terminalId) return;
			if (msg.type === "ready") {
				readyRef.current = true;
				if (early.length > 0) {
					const pending = early.splice(0).join("");
					sendRaw({ type: "terminal_input", terminalId, data: pending });
				}
			} else if (msg.type === "data" && msg.data) {
				term.write(msg.data);
			} else if (msg.type === "exit") {
				term.write(`\r\n\x1b[90m[进程已退出: ${msg.exitCode ?? 0}]\x1b[0m\r\n`);
				readyRef.current = false;
				onExitRef.current();
			} else if (msg.type === "error") {
				term.write(`\r\n\x1b[31m[错误] ${msg.message ?? "未知错误"}\x1b[0m\r\n`);
			}
		});

		sendRaw({
			type: "terminal_open",
			terminalId,
			workspaceId,
			cols: term.cols,
			rows: term.rows,
			...(tab.cwd ? { cwd: tab.cwd } : {}),
			...(tab.command ? { command: tab.command } : {}),
		});

		const disposable = term.onData((data) => {
			if (readyRef.current) sendRaw({ type: "terminal_input", terminalId, data });
			else if (early.length < 200) early.push(data);
		});
		const ro = new ResizeObserver(() => {
			try {
				fit.fit();
				sendRaw({ type: "terminal_resize", terminalId, cols: term.cols, rows: term.rows });
			} catch {}
		});
		ro.observe(el);

		return () => {
			ro.disconnect();
			disposable.dispose();
			off();
			sendRaw({ type: "terminal_close", terminalId });
			term.dispose();
			termRef.current = null;
			fitRef.current = null;
			idRef.current = null;
		};
		// theme intentionally omitted: keep running sessions alive across theme switches.
		// eslint-disable-next-line react-hooks/exhaustive-deps
	}, [workspaceId, tab.runSeq]);

	useEffect(() => {
		if (!active || !visible) return;
		const t = window.setTimeout(() => {
			try {
				fitRef.current?.fit();
				const term = termRef.current;
				const id = idRef.current;
				if (term && id) sendRaw({ type: "terminal_resize", terminalId: id, cols: term.cols, rows: term.rows });
				term?.focus();
			} catch {}
		}, 30);
		return () => window.clearTimeout(t);
	}, [active, visible]);

	useEffect(() => {
		const term = termRef.current;
		const el = hostRef.current;
		if (!term || !el) return;
		const bg = readTermBackground(el);
		term.options.theme = {
			...term.options.theme,
			background: bg,
			foreground: theme === "light" ? "#1f2328" : "#d4d4d4",
			cursor: theme === "light" ? "#1f2328" : "#d4d4d4",
		};
	}, [theme]);

	// Send Ctrl+C when the user clicks stop on a command tab.
	const prevInterrupt = useRef(tab.interruptSeq);
	useEffect(() => {
		if (prevInterrupt.current === tab.interruptSeq) return;
		prevInterrupt.current = tab.interruptSeq;
		if (idRef.current) sendRaw({ type: "terminal_input", terminalId: idRef.current, data: "\x03" });
	}, [tab.interruptSeq]);

	return <div className="terminal-pane" ref={hostRef} style={{ display: active ? undefined : "none" }} />;
}

function commandKeyOf(item: CommandItem): string {
	return `${item.cwd ?? ""}::${item.command}`;
}

export function TerminalPanel({ workspace, visible, theme }: Props) {
	const workspaceId = workspace?.id ?? null;
	const [tabs, setTabs] = useState<TabItem[]>([]);
	const [activeId, setActiveId] = useState<string | null>(null);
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

	const syncStripFade = useCallback(() => {
		const el = stripRef.current;
		if (!el) return;
		const left = el.scrollLeft > 1;
		const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
		setStripFade((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
	}, []);

	const loadCommands = useCallback(async () => {
		if (!workspaceId) return;
		setLoadingCmds(true);
		setCmdError(null);
		try {
			const res = await api.get<CommandsResponse>(
				`/api/workspaces/${encodeURIComponent(workspaceId)}/terminal-commands`,
			);
			setCustomCommands(res.custom ?? []);
			setDetectedCommands(res.detected ?? []);
		} catch (err) {
			setCmdError(errorText(err));
		} finally {
			setLoadingCmds(false);
		}
	}, [workspaceId]);

	useEffect(() => {
		setTabs([]);
		setActiveId(null);
		setCustomCommands([]);
		setDetectedCommands([]);
		setMenuOpen(false);
		setActionError(null);
	}, [workspaceId]);

	useEffect(() => {
		if (workspaceId && visible) void loadCommands();
	}, [workspaceId, visible, loadCommands]);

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
		if (menuOpen) void loadAgentClis();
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
		void loadCommands();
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
			// Prefer right-aligning with the button; clamp into the visual viewport on both sides.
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
	}, [menuOpen, loadCommands]);

	// 标签条宽度/标签增删变化时刷新两端淡出遮罩
	useEffect(() => {
		const el = stripRef.current;
		if (!el) return;
		syncStripFade();
		const ro = new ResizeObserver(() => syncStripFade());
		ro.observe(el);
		return () => ro.disconnect();
	}, [syncStripFade]);

	// 标签条放不下时，把纵向滚轮转成横向滚动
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

	// 切换/新增标签时把活动标签滚进可视区域
	useEffect(() => {
		const strip = stripRef.current;
		if (!strip || !activeId) return;
		const el = strip.querySelector<HTMLElement>(`[data-tab-id="${activeId}"]`);
		if (!el) return;
		const sr = strip.getBoundingClientRect();
		const er = el.getBoundingClientRect();
		if (er.left < sr.left) strip.scrollLeft -= sr.left - er.left + 8;
		else if (er.right > sr.right) strip.scrollLeft += er.right - sr.right + 8;
		syncStripFade();
	}, [activeId, tabs, syncStripFade]);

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
						if (st.phase === "restarting") {
							// Give the detached restart script time to end the old process before polling health.
							await new Promise((r) => setTimeout(r, 5000));
						}
					}
				} else {
					const res = await fetch("/api/health", { cache: "no-store" });
					if (res.ok) {
						const health = (await res.json()) as { ok?: boolean; pid?: number };
						if (!cancelled && health.ok && typeof health.pid === "number" && health.pid !== restartStatus.oldPid) {
							setNewServerPid(health.pid);
							setRestartStatus({ ...restartStatus, phase: "restarted", step: "服务已重启完成", finishedAt: Date.now() });
							return;
						}
					}
				}
			} catch {
				// Connection drops are expected while the old server is stopping.
			}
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

	if (!workspaceId) return <div className="empty-hint">选择项目后可用终端</div>;

	const addShellTab = () => {
		const id = `shell-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
		setTabs((prev) => [
			...prev,
			{ id, title: `终端 ${prev.filter((t) => !t.command).length + 1}`, runSeq: 0, interruptSeq: 0, exited: false },
		]);
		setActiveId(id);
	};

	const runCommand = (item: CommandItem) => {
		const commandKey = commandKeyOf(item);
		const existing = tabs.find((t) => t.commandKey === commandKey);
		if (existing) {
			setActiveId(existing.id);
			setTabs((prev) =>
				prev.map((t) => (t.id === existing.id ? { ...t, runSeq: t.runSeq + 1, exited: false } : t)),
			);
			setMenuOpen(false);
			return;
		}
		const id = `cmd-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`;
		const shortTitle = item.name.length > 22 ? `${item.name.slice(0, 21)}…` : item.name;
		setTabs((prev) => [
			...prev,
			{
				id,
				title: shortTitle,
				command: item.command,
				cwd: item.cwd,
				commandKey,
				runSeq: 0,
				interruptSeq: 0,
				exited: false,
			},
		]);
		setActiveId(id);
		setMenuOpen(false);
	};

	const interruptTab = (tab: TabItem) => {
		setTabs((prev) => prev.map((t) => (t.id === tab.id ? { ...t, interruptSeq: t.interruptSeq + 1 } : t)));
	};

	const rerunTab = (tab: TabItem) => {
		setTabs((prev) => prev.map((t) => (t.id === tab.id ? { ...t, runSeq: t.runSeq + 1, exited: false } : t)));
	};

	const closeTab = (id: string) => {
		const rest = tabs.filter((t) => t.id !== id);
		setTabs(rest);
		if (activeId === id) setActiveId(rest[rest.length - 1]?.id ?? null);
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
			setActionError("请填写命令名称和命令内容");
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
				<span className="terminal-title" title="终端">终端</span>
				<div
					className={`terminal-tab-strip${stripFade.left ? " fade-left" : ""}${stripFade.right ? " fade-right" : ""}`}
					ref={stripRef}
					onScroll={syncStripFade}
				>
					{tabs.map((t) => (
						<span key={t.id} data-tab-id={t.id} className={`terminal-tab ${t.id === activeId ? "active" : ""}`}>
							<button
								type="button"
								className="terminal-tab-label"
								title={t.command ? `${t.command}${t.cwd ? `（目录: ${t.cwd}）` : ""}` : t.title}
								onClick={() => setActiveId(t.id)}
							>
								{t.command && <Icon name="zap" size={10} style={{ marginRight: 4, verticalAlign: "-1px" }} />}
								{t.title}
								{t.exited && <span className="terminal-exited-dot">·已退出</span>}
							</button>
							{t.command && !t.exited && (
								<button type="button" className="terminal-tab-action" title="发送 Ctrl+C 中断" onClick={() => interruptTab(t)}>
									<Icon name="stop" size={9} />
								</button>
							)}
							{t.command && t.exited && (
								<button type="button" className="terminal-tab-action" title="重新运行" onClick={() => rerunTab(t)}>
									<Icon name="refresh" size={10} />
								</button>
							)}
							<button type="button" className="terminal-tab-close" title="关闭" onClick={() => closeTab(t.id)}>
								<Icon name="x" size={11} />
							</button>
						</span>
					))}
				</div>
				<button type="button" className="icon-btn sm" data-tip="新建终端" onClick={addShellTab}>
					<Icon name="plus" size={13} />
				</button>
				<div className="terminal-cmd-anchor" ref={menuRef}>
					<button
						type="button"
						className={`terminal-cmd-btn ${menuOpen ? "active" : ""}`}
						onClick={() => setMenuOpen((v) => !v)}
						title="运行自定义或项目命令"
					>
						<Icon name="zap" size={11} />
						<span>命令</span>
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
									placeholder="搜索命令..."
								/>
								<button type="button" className="icon-btn sm" title="刷新命令" onClick={() => { void loadCommands(); void loadAgentClis(); }}>
									<Icon name="refresh" size={12} />
								</button>
							</div>
							{cmdError && <div className="terminal-cmd-error">{cmdError}</div>}
							<div className="terminal-cmd-list">
								{( !q || "重启全局服务 重新编译 最新代码 restart rebuild".includes(q) ) && (
									<div className="terminal-cmd-item terminal-cmd-system">
										<button
											type="button"
											className="terminal-cmd-item-main"
											onClick={() => {
												setMenuOpen(false);
												setConfirmRestart(true);
												setRestartModalOpen(true);
											}}
											title={seaMode ? "重启 Moor 后台服务（安装版不执行编译）" : "先执行 typecheck 与前端构建，编译通过后再重启全局服务"}
										>
											<span className="terminal-cmd-name">重启全局服务</span>
											<span className="terminal-cmd-line">{seaMode ? "重启 Moor 全局服务并刷新页面" : "重新编译最新代码后重启 Moor 全局服务"}</span>
										</button>
										<Icon name="refresh" size={12} />
									</div>
								)}
								<div className="terminal-cmd-section-head">
									<span>自定义命令</span>
									<button
										type="button"
										className="terminal-cmd-mini-btn"
										onClick={() => setEditor({ index: null, name: "", command: "", cwd: "" })}
									>
										<Icon name="plus" size={11} />
										<span>新建</span>
									</button>
								</div>
								{filteredCustom.length === 0 ? (
									<div className="terminal-cmd-empty">
										{customCommands.length === 0 ? "暂无自定义命令，点击下方「新建」添加常用命令" : "无匹配自定义命令"}
									</div>
								) : (
									filteredCustom.map((item) => (
										<div key={`custom-${item.name}`} className="terminal-cmd-item">
											<button
												type="button"
												className="terminal-cmd-item-main"
												onClick={() => runCommand(item)}
												title={`运行 ${item.command}${item.cwd ? `（目录: ${item.cwd}）` : ""}`}
											>
												<span className="terminal-cmd-name">{item.name}</span>
												<span className="terminal-cmd-line code">
													{item.cwd ? `[${item.cwd}] ` : ""}
													{item.command}
												</span>
											</button>
											<button type="button" className="icon-btn sm" title="编辑" onClick={() => openEditEditor(item)}>
												<Icon name="edit" size={11} />
											</button>
											<button
												type="button"
												className="icon-btn sm danger"
												title="删除"
												onClick={() => void deleteCustom(item)}
											>
												<Icon name="trash" size={11} />
											</button>
										</div>
									))
								)}

								<div className="terminal-cmd-section-head">
									<span>本地 Agent CLI{agentClis.length > 0 ? ` (${agentClis.length})` : ""}</span>
									{loadingAgents && <span className="terminal-cmd-hint">检测中…</span>}
								</div>
								{filteredAgents.length === 0 ? (
									<div className="terminal-cmd-empty">
										{loadingAgents ? "正在检测本地已安装的 Agent CLI…" : agentClis.length === 0 ? "未在 PATH 中检测到本地 Agent CLI" : "无匹配 Agent CLI"}
									</div>
								) : (
									filteredAgents.map((item) => (
										<div key={item.id} className="terminal-cmd-item">
											<button
												type="button"
												className="terminal-cmd-item-main"
												onClick={() => runCommand({ name: item.name, command: item.command, source: "agent-cli" } as CommandItem)}
												title={`运行 ${item.command}\n路径: ${item.resolvedPath}`}
											>
												<span className="terminal-cmd-name">{item.name}</span>
												<span className="terminal-cmd-line code">{item.command}</span>
											</button>
											<button
												type="button"
												className="icon-btn sm"
												title="编辑启动参数"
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
									<span>项目命令{detectedCommands.length > 0 ? ` (${detectedCommands.length})` : ""}</span>
									{loadingCmds && <span className="terminal-cmd-hint">加载中…</span>}
								</div>
								{filteredDetected.length === 0 ? (
									<div className="terminal-cmd-empty">
										{detectedCommands.length === 0
											? "未识别到 package.json scripts、Makefile 等项目命令"
											: "无匹配项目命令"}
									</div>
								) : (
									filteredDetected.map((item) => (
										<div key={`det-${item.command}`} className="terminal-cmd-item">
											<button
												type="button"
												className="terminal-cmd-item-main"
												onClick={() => runCommand(item)}
												title={`运行 ${item.command}`}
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
				{tabs.length > 0 && (
					<span className="terminal-ctx" title="每个标签页独立运行">
						{tabs.length} 个会话
					</span>
				)}
			</div>
			<div className="terminal-body">
				{tabs.length === 0 && (
					<div className="terminal-welcome">
						<div>打开一个终端会话，或从上方「命令」菜单运行项目脚本</div>
						<div className="terminal-welcome-actions">
							<button type="button" className="btn sm primary" onClick={addShellTab}>
								新建终端
							</button>
							<button
								type="button"
								className="btn sm"
								onClick={() => {
									setMenuOpen(true);
									setFilter("");
								}}
							>
								浏览命令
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
				{tabs.map((t) => (
					<TerminalPane
						key={`${t.id}-${t.runSeq}`}
						workspaceId={workspaceId}
						theme={theme}
						active={t.id === activeId}
						visible={visible}
						tab={t}
						onExit={() => setTabs((prev) => prev.map((x) => (x.id === t.id ? { ...x, exited: true } : x)))}
					/>
				))}
			</div>
			{editor && (
				<Modal
					narrow
					title={editor.index === null ? "新建自定义命令" : "编辑自定义命令"}
					onClose={() => setEditor(null)}
					footer={
						<>
							<button type="button" className="btn" onClick={() => setEditor(null)}>
								取消
							</button>
							<button type="button" className="btn primary" disabled={savingEditor} onClick={() => void saveEditor()}>
								{savingEditor ? "保存中…" : "保存"}
							</button>
						</>
					}
				>
					<div className="terminal-cmd-form">
						{actionError && <div className="terminal-cmd-error">{actionError}</div>}
						<div className="field">
							<label>名称</label>
							<input
								className="input"
								value={editor.name}
								onChange={(e) => setEditor({ ...editor, name: e.target.value })}
								placeholder="例如：dev"
								autoFocus
							/>
						</div>
						<div className="field">
							<label>命令</label>
							<textarea
								className="input code"
								rows={3}
								value={editor.command}
								onChange={(e) => setEditor({ ...editor, command: e.target.value })}
								placeholder="例如：npm run dev 或 cd apps/web && pnpm dev"
							/>
							<div className="terminal-cmd-tip">支持 ${"${pwd}"} 占位符（运行时的绝对工作目录）</div>
						</div>
						<div className="field">
							<label>工作目录（可选）</label>
							<input
								className="input code"
								value={editor.cwd}
								onChange={(e) => setEditor({ ...editor, cwd: e.target.value })}
								placeholder="留空为项目根目录；也可填相对子目录，如 apps/web"
							/>
						</div>
					</div>
				</Modal>
			)}
			{agentArgsEditor && (
				<Modal
					narrow
					title={`编辑参数 · ${agentArgsEditor.name}`}
					onClose={() => setAgentArgsEditor(null)}
					footer={
						<>
							<button type="button" className="btn" onClick={() => setAgentArgsEditor(null)}>
								取消
							</button>
							<button type="button" className="btn primary" disabled={savingAgentArgs} onClick={() => void saveAgentArgs()}>
								{savingAgentArgs ? "保存中…" : "保存"}
							</button>
						</>
					}
				>
					<div className="terminal-cmd-form">
						{actionError && <div className="terminal-cmd-error">{actionError}</div>}
						<div className="field">
							<label>启动命令</label>
							<input className="input code" value={agentArgsEditor.bin} readOnly />
							<div className="terminal-cmd-tip">路径：{agentArgsEditor.resolvedPath}</div>
						</div>
						<div className="field">
							<label>启动参数（可选）</label>
							<input
								className="input code"
								value={agentArgsEditor.args}
								onChange={(e) => setAgentArgsEditor({ ...agentArgsEditor, args: e.target.value })}
								placeholder="例如：--model opus 或 --dangerously-skip-permissions"
								autoFocus
								onKeyDown={(e) => {
									if (e.key === "Enter") {
										e.preventDefault();
										void saveAgentArgs();
									}
								}}
							/>
							<div className="terminal-cmd-tip">
								运行预览：{[agentArgsEditor.bin, agentArgsEditor.args.trim()].filter(Boolean).join(" ")}
							</div>
						</div>
						{agentArgsEditor.args !== agentArgsEditor.defaultArgs && (
							<button
								type="button"
								className="terminal-cmd-mini-btn"
								onClick={() => setAgentArgsEditor({ ...agentArgsEditor, args: agentArgsEditor.defaultArgs })}
							>
								恢复默认参数
							</button>
						)}
					</div>
				</Modal>
			)}
			{restartModalOpen && (confirmRestart || restartStatus) && (
				<Modal
					narrow
					title={confirmRestart ? "重启全局服务" : "全局服务重启"}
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
									取消
								</button>
								<button type="button" className="btn primary" onClick={() => void startRestart()}>
									{seaMode ? "立即重启" : "编译并重启"}
								</button>
							</>
						) : (
							<>
								{restartStatus?.phase === "error" && (
									<button type="button" className="btn" onClick={() => void startRestart()}>
										重试编译并重启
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
									{restartStatus?.phase === "restarted" ? "立即刷新页面" : "关闭"}
								</button>
							</>
						)
					}
				>
					<div className="terminal-cmd-form">
						{confirmRestart && !restartStatus && (
							<div style={{ fontSize: 12.5, color: "var(--text-dim)", lineHeight: 1.7 }}>
								{seaMode ? (
									<>将重启 Moor 全局服务（安装版使用预编译二进制，<b>不会执行代码编译</b>）。重启期间连接会短暂中断，完成后页面自动刷新。若需升级版本，请先运行安装脚本更新后再重启。</>
								) : (
									<>将先执行类型检查与前端编译（npm run typecheck、npm run build），<b>编译成功后</b>才会重启 MoorServer 全局服务。
									编译期间当前服务保持可用；编译失败则不会重启。重启完成后页面会自动刷新。</>
								)}
							</div>
						)}
						{!confirmRestart && restartStatus && (
							<>
								<div className="terminal-restart-status">
									{restartStatus.phase === "building" && (
										<span>正在编译最新代码…（当前服务未中断）{restartStatus.step}</span>
									)}
									{restartStatus.phase === "restarting" && (
										<span>{restartStatus.sea ? "正在重启 Moor 全局服务，请稍候…" : "编译已通过，正在重启全局服务，请稍候…"}</span>
									)}
									{restartStatus.phase === "restarted" && (
										<span>
											重启成功{newServerPid ? `（新进程 PID: ${newServerPid}）` : ""}，1.8 秒后自动刷新页面…
										</span>
									)}
									{restartStatus.phase === "error" && (
										<span className="terminal-cmd-error">重启已取消：{restartStatus.error}</span>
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
