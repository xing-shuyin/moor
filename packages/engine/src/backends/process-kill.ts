import { spawn, type ChildProcess } from "node:child_process";

/**
 * 尽力杀掉命令对应的整棵进程树（含孙进程）。
 *
 * 对齐 pi `killProcessTree`：即使外层 shell 已经 `exit` 也照常执行——因为后台孙进程常常
 * 脱离 shell 继续运行并持有 stdout/stderr 管道，导致 `close` 迟迟不来、停止按钮看似没反应。
 * POSIX 下调用方以 `detached: true` 拉起 shell（独立进程组），这里直接对 `-pid` 发 SIGKILL；
 * Windows 下用 `taskkill /T /F` 杀整棵树，并立即 unref 不阻塞 Node 事件循环。
 */
export function killProcessTree(child: ChildProcess | null): void {
	const pid = child?.pid;
	if (!child || !pid) return;

	if (process.platform === "win32") {
		try {
			const killer = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
				stdio: "ignore",
				windowsHide: true,
				detached: true,
			});
			killer.on("error", () => {
				try {
					child.kill("SIGKILL");
				} catch {}
			});
			killer.unref();
		} catch {
			try {
				child.kill("SIGKILL");
			} catch {}
		}
		return;
	}

	try {
		// 负 pid = 整个进程组（local.ts spawn 时以 detached 建立独立进程组）。
		process.kill(-pid, "SIGKILL");
	} catch {
		try {
			child.kill("SIGKILL");
		} catch {}
	}
}
