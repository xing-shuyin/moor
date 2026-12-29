import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import type { HealthStatus } from "@app/protocol";
import { appName, legacyAppNames } from "../identity.js";

/** Contents of `<dataDir>/<app>.lock`: identifies the single running server for a data directory. */
export interface InstanceLockInfo {
	readonly pid: number;
	readonly port: number;
	readonly host: string;
	readonly version: string;
	readonly dataDir: string;
	readonly startedAt: number;
	/** Unique per acquisition (guards against releasing a lock that another process re-acquired). */
	readonly token: string;
}

export type InstanceLockInput = Omit<InstanceLockInfo, "pid" | "dataDir" | "startedAt" | "token"> & {
	readonly pid?: number;
	readonly startedAt?: number;
	readonly token?: string;
};

export class InstanceLockError extends Error {
	readonly code = "instance_locked";
	constructor(readonly info: InstanceLockInfo, dataDir: string) {
		super(`${appName()} is already running for data dir "${dataDir}" (pid ${info.pid}, ${info.host}:${info.port})`);
		this.name = "InstanceLockError";
	}
}

export interface InstanceLock {
	readonly path: string;
	readonly info: InstanceLockInfo;
	release(): Promise<void>;
}

export function lockPath(dataDir: string, name: string = appName()): string {
	return join(dataDir, `${name}.lock`);
}

/** Whether a process id is currently alive (signal 0 probe; EPERM still means "exists"). */
export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

async function readLockFile(file: string, dataDir: string): Promise<InstanceLockInfo | null> {
	let raw = "";
	try {
		raw = await readFile(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
		throw error;
	}
	try {
		const parsed = JSON.parse(raw) as Partial<InstanceLockInfo>;
		if (!parsed || typeof parsed !== "object") return null;
		if (typeof parsed.pid !== "number" || !Number.isFinite(parsed.pid)) return null;
		return {
			pid: parsed.pid,
			port: typeof parsed.port === "number" ? parsed.port : 0,
			host: typeof parsed.host === "string" ? parsed.host : "127.0.0.1",
			version: typeof parsed.version === "string" ? parsed.version : "",
			dataDir: typeof parsed.dataDir === "string" ? parsed.dataDir : dataDir,
			startedAt: typeof parsed.startedAt === "number" ? parsed.startedAt : 0,
			token: typeof parsed.token === "string" ? parsed.token : "",
		};
	} catch {
		return null;
	}
}

export async function readLockInfo(dataDir: string): Promise<InstanceLockInfo | null> {
	return readLockFile(lockPath(dataDir), dataDir);
}

/** Current lock, or one left behind by an earlier release (read-only compatibility). */
export async function readAnyLockInfo(dataDir: string): Promise<InstanceLockInfo | null> {
	for (const name of [appName(), ...legacyAppNames()]) {
		const info = await readLockFile(lockPath(dataDir, name), dataDir);
		if (info) return info;
	}
	return null;
}

/**
 * Acquire the per-data-dir single-instance lock.
 * - Writes `<dataDir>/<app>.lock` with `wx` (atomic create).
 * - If a live owner (current or earlier release) already holds it, throws `InstanceLockError`.
 * - A stale lock (dead pid / unreadable content) is removed and re-acquired once.
 */
export async function acquireInstanceLock(dataDir: string, input: InstanceLockInput): Promise<InstanceLock> {
	await mkdir(dataDir, { recursive: true });
	for (const legacy of legacyAppNames()) {
		const legacyInfo = await readLockFile(lockPath(dataDir, legacy), dataDir);
		if (legacyInfo && isProcessAlive(legacyInfo.pid)) throw new InstanceLockError(legacyInfo, dataDir);
	}
	const file = lockPath(dataDir);
	const info: InstanceLockInfo = {
		pid: input.pid ?? process.pid,
		port: input.port,
		host: input.host,
		version: input.version,
		dataDir,
		startedAt: input.startedAt ?? Date.now(),
		token: input.token ?? randomUUID(),
	};
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const handle = await open(file, "wx");
			try {
				await handle.writeFile(`${JSON.stringify(info, null, 2)}\n`, "utf8");
			} finally {
				await handle.close();
			}
			let released = false;
			return {
				path: file,
				info,
				release: async () => {
					if (released) return;
					released = true;
					const current = await readLockFile(file, dataDir).catch(() => null);
					if (!current) return;
					if (current.pid === info.pid && current.startedAt === info.startedAt && current.token === info.token) {
						await rm(file, { force: true });
					}
				},
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			const existing = await readLockInfo(dataDir);
			if (existing && isProcessAlive(existing.pid)) {
				throw new InstanceLockError(existing, dataDir);
			}
			// Stale lock: remove and retry once (another starter may race us; the next EEXIST surfaces as locked).
			await rm(file, { force: true });
		}
	}
	throw new Error(`Unable to acquire instance lock at "${file}"`);
}

export interface InstanceStatus {
	/** True only when a lock exists AND its owner pid is alive. */
	running: boolean;
	lock?: InstanceLockInfo;
	/** Lock file existed but its owner is gone (safe to start; newest server will overwrite it). */
	stale?: boolean;
	health?: HealthStatus;
}

/** Inspect the instance lock and (when reachable) probe the HTTP health endpoint. */
export async function inspectInstance(
	dataDir: string,
	options: { readonly probe?: boolean; readonly timeoutMs?: number } = {},
): Promise<InstanceStatus> {
	const lock = await readAnyLockInfo(dataDir);
	if (!lock) return { running: false };
	if (!isProcessAlive(lock.pid)) return { running: false, lock, stale: true };
	const status: InstanceStatus = { running: true, lock };
	if (options.probe !== false && lock.port > 0) {
		const host = lock.host === "0.0.0.0" || lock.host === "::" ? "127.0.0.1" : lock.host;
		try {
			const response = await fetch(`http://${host}:${lock.port}/api/health`, {
				signal: AbortSignal.timeout(options.timeoutMs ?? 1000),
			});
			if (response.ok) status.health = (await response.json()) as HealthStatus;
		} catch {
			// Process is alive but the port is not answering (still starting / shut down): keep running=true.
		}
	}
	return status;
}
