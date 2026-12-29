import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { dirname, join } from "node:path";
import type { MagpieWebStatus } from "@app/protocol";
import { describeError } from "../../infra/errors.js";
import { locateMagpieBinary } from "./cli.js";

/** Prefix under which the moor server proxies the magpie web UI. */
export const MAGPIE_WEB_PREFIX = "/magpie";

/** Browser-facing path of the embedded UI — trailing slash so relative assets resolve under the prefix. */
export const MAGPIE_WEB_PATH = `${MAGPIE_WEB_PREFIX}/`;

/** State file keeping the key + port stable across restarts (cookie names embed the port). */
const STATE_FILE = "magpie-web.json";

interface WebState {
	key: string;
	port: number | null;
}

export interface MagpieWebHostOptions {
	/** Directory for the persisted key/port (moor's data directory). */
	readonly dataDir: string;
	readonly env?: NodeJS.ProcessEnv;
	readonly platform?: NodeJS.Platform;
}

/**
 * Runs `magpie web` as a child of the moor server on a loopback port and exposes it only through
 * the moor server's own `/magpie/` proxy, so the UI rides on moor's port (and thus on whatever
 * tunnel fronts it) and is never reachable directly.
 */
export class MagpieWebHost {
	private readonly env: NodeJS.ProcessEnv;
	private readonly platform: NodeJS.Platform;
	private readonly statePath: string;
	private state: WebState;
	private child: ChildProcess | null = null;
	private port: number | null = null;
	private ready = false;
	private error: string | null = null;
	private starting: Promise<void> | null = null;
	private stopping = false;

	constructor(options: MagpieWebHostOptions) {
		this.env = options.env ?? process.env;
		this.platform = options.platform ?? process.platform;
		this.statePath = join(options.dataDir, STATE_FILE);
		this.state = this.loadState();
	}

	/** Loopback origin of the magpie web process, or null when it never started. */
	get upstream(): string | null {
		return this.port ? `http://127.0.0.1:${this.port}` : null;
	}

	/** Sign-in key handed to magpie via `MAGPIE_WEB_KEY`; the proxy injects it, browsers never see it. */
	get authKey(): string {
		return this.state.key;
	}

	status(): MagpieWebStatus {
		return { ready: this.ready, path: MAGPIE_WEB_PATH, error: this.error };
	}

	/** Start `magpie web` on loopback and wait until it answers. Idempotent; never throws. */
	async start(): Promise<void> {
		this.stopping = false;
		if (this.ready && this.child && this.child.exitCode === null) return;
		if (this.starting) return this.starting;
		this.starting = this.startInner().finally(() => {
			this.starting = null;
		});
		return this.starting;
	}

	/** Stop the child; called on server shutdown. */
	stop(): void {
		this.stopping = true;
		const child = this.child;
		this.child = null;
		this.ready = false;
		if (!child) return;
		try {
			child.kill();
		} catch {}
	}

	private async startInner(): Promise<void> {
		this.error = null;
		const binary = locateMagpieBinary(this.env, this.platform);
		if (!binary) {
			this.error = "未找到 magpie 可执行文件：请先安装 magpie 或确认它已加入 PATH";
			return;
		}
		const port = await this.resolvePort();
		if (port === null) {
			this.error = "找不到可用的本地端口来启动 magpie 网页界面";
			return;
		}
		this.port = port;
		let stderr = "";
		let child: ChildProcess;
		try {
			child = spawn(binary, ["web", "--gateway", "--no-open", "--addr", `127.0.0.1:${port}`], {
				env: { ...this.env, MAGPIE_WEB_KEY: this.state.key },
				stdio: ["ignore", "pipe", "pipe"],
				windowsHide: true,
			});
		} catch (error) {
			this.error = `magpie web 启动失败：${describeError(error)}`;
			return;
		}
		this.child = child;
		child.stdout?.on("data", () => {});
		child.stderr?.on("data", (buf: Buffer) => {
			stderr = `${stderr}${buf.toString("utf8")}`.slice(-2000);
		});
		child.on("error", (error) => {
			if (this.child !== child) return;
			this.error = `magpie web 启动失败：${describeError(error)}`;
			this.child = null;
			this.ready = false;
		});
		child.on("close", (code) => {
			if (this.child !== child) return;
			this.child = null;
			this.ready = false;
			if (this.stopping) return;
			const tail = stderr.trim().split(/\r?\n/).filter(Boolean).pop();
			this.error = `magpie web 进程已退出（code ${code ?? 0}）${tail ? `：${tail}` : ""}`;
		});

		const deadline = Date.now() + 15_000;
		while (Date.now() < deadline) {
			if (this.child !== child || this.stopping) return;
			// `manifest.json` is served without a session, so it doubles as the readiness probe.
			try {
				const res = await fetch(`http://127.0.0.1:${port}/manifest.json`, { signal: AbortSignal.timeout(1500) });
				if (res.ok) {
					this.ready = true;
					this.saveState(port);
					return;
				}
			} catch {}
			await delay(300);
		}
		this.error = `magpie web 未在 15 秒内就绪${stderr.trim() ? `：${stderr.trim().split(/\r?\n/).pop()}` : ""}`;
		try {
			child.kill();
		} catch {}
	}

	/** Reuse the persisted port when it is still free, else grab any free loopback port. */
	private async resolvePort(): Promise<number | null> {
		const saved = this.state.port;
		if (saved && (await portFree(saved))) return saved;
		try {
			return await freePort();
		} catch {
			return null;
		}
	}

	private loadState(): WebState {
		try {
			const raw = JSON.parse(readFileSync(this.statePath, "utf8")) as { key?: unknown; port?: unknown };
			const key = typeof raw.key === "string" && raw.key.length >= 16 ? raw.key : newKey();
			const port = typeof raw.port === "number" && raw.port > 0 ? raw.port : null;
			return { key, port };
		} catch {
			return { key: newKey(), port: null };
		}
	}

	private saveState(port: number): void {
		this.state = { ...this.state, port };
		try {
			mkdirSync(dirname(this.statePath), { recursive: true });
			writeFileSync(this.statePath, JSON.stringify(this.state, null, 2), "utf8");
		} catch {}
	}
}

/** 16+ chars of letters/digits — the shape `MAGPIE_WEB_KEY` accepts. */
function newKey(): string {
	return randomBytes(24).toString("hex");
}

function delay(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort(): Promise<number | null> {
	return new Promise((resolve) => {
		const server = createServer();
		server.on("error", () => resolve(null));
		server.listen(0, "127.0.0.1", () => {
			const address = server.address();
			const port = typeof address === "object" && address ? address.port : null;
			server.close(() => resolve(port));
		});
	});
}

function portFree(port: number): Promise<boolean> {
	return new Promise((resolve) => {
		const server = createServer();
		server.on("error", () => resolve(false));
		server.listen(port, "127.0.0.1", () => {
			server.close(() => resolve(true));
		});
	});
}
