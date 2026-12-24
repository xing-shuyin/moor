import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	InstanceLockError,
	acquireInstanceLock,
	inspectInstance,
	isProcessAlive,
	lockPath,
	readLockInfo,
} from "./lock.js";

const tempDirs: string[] = [];

async function makeTempDataDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "app-lock-test-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	for (const dir of tempDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
});

describe("instance lock", () => {
	it("writes the lock info and rejects a second live owner", async () => {
		const dataDir = await makeTempDataDir();
		const first = await acquireInstanceLock(dataDir, { host: "127.0.0.1", port: 8790, version: "test" });
		try {
			const stored = await readLockInfo(dataDir);
			expect(stored?.pid).toBe(process.pid);
			expect(stored?.port).toBe(8790);
			expect(stored?.host).toBe("127.0.0.1");
			expect(stored?.version).toBe("test");

			await expect(
				acquireInstanceLock(dataDir, { host: "127.0.0.1", port: 8790, version: "test" }),
			).rejects.toBeInstanceOf(InstanceLockError);
		} finally {
			await first.release();
		}
		expect(await readLockInfo(dataDir)).toBeNull();
	});

	it("replaces a stale lock whose owner pid is dead", async () => {
		const dataDir = await makeTempDataDir();
		// Highest int32 pid: not allocated on any platform; isProcessAlive must report false.
		const deadPid = 2_147_483_646;
		expect(isProcessAlive(deadPid)).toBe(false);
		await writeFile(
			lockPath(dataDir),
			JSON.stringify({
				pid: deadPid,
				port: 8787,
				host: "127.0.0.1",
				version: "old",
				dataDir,
				startedAt: Date.now() - 10_000,
				token: "old-token",
			}),
			"utf8",
		);
		const stale = await inspectInstance(dataDir, { probe: false });
		expect(stale.running).toBe(false);
		expect(stale.stale).toBe(true);

		const lock = await acquireInstanceLock(dataDir, { host: "127.0.0.1", port: 8788, version: "test" });
		try {
			const raw = JSON.parse(await readFile(lockPath(dataDir), "utf8")) as { pid: number; port: number };
			expect(raw.pid).toBe(process.pid);
			expect(raw.port).toBe(8788);
		} finally {
			await lock.release();
		}
	});

	it("treats malformed lock files as stale instead of locking forever", async () => {
		const dataDir = await makeTempDataDir();
		await writeFile(lockPath(dataDir), "not json", "utf8");
		const lock = await acquireInstanceLock(dataDir, { host: "127.0.0.1", port: 8787, version: "test" });
		try {
			expect((await readLockInfo(dataDir))?.pid).toBe(process.pid);
		} finally {
			await lock.release();
		}
	});

	it("inspectInstance reports the live owner without probing when disabled", async () => {
		const dataDir = await makeTempDataDir();
		const lock = await acquireInstanceLock(dataDir, { host: "127.0.0.1", port: 8791, version: "test" });
		try {
			const status = await inspectInstance(dataDir, { probe: false });
			expect(status.running).toBe(true);
			expect(status.lock?.port).toBe(8791);
		} finally {
			await lock.release();
		}
		expect((await inspectInstance(dataDir, { probe: false })).running).toBe(false);
	});

	it("release is idempotent and does not remove a lock owned by someone else", async () => {
		const dataDir = await makeTempDataDir();
		const lock = await acquireInstanceLock(dataDir, { host: "127.0.0.1", port: 8787, version: "test" });
		// Simulate another owner having replaced the file after a crash/race.
		await writeFile(
			lockPath(dataDir),
			JSON.stringify({
				pid: 2_147_483_646,
				port: 8787,
				host: "127.0.0.1",
				version: "other",
				dataDir,
				startedAt: 1,
				token: "other",
			}),
			"utf8",
		);
		await lock.release();
		expect(await readLockInfo(dataDir)).not.toBeNull();
		await lock.release();
	});
});
