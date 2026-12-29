import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getSeaApi } from "../../runtime-sea.js";

export type RestartPhase = "idle" | "building" | "restarting" | "restarted" | "error";

export interface RestartStatus {
	phase: RestartPhase;
	/** Current or last build step label. */
	step: string;
	/** Combined stdout/stderr tail from build steps. */
	output: string;
	error: string | null;
	startedAt: number | null;
	finishedAt: number | null;
	oldPid: number;
	/** True when running as a packaged single-executable (no source rebuild). */
	sea?: boolean;
}

function detectManagedService(): { kind: "launchd" | "systemd"; label: string } | null {
	if (process.platform === "darwin") {
		return { kind: "launchd", label: "com.moor.server" };
	}
	if (process.platform === "linux" && process.env.INVOCATION_ID) {
		return { kind: "systemd", label: "moor" };
	}
	return null;
}

function appendTail(prev: string, chunk: string): string {
	const next = prev + chunk;
	return next.length > 16_000 ? next.slice(next.length - 16_000) : next;
}

export class ServiceRestartManager {
	private status: RestartStatus = {
		phase: "idle",
		step: "",
		output: "",
		error: null,
		startedAt: null,
		finishedAt: null,
		oldPid: process.pid,
	};
	private logStream: fs.WriteStream | null = null;

	constructor(
		private readonly opts: {
			rootDir: string;
			dataDir: string;
			taskName: string;
			port: number;
		},
	) {}

	getStatus(): RestartStatus {
		return { ...this.status, sea: Boolean(getSeaApi()) };
	}

	start(): RestartStatus {
		if (this.status.phase === "building" || this.status.phase === "restarting") {
			return this.getStatus();
		}
		this.closeLog();
		const sea = Boolean(getSeaApi());
		this.status = {
			phase: sea ? "restarting" : "building",
			step: sea ? "正在重启 Moor 服务…" : "类型检查 (npm run typecheck)",
			output: "",
			error: null,
			startedAt: Date.now(),
			finishedAt: null,
			oldPid: process.pid,
			sea,
		};
		const logPath = path.join(this.opts.dataDir, "logs", "restart-build.log");
		fs.mkdirSync(path.dirname(logPath), { recursive: true });
		this.logStream = fs.createWriteStream(logPath, { flags: "a" });
		this.log(`\n=== build started at ${new Date().toISOString()} ===\n`);
		void this.runPipeline();
		return this.getStatus();
	}

	private log(text: string): void {
		this.logStream?.write(text);
	}

	private closeLog(): void {
		this.logStream?.end();
		this.logStream = null;
	}

	private runCommand(command: string, args: string[], label: string): Promise<boolean> {
		return new Promise((resolve) => {
			this.status.step = label;
			this.status.output = appendTail(this.status.output, `\n> ${label}\n`);
			this.log(`\n> ${command} ${args.join(" ")}\n`);
			const child = spawn(command, args, {
				cwd: this.opts.rootDir,
				env: { ...process.env, NODE_ENV: "production" },
				windowsHide: true,
				// npm on Windows is npm.cmd; spawn without shell needs the extension.
				shell: process.platform === "win32",
			});
			const onData = (buf: Buffer | string) => {
				const text = String(buf);
				this.status.output = appendTail(this.status.output, text);
				this.log(text);
			};
			child.stdout?.on("data", onData);
			child.stderr?.on("data", onData);
			child.on("error", (err) => {
				const msg = `启动构建命令失败: ${err.message}\n`;
				this.status.output = appendTail(this.status.output, msg);
				this.log(msg);
				resolve(false);
			});
			child.on("close", (code) => {
				resolve(code === 0);
			});
		});
	}

	private async runSeaPipeline(): Promise<void> {
		try {
			this.status.phase = "restarting";
			this.status.step = "正在重启 Moor 服务…";
			this.closeLog();

			// Prefer the native service manager so KeepAlive / Restart=always supervision is preserved.
			if (process.platform === "darwin") {
				// launchctl kickstart -k kills and immediately restarts the label in a detached helper (after HTTP reply).
				const helper = path.join(this.opts.dataDir, "tmp", `restart-${Date.now()}.sh`);
				fs.mkdirSync(path.dirname(helper), { recursive: true });
				fs.writeFileSync(
					helper,
					`#!/bin/sh\nsleep 0.5\nlaunchctl kickstart -k gui/$(id -u)/com.moor.server\nrm -f "${helper}"\n`,
					{ mode: 0o700 },
				);
				const child = spawn("/bin/sh", [helper], { cwd: this.opts.rootDir, detached: true, stdio: "ignore" });
				child.unref();
				return; // KeepAlive/launchd restarts us; do NOT process.exit() here.
			}
			const managed = detectManagedService();
			if (managed?.kind === "systemd") {
				const child = spawn("systemctl", ["--user", "restart", managed.label, "--no-block"], {
					cwd: this.opts.rootDir,
					detached: true,
					stdio: "ignore",
				});
				child.unref();
				return;
			}

			// Unmanaged foreground process: spawn a detached helper that waits for this pid to exit then starts binary.
			const pid = process.pid;
			const logPath = path.join(this.opts.dataDir, "logs", "restart-server.log");
			const scriptPath = path.join(this.opts.dataDir, "tmp", `restart-${Date.now()}.${process.platform === "win32" ? "cmd" : "sh"}`);
			fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
			const content =
				process.platform === "win32"
					? [
							"@echo off",
							`powershell -NoProfile -Command "Wait-Process -Id ${pid} -Timeout 20 -ErrorAction SilentlyContinue"`,
							`start "" "${process.execPath}" start >> "${logPath}" 2>&1`,
							`del "${scriptPath}"`,
						].join("\r\n")
					: [
							"#!/bin/sh",
							`while kill -0 ${pid} 2>/dev/null; do sleep 0.2; done`,
							`exec "${process.execPath}" start >> "${logPath}" 2>&1`,
						].join("\n");
			fs.writeFileSync(scriptPath, content, { mode: 0o700 });
			const child =
				process.platform === "win32"
					? spawn("cmd.exe", ["/c", scriptPath], { cwd: this.opts.rootDir, env: process.env, detached: true, stdio: "ignore", windowsHide: true })
					: spawn("/bin/sh", [scriptPath], { cwd: this.opts.rootDir, env: process.env, detached: true, stdio: "ignore" });
			child.unref();
			setTimeout(() => process.exit(0), 300).unref();
		} catch (err) {
			this.fail(err instanceof Error ? err.message : String(err));
		}
	}

	private async runPipeline(): Promise<void> {
		if (getSeaApi()) {
			await this.runSeaPipeline();
			return;
		}
		try {
			const okTypecheck = await this.runCommand("npm", ["run", "typecheck"], "类型检查 (npm run typecheck)");
			if (!okTypecheck) {
				this.fail("类型检查未通过，已取消重启（线上服务仍在运行旧版本）");
				return;
			}
			const okBuild = await this.runCommand("npm", ["run", "build"], "构建前端 (npm run build)");
			if (!okBuild) {
				this.fail("前端构建失败，已取消重启（线上服务仍在运行旧版本）");
				return;
			}

			this.status.phase = "restarting";
			this.status.step = "重启全局服务 (MoorServer)";
			this.log("\n=== build succeeded; spawning restart helper ===\n");
			this.closeLog();

			const helperPath = path.join(this.opts.rootDir, "scripts", "restart-moor.mjs");
			const logOut = fs.openSync(path.join(this.opts.dataDir, "logs", "restart-helper.out.log"), "a");
			const child = spawn(
				process.execPath,
				[
					helperPath,
					"--task",
					this.opts.taskName,
					"--port",
					String(this.opts.port),
					"--delay",
					"2000",
				],
				{
					cwd: this.opts.rootDir,
					detached: true,
					windowsHide: true,
					stdio: ["ignore", logOut, logOut],
					env: { ...process.env },
				},
			);
			child.unref();
			fs.closeSync(logOut);
			child.on("error", (err) => {
				this.fail(`启动重启脚本失败: ${err.message}`);
			});
			// Mark as handed-off; frontend detects the new server pid via /api/health.
			this.status.finishedAt = Date.now();
		} catch (err) {
			this.fail(err instanceof Error ? err.message : String(err));
		}
	}

	private fail(message: string): void {
		this.log(`\nFAILED: ${message}\n`);
		this.closeLog();
		this.status.phase = "error";
		this.status.error = message;
		this.status.finishedAt = Date.now();
	}
}
