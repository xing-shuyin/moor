import { open, readFile, unlink, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { hostname } from "node:os";

/**
 * 跨进程单实例锁：同一 dataDir 下只允许一个 Keel 实例连接同一个 QQ appId，
 * 避免多开导致重复回复与网关会话互踢。
 */
export async function acquireInstanceLock(lockDir, appId, { now = Date.now, staleMs = 45_000 } = {}) {
	await mkdir(lockDir, { recursive: true });
	const lockPath = join(lockDir, `qq-${appId || "default"}.lock`);
	const payload = () => JSON.stringify({ pid: process.pid, host: hostname(), appId, ts: now(), token: `${process.pid}-${Math.random().toString(36).slice(2)}` });

	const tryAcquire = async () => {
		try {
			const handle = await open(lockPath, "wx");
			try { await handle.writeFile(payload(), "utf8"); } finally { await handle.close(); }
			return true;
		} catch (err) {
			if (err?.code !== "EEXIST") throw err;
			return false;
		}
	};

	if (await tryAcquire()) {
		return createHandle(lockPath, staleMs, now);
	}
	// 已存在：检查是否死锁（超时未刷新心跳）
	try {
		const raw = JSON.parse(await readFile(lockPath, "utf8"));
		const age = now() - Number(raw.ts || 0);
		if (age > staleMs) {
			await unlink(lockPath).catch(() => {});
			if (await tryAcquire()) return createHandle(lockPath, staleMs, now);
		}
	} catch {
		await unlink(lockPath).catch(() => {});
		if (await tryAcquire()) return createHandle(lockPath, staleMs, now);
	}
	return null;
}

function createHandle(lockPath, staleMs, now) {
	let released = false;
	const timer = setInterval(() => {
		if (released) return;
		writeFile(lockPath, JSON.stringify({ pid: process.pid, host: hostname(), ts: now() }), "utf8").catch(() => {});
	}, Math.floor(staleMs / 3));
	timer.unref?.();
	return {
		release: async () => {
			if (released) return;
			released = true;
			clearInterval(timer);
			await unlink(lockPath).catch(() => {});
		},
	};
}
