import { spawn, type ChildProcess } from "node:child_process";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { BgTaskInfo, BgTaskOutputView, BgTaskRunStatus } from "@app/protocol";
import { textResult, type ToolResult } from "@app/engine";
import { newId } from "../../infra/ids.js";
import { describeError } from "../../infra/errors.js";
import { execEnv } from "../../infra/exec-env.js";
import { resolveLocalShell } from "../workspaces/local-fs.js";
import { shellQuote, type WorkspaceService } from "../workspaces/index.js";

export type BgTaskStatus = "running" | "exited" | "failed" | "stopped";

interface BgTaskRecord {
	id: string;
	workspaceId: string;
	kind: "local" | "ssh";
	name: string;
	command: string;
	cwd: string;
	startedAt: number;
	status: BgTaskStatus;
	exitCode?: number;
	pid?: number;
	error?: string;
	/** Ring buffer of combined stdout/stderr for local tasks. */
	output: string;
	child?: ChildProcess;
	logPath?: string;
}

const MAX_OUTPUT_CHARS = 200_000;
const MAX_TASKS = 40;

function truncate(text: string, max: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > max ? `${flat.slice(0, max)}…` : flat;
}

function formatAge(ms: number): string {
	const s = Math.max(0, Math.round(ms / 1000));
	if (s < 60) return `${s}s`;
	const m = Math.floor(s / 60);
	return m < 60 ? `${m}m${s % 60}s` : `${Math.floor(m / 60)}h${m % 60}m`;
}

function tailLines(text: string, lines: number): string {
	const all = text.split(/\r?\n/);
	if (all.length > 0 && all[all.length - 1] === "") all.pop();
	return all.slice(-lines).join("\n");
}

function statusText(rec: BgTaskRecord): string {
	if (rec.status === "running") return "running";
	if (rec.status === "exited") return rec.exitCode !== undefined ? `exited(${rec.exitCode})` : "exited(?)";
	if (rec.status === "stopped") return "stopped";
	return `failed(${rec.exitCode ?? "?"})`;
}

/**
 * Background processes for `bg_task`: local workspaces spawn a real child process (resolved bash / sh);
 * SSH workspaces start a remote `nohup` process with output redirected to /tmp/app-bg-<id>.log.
 * Tasks live in memory for the lifetime of the server and keep running across turns.
 */
export class BgTaskService {
	private readonly tasks = new Map<string, BgTaskRecord>();

	constructor(private readonly workspaces: WorkspaceService) {}

	private append(rec: BgTaskRecord, chunk: string): void {
		rec.output += chunk;
		if (rec.output.length > MAX_OUTPUT_CHARS) rec.output = rec.output.slice(-MAX_OUTPUT_CHARS);
	}

	private trim(): void {
		if (this.tasks.size <= MAX_TASKS) return;
		const finished = [...this.tasks.values()]
			.filter((t) => t.status !== "running")
			.sort((a, b) => a.startedAt - b.startedAt);
		while (this.tasks.size > MAX_TASKS && finished.length > 0) {
			const oldest = finished.shift()!;
			this.tasks.delete(oldest.id);
		}
	}

	private view(rec: BgTaskRecord): Record<string, unknown> {
		return {
			taskId: rec.id,
			name: rec.name,
			status: rec.status,
			exitCode: rec.exitCode,
			pid: rec.pid,
			command: truncate(rec.command, 200),
			startedAt: rec.startedAt,
			...(rec.error ? { error: rec.error } : {}),
		};
	}

	async start(
		workspaceId: string,
		input: { command: string; name?: string; cwd?: string },
		options: { fullAccess?: boolean } = {},
	): Promise<ToolResult> {
		const workspace = await this.workspaces.getRecord(workspaceId);
		const fullAccess = options.fullAccess === true;
		const id = newId("bg");
		const name = input.name?.trim() || truncate(input.command, 40);
		const record: BgTaskRecord = {
			id,
			workspaceId,
			kind: workspace.kind,
			name,
			command: input.command,
			cwd: input.cwd ?? ".",
			startedAt: Date.now(),
			status: "running",
			output: "",
		};

		if (workspace.kind === "local") {
			let cwdAbs = resolve(workspace.path);
			if (input.cwd) {
				cwdAbs = resolve(workspace.path, input.cwd);
				if (!fullAccess) {
					const rel = relative(resolve(workspace.path), cwdAbs);
					if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
						return textResult("bg_task cwd must stay inside the workspace root.", true);
					}
				}
			}
			const shell = resolveLocalShell();
			if (!shell) return textResult("No shell available for background tasks (install Git for Windows or set APP_SHELL).", true);
			const spec = shell(input.command);
			if (!spec) return textResult("No usable shell for this command (set APP_SHELL to a bash path).", true);
			try {
				const child = spawn(spec.file, spec.args, {
					cwd: cwdAbs,
					env: execEnv(),
					windowsHide: true,
					stdio: ["ignore", "pipe", "pipe"],
				});
				record.child = child;
				record.pid = child.pid;
				record.cwd = input.cwd ?? ".";
				child.stdout?.on("data", (buf: Buffer) => this.append(record, buf.toString("utf8")));
				child.stderr?.on("data", (buf: Buffer) => this.append(record, buf.toString("utf8")));
				child.on("error", (err) => {
					record.status = "failed";
					record.error = err.message;
					this.append(record, `\n[bg_task error] ${err.message}\n`);
				});
				child.on("close", (code) => {
					if (record.status === "running") {
						record.status = code === 0 ? "exited" : "failed";
						record.exitCode = code ?? undefined;
						if (code !== 0 && code !== null) record.error = `exit code ${code}`;
					}
					record.child = undefined;
				});
			} catch (error) {
				return textResult(`Failed to start background task: ${describeError(error)}`, true);
			}
		} else {
			const backend = await this.workspaces.getBackend(workspaceId, fullAccess ? "full" : "workspace");
			const logPath = `/tmp/app-bg-${id}.log`;
			const wrapped = `nohup sh -c ${shellQuote(input.command)} > ${shellQuote(logPath)} 2>&1 < /dev/null & echo $!`;
			const res = await backend.exec(wrapped, { ...(input.cwd ? { cwd: input.cwd } : {}), timeoutMs: 15_000 });
			const pid = Number.parseInt(res.stdout.trim().split(/\s+/).pop() ?? "", 10);
			if (res.exitCode !== 0 || !Number.isFinite(pid) || pid <= 0) {
				return textResult(
					`Failed to start remote background task: ${truncate(res.stderr || res.stdout || `exit code ${res.exitCode}`, 400)}`,
					true,
				);
			}
			record.pid = pid;
			record.logPath = logPath;
			record.cwd = input.cwd ?? workspace.path;
		}

		this.tasks.set(id, record);
		this.trim();
		return textResult(
			`Started background task ${id} ("${name}", pid ${record.pid ?? "?"}). It keeps running across turns. Use bg_task with action:"output" (taskId:"${id}") to read logs, action:"list" to see all tasks, or action:"stop" to stop it.`,
			false,
			{ taskId: id, pid: record.pid, name, status: record.status },
		);
	}

	async list(workspaceId: string): Promise<ToolResult> {
		const list = [...this.tasks.values()]
			.filter((t) => t.workspaceId === workspaceId)
			.sort((a, b) => b.startedAt - a.startedAt);
		if (list.length === 0) return textResult("No background tasks in this workspace.", false, { tasks: [] });
		const now = Date.now();
		const lines = list.map(
			(t) =>
				`- ${t.id} "${t.name}" [${statusText(t)}] pid=${t.pid ?? "?"} age=${formatAge(now - t.startedAt)} cwd=${t.cwd} · ${truncate(t.command, 100)}${t.error && t.status !== "running" ? ` · ${truncate(t.error, 120)}` : ""}`,
		);
		return textResult(`Background tasks (${list.length}):\n${lines.join("\n")}`, false, { tasks: list.map((t) => this.view(t)) });
	}

	async output(workspaceId: string, taskId: string, lines: number): Promise<ToolResult> {
		const rec = this.tasks.get(taskId);
		if (!rec || rec.workspaceId !== workspaceId) {
			return textResult(`No background task "${taskId}" in this workspace. Use bg_task action:"list" to see task ids.`, true);
		}
		let text = rec.output;
		if (rec.kind === "ssh" && rec.logPath) {
			const backend = await this.workspaces.getBackend(workspaceId);
			const check = await backend.exec(
				`if kill -0 ${rec.pid ?? 0} 2>/dev/null; then echo running; else echo exited; fi`,
				{ timeoutMs: 10_000 },
			).catch(() => null);
			const alive = check?.stdout.trim() === "running";
			if (rec.status === "running" && !alive) {
				rec.status = "exited";
				rec.child = undefined;
			}
			const res = await backend.exec(
				`tail -n ${lines} ${shellQuote(rec.logPath)} 2>/dev/null | tail -c 180000`,
				{ timeoutMs: 15_000 },
			).catch((error) => ({ stdout: "", stderr: describeError(error), exitCode: 1 }));
			text = res.stdout || "";
		} else {
			text = tailLines(text, lines);
		}
		const body = text.trim() ? text : "(no output yet)";
		return textResult(
			`[bg task ${rec.id} "${rec.name}" · ${statusText(rec)} · pid ${rec.pid ?? "?"}]\n${body}`,
			false,
			{ taskId: rec.id, status: rec.status, exitCode: rec.exitCode, output: body },
		);
	}

	async stop(workspaceId: string, taskId: string): Promise<ToolResult> {
		const rec = this.tasks.get(taskId);
		if (!rec || rec.workspaceId !== workspaceId) {
			return textResult(`No background task "${taskId}" in this workspace.`, true);
		}
		if (rec.status !== "running") {
			return textResult(`Background task ${taskId} ("${rec.name}") is not running (${statusText(rec)}).`, false, { taskId, status: rec.status });
		}
		if (rec.kind === "local") {
			const child = rec.child;
			if (child && child.pid) {
				rec.status = "stopped";
				rec.child = undefined;
				if (process.platform === "win32") {
					await new Promise<void>((resolveKill) => {
						const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
						killer.on("close", () => resolveKill());
						killer.on("error", () => {
							try {
								child.kill();
							} catch {}
							resolveKill();
						});
						setTimeout(resolveKill, 3000);
					});
				} else {
					try {
						child.kill("SIGTERM");
					} catch {}
				}
			} else {
				rec.status = "stopped";
			}
		} else {
			rec.status = "stopped";
			const backend = await this.workspaces.getBackend(workspaceId).catch(() => null);
			if (backend) {
				await backend
					.exec(`pkill -TERM -P ${rec.pid ?? 0} 2>/dev/null; kill -TERM ${rec.pid ?? 0} 2>/dev/null; true`, { timeoutMs: 10_000 })
					.catch(() => null);
			}
		}
		return textResult(`Stopped background task ${taskId} ("${rec.name}").`, false, { taskId, status: rec.status });
	}

	// ---- host API (top bar 后台任务 modal): all workspaces, no per-conversation scoping ----

	/** Every tracked background task across all workspaces: running first, then newest first. */
	async listAll(): Promise<BgTaskInfo[]> {
		const records = [...this.tasks.values()].sort((a, b) => {
			const ar = a.status === "running" ? 0 : 1;
			const br = b.status === "running" ? 0 : 1;
			if (ar !== br) return ar - br;
			return b.startedAt - a.startedAt;
		});
		const names = new Map<string, string>();
		const out: BgTaskInfo[] = [];
		for (const rec of records) {
			let workspaceName = names.get(rec.workspaceId);
			if (workspaceName === undefined) {
				try {
					workspaceName = (await this.workspaces.getRecord(rec.workspaceId)).name;
				} catch {
					workspaceName = rec.workspaceId;
				}
				names.set(rec.workspaceId, workspaceName);
			}
			out.push({
				taskId: rec.id,
				workspaceId: rec.workspaceId,
				workspaceName,
				kind: rec.kind,
				name: rec.name,
				command: truncate(rec.command, 400),
				cwd: rec.cwd,
				status: rec.status as BgTaskRunStatus,
				startedAt: rec.startedAt,
				...(rec.exitCode !== undefined ? { exitCode: rec.exitCode } : {}),
				...(rec.pid !== undefined ? { pid: rec.pid } : {}),
				...(rec.error ? { error: rec.error } : {}),
			});
		}
		return out;
	}

	/** Read the tail output of a task by id (used by the modal's expandable output panel). */
	async outputAny(taskId: string, lines: number): Promise<BgTaskOutputView | null> {
		const rec = this.tasks.get(taskId);
		if (!rec) return null;
		const wanted = Math.max(1, Math.min(2000, Math.floor(lines) || 200));
		const res = await this.output(rec.workspaceId, taskId, wanted);
		const details = (res.details ?? {}) as { status?: BgTaskRunStatus; exitCode?: number; output?: string };
		return {
			taskId,
			status: details.status ?? rec.status,
			...(details.exitCode !== undefined ? { exitCode: details.exitCode } : {}),
			output: details.output ?? "",
		};
	}

	async stopAny(taskId: string): Promise<{ ok: boolean; error?: string }> {
		const rec = this.tasks.get(taskId);
		if (!rec) return { ok: false, error: "Background task not found" };
		const res = await this.stop(rec.workspaceId, taskId);
		if (res.isError) {
			const text = res.content
				.filter((b): b is Extract<typeof b, { type: "text" }> => b.type === "text")
				.map((b) => b.text)
				.join("\n");
			return { ok: false, error: text || "Could not stop background task" };
		}
		return { ok: true };
	}

	/** Forget finished tasks (running tasks are kept). */
	clearFinished(): void {
		for (const [id, rec] of [...this.tasks.entries()]) {
			if (rec.status !== "running") this.tasks.delete(id);
		}
	}

	/** Kill local child processes on server shutdown (remote nohup processes are left to their host). */
	shutdown(): void {
		for (const rec of this.tasks.values()) {
			if (rec.status === "running" && rec.child) {
				try {
					rec.child.kill();
				} catch {}
			}
		}
	}
}
