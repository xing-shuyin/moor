import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import type { TerminalServerMessage, TerminalSessionInfo } from "@app/protocol";
import { socket } from "../../ws";
import { t } from "../../i18n";

export interface LocalTerminalMeta {
	id: string;
	title: string;
	workspaceId: string;
	cwd?: string;
	command?: string;
	commandKey?: string;
	/** Bumped on explicit rerun so a new server PTY is spawned. */
	runSeq: number;
	interruptSeq: number;
	exited: boolean;
	exitCode?: number;
	createdAt: number;
}

export interface TerminalStoreSnapshot {
	terminals: LocalTerminalMeta[];
	activeId: string | null;
}

type Listener = () => void;

const STORAGE_KEY = "moor.terminals.v2";
const WORKBENCH_KEY = "moor.terminalWorkbench.mode";

function readStorage<T>(key: string, fallback: T): T {
	try {
		const raw = localStorage.getItem(key);
		if (!raw) return fallback;
		return JSON.parse(raw) as T;
	} catch {
		return fallback;
	}
}

function writeStorage(key: string, value: unknown): void {
	try {
		localStorage.setItem(key, JSON.stringify(value));
	} catch {}
}

interface LiveEntry {
	term: Terminal;
	/** Dedicated root wrapper owned by this session; moved between hosts, never disposed until close. */
	wrapper: HTMLDivElement;
	fit: FitAddon;
	search: SearchAddon;
	webgl: WebglAddon | null;
	host: HTMLElement | null;
	resizeObserver: ResizeObserver | null;
	/** True after server confirmed session exists & replay flushed. */
	ready: boolean;
	/** True when we must send terminal_open rather than terminal_attach on socket connect. */
	disposables: Array<{ dispose(): void }>;
}

/**
 * Module-level singleton owning every xterm instance and server PTY binding.
 * React components only borrow DOM hosts (`mountHost`); unmounting or switching
 * projects/tabs never disposes xterm nor kills the PTY.
 */
class TerminalRuntime {
	private entries = new Map<string, LiveEntry>();
	private meta = new Map<string, LocalTerminalMeta>();
	private order: string[] = [];
	private activeId: string | null = null;
	private snapshot: TerminalStoreSnapshot = { terminals: [], activeId: null };
	private listeners = new Set<Listener>();
	private started = false;
	private connected = false;
	private sessionInfos = new Map<string, TerminalSessionInfo>();
	private shellCounter = 0;
	/** View state shared across sidebar + floating workbench. */
	dockMode: "closed" | "floating" | "maximized" = readStorage<string>(WORKBENCH_KEY, "closed") === "maximized" ? "maximized" : readStorage<string>(WORKBENCH_KEY, "closed") === "floating" ? "floating" : "closed";

	constructor() {
		const persisted = readStorage<{ order?: string[]; activeId?: string | null; terminals?: LocalTerminalMeta[] } | null>(STORAGE_KEY, null);
		if (persisted?.terminals && Array.isArray(persisted.terminals)) {
			for (const m of persisted.terminals) {
				if (m && typeof m.id === "string") {
					this.meta.set(m.id, { ...m, exited: Boolean(m.exited) });
					this.order.push(m.id);
				}
			}
			if (persisted.order) {
				const valid = persisted.order.filter((id) => this.meta.has(id));
				for (const id of this.order) if (!valid.includes(id)) valid.push(id);
				this.order = valid;
			}
			this.activeId = persisted.activeId && this.meta.has(persisted.activeId) ? persisted.activeId : (this.order[0] ?? null);
		}
		this.recomputeSnapshot();
	}

	start(): void {
		if (this.started) return;
		this.started = true;
		socket.onTerminal((msg) => this.onServerMessage(msg));
		socket.onStatus((connected) => {
			const was = this.connected;
			this.connected = connected;
			if (connected && !was) this.onSocketConnected();
		});
		socket.start();
	}

	subscribe = (fn: Listener): (() => void) => {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	};

	getSnapshot = (): TerminalStoreSnapshot => this.snapshot;

	getDockMode = (): "closed" | "floating" | "maximized" => this.dockMode;

	subscribeDock = (fn: Listener): (() => void) => this.subscribe(fn);

	setDockMode = (mode: "closed" | "floating" | "maximized"): void => {
		this.dockMode = mode;
		writeStorage(WORKBENCH_KEY, mode);
		if (mode !== "closed" && !this.activeId && this.order.length > 0) this.activeId = this.order[0]!;
		this.emit();
	};

	private emit(): void {
		this.recomputeSnapshot();
		for (const fn of [...this.listeners]) fn();
	}

	private recomputeSnapshot(): void {
		this.snapshot = {
			terminals: this.order.map((id) => this.meta.get(id)!).filter(Boolean),
			activeId: this.activeId,
		};
		writeStorage(STORAGE_KEY, { order: this.order, activeId: this.activeId, terminals: this.snapshot.terminals });
	}

	setActive(id: string): void {
		if (!this.meta.has(id)) return;
		this.activeId = id;
		this.emit();
	}

	getActive(): string | null {
		return this.activeId;
	}

	private defaultShellTitle(): string {
		this.shellCounter += 1;
		return t("terminal.tab.defaultTitle", { index: this.shellCounter });
	}

	addShell(workspaceId: string, cwd?: string): string {
		this.start();
		const id = `shell-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
		const m: LocalTerminalMeta = {
			id,
			title: this.defaultShellTitle(),
			workspaceId,
			...(cwd ? { cwd } : {}),
			runSeq: 0,
			interruptSeq: 0,
			exited: false,
			createdAt: Date.now(),
		};
		this.meta.set(id, m);
		this.order.push(id);
		this.activeId = id;
		this.ensureEntry(m);
		this.emit();
		return id;
	}

	runCommand(workspaceId: string, item: { name: string; command: string; cwd?: string }): string {
		this.start();
		const commandKey = `${item.cwd ?? ""}::${item.command}`;
		const existing = this.snapshot.terminals.find((x) => x.commandKey === commandKey && x.workspaceId === workspaceId);
		if (existing) {
			this.rerun(existing.id);
			return existing.id;
		}
		const id = `cmd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
		const m: LocalTerminalMeta = {
			id,
			title: item.name.length > 22 ? `${item.name.slice(0, 21)}…` : item.name,
			workspaceId,
			...(item.cwd ? { cwd: item.cwd } : {}),
			command: item.command,
			commandKey,
			runSeq: 0,
			interruptSeq: 0,
			exited: false,
			createdAt: Date.now(),
		};
		this.meta.set(id, m);
		this.order.push(id);
		this.activeId = id;
		this.ensureEntry(m);
		this.emit();
		return id;
	}

	interrupt(id: string): void {
		sendRaw({ type: "terminal_input", terminalId: id, data: "\x03" });
	}

	rerun(id: string): void {
		const m = this.meta.get(id);
		if (!m) return;
		// Explicit rerun replaces only this terminal's server process.
		sendRaw({ type: "terminal_close", terminalId: id });
		this.disposeEntry(id);
		const next: LocalTerminalMeta = { ...m, runSeq: m.runSeq + 1, exited: false, exitCode: undefined };
		this.meta.set(id, next);
		this.ensureEntry(next);
		this.emit();
	}

	/** Explicitly terminate the server PTY and remove the tab. */
	close(id: string): void {
		const wasActive = this.activeId === id;
		sendRaw({ type: "terminal_close", terminalId: id });
		this.disposeEntry(id);
		this.meta.delete(id);
		this.order = this.order.filter((x) => x !== id);
		if (wasActive) this.activeId = this.order[this.order.length - 1] ?? null;
		this.emit();
	}

	/** Focus/search helper for UI toolbar. */
	find(id: string, query: string): boolean {
		const entry = this.entries.get(id);
		if (!entry || !query) return false;
		return entry.search.findNext(query, { incremental: false });
	}

	/**
	 * Attach the session's xterm DOM into `host` and keep it fitted while attached.
	 * Moving between sidebar & workbench calls mountHost again with a new host —
	 * the Terminal instance and PTY stay completely untouched.
	 */
	mountHost(id: string, host: HTMLElement, theme: string, fontSize = 12): () => void {
		this.start();
		const m = this.meta.get(id);
		if (!m) return () => {};
		const entry = this.ensureEntry(m);
		// Move terminal element into the new host (xterm supports reparenting its root element).
		if (!entry.term.element) {
			entry.term.open(entry.wrapper);
		}
		// Only one session's xterm DOM lives inside a given host at a time.
		if (entry.wrapper.parentElement !== host) {
			host.querySelectorAll(":scope > .terminal-xterm-mount").forEach((node) => {
				if (node !== entry.wrapper) (node as HTMLElement).style.display = "none";
			});
			host.appendChild(entry.wrapper);
		}
		entry.wrapper.style.display = "flex";
		this.applyTheme(entry.term, theme);
		entry.term.options.fontSize = fontSize;
		entry.host = host;
		const doFit = () => {
			try {
				if (!host.isConnected || host.clientWidth === 0 || host.clientHeight === 0) return;
				entry.fit.fit();
				sendRaw({ type: "terminal_resize", terminalId: id, cols: entry.term.cols, rows: entry.term.rows });
			} catch {}
		};
		const raf = requestAnimationFrame(() => {
			doFit();
			if (this.activeId === id) entry.term.focus();
		});
		entry.resizeObserver?.disconnect();
		const ro = new ResizeObserver(() => doFit());
		ro.observe(host);
		entry.resizeObserver = ro;
		return () => {
			cancelAnimationFrame(raf);
			ro.disconnect();
			if (entry.resizeObserver === ro) entry.resizeObserver = null;
			if (entry.host === host) entry.host = null;
			if (entry.wrapper.parentElement === host) host.removeChild(entry.wrapper);
		};
	}

	updateTheme(theme: string): void {
		for (const entry of this.entries.values()) this.applyTheme(entry.term, theme);
	}

	private applyTheme(term: Terminal, theme: string): void {
		// Look up CSS var value from the document body / terminal surface.
		const bg = getComputedStyle(document.body).getPropertyValue("--term-bg").trim() || (theme === "light" ? "#ffffff" : "#15171c");
		term.options.theme = theme === "light"
			? { background: bg, foreground: "#1f2328", cursor: "#1f2328", selectionBackground: "rgba(0,0,0,0.15)" }
			: { background: bg, foreground: "#d4d4d4", cursor: "#d4d4d4", selectionBackground: "rgba(255,255,255,0.18)" };
	}

	private ensureEntry(m: LocalTerminalMeta, autoSpawn = true): LiveEntry {
		const existing = this.entries.get(m.id);
		if (existing) return existing;
		const term = new Terminal({
			cursorBlink: true,
			fontSize: 12,
			scrollback: 10000,
			convertEol: false,
			allowProposedApi: true,
			fontFamily: 'ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace',
		});
		const fit = new FitAddon();
		const search = new SearchAddon();
		term.loadAddon(fit);
		term.loadAddon(search);
		term.loadAddon(new WebLinksAddon());
		let webgl: WebglAddon | null = null;
		try {
			webgl = new WebglAddon();
			term.loadAddon(webgl);
			webgl.onContextLoss(() => {
				webgl?.dispose();
			});
		} catch {
			webgl = null;
		}
		const disposables: Array<{ dispose(): void }> = [];
		const wrapper = document.createElement("div");
		wrapper.className = "terminal-xterm-mount";
		const entry: LiveEntry = {
			term,
			wrapper,
			fit,
			search,
			webgl,
			host: null,
			resizeObserver: null,
			ready: false,
			disposables,
		};
		const sub = term.onData((data) => {
			if (!this.connected) return;
			// Always allow input; PTY buffers before ready anyway and input after ready goes live.
			sendRaw({ type: "terminal_input", terminalId: m.id, data });
		});
		disposables.push(sub);
		this.entries.set(m.id, entry);
		if (this.connected && autoSpawn) this.spawnFresh(m, entry);
		return entry;
	}

	private spawnFresh(m: LocalTerminalMeta, entry: LiveEntry): void {
		const cols = Math.max(20, entry.term.cols || 80);
		const rows = Math.max(5, entry.term.rows || 24);
		sendRaw({
			type: "terminal_open",
			terminalId: m.id,
			workspaceId: m.workspaceId,
			cols,
			rows,
			...(m.cwd ? { cwd: m.cwd } : {}),
			...(m.command ? { command: m.command } : {}),
			title: m.title,
		});
	}

	private onSocketConnected(): void {
		// Sync authoritative server session list on every socket (re)connect.
		sendRaw({ type: "terminal_list" });
	}

	private onServerMessage(msg: TerminalServerMessage): void {
		if (msg.type === "sessions") {
			this.sessionInfos.clear();
			for (const s of msg.sessions) this.sessionInfos.set(s.terminalId, s);
			let changed = false;
			for (const m of this.meta.values()) {
				const info = this.sessionInfos.get(m.id);
				const entry = this.entries.get(m.id) ?? (!m.exited ? this.ensureEntry(m, false) : undefined);
				if (info) {
					// Server has this session: attach to it, never spawn over it.
					const wasExited = m.exited;
					m.exited = !info.running;
					if (info.exitCode !== undefined) m.exitCode = info.exitCode;
					if (wasExited !== m.exited) changed = true;
					if (entry && !entry.ready) {
						sendRaw({ type: "terminal_attach", terminalId: m.id, cols: Math.max(20, entry.term.cols), rows: Math.max(5, entry.term.rows) });
					}
				} else if (entry) {
					if (m.exited) continue; // Exited session already purged from server buffer; keep local tab.
					if (!entry.ready) {
						// Session missing on server: spawn it (brand-new tab or respawn after server restart).
						this.spawnFresh(m, entry);
					}
				}
			}
			if (changed) this.emit();
			return;
		}
		if (msg.type === "session") {
			const info = msg.session;
			const m = this.meta.get(info.terminalId);
			if (!m) {
				// Session created elsewhere (another browser tab): surface it as a tab so terminals follow the server.
				this.meta.set(info.terminalId, {
					id: info.terminalId,
					title: info.title || this.defaultShellTitle(),
					workspaceId: info.workspaceId,
					...(info.cwd ? { cwd: info.cwd } : {}),
					...(info.command ? { command: info.command } : {}),
					runSeq: 0,
					interruptSeq: 0,
					exited: !info.running,
					...(info.exitCode !== undefined ? { exitCode: info.exitCode } : {}),
					createdAt: info.createdAt,
				});
				this.order.push(info.terminalId);
				this.emit();
				return;
			}
			if (msg.event === "closed") {
				this.disposeEntry(m.id);
				this.meta.delete(m.id);
				this.order = this.order.filter((x) => x !== m.id);
				if (this.activeId === m.id) this.activeId = this.order[this.order.length - 1] ?? null;
				this.emit();
				return;
			}
			m.exited = !info.running;
			if (info.exitCode !== undefined) m.exitCode = info.exitCode;
			this.emit();
			return;
		}

		const entry = this.entries.get(msg.terminalId);
		if (!entry) return;
		const m = this.meta.get(msg.terminalId);
		switch (msg.type) {
			case "replay":
				// Fresh attach snapshot: clear stale screen first so replay + live stream is exact.
				entry.term.reset();
				if (msg.data) entry.term.write(msg.data);
				break;
			case "ready":
				entry.ready = true;
				if (m && m.exited) {
					// If server says ready after we marked exited (race), revive flag; exit msg will follow if still exited.
					m.exited = false;
					this.emit();
				}
				break;
			case "data":
				entry.term.write(msg.data);
				break;
			case "exit":
				entry.ready = false;
				if (m) {
					m.exited = true;
					m.exitCode = msg.exitCode ?? 0;
					this.emit();
				}
				break;
			case "error":
				entry.ready = false;
				entry.term.write(`\r\n\x1b[31m${t("terminal.pane.errorPrefix", { message: msg.message || t("terminal.common.unknownError") })}\x1b[0m\r\n`);
				break;
		}
	}

	private disposeEntry(id: string): void {
		const entry = this.entries.get(id);
		if (!entry) return;
		this.entries.delete(id);
		entry.resizeObserver?.disconnect();
		for (const d of entry.disposables) {
			try {
				d.dispose();
			} catch {}
		}
		try {
			entry.webgl?.dispose();
		} catch {}
		try {
			entry.term.dispose();
		} catch {}
	}
}

function sendRaw(payload: unknown): void {
	socket.sendRaw(payload);
}

export const terminalRuntime = new TerminalRuntime();
