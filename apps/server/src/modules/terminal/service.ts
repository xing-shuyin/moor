import { existsSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

type PtyModule = typeof import("node-pty");
let cachedPty: PtyModule | null | undefined;

/** Lazily resolve node-pty (external native module; optional in SEA single binaries). */
function loadNodePty(): PtyModule {
	if (cachedPty !== undefined) {
		if (!cachedPty) throw new Error("本地 PTY 不可用：未找到 node-pty（原生模块），可使用 SSH 终端。");
		return cachedPty;
	}
	try {
		const require = createRequire(import.meta.url);
		const candidates = [
			process.env.MOOR_PTY_ROOT,
			process.env.MOOR_RUNTIME_DIR,
			join(dirname(process.execPath), "runtime"),
			join(process.cwd(), "runtime"),
		].filter((p): p is string => Boolean(p));
		for (const dir of candidates) {
			try {
				cachedPty = require(require.resolve("node-pty", { paths: [dir] })) as PtyModule;
				return cachedPty;
			} catch {}
		}
		cachedPty = require("node-pty") as PtyModule;
		return cachedPty;
	} catch {
		cachedPty = null;
		throw new Error("本地 PTY 不可用：未找到 node-pty（原生模块），可使用 SSH 终端。");
	}
}
import type { TerminalServerMessage, TerminalSessionInfo, WorkspaceKind } from "@app/protocol";
import { resolveCommandCwd } from "./commands.js";
import type { WorkspaceService } from "../workspaces/index.js";
import { describeError } from "../../infra/errors.js";
import { execEnv } from "../../infra/exec-env.js";

export interface TerminalClient {
	readonly id: string;
	send(message: TerminalServerMessage): void;
}

interface LiveTerminal {
	pid?: number;
	write(data: string): void;
	resize(cols: number, rows: number): void;
	kill(): void;
	onData(cb: (data: string) => void): void;
	onExit(cb: (code: number) => void): void;
}

interface Session {
	terminalId: string;
	workspaceId: string;
	cwd: string;
	title: string;
	command?: string;
	live: LiveTerminal | null;
	running: boolean;
	exitCode?: number;
	createdAt: number;
	cols: number;
	rows: number;
	buffer: string;
	bufferBytes: number;
	/** Connected WS clients currently subscribed to this session's live output. */
	subscribers: Set<string>;
}

/** How much recent PTY output is retained for reconnect/replay (characters, roughly bytes for ASCII). */
const MAX_BUFFER_CHARS = 512 * 1024;
const MAX_EXITED_BUFFERED = 50;

function chooseLocalShell(): { file: string; args: string[] } {
	const env = process.env;
	if (process.platform === "win32") {
		const candidates = [
			env.APP_SHELL?.trim(),
			"C:\\Program Files\\Git\\bin\\bash.exe",
			"C:\\Program Files\\Git\\usr\\bin\\bash.exe",
		].filter(Boolean) as string[];
		const bash = candidates.find((c) => existsSync(c));
		if (bash) return { file: bash, args: ["-i"] };
		const pwsh = ["C:\\Program Files\\PowerShell\\7\\pwsh.exe", join(env.SystemRoot || "C:\\Windows", "System32\\WindowsPowerShell\\v1.0\\powershell.exe")].find(
			(c) => existsSync(c),
		);
		if (pwsh) return { file: pwsh, args: ["-NoLogo"] };
		return { file: env.ComSpec || "cmd.exe", args: [] };
	}
	// launchd (macOS installed app) does not export SHELL, so fall back to the passwd login shell.
	const loginShell = (() => {
		try {
			return userInfo().shell?.trim() || "";
		} catch {
			return "";
		}
	})();
	const shell =
		env.SHELL?.trim() || (loginShell && existsSync(loginShell) ? loginShell : "") || (existsSync("/bin/bash") ? "/bin/bash" : "/bin/sh");
	return { file: shell, args: ["-l"] };
}

/**
 * Independent interactive terminal sessions over WebSocket.
 * Sessions are keyed ONLY by terminalId — never by WS clientId or active workspace:
 * switching projects, hiding the panel or dropping the socket merely detaches the viewer;
 * only terminal_close / process exit / server shutdown ends a PTY.
 */
export class TerminalService {
	private readonly sessions = new Map<string, Session>();
	private readonly clients = new Map<string, TerminalClient>();
	/** Clients that asked for list/open/attach and receive session metadata broadcasts. */
	private readonly watchers = new Set<string>();
	/** In-flight opens by terminalId (token guards against stale async completions). */
	private readonly openings = new Map<string, symbol>();

	constructor(
		private readonly workspaces: WorkspaceService,
		private readonly testHooks?: { openLocal?: (cwd: string, cols: number, rows: number) => LiveTerminal },
	) {}

	handleMessage(client: TerminalClient, raw: any): void {
		if (!raw || typeof raw !== "object") return;
		this.clients.set(client.id, client);
		if (raw.type === "terminal_list") {
			this.watchers.add(client.id);
			this.sendSessionList(client);
			return;
		}
		const terminalId = typeof raw.terminalId === "string" ? raw.terminalId.slice(0, 120) : "";
		if (!terminalId) return;
		switch (raw.type) {
			case "terminal_open": {
				const workspaceId = String(raw.workspaceId ?? "");
				if (!workspaceId) {
					client.send({ channel: "terminal", terminalId, type: "error", message: "缺少 workspaceId" });
					return;
				}
				const cwd = typeof raw.cwd === "string" ? raw.cwd.slice(0, 500) : "";
				const command = typeof raw.command === "string" ? raw.command.trim().slice(0, 500) : "";
				const title = typeof raw.title === "string" ? raw.title.slice(0, 120) : "";
				this.watchers.add(client.id);
				void this.openOrAttach(client, terminalId, workspaceId, numberOr(raw.cols, 80), numberOr(raw.rows, 24), cwd || undefined, command || undefined, title || undefined);
				break;
			}
			case "terminal_attach": {
				this.watchers.add(client.id);
				const session = this.sessions.get(terminalId);
				if (!session) {
					// Unknown/expired session: refresh the authoritative list; client decides whether to respawn.
					this.sendSessionList(client);
					return;
				}
				if (typeof raw.cols === "number" && typeof raw.rows === "number") {
					this.resizeSession(session, raw.cols, raw.rows);
				}
				this.attachSession(session, client.id);
				break;
			}
			case "terminal_input": {
				const session = this.sessions.get(terminalId);
				if (session && typeof raw.data === "string") {
					try {
						session.live?.write(raw.data);
					} catch {}
				}
				break;
			}
			case "terminal_resize": {
				const session = this.sessions.get(terminalId);
				if (session) this.resizeSession(session, numberOr(raw.cols, 80), numberOr(raw.rows, 24));
				break;
			}
			case "terminal_detach": {
				const session = this.sessions.get(terminalId);
				session?.subscribers.delete(client.id);
				break;
			}
			case "terminal_close":
				this.closeTerminal(terminalId);
				break;
		}
	}

	/** A browser socket disconnected: detach its subscriptions WITHOUT killing any PTY. */
	closeClient(clientId: string): void {
		this.clients.delete(clientId);
		this.watchers.delete(clientId);
		for (const session of this.sessions.values()) session.subscribers.delete(clientId);
	}

	listSessions(): TerminalSessionInfo[] {
		return [...this.sessions.values()].map((s) => this.toInfo(s));
	}

	shutdown(): void {
		for (const key of [...this.sessions.keys()]) this.destroySession(key, true);
	}

	private toInfo(s: Session): TerminalSessionInfo {
		return {
			terminalId: s.terminalId,
			workspaceId: s.workspaceId,
			cwd: s.cwd,
			title: s.title,
			...(s.command ? { command: s.command } : {}),
			...(s.live?.pid !== undefined ? { pid: s.live.pid } : {}),
			running: s.running,
			...(s.exitCode !== undefined ? { exitCode: s.exitCode } : {}),
			createdAt: s.createdAt,
			cols: s.cols,
			rows: s.rows,
		};
	}

	private sendSessionList(client: TerminalClient): void {
		client.send({ channel: "terminal", type: "sessions", sessions: this.listSessions() });
	}

	private broadcastSession(event: "created" | "updated" | "exited" | "closed", session: Session): void {
		const info = this.toInfo(session);
		const msg: TerminalServerMessage = { channel: "terminal", type: "session", event, session: info };
		for (const id of this.watchers) {
			const c = this.clients.get(id);
			if (c) {
				try {
					c.send(msg);
				} catch {}
			}
		}
	}

	private broadcastData(session: Session, msg: TerminalServerMessage): void {
		for (const id of session.subscribers) {
			const c = this.clients.get(id);
			if (c) {
				try {
					c.send(msg);
				} catch {}
			}
		}
	}

	private resizeSession(session: Session, cols: number, rows: number): void {
		const c = clamp(cols, 20, 500);
		const r = clamp(rows, 5, 200);
		session.cols = c;
		session.rows = r;
		if (session.running && session.live) {
			try {
				session.live.resize(c, r);
			} catch {}
		}
	}

	/** Subscribe a client to an existing session: replay buffered output first, then ready, then live data. */
	private attachSession(session: Session, clientId: string): void {
		const client = this.clients.get(clientId);
		if (!client) return;
		if (session.buffer) client.send({ channel: "terminal", terminalId: session.terminalId, type: "replay", data: session.buffer });
		session.subscribers.add(clientId);
		client.send({ channel: "terminal", terminalId: session.terminalId, type: "ready", replayed: session.buffer.length > 0 });
		if (!session.running) {
			client.send({ channel: "terminal", terminalId: session.terminalId, type: "exit", exitCode: session.exitCode ?? 0 });
		}
	}

	private async openOrAttach(
		client: TerminalClient,
		terminalId: string,
		workspaceId: string,
		cols: number,
		rows: number,
		cwd?: string,
		command?: string,
		title?: string,
	): Promise<void> {
		const existing = this.sessions.get(terminalId);
		if (existing) {
			this.attachSession(existing, client.id);
			return;
		}
		const token = Symbol(terminalId);
		this.openings.set(terminalId, token);
		const isCurrent = () => this.openings.get(terminalId) === token && !this.sessions.has(terminalId);
		try {
			const record = await this.workspaces.getRecord(workspaceId);
			const resolvedCwd = cwd !== undefined ? resolveCommandCwd(record, cwd) : undefined;
			const runCwd = resolvedCwd?.abs ?? record.path;
			if (!isCurrent()) return;
			const live =
				record.kind === "ssh"
					? await this.openSsh(workspaceId, cols, rows)
					: (this.testHooks?.openLocal ?? this.openLocal.bind(this))(runCwd, cols, rows);
			if (!isCurrent()) {
				try {
					live.kill();
				} catch {}
				return;
			}
			const session: Session = {
				terminalId,
				workspaceId,
				cwd: runCwd,
				title: title || (command ? command.slice(0, 24) : "Terminal"),
				...(command ? { command } : {}),
				live,
				running: true,
				createdAt: Date.now(),
				cols: clamp(cols, 20, 500),
				rows: clamp(rows, 5, 200),
				buffer: "",
				bufferBytes: 0,
				subscribers: new Set(),
			};
			this.sessions.set(terminalId, session);
			this.openings.delete(terminalId);

			const needsStartup = command !== undefined || (record.kind === "ssh" && resolvedCwd !== undefined);
			let startupSent = false;
			let quietTimer: ReturnType<typeof setTimeout> | undefined;
			let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
			const clearStartupTimers = () => {
				if (quietTimer) clearTimeout(quietTimer);
				if (fallbackTimer) clearTimeout(fallbackTimer);
			};
			const sendStartup = () => {
				if (startupSent || this.sessions.get(terminalId) !== session) return;
				startupSent = true;
				clearStartupTimers();
				const parts: string[] = [];
				if (record.kind === "ssh" && resolvedCwd) {
					parts.push(`cd "${resolvedCwd.abs.replace(/(["\\$`])/g, "\\$1")}"`);
				}
				if (command) parts.push(command.replace(/\$\{pwd\}/g, runCwd));
				if (parts.length > 0) {
					try {
						live.write(`${parts.join(" && ")}\r`);
					} catch {}
				}
			};
			live.onData((data) => {
				if (this.sessions.get(terminalId) !== session) return;
				session.buffer += data;
				session.bufferBytes += Buffer.byteLength(data);
				if (session.bufferBytes > MAX_BUFFER_CHARS) {
					const excess = session.bufferBytes - MAX_BUFFER_CHARS;
					// Trim excess characters (conservative 1 char >= 1 byte for UTF-8 tail cut).
					session.buffer = session.buffer.slice(Math.min(excess, session.buffer.length));
					session.bufferBytes = Buffer.byteLength(session.buffer);
				}
				this.broadcastData(session, { channel: "terminal", terminalId, type: "data", data });
				// Write after shell output goes quiet (prompt rendered) so rc files / ConPTY init do not eat input.
				if (!startupSent && needsStartup) {
					if (quietTimer) clearTimeout(quietTimer);
					quietTimer = setTimeout(sendStartup, 200);
				}
			});
			if (needsStartup) fallbackTimer = setTimeout(sendStartup, 2500);
			live.onExit((exitCode) => {
				clearStartupTimers();
				if (this.sessions.get(terminalId) !== session) return;
				session.running = false;
				session.exitCode = exitCode;
				session.live = null;
				session.subscribers.clear();
				this.pruneExited();
				this.broadcastSession("exited", session);
			});

			this.attachSession(session, client.id);
			this.broadcastSession("created", session);
		} catch (error) {
			if (this.openings.get(terminalId) !== token) return;
			this.openings.delete(terminalId);
			client.send({ channel: "terminal", terminalId, type: "error", message: describeError(error) });
		}
	}

	private pruneExited(): void {
		const exited = [...this.sessions.values()]
			.filter((s) => !s.running)
			.sort((a, b) => b.createdAt - a.createdAt);
		for (const s of exited.slice(MAX_EXITED_BUFFERED)) {
			this.sessions.delete(s.terminalId);
			this.broadcastSession("closed", s);
		}
	}

	private closeTerminal(terminalId: string): void {
		this.openings.delete(terminalId);
		this.destroySession(terminalId, false);
	}

	private destroySession(terminalId: string, silent: boolean): void {
		const session = this.sessions.get(terminalId);
		if (!session) return;
		this.sessions.delete(terminalId);
		session.running = false;
		if (session.live) {
			try {
				session.live.kill();
			} catch {}
			session.live = null;
		}
		const notifyIds = [...session.subscribers];
		session.subscribers.clear();
		if (!silent) {
			for (const id of notifyIds) {
				const c = this.clients.get(id);
				if (c) {
					try {
						c.send({ channel: "terminal", terminalId, type: "exit", exitCode: session.exitCode ?? 0 });
					} catch {}
				}
			}
			this.broadcastSession("closed", session);
		}
	}

	private openLocal(cwd: string, cols: number, rows: number): LiveTerminal {
		const shell = chooseLocalShell();
		const merged = execEnv({ overrides: { TERM: "xterm-256color", COLORTERM: "truecolor" } });
		const env: Record<string, string> = {};
		for (const [k, v] of Object.entries(merged)) if (typeof v === "string") env[k] = v;
		env.HOME = env.HOME || homedir();
		const proc = loadNodePty().spawn(shell.file, shell.args, {
			name: "xterm-256color",
			cols: clamp(cols, 20, 500),
			rows: clamp(rows, 5, 200),
			cwd,
			env,
		});
		return {
			pid: proc.pid,
			write: (data: string) => proc.write(data),
			resize: (c: number, r: number) => proc.resize(c, r),
			kill: () => proc.kill(),
			onData: (cb: (data: string) => void) => {
				proc.onData(cb);
			},
			onExit: (cb: (code: number) => void) => {
				proc.onExit(({ exitCode }) => cb(exitCode));
			},
		};
	}

	private async openSsh(workspaceId: string, cols: number, rows: number): Promise<LiveTerminal> {
		const stream = await this.workspaces.openRemoteShell(workspaceId, clamp(cols, 20, 500), clamp(rows, 5, 200));
		// Channel errors after the browser disconnects (ECONNRESET etc.) must never become unhandled 'error' events.
		stream.on("error", () => {});
		return {
			write: (data: string) => stream.write(data),
			resize: (c: number, r: number) => stream.setWindow(r, c, 0, 0),
			kill: () => stream.close(),
			onData: (cb: (data: string) => void) => {
				stream.on("data", (chunk: Buffer) => cb(chunk.toString("utf8")));
			},
			onExit: (cb: (code: number) => void) => {
				stream.on("close", (code: number | null) => cb(typeof code === "number" ? code : -1));
			},
		};
	}
}

function numberOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(n: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.round(n)));
}

export type { WorkspaceKind };
