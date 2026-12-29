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
import type { TerminalServerMessage, WorkspaceKind } from "@app/protocol";
import { resolveCommandCwd } from "./commands.js";
import type { WorkspaceService } from "../workspaces/index.js";
import { describeError } from "../../infra/errors.js";
import { execEnv } from "../../infra/exec-env.js";

export interface TerminalClient {
	readonly id: string;
	send(message: TerminalServerMessage): void;
}

interface LiveTerminal {
	write(data: string): void;
	resize(cols: number, rows: number): void;
	kill(): void;
}

interface Session {
	terminalId: string;
	clientId: string;
	live: LiveTerminal;
}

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
 * Interactive terminals over WebSocket. Local workspaces use a real PTY (node-pty + ConPTY on Windows);
 * SSH workspaces open a shell channel through the workspace's SSH connection.
 */
export class TerminalService {
	private readonly sessions = new Map<string, Session>();
	/** In-flight opens per key: lets close/disconnect/re-open invalidate an await in progress. */
	private readonly openings = new Map<string, { clientId: string; token: symbol }>();

	constructor(private readonly workspaces: WorkspaceService) {}

	handleMessage(client: TerminalClient, raw: any): void {
		if (!raw || typeof raw !== "object") return;
		const terminalId = typeof raw.terminalId === "string" ? raw.terminalId : "";
		if (!terminalId) return;
		const key = this.key(client.id, terminalId);
		switch (raw.type) {
			case "terminal_open": {
				const cwd = typeof raw.cwd === "string" ? raw.cwd.slice(0, 500) : "";
				const command = typeof raw.command === "string" ? raw.command.trim().slice(0, 500) : "";
				void this.open(
					client,
					terminalId,
					String(raw.workspaceId ?? ""),
					numberOr(raw.cols, 80),
					numberOr(raw.rows, 24),
					cwd || undefined,
					command || undefined,
				);
				break;
			}
			case "terminal_input": {
				const session = this.sessions.get(key);
				if (session && typeof raw.data === "string") session.live.write(raw.data);
				break;
			}
			case "terminal_resize": {
				const session = this.sessions.get(key);
				if (session) {
					try {
						session.live.resize(clamp(numberOr(raw.cols, 80), 20, 500), clamp(numberOr(raw.rows, 24), 5, 200));
					} catch {}
				}
				break;
			}
			case "terminal_close":
				this.closeKey(key);
				break;
		}
	}

	closeClient(clientId: string): void {
		for (const [key, opening] of [...this.openings]) {
			if (opening.clientId === clientId) this.openings.delete(key);
		}
		for (const [key, session] of [...this.sessions]) {
			if (session.clientId === clientId) this.closeKey(key);
		}
	}

	shutdown(): void {
		for (const key of [...this.sessions.keys()]) this.closeKey(key);
	}

	private key(clientId: string, terminalId: string): string {
		return `${clientId}:${terminalId}`;
	}

	private async open(
		client: TerminalClient,
		terminalId: string,
		workspaceId: string,
		cols: number,
		rows: number,
		cwd?: string,
		command?: string,
	): Promise<void> {
		const key = this.key(client.id, terminalId);
		this.closeKey(key);
		const token = Symbol(key);
		this.openings.set(key, { clientId: client.id, token });
		const isCurrent = () => this.openings.get(key)?.token === token;
		try {
			const record = await this.workspaces.getRecord(workspaceId);
			const resolvedCwd = cwd !== undefined ? resolveCommandCwd(record, cwd) : undefined;
			const runCwd = resolvedCwd?.abs ?? record.path;
			// Client may have disconnected, closed, or started another open while we were awaiting.
			if (!isCurrent()) return;
			const live =
				record.kind === "ssh" ? await this.openSsh(workspaceId, cols, rows) : this.openLocal(runCwd, cols, rows);
			if (!isCurrent()) {
				try {
					live.kill();
				} catch {}
				return;
			}
			const session: Session = {
				terminalId,
				clientId: client.id,
				live: {
					write: (data) => {
						try {
							live.write(data);
						} catch {}
					},
					resize: (c, r) => live.resize(c, r),
					kill: () => {
						try {
							live.kill();
						} catch {}
					},
				},
			};
			this.sessions.set(key, session);
			this.openings.delete(key);
			client.send({ channel: "terminal", terminalId, type: "ready" });
			const needsStartup = command !== undefined || (record.kind === "ssh" && resolvedCwd !== undefined);
			let startupSent = false;
			let quietTimer: ReturnType<typeof setTimeout> | undefined;
			let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
			const clearStartupTimers = () => {
				if (quietTimer) clearTimeout(quietTimer);
				if (fallbackTimer) clearTimeout(fallbackTimer);
			};
			const sendStartup = () => {
				if (startupSent || this.sessions.get(key) !== session) return;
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
				if (this.sessions.get(key) !== session) return;
				client.send({ channel: "terminal", terminalId, type: "data", data });
				// Write after shell output goes quiet (prompt rendered) so rc files / ConPTY init do not eat input.
				if (!startupSent && needsStartup) {
					if (quietTimer) clearTimeout(quietTimer);
					quietTimer = setTimeout(sendStartup, 200);
				}
			});
			if (needsStartup) {
				fallbackTimer = setTimeout(sendStartup, 2500);
			}
			live.onExit((exitCode) => {
				clearStartupTimers();
				if (this.sessions.get(key) !== session) return;
				this.sessions.delete(key);
				client.send({ channel: "terminal", terminalId, type: "exit", exitCode });
			});
		} catch (error) {
			if (!isCurrent()) return;
			this.openings.delete(key);
			client.send({
				channel: "terminal",
				terminalId,
				type: "error",
				message: describeError(error),
			});
		}
	}

	private openLocal(cwd: string, cols: number, rows: number) {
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
			write: (data: string) => proc.write(data),
			resize: (c: number, r: number) => proc.resize(c, r),
			kill: () => proc.kill(),
			onData: (cb: (data: string) => void) => proc.onData(cb),
			onExit: (cb: (code: number) => void) => proc.onExit(({ exitCode }) => cb(exitCode)),
		};
	}

	private async openSsh(workspaceId: string, cols: number, rows: number) {
		const stream = await this.workspaces.openRemoteShell(workspaceId, clamp(cols, 20, 500), clamp(rows, 5, 200));
		// Channel errors after the browser disconnects (ECONNRESET etc.) must never become unhandled 'error' events.
		stream.on("error", () => {});
		return {
			write: (data: string) => stream.write(data),
			resize: (c: number, r: number) => stream.setWindow(r, c, 0, 0),
			kill: () => stream.close(),
			onData: (cb: (data: string) => void) => stream.on("data", (chunk: Buffer) => cb(chunk.toString("utf8"))),
			onExit: (cb: (code: number) => void) => stream.on("close", (code: number | null) => cb(typeof code === "number" ? code : -1)),
		};
	}

	private closeKey(key: string): void {
		this.openings.delete(key);
		const session = this.sessions.get(key);
		if (!session) return;
		this.sessions.delete(key);
		session.live.kill();
	}
}

function numberOr(value: unknown, fallback: number): number {
	return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function clamp(n: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.round(n)));
}

export type { WorkspaceKind };
