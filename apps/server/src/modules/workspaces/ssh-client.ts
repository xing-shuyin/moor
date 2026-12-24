import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { Client, type ClientChannel, type ConnectConfig, type SFTPWrapper } from "ssh2";
import type { ExecOptions, ExecResult } from "@app/engine";
import type { SshConnectionConfig } from "./types.js";
import { shellQuote } from "./paths.js";
import { describeError } from "../../infra/errors.js";

const MAX_OUTPUT_BYTES = 50 * 1024;

/** Trust-on-first-use host key pinning stored in the data directory. */
export class KnownHosts {
	private map: Record<string, string> | null = null;

	constructor(private readonly file: string) {}

	private load(): Record<string, string> {
		if (this.map) return this.map;
		try {
			this.map = JSON.parse(readFileSync(this.file, "utf8")) as Record<string, string>;
		} catch {
			this.map = {};
		}
		return this.map;
	}

	/** Returns true when the key is known and matches, or unknown (and pins it). */
	verify(key: string, fingerprint: string): boolean {
		const map = this.load();
		const existing = map[key];
		if (existing) return existing === fingerprint;
		map[key] = fingerprint;
		if (!existsSync(dirname(this.file))) mkdirSync(dirname(this.file), { recursive: true });
		writeFileSync(this.file, `${JSON.stringify(map, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		return true;
	}
}

function appendBounded(current: Buffer, chunk: Buffer): { next: Buffer; truncated: boolean } {
	const combined = Buffer.concat([current, chunk]);
	if (combined.length <= MAX_OUTPUT_BYTES) return { next: combined, truncated: false };
	return { next: combined.subarray(combined.length - MAX_OUTPUT_BYTES), truncated: true };
}

/**
 * One SSH connection per remote workspace: SFTP for file operations, exec channels for shell.
 * Reconnects lazily; host keys are pinned on first use.
 */
export class SshConnection {
	private client: Client | null = null;
	private sftpPromise: Promise<SFTPWrapper> | null = null;
	private connecting: Promise<Client> | null = null;

	constructor(
		readonly config: SshConnectionConfig,
		private readonly knownHosts: KnownHosts,
	) {}

	private connectOptions(): ConnectConfig {
		const key = `${this.config.host}:${this.config.port}`;
		const base: ConnectConfig = {
			host: this.config.host,
			port: this.config.port,
			username: this.config.username,
			readyTimeout: 15_000,
			keepaliveInterval: 15_000,
			keepaliveCountMax: 3,
			hostHash: "sha256",
			hostVerifier: (hashedKey: string | Buffer) => this.knownHosts.verify(key, String(hashedKey)),
		};
		if (this.config.authType === "privateKey") {
			if (!this.config.privateKeyPath) throw new Error("Private key path is required");
			return {
				...base,
				privateKey: readFileSync(this.config.privateKeyPath),
				...(this.config.passphrase ? { passphrase: this.config.passphrase } : {}),
			};
		}
		return { ...base, password: this.config.password ?? "" };
	}

	async getClient(): Promise<Client> {
		if (this.client) return this.client;
		if (!this.connecting) {
			this.connecting = new Promise<Client>((resolvePromise, rejectPromise) => {
				const client = new Client();
				// Permanent sink: a failed handshake or reset socket can emit more 'error' events after the
				// once-listeners below are removed — without a listener Node would crash the whole server.
				client.on("error", () => {});
				const cleanup = () => {
					client.removeListener("ready", onReady);
					client.removeListener("error", onError);
					client.removeListener("close", onClose);
				};
				const onReady = () => {
					cleanup();
					this.client = client;
					this.sftpPromise = null;
					client.on("close", () => {
						if (this.client === client) {
							this.client = null;
							this.sftpPromise = null;
						}
					});
					resolvePromise(client);
				};
				const onError = (err: Error) => {
					cleanup();
					try {
						client.end();
					} catch {}
					rejectPromise(err);
				};
				const onClose = () => {
					cleanup();
					rejectPromise(new Error("SSH connection closed before it was ready"));
				};
				client.once("ready", onReady);
				client.once("error", onError);
				client.once("close", onClose);
				try {
					client.connect(this.connectOptions());
				} catch (error) {
					cleanup();
					rejectPromise(error instanceof Error ? error : new Error(String(error)));
				}
			}).finally(() => {
				this.connecting = null;
			});
		}
		return this.connecting;
	}

	async getSftp(): Promise<SFTPWrapper> {
		if (!this.sftpPromise) {
			this.sftpPromise = this.getClient().then(
				(client) =>
					new Promise<SFTPWrapper>((resolvePromise, rejectPromise) => {
						client.sftp((err, sftp) => {
							if (err) rejectPromise(err);
							else resolvePromise(sftp);
						});
					}),
			);
			this.sftpPromise.catch(() => {
				this.sftpPromise = null;
			});
		}
		return this.sftpPromise;
	}

	/** Run a command on the remote host in `cwd`; never rejects (mirrors the engine ExecResult contract). */
	exec(command: string, cwd: string, opts: ExecOptions = {}): Promise<ExecResult> {
		const timeoutMs = Math.min(Math.max(opts.timeoutMs ?? 120_000, 1000), 3_600_000);
		const full = `cd -- ${shellQuote(cwd)} && ${command}`;
		return new Promise<ExecResult>((resolvePromise) => {
			let settled = false;
			let channel: ClientChannel | null = null;
			let stdout: Buffer = Buffer.alloc(0);
			let stderr: Buffer = Buffer.alloc(0);
			let stdoutTruncated = false;
			let stderrTruncated = false;
			let timedOut = false;
			let aborted = false;

			const finish = (exitCode: number) => {
				if (settled) return;
				settled = true;
				clearTimeout(timer);
				opts.signal?.removeEventListener("abort", onAbort);
				const decode = (buf: Buffer, truncated: boolean, label: string) => {
					const text = buf.toString("utf8");
					return truncated ? `[...${label} truncated to last 50KB...]\n${text}` : text;
				};
				resolvePromise({
					exitCode,
					stdout: decode(stdout, stdoutTruncated, "output"),
					stderr: decode(stderr, stderrTruncated, "stderr"),
					timedOut,
					aborted,
				});
			};

			const killChannel = () => {
				try {
					channel?.signal("TERM");
				} catch {}
				try {
					channel?.close();
				} catch {}
			};
			const timer = setTimeout(() => {
				timedOut = true;
				killChannel();
			}, timeoutMs);
			const onAbort = () => {
				aborted = true;
				killChannel();
			};
			if (opts.signal?.aborted) {
				resolvePromise({ exitCode: -1, stdout: "", stderr: "Aborted", timedOut: false, aborted: true });
				return;
			}
			opts.signal?.addEventListener("abort", onAbort, { once: true });

			this.getClient()
				.then((client) => {
					if (settled) return;
					client.exec(full, (err, stream) => {
						if (err) {
							stderr = Buffer.concat([stderr, Buffer.from(err.message)]);
							finish(-1);
							return;
						}
						channel = stream;
						stream.on("data", (chunk: Buffer) => {
							const res = appendBounded(stdout, chunk);
							stdout = res.next;
							if (res.truncated) stdoutTruncated = true;
						});
						stream.stderr.on("data", (chunk: Buffer) => {
							const res = appendBounded(stderr, chunk);
							stderr = res.next;
							if (res.truncated) stderrTruncated = true;
						});
						stream.on("close", (code: number | null) => finish(typeof code === "number" ? code : -1));
						stream.on("error", (streamErr: Error) => {
							stderr = Buffer.concat([stderr, Buffer.from(streamErr.message)]);
							finish(-1);
						});
					});
				})
				.catch((err: unknown) => {
					const message = describeError(err);
					stderr = Buffer.concat([stderr, Buffer.from(`SSH connection failed: ${message}`)]);
					finish(-1);
				});
		});
	}

	/** Open an interactive remote shell channel (PTY-backed) for the terminal dock. */
	async shell(cols: number, rows: number): Promise<ClientChannel> {
		const client = await this.getClient();
		return new Promise<ClientChannel>((resolvePromise, rejectPromise) => {
			client.shell({ term: "xterm-256color", cols, rows }, (err, stream) => {
				if (err) rejectPromise(err);
				else resolvePromise(stream);
			});
		});
	}

	dispose(): void {
		try {
			this.client?.end();
		} catch {}
		this.client = null;
		this.sftpPromise = null;
	}
}
