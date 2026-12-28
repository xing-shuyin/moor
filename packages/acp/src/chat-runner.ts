import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { Readable, Writable } from "node:stream";
import * as acp from "@agentclientprotocol/sdk";
import { errorMessage } from "./errors.js";
import { normalizeChatConfigOptions, resolveModelConfigOption } from "./session-config.js";
import { childEnvironment, killProcessTree, spawnSpec, type InitInfo, type RunOutcome } from "./runner.js";
import type { ProfileConfig } from "./types.js";
import { ACP_BRIDGE_SESSION_GUIDE } from "./chat-bridge-guide.js";
import { SERVER_NAME, VERSION } from "./version.js";

export interface ChatWorkerJob {
	prompt: string;
	onUpdate(update: acp.SessionUpdate): void;
	onPermission(params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse>;
}

export interface StartChatWorkerOptions {
	agent: string;
	profile: ProfileConfig;
	cwd: string;
	onInit?: (info: InitInfo) => void;
	onSession?: (sessionId: string) => void;
	extraMcpServers?: Array<{ name: string; command: string; args: string[]; env: Array<{ name: string; value: string }> }>;
	/** Called with the initial session `configOptions` and after every config-option change. */
	onConfigOptions?: (options: unknown) => void;
	/** Model to select via session/set_config_option before the first prompt. */
	model?: string;
}

export interface ChatWorkerHandle {
	/** Submit one prompt. The worker accepts at most one active job at a time. */
	prompt(job: ChatWorkerJob): Promise<RunOutcome>;
	/** Ask the agent to cancel the current turn (graceful ACP cancel, force-kill after 2s). */
	cancel(): void;
	/** Change one ACP session configuration option (model / effort / mode ...). */
	setConfigOption(configId: string, value: string | boolean): Promise<unknown>;
	/** Close the worker and reject any active/pending job. */
	close(): void;
	/** Resolves when the worker process/connection has fully cleaned up (never rejects). */
	closed: Promise<void>;
}

interface QueueItem {
	job: ChatWorkerJob;
	resolve: (outcome: RunOutcome) => void;
	reject: (error: Error) => void;
}

const CANCELLED_PERMISSION: acp.RequestPermissionResponse = { outcome: { outcome: "cancelled" } };

/**
 * Runs a long-lived ACP worker session for an independent ACP chat:
 * spawn once -> initialize -> session/new once -> sequential session/prompt turns -> cleanup on close.
 *
 * Unlike runAcpTask (one fresh worker per task), this keeps the ACP session alive across turns so
 * follow-up messages continue the same agent conversation. It deliberately does not attach the
 * delegate MCP bridge; independent chats talk only to the selected agent.
 */
export function startAcpChatWorker(options: StartChatWorkerOptions): ChatWorkerHandle {
	const { profile } = options;

	let child: ChildProcessWithoutNullStreams | null = null;
	let ctxRef: acp.ClientContext | null = null;
	let sessionId: string | null = null;
	let closing = false;
	let cancelRequested = false;
	let forceTimer: NodeJS.Timeout | null = null;
	let rejectRace: ((error: Error) => void) | null = null;
	let rejectSpawn: ((error: Error) => void) | null = null;
	let stderrTail = "";
	let activeItem: QueueItem | null = null;
	let pendingItem: QueueItem | null = null;
	let wakeLoop: (() => void) | null = null;
	let resolveClosed: () => void = () => {};
	const closed = new Promise<void>((resolve) => {
		resolveClosed = resolve;
	});
	let sessionReadySettled = false;
	let resolveSessionReady: () => void = () => {};
	let rejectSessionReady: (error: Error) => void = () => {};
	const sessionReady = new Promise<void>((resolve, reject) => {
		resolveSessionReady = resolve;
		rejectSessionReady = reject;
	});
	// Control calls may await sessionReady before anyone observes the rejection; never leak an unhandled rejection.
	sessionReady.catch(() => {});
	const markSessionReady = () => {
		if (sessionReadySettled) return;
		sessionReadySettled = true;
		resolveSessionReady();
	};
	const failSessionReady = (error: Error) => {
		if (sessionReadySettled) return;
		sessionReadySettled = true;
		rejectSessionReady(error);
	};

	const clearForceTimer = () => {
		if (forceTimer) {
			clearTimeout(forceTimer);
			forceTimer = null;
		}
	};

	const forceKill = () => {
		clearForceTimer();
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

	const wake = () => {
		const resume = wakeLoop;
		wakeLoop = null;
		resume?.();
	};

	const takePending = async (): Promise<QueueItem | null> => {
		for (;;) {
			if (closing) return null;
			if (pendingItem) {
				const item = pendingItem;
				pendingItem = null;
				return item;
			}
			await new Promise<void>((resolve) => {
				wakeLoop = resolve;
			});
		}
	};

	const prompt = (job: ChatWorkerJob): Promise<RunOutcome> => {
		if (closing) return Promise.reject(new Error("chat worker closed"));
		if (activeItem || pendingItem) return Promise.reject(new Error("chat worker is busy"));
		return new Promise<RunOutcome>((resolve, reject) => {
			pendingItem = { job, resolve, reject };
			wake();
		});
	};

	const setConfigOption = async (configId: string, value: string | boolean): Promise<unknown> => {
		if (closing) throw new Error("chat worker closed");
		await sessionReady;
		if (closing || !ctxRef || !sessionId) throw new Error("chat worker closed");
		const params =
			typeof value === "boolean"
				? { sessionId, configId, type: "boolean" as const, value }
				: { sessionId, configId, value };
		const result = await ctxRef.request(acp.methods.agent.session.setConfigOption, params as never);
		const configOptions = (result as { configOptions?: unknown } | null)?.configOptions;
		if (Array.isArray(configOptions)) options.onConfigOptions?.(configOptions);
		return configOptions;
	};


	const cancel = () => {
		if (cancelRequested || closing) return;
		cancelRequested = true;
		if (sessionId && ctxRef) {
			void ctxRef.notify(acp.methods.agent.session.cancel, { sessionId }).catch(() => {});
		}
		// Graceful ACP cancel first; if the agent does not stop, terminate the worker. The manager
		// will start a fresh worker/session on the next turn.
		clearForceTimer();
		forceTimer = setTimeout(() => {
			forceKill();
			rejectRace?.(new Error("task cancelled"));
		}, 2000);
		forceTimer.unref?.();
	};

	const close = () => {
		if (closing) return;
		closing = true;
		wake();
		forceKill();
		rejectRace?.(new Error("chat worker closed"));
	};

	const runner = (async (): Promise<void> => {
		const spec = spawnSpec(profile.command, profile.args ?? []);
		try {
			child = spawn(spec.command, spec.args, {
				cwd: options.cwd,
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

		const input = Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>;
		const output = Readable.toWeb(child.stdout!) as unknown as ReadableStream<Uint8Array>;
		const rawStream = acp.ndJsonStream(input, output);
		const stream: acp.Stream = {
			writable: rawStream.writable,
			readable: rawStream.readable.pipeThrough(
				new TransformStream<acp.AnyMessage, acp.AnyMessage>({
					transform(message, controller) {
						if ("method" in message && message.method === acp.methods.client.session.update) {
							const wire = message as { params?: { update?: unknown } | null };
							const params = wire.params;
							const update = params && typeof params === "object" ? params.update : undefined;
							const job = activeItem?.job;
							if (job) {
								try {
									if (update && typeof update === "object") job.onUpdate(update as acp.SessionUpdate);
									else job.onUpdate({ sessionUpdate: "invalid_session_update", params } as unknown as acp.SessionUpdate);
								} catch {
									// A normalization problem must never break the ACP connection.
								}
							}
							return;
						}
						controller.enqueue(message);
					},
				}),
			),
		};

		const app = acp
			.client({ name: SERVER_NAME })
			.onRequest(acp.methods.client.session.requestPermission, (ctx) => {
				const job = activeItem?.job;
				return job ? job.onPermission(ctx.params) : Promise.resolve(CANCELLED_PERMISSION);
			});

		const forced = new Promise<never>((_, reject) => {
			rejectRace = reject;
		});
		forced.catch(() => {});

		const runPromise = app.connectWith(stream, async (ctx) => {
			ctxRef = ctx;
			if (closing) throw new Error("chat worker closed");
			if (cancelRequested) throw new Error("task cancelled");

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
			options.onInit?.({
				protocolVersion: init.protocolVersion,
				agentInfo: init.agentInfo ?? undefined,
				authMethods: init.authMethods ?? undefined,
			});
			if (closing) throw new Error("chat worker closed");
			if (cancelRequested) throw new Error("task cancelled");

			if (profile.authMethodId) {
				await ctx.request(acp.methods.agent.authenticate, { methodId: profile.authMethodId });
			}
			if (closing) throw new Error("chat worker closed");
			if (cancelRequested) throw new Error("task cancelled");

			const authMethodIds = Array.isArray(init.authMethods)
				? init.authMethods
						.map((method) => (method && typeof method === "object" && typeof (method as { id?: unknown }).id === "string" ? (method as { id: string }).id : ""))
						.filter((id) => id.length > 0)
				: [];
			try {
				const supportsSystemPrompt = Boolean(init.agentCapabilities?.sessionCapabilities?.systemPrompt);
				const mcpList = options.extraMcpServers ?? [];
				const session = await ctx.buildSession({ cwd: options.cwd, mcpServers: mcpList, ...(supportsSystemPrompt && mcpList.length > 0 ? { systemPrompt: { mode: "append" as const, content: [{ type: "text", text: ACP_BRIDGE_SESSION_GUIDE }] } } : {}) }).start();
				sessionId = session.sessionId;
				options.onSession?.(session.sessionId);
				let currentConfigOptions = (session.newSessionResponse as { configOptions?: unknown } | null)?.configOptions;
				if (Array.isArray(currentConfigOptions)) options.onConfigOptions?.(currentConfigOptions);
				if (options.model && !cancelRequested) {
					const resolved = resolveModelConfigOption(normalizeChatConfigOptions(currentConfigOptions), options.model);
					if (resolved.currentValue !== resolved.value) {
						const cfgResult = await ctx.request(acp.methods.agent.session.setConfigOption, {
							sessionId: session.sessionId,
							configId: resolved.configId,
							value: resolved.value,
						} as never);
						const nextConfigOptions = (cfgResult as { configOptions?: unknown } | null)?.configOptions;
						if (Array.isArray(nextConfigOptions)) {
							currentConfigOptions = nextConfigOptions;
							options.onConfigOptions?.(nextConfigOptions);
						}
					}
				}
				markSessionReady();
				if (closing) throw new Error("chat worker closed");
				if (cancelRequested) throw new Error("task cancelled");

				for (;;) {
					const item = await takePending();
					if (!item) return;
					activeItem = item;
					cancelRequested = false;
					clearForceTimer();

					const promptPromise = session.prompt(item.job.prompt);
					promptPromise.catch(() => {});
					let stopReason = "end_turn";
					for (;;) {
						const message = await session.nextUpdate();
						if (message.kind === "stop") {
							stopReason = message.stopReason;
							break;
						}
					}
					activeItem = null;
					cancelRequested = false;
					clearForceTimer();
					item.resolve({ stopReason, protocolVersion: init.protocolVersion });
				}
			} catch (error) {
				const message = errorMessage(error);
				if (!profile.authMethodId && authMethodIds.length > 0 && !cancelRequested && !closing && /auth(?:entication)? required|unauthori[sz]ed|\b401\b/i.test(message)) {
					throw new Error(`${message} (agent advertises auth methods: ${authMethodIds.join(", ")}; configure profile.authMethodId if authentication is required)`);
				}
				throw error;
			}
		});
		runPromise.catch(() => {});
		await Promise.race([runPromise, forced, spawnFailed]);
	})();

	const finished = (async () => {
		let failure: Error | null = null;
		try {
			await runner;
		} catch (error) {
			let message = errorMessage(error);
			if (!closing && !cancelRequested) {
				const stderr = stderrTail.trim();
				if (stderr) message = `${message} (agent stderr: ${stderr.slice(-1000)})`;
			}
			failure = new Error(message);
		} finally {
			failSessionReady(failure ?? new Error("chat worker closed"));
			clearForceTimer();
			rejectRace = null;
			rejectSpawn = null;
			ctxRef = null;
			sessionId = null;
			forceKill();
			const active = activeItem as QueueItem | null;
			activeItem = null;
			const pending = pendingItem as QueueItem | null;
			pendingItem = null;
			const closeError = failure ?? new Error("chat worker closed");
			try {
				active?.reject(closeError);
			} catch {}
			try {
				pending?.reject(closeError);
			} catch {}
			resolveClosed();
		}
	})();
	finished.catch(() => {});

	return { prompt, cancel, setConfigOption, close, closed };
}
