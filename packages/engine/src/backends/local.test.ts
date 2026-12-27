import { describe, expect, it, vi } from "vitest";
import { LocalExecutionBackend } from "./local.js";

const cwd = process.cwd();

describe("LocalExecutionBackend exec cancellation", () => {
	it("aborts a real shell command that spawns long-running grandchildren promptly", async () => {
		const backend = new LocalExecutionBackend(cwd, { pathGuard: () => true });
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 800);

		const started = Date.now();
		try {
			const result = await backend.exec("sleep 30", {
				signal: controller.signal,
				timeoutMs: 30_000,
			});
			expect(result.aborted).toBe(true);
			expect(result.timedOut).toBe(false);
			expect(Date.now() - started).toBeLessThan(3_000);
		} finally {
			clearTimeout(timer);
		}
	}, 15_000);

	it("settles within the grace window when a detached pipe holder survives the process tree kill", async () => {
		// 模拟管道句柄被不受这次终止影响的进程继承：这里用 PATH 里的不可执行命令名触发不了，
		// 改为让子进程忽略 SIGTERM 并把 stdout 继承给孙进程；POSIX 下验证 SIGKILL 升级，Windows 下 taskkill /F 兜底。
		const backend = new LocalExecutionBackend(cwd, {
			pathGuard: () => true,
			shell: (command) => ({ file: process.execPath, args: ["-e", command] }),
		});
		const controller = new AbortController();
		const timer = setTimeout(() => controller.abort(), 500);

		const started = Date.now();
		try {
			const script =
				"process.on('SIGTERM', () => {});" +
				"const {spawn}=require('node:child_process');" +
				"const g=spawn(process.execPath,['-e',\"process.on('SIGTERM',()=>{});setTimeout(()=>{},60000)\"],{stdio:['ignore',1,2]});" +
				"g.unref();" +
				"setTimeout(()=>{},60000);";
			const result = await backend.exec(script, {
				signal: controller.signal,
				timeoutMs: 30_000,
			});
			expect(result.aborted).toBe(true);
			// abort 后 shell 被杀，孙进程即使继承管道也只等 100ms 静默即收尾。
			expect(Date.now() - started).toBeLessThan(3_000);
		} finally {
			clearTimeout(timer);
		}
	}, 15_000);
});


describe("killProcessTree 守卫", () => {
	it("child 为空时安全跳过；shell 已退出时仍杀进程组以清理持有管道的孙进程（对齐 pi）", async () => {
		const { killProcessTree } = await import("./process-kill.js");
		const { EventEmitter } = await import("node:events");
		const exited = new EventEmitter() as unknown as import("node:child_process").ChildProcess;
		(exited as { exitCode: number | null }).exitCode = 0;
		(exited as { pid?: number }).pid = 424242;
		const kill = vi.spyOn(process, "kill").mockImplementation(() => true);
		try {
			expect(() => killProcessTree(null)).not.toThrow();
			expect(kill).not.toHaveBeenCalled();
			expect(() => killProcessTree(exited)).not.toThrow();
			if (process.platform !== "win32") {
				expect(kill).toHaveBeenCalledWith(-424242, "SIGKILL");
			}
		} finally {
			kill.mockRestore();
		}
	});
});
