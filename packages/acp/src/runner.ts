import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { errorMessage } from "./errors.js";
import { normalizeChatConfigOptions, resolveModelConfigOption } from "./session-config.js";
import type { GatewayLimits, ProfileConfig, TaskRecord } from "./types.js";
import { DELEGATE_MCP_NAME, SERVER_NAME, VERSION } from "./version.js";

export interface DelegateRuntime {
	/** Base HTTP URL of the gateway's loopback callback server reachable from ACP worker processes. */
	url: string;
	/** Per-task delegate token. */
	token: string;
	/** Absolute path to the standalone delegate MCP stdio bridge script. */
	mcpScript: string;
	/** Maximum wait accepted by the delegate MCP tools. */
	waitMaxSec: number;
}

export interface InitInfo {
	protocolVersion: number;
	agentInfo?: unknown;
	authMethods?: unknown;
}

export interface RunTaskOptions {
	task: TaskRecord;
	profile: ProfileConfig;
	limits: GatewayLimits;
	delegate?: DelegateRuntime;
	onInit(info: InitInfo): void;
	onSession(sessionId: string): void;
	onModelApplied?: (model: string) => void;
	onUpdate(update: acp.SessionUpdate): void;
	onPermission(params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse>;
}

export interface RunOutcome {
	stopReason: string;
	protocolVersion?: number;
}

export interface RunHandle {
	promise: Promise<RunOutcome>;
	cancel(reason: "user" | "timeout"): void;
	forceKill(): void;
}

function quoteWinArg(value: string): string {
	if (value.length > 0 && /^[A-Za-z0-9_./:\\@%+=,-]+$/.test(value)) return value;
	return `"${value.replace(/"/g, '\\"')}"`;
}

/** Windows cannot spawn npx.cmd / .bat shims directly; wrap them through cmd.exe. */
export function spawnSpec(command: string, args: string[]): { command: string; args: string[] } {
	if (process.platform !== "win32") return { command, args };
	const directExe = /\.exe$/i.test(command) || (/[\\/]/.test(command) && existsSync(command) && !/\.(cmd|bat)$/i.test(command));
	if (directExe) return { command, args };
	const line = [command, ...args].map(quoteWinArg).join(" ");
	return { command: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${line}"`] };
}

export function childEnvironment(profile: ProfileConfig): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...process.env };
	// Never leak gateway control-plane settings to ACP worker processes. The delegate MCP
	// configuration arrives only through the explicit session/new mcpServers entry.
	delete env.ACP_GATEWAY_TOKEN;
	delete env.ACP_GATEWAY_DELEGATE_TOKEN;
	delete env.ACP_GATEWAY_HOME;
	delete env.ACP_GATEWAY_PORT;
	delete env.ACP_GATEWAY_HOST;
	delete env.ACP_GATEWAY_URL;
	delete env.ACP_GATEWAY_WAIT_MAX_SEC;
	delete env.ACP_GATEWAY_CLI;
	delete env.ACP_GATEWAY_EXEC_ARGV;
	for (const [key, value] of Object.entries(profile.env ?? {})) env[key] = String(value);
	return env;
}

function buildDelegateServer(delegate: DelegateRuntime): acp.McpServerStdio {
	// In a SEA binary process.execPath is Moor itself, so run the extracted script
	// through the user's Node runtime instead of re-launching Moor's server entry.
	const seaScript = process.env.MOOR_DELEGATE_MCP_SCRIPT?.trim();
	const nodeBin = process.env.MOOR_NODE_BIN?.trim() || "node";
	return {
		name: DELEGATE_MCP_NAME,
		command: seaScript ? nodeBin : process.execPath,
		args: [seaScript || delegate.mcpScript],
		env: [
			{ name: "ACP_GATEWAY_URL", value: delegate.url },
			{ name: "ACP_GATEWAY_DELEGATE_TOKEN", value: delegate.token },
			{ name: "ACP_GATEWAY_WAIT_MAX_SEC", value: String(delegate.waitMaxSec) },
		],
	};
}

export function killProcessTree(child: ChildProcess | null): void {
	if (!child || !child.pid) return;
	if (child.exitCode !== null || child.signalCode !== null) return;
	if (process.platform === "win32") {
		try {
			const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
			killer.on("error", () => {
				try {
					child.kill();
				} catch {}
			});
			killer.unref?.();
		} catch {
			try {
				child.kill();
			} catch {}
		}
		return;
	}
	try {
		process.kill(-child.pid, "SIGTERM");
	} catch {
		try {
			child.kill("SIGTERM");
		} catch {}
	}
	const timer = setTimeout(() => {
		if (child.exitCode !== null || child.signalCode !== null) return;
		try {
			process.kill(-child.pid!, "SIGKILL");
		} catch {}
	}, 800);
	timer.unref?.();
}

/**
 * Runs one ACP prompt turn as a fresh worker process:
 * spawn -> initialize -> (authenticate) -> session/new (with delegate MCP) -> session/prompt -> collect updates -> cleanup.
 */
export function runAcpTask(options: RunTaskOptions): RunHandle {
	const { task, profile, limits, delegate } = options;

	let child: ChildProcessWithoutNullStreams | null = null;
	let ctxRef: acp.ClientContext | null = null;
	let sessionId: string | null = null;
	let cancelReason: "user" | "timeout" | null = null;
	let forceTimer: NodeJS.Timeout | null = null;
	let rejectRace: ((error: Error) => void) | null = null;
	let rejectSpawn: ((error: Error) => void) | null = null;
	let stderrTail = "";

	const clearForceTimer = () => {
		if (forceTimer) {
			clearTimeout(forceTimer);
			forceTimer = null;
		}
	};

	const forceKill = () => {
		if (forceTimer) clearTimeout(forceTimer);
		if (child) {
			killProcessTree(child);
			try {
				child.stdin?.destroy();
			} catch {}
			try {
				child.stdout?.destroy();
			} catch {}
			try {
				child.stderr?.destroy();
			} catch {}
		}
	};

	const cancel = (reason: "user" | "timeout") => {
		if (cancelReason) return;
		cancelReason = reason;
		if (sessionId && ctxRef) {
			void ctxRef.notify(acp.methods.agent.session.cancel, { sessionId }).catch(() => {});
		}
		// Graceful ACP cancel first; force-close the worker if the agent does not comply.
		forceTimer = setTimeout(() => {
			forceKill();
			rejectRace?.(new Error(reason === "timeout" ? "task timed out" : "task cancelled"));
		}, 2000);
		forceTimer.unref?.();
	};

	const promise = (async (): Promise<RunOutcome> => {
		const spec = spawnSpec(profile.command, profile.args ?? []);
		try {
			child = spawn(spec.command, spec.args, {
				cwd: task.cwd,
				env: childEnvironment(profile),
				stdio: ["pipe", "pipe", "pipe"],
				windowsHide: true,
				detached: process.platform !== "win32",
			});
		} catch (error) {
			throw new Error(`failed to start ACP agent "${profile.id}": ${errorMessage(error)}`);
		}

		const spawnFailed = new Promise<never>((_, reject) => {
			rejectSpawn = reject;
		});
		spawnFailed.catch(() => {});
		child.on("error", (error) => {
			rejectSpawn?.(new Error(`ACP agent "${profile.id}" process error: ${error.message}`));
		});
		child.stderr?.on("data", (chunk: Buffer | string) => {
			stderrTail = `${stderrTail}${String(chunk)}`.slice(-4000);
		});

		const mcpServers: acp.McpServer[] = delegate ? [buildDelegateServer(delegate)] : [];
		const input = Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>;
		const output = Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>;
		const rawStream = acp.ndJsonStream(input, output);
		// Intercept every session/update before the SDK's typed router sees it. This keeps unknown
		// future/vendor update variants intact and avoids the v1 schema parser dropping them.
		// The SDK ActiveSession is still used for the prompt/stop lifecycle.
		const stream: acp.Stream = {
			writable: rawStream.writable,
			readable: rawStream.readable.pipeThrough(
				new TransformStream<acp.AnyMessage, acp.AnyMessage>({
					transform(message, controller) {
						if ("method" in message && message.method === acp.methods.client.session.update) {
							const wire = message as { params?: { update?: unknown } | null };
							const params = wire.params;
							const update = params && typeof params === "object" ? params.update : undefined;
							if (update && typeof update === "object") {
								try {
									options.onUpdate(update as acp.SessionUpdate);
								} catch {
									// Never let a normalization problem break the ACP connection.
								}
							} else {
								try {
									options.onUpdate({ sessionUpdate: "invalid_session_update", params } as unknown as acp.SessionUpdate);
								} catch {}
							}
							return; // do not forward; the gateway consumes session/update directly
						}
						controller.enqueue(message);
					},
				}),
			),
		};

		const app = acp
			.client({ name: SERVER_NAME })
			.onRequest(acp.methods.client.session.requestPermission, (ctx) => options.onPermission(ctx.params));

		const forced = new Promise<never>((_, reject) => {
			rejectRace = reject;
		});
		forced.catch(() => {});

		const runPromise = app.connectWith(stream, async (ctx) => {
			ctxRef = ctx;
			if (cancelReason) throw new Error("task cancelled before start");

			const init = await ctx.request(acp.methods.agent.initialize, {
				protocolVersion: acp.PROTOCOL_VERSION,
				clientCapabilities: {
					fs: { readTextFile: false, writeTextFile: false },
					terminal: false,
				},
				clientInfo: { name: SERVER_NAME, version: VERSION },
			});
			if (init.protocolVersion !== acp.PROTOCOL_VERSION) {
				throw new Error(`unsupported ACP protocol version ${String(init.protocolVersion)} (gateway supports v${acp.PROTOCOL_VERSION})`);
			}
			options.onInit({
				protocolVersion: init.protocolVersion,
				agentInfo: init.agentInfo ?? undefined,
				authMethods: init.authMethods ?? undefined,
			});
			if (cancelReason) throw new Error("task cancelled");

			if (profile.authMethodId) {
				await ctx.request(acp.methods.agent.authenticate, { methodId: profile.authMethodId });
			}
			if (cancelReason) throw new Error("task cancelled");

			const authMethodIds = Array.isArray(init.authMethods)
				? init.authMethods
						.map((method) => (method && typeof method === "object" && typeof (method as { id?: unknown }).id === "string" ? (method as { id: string }).id : ""))
						.filter((id) => id.length > 0)
				: [];
			try {
				return await ctx
					.buildSession({ cwd: task.cwd, mcpServers })
					.withSession(async (session) => {
						sessionId = session.sessionId;
						options.onSession(session.sessionId);
						if (cancelReason) throw new Error("task cancelled");

						if (task.model) {
							let rawConfig = (session.newSessionResponse as { configOptions?: unknown } | null)?.configOptions;
							let resolved = resolveModelConfigOption(normalizeChatConfigOptions(rawConfig), task.model);
							if (resolved.currentValue !== resolved.value) {
								const cfgResult = await ctx.request(acp.methods.agent.session.setConfigOption, {
									sessionId: session.sessionId,
									configId: resolved.configId,
									value: resolved.value,
								} as never);
								rawConfig = (cfgResult as { configOptions?: unknown } | null)?.configOptions;
								if (Array.isArray(rawConfig)) {
									resolved = resolveModelConfigOption(normalizeChatConfigOptions(rawConfig), resolved.value);
								}
							}
							options.onModelApplied?.(resolved.value);
						}

						const promptPromise = session.prompt(task.prompt);
						promptPromise.catch(() => {});
						for (;;) {
							const message = await session.nextUpdate();
							if (message.kind === "stop") {
								return { stopReason: message.stopReason, protocolVersion: init.protocolVersion };
							}
							// session/update notifications are consumed in the raw stream transform above.
						}
					});
			} catch (error) {
				const message = errorMessage(error);
				if (!profile.authMethodId && authMethodIds.length > 0 && !cancelReason && /auth(?:entication)? required|unauthori[sz]ed|\b401\b/i.test(message)) {
					throw new Error(`${message} (agent advertises auth methods: ${authMethodIds.join(", ")}; configure profile.authMethodId if authentication is required)`);
				}
				throw error;
			}
		});
		runPromise.catch(() => {});

		try {
			return await Promise.race([runPromise, forced, spawnFailed]);
		} catch (error) {
			clearForceTimer();
			if (cancelReason) {
				// Cancellation/timeout is classified by the manager; keep a meaningful cause here.
				throw new Error(cancelReason === "timeout" ? "task timed out" : "task cancelled");
			}
			const message = errorMessage(error);
			const stderr = stderrTail.trim();
			throw new Error(stderr ? `${message} (agent stderr: ${stderr.slice(-1000)})` : message);
		} finally {
			clearForceTimer();
			rejectRace = null;
			rejectSpawn = null;
			forceKill();
		}
	})();

	// Timers inside the runner must not keep short-lived CLI processes alive after the task settles.
	promise.finally(() => clearForceTimer()).catch(() => {});

	return {
		promise,
		cancel,
		forceKill: () => {
			forceKill();
			rejectRace?.(new Error("task cancelled"));
		},
	};
}
