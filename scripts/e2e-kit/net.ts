/**
 * 通用异步/网络小工具（零依赖）。
 */
import { createServer } from "node:net";
import { resolve } from "node:path";

/** 仓库根目录（scripts/e2e-kit/ → ../../） */
export const REPO_ROOT = resolve(import.meta.dirname, "..", "..");

export const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

export async function freePort(host = "127.0.0.1"): Promise<number> {
	return new Promise((resolvePort, reject) => {
		const srv = createServer();
		srv.once("error", reject);
		srv.listen(0, host, () => {
			const addr = srv.address();
			const port = typeof addr === "object" && addr ? addr.port : 0;
			srv.close(() => resolvePort(port));
		});
	});
}

export interface WaitOptions {
	timeoutMs?: number;
	intervalMs?: number;
	label?: string;
}

/** 轮询直到 check 返回 truthy；超时抛出带 label 的错误。 */
export async function waitFor<T>(check: () => T | null | false | undefined | Promise<T | null | false | undefined>, options: WaitOptions = {}): Promise<T> {
	const timeoutMs = options.timeoutMs ?? 10_000;
	const intervalMs = options.intervalMs ?? 80;
	const label = options.label ?? "condition";
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown;
	for (;;) {
		try {
			const value = await check();
			if (value) return value;
		} catch (error) {
			lastError = error;
		}
		if (Date.now() >= deadline) {
			const reason = lastError instanceof Error ? `: ${lastError.message}` : "";
			throw new Error(`Timed out waiting for ${label} (${timeoutMs}ms)${reason}`);
		}
		await sleep(intervalMs);
	}
}

/** 轮询 HTTP 直到 res.ok；返回最后一次成功的响应。 */
export async function waitForHttp(url: string, options: WaitOptions = {}): Promise<Response> {
	const timeoutMs = options.timeoutMs ?? 15_000;
	const label = options.label ?? url;
	const deadline = Date.now() + timeoutMs;
	let lastError = "";
	for (;;) {
		try {
			const res = await fetch(url);
			if (res.ok) return res;
			lastError = `status ${res.status}`;
		} catch (error) {
			lastError = error instanceof Error ? error.message : String(error);
		}
		if (Date.now() >= deadline) throw new Error(`Timed out waiting for HTTP ${label} (${timeoutMs}ms): ${lastError}`);
		await sleep(120);
	}
}
